import { ZodError } from 'zod';
import { loadConfig } from './config.js';
import { newDraftPath, readRequirements, requestDraft, saveDraft, validateDraft, type DraftDecision, type DraftRevision } from './draft.js';
import { compileValidatedGraph, withCompiledGraph } from './graph.js';
import { checkContracts, type Violation } from './rules.js';

type Attempt = { number: number } & DraftRevision['diagnostics'];

export type AuthorResult =
  | { status: 'invalid-contracts'; contracts: Violation[] }
  | ({ attempts: Attempt[] } & (DraftDecision | { status: 'passed'; path: string } | { status: 'attempt-limit'; limit: number }));

export async function authorGraph(
  requirementsFile: string,
  configFile: string,
  outputFile: string,
  limit: number,
): Promise<AuthorResult> {
  const outputPath = await newDraftPath(outputFile);
  const [requirements, config] = await Promise.all([readRequirements(requirementsFile), loadConfig(configFile)]);
  const catalog = config.catalog;
  if (!catalog) throw new Error('The author command requires an activityCatalog in the check file.');

  const contracts = checkContracts(config);
  if (contracts.length) return { status: 'invalid-contracts', contracts };

  const workflowExports = [...new Set(config.scenarios.map(({ workflow }) => workflow))];
  const attempts: Attempt[] = [];
  let revision: DraftRevision | undefined;
  for (let number = 1; number <= limit; number++) {
    const reply = await requestDraft(requirements, catalog, { workflowExports, revision });
    if (reply.status !== 'graph') return { ...reply, attempts };

    let graph;
    let source;
    try {
      graph = validateDraft(reply.graph, catalog);
      source = compileValidatedGraph(graph, config);
    } catch (error) {
      const compileError = error instanceof ZodError
        ? error.issues.map(({ path, message }) => `${path.join('.') || '(root)'}: ${message}`).join('\n')
        : String(error instanceof Error ? error.message : error);
      attempts.push({ number, compileError });
      revision = { graph: reply.graph, diagnostics: { compileError } };
      continue;
    }

    const { runChecks } = await import('./runner.js');
    const scenarios = await withCompiledGraph(source, (path) => runChecks(config, path));
    attempts.push({ number, scenarios });
    if (scenarios.every(({ violations }) => violations.length === 0)) {
      await saveDraft(graph, outputPath);
      return { status: 'passed', path: outputPath, attempts };
    }
    revision = { graph, diagnostics: { scenarios } };
  }
  return { status: 'attempt-limit', limit, attempts };
}
