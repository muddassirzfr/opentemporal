import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const refundDemo = join(root, 'examples/refund-draft');
const orderDemo = join(root, 'examples/order-draft');
const cli = join(root, 'dist/cli.js');

function runCli(args, expectedCode, timeout) {
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8', timeout });
  assert.equal(result.status, expectedCode, result.stderr || result.stdout || result.error?.message);
  return JSON.parse(result.stdout);
}

async function draft(t, example, prompt, expectedCode = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'draft-live-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'workflow.graph.json');
  const response = runCli([
    'draft', join(example, prompt), join(example, 'activity-catalog.json'), '--out', output,
  ], expectedCode, 125_000);
  return { directory, output, response };
}

async function draftAndCheck(t, example, prompt) {
  const { directory, output, response } = await draft(t, example, prompt);
  assert.equal(response.status, 'graph');

  const graph = JSON.parse(await readFile(output, 'utf8'));
  const names = Object.keys(graph.workflows);
  assert.equal(names.length, 1, 'The prompt describes one workflow.');
  const config = JSON.parse(await readFile(join(example, 'workflow-check.json'), 'utf8'));
  config.activityCatalog = resolve(example, config.activityCatalog);
  config.fixtures = resolve(example, config.fixtures);
  for (const scenario of config.scenarios) scenario.workflow = names[0];
  const scenarioFile = join(directory, 'workflow-check.json');
  await writeFile(scenarioFile, JSON.stringify(config));

  const report = runCli(['check', scenarioFile, '--graph', output], 0, 45_000);
  assert.equal(report.ok, true);
  assert.deepEqual(report.scenarios, config.scenarios.map(({ name }) => ({ name, violations: [] })));
}

test('the exact refund prompt drafts a workflow that retries safely and returns its receipt', async (t) => {
  await draftAndCheck(t, refundDemo, 'behavior-prompt.md');
});

test('the paraphrased refund prompt preserves the same retry behavior', async (t) => {
  await draftAndCheck(t, refundDemo, 'behavior-paraphrase.md');
});

test('the order prompt drafts a workflow that releases the matching reservation on a decline', async (t) => {
  await draftAndCheck(t, orderDemo, 'requirements.md');
});

test('live authoring asks for clarification about undecided refund behavior', async (t) => {
  const { response } = await draft(t, refundDemo, 'needs-clarification.md', 3);
  assert.equal(response.status, 'clarification');
});

test('live authoring flags the unsupported Signal request', async (t) => {
  const { response } = await draft(t, refundDemo, 'unsupported.md', 4);
  assert.equal(response.status, 'unsupported');
});
