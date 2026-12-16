#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { ZodError } from 'zod';
import { loadConfig } from './config.js';
import { compileGraph, withCompiledGraph } from './graph.js';
import { checkContracts, type Violation } from './rules.js';
import type { ScenarioResult } from './runner.js';

const usage = `Usage:
  temporal-workflow-checker draft requirements.md activity-catalog.json --out graph.json [--json]
  temporal-workflow-checker check [workflow-check.json] [--graph graph.json] [--json]
  temporal-workflow-checker compile graph.json [workflow-check.json]

Run the configured fault scenarios against Temporal Workflow code and mocked Activities.
The draft command uses OpenAI by default. Set TEMPORAL_DRAFT_PROVIDER=vertex for Vertex Gemini.
Use --graph to compile a graph and check it against the same scenarios.
The compile command writes generated TypeScript to stdout.
A local Temporal CLI on PATH or in TEMPORAL_CLI is used if available.
Exit codes: 0 success, 1 rule violation, 2 setup or output error, 3 clarification needed, 4 unsupported request.`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    options: {
      json: { type: 'boolean' }, graph: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  if (values.help || positionals[0] === 'help') {
    console.log(usage);
    return 0;
  }
  const [command, input, configFile] = positionals;
  if (command === 'draft' && input && configFile && positionals.length === 3 && values.out && values.graph === undefined) {
    const { draftGraph } = await import('./draft.js');
    const result = await draftGraph(input, configFile, values.out);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else if (result.status === 'graph') console.log(`Saved draft to ${result.path}`);
    else if (result.status === 'clarification') {
      console.log('Clarification needed. Update the requirements with your answers and rerun draft.');
      for (const question of result.questions) console.log(`- ${question}`);
    } else {
      console.log('Unsupported request');
      for (const reason of result.reasons) console.log(`- ${reason}`);
    }
    if (result.status === 'graph') return 0;
    return result.status === 'clarification' ? 3 : 4;
  }
  if (command === 'compile' && input && positionals.length <= 3 && !values.json && values.graph === undefined && values.out === undefined) {
    const config = await loadConfig(configFile ?? 'workflow-check.json');
    const contracts = checkContracts(config);
    if (contracts.length) {
      for (const issue of contracts) console.error(formatViolation(issue));
      return 1;
    }
    process.stdout.write(await compileGraph(input, config));
    return 0;
  }
  if (command !== 'check' || positionals.length > 2 || values.graph === '' || values.out !== undefined) {
    throw new Error(usage);
  }

  const config = await loadConfig(input ?? 'workflow-check.json');
  const contracts = checkContracts(config);
  let scenarios: ScenarioResult[] = [];
  if (!contracts.length) {
    const compiled = values.graph ? await compileGraph(values.graph, config) : undefined;
    const { runChecks } = await import('./runner.js');
    scenarios = compiled !== undefined
      ? await withCompiledGraph(compiled, (path) => runChecks(config, path))
      : await runChecks(config);
  }
  const ok = contracts.length === 0 && scenarios.every((scenario) => scenario.violations.length === 0);
  if (values.json) console.log(JSON.stringify({ ok, contracts, scenarios }, null, 2));
  else printResults(contracts, scenarios);
  return ok ? 0 : 1;
}

function formatViolation({ activity, rule, message }: Violation): string {
  return `  ${activity} [${rule}] ${message}`;
}

function printResults(contracts: Violation[], scenarios: ScenarioResult[]): void {
  if (contracts.length) {
    console.log('FAIL Activity contracts');
    for (const issue of contracts) console.log(formatViolation(issue));
    return;
  }

  for (const { name, violations } of scenarios) {
    console.log(`${violations.length ? 'FAIL' : 'PASS'} ${name}`);
    for (const issue of violations) console.log(formatViolation(issue));
  }
  const passed = scenarios.filter(({ violations }) => violations.length === 0).length;
  console.log(`${passed}/${scenarios.length} scenarios passed`);
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof ZodError) {
    for (const issue of error.issues) console.error(`Configuration error at ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 2;
}
