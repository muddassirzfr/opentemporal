import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'dist/cli.js');
const example = join(root, 'examples/refund-draft');
const suite = join(example, 'workflow-check.json');
const { workflows: { refundOrder } } = JSON.parse(
  await readFile(join(root, 'examples/refunds/draft.graph.json'), 'utf8'),
);
const graph = { version: 1, workflows: { refundOrder } };

async function requestDraft(t, prompt, reply, exitCode = 0, existing) {
  return runModelCommand(t, [reply], exitCode, ({ output }) => [
    'draft', join(example, prompt), join(example, 'activity-catalog.json'), '--out', output,
  ], existing);
}

async function runModelCommand(t, replies, exitCode, makeArgs, existing) {
  const directory = await mkdtemp(join(tmpdir(), 'draft-cli-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'draft.json');
  if (existing) await writeFile(output, existing);
  const requests = [];

  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      path: request.url,
      method: request.method,
      authorization: request.headers.authorization,
      payload: JSON.parse(Buffer.concat(chunks).toString()),
    });
    const reply = replies[requests.length - 1];
    if (!reply) {
      response.writeHead(500).end();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({
      status: 'completed',
      output: [
        { type: 'reasoning' },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] },
      ],
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const args = [cli, ...await makeArgs({ directory, output }), '--json'];
  const options = {
    env: {
      ...process.env,
      TEMPORAL_DRAFT_PROVIDER: 'openai',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      OPENAI_MODEL: 'test-model',
    },
    timeout: 45_000,
  };
  const result = exitCode ? await exec(process.execPath, args, options).catch((error) => {
    assert.equal(error.code, exitCode, error.stderr);
    return error;
  }) : await exec(process.execPath, args, options);
  if (exitCode) assert.equal(result.code, exitCode);

  return { ...result, directory, output, requests };
}

test('draft sends requirements and catalog, then the saved graph compiles and passes without the API', async (t) => {
  const { output, stdout, requests } = await requestDraft(t, 'requirements.md', { status: 'graph', graph });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.path, '/v1/responses');
  assert.equal(request.method, 'POST');
  assert.equal(request.authorization, 'Bearer test-key');
  assert.equal(request.payload.model, 'test-model');
  assert.equal(request.payload.store, false);
  assert.equal(request.payload.text.format.type, 'json_object');
  const input = JSON.parse(request.payload.input);
  assert.match(input.requirements, /only input/);
  assert.deepEqual(Object.keys(input.catalog.activities), ['issueRefund']);
  assert.equal(input.catalog.activities.issueRefund.retry.maximumAttempts, 3);
  assert.equal(JSON.parse(stdout).status, 'graph');
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), graph);

  const offline = { env: { ...process.env, OPENAI_API_KEY: '' }, timeout: 45_000 };
  const compiled = await exec(process.execPath, [cli, 'compile', output, suite], offline);
  assert.match(compiled.stdout, /proxyActivities/);
  const checked = await exec(process.execPath, [cli, 'check', suite, '--graph', output, '--json'], offline);
  const report = JSON.parse(checked.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.scenarios.length, 1);
  assert.deepEqual(report.scenarios[0].violations, []);
});

test('draft asks a focused question and saves no graph when a decision is missing', async (t) => {
  const reply = { status: 'clarification', questions: ['Should terminal failure propagate or complete without a receipt?'] };
  const { stdout, directory } = await requestDraft(t, 'needs-clarification.md', reply, 3);
  assert.deepEqual(JSON.parse(stdout), reply);
  assert.deepEqual(await readdir(directory), []);
});

test('draft flags an unsupported signal and saves no graph', async (t) => {
  const reply = { status: 'unsupported', reasons: ['Waiting for a Temporal Signal is not expressible in the graph.'] };
  const { stdout, directory } = await requestDraft(t, 'unsupported.md', reply, 4);
  assert.deepEqual(JSON.parse(stdout), reply);
  assert.deepEqual(await readdir(directory), []);
});

test('a model response with an unknown Activity cannot be saved as a graph', async (t) => {
  const invalid = structuredClone(graph);
  invalid.workflows.refundOrder.states.requestRefund.activity = 'inventedRefundActivity';
  const { stderr, directory } = await requestDraft(t, 'requirements.md', { status: 'graph', graph: invalid }, 2);
  assert.match(stderr, /inventedRefundActivity.*has no contract/);
  assert.deepEqual(await readdir(directory), []);
});

test('a saved draft with a missing idempotency key fails the real Temporal check', async (t) => {
  const unsafe = structuredClone(graph);
  delete unsafe.workflows.refundOrder.states.requestRefund.args[0].object.idempotencyKey;
  const { output } = await requestDraft(t, 'requirements.md', { status: 'graph', graph: unsafe });
  await assert.rejects(exec(process.execPath, [cli, 'check', suite, '--graph', output, '--json'], { timeout: 45_000 }), (error) => {
    assert.equal(error.code, 1, error.stderr);
    const [scenario] = JSON.parse(error.stdout).scenarios;
    assert.ok(scenario.violations.some(({ activity, rule }) => activity === 'issueRefund' && rule === 'IDEMPOTENCY_KEY'));
    return true;
  });
});

function rescheduledRefund(retryPrefix) {
  const candidate = structuredClone(graph);
  const { start, states } = candidate.workflows.refundOrder;
  states.retryRefund = structuredClone(states[start]);
  states[start].onFailure = 'retryRefund';
  states.retryRefund.args[0].object.idempotencyKey.prefix = retryPrefix;
  return candidate;
}

async function singleAttemptRefundSuite(directory) {
  const config = JSON.parse(await readFile(suite, 'utf8'));
  const catalog = JSON.parse(await readFile(resolve(example, config.activityCatalog), 'utf8'));
  const fixtures = await readFile(resolve(example, config.fixtures), 'utf8');
  // A single attempt per scheduling makes the graph's explicit retry edge run.
  catalog.activities.issueRefund.retry.maximumAttempts = 1;
  config.activityCatalog = 'activity-catalog.json';
  config.fixtures = 'fixtures.mjs';
  const scenarioFile = join(directory, 'workflow-check.json');
  const files = new Map([
    [scenarioFile, JSON.stringify(config)],
    [join(directory, config.activityCatalog), JSON.stringify(catalog)],
    [join(directory, config.fixtures), fixtures],
  ]);
  await Promise.all([...files].map(([path, content]) => writeFile(path, content)));
  return { scenarioFile, files };
}

function assertDuplicateRefund({ violations }) {
  assert.ok(violations.some(({ activity, rule }) => activity === 'issueRefund' && rule === 'IDEMPOTENCY_KEY_CHANGED'));
  assert.ok(violations.some(({ activity, rule, message }) =>
    activity === 'issueRefund' && rule === 'FIXTURE_ASSERTION' && message.includes('Expected one provider refund; observed 2.')));
}

test('a graph that reschedules with a new key compiles and is rejected after issuing two refunds', async (t) => {
  const unsafe = rescheduledRefund('retry:');
  const { output, directory } = await requestDraft(t, 'requirements.md', { status: 'graph', graph: unsafe });
  const { scenarioFile } = await singleAttemptRefundSuite(directory);

  await exec(process.execPath, [cli, 'compile', output, scenarioFile], { timeout: 15_000 });
  await assert.rejects(exec(process.execPath, [cli, 'check', scenarioFile, '--graph', output, '--json'], { timeout: 45_000 }), (error) => {
    assert.equal(error.code, 1, error.stderr);
    const [scenario] = JSON.parse(error.stdout).scenarios;
    assertDuplicateRefund(scenario);
    return true;
  });
});

test('draft preserves an existing graph without contacting the model', async (t) => {
  const original = JSON.stringify(graph);
  const { output, requests, stderr } = await requestDraft(t, 'requirements.md', { status: 'graph', graph }, 2, original);
  assert.equal(requests.length, 0);
  assert.match(stderr, /already exists/);
  assert.equal(await readFile(output, 'utf8'), original);
});

test('author repairs a duplicate refund using check feedback and the same developer files', async (t) => {
  const unsafe = rescheduledRefund('retry:');
  const repaired = rescheduledRefund('refund:');
  let developerFiles;
  const { output, stdout, requests } = await runModelCommand(t, [
    { status: 'graph', graph: unsafe },
    { status: 'graph', graph: repaired },
  ], 0, async ({ directory, output }) => {
    const { scenarioFile, files } = await singleAttemptRefundSuite(directory);
    developerFiles = files;
    return ['author', join(example, 'behavior-prompt.md'), scenarioFile, '--out', output];
  });
  assert.equal(requests.length, 2);
  const [initial, revision] = requests.map(({ payload }) => JSON.parse(payload.input));
  assert.deepEqual(initial.workflowExports, ['refundOrder']);
  assert.deepEqual(revision.catalog, initial.catalog);
  assert.deepEqual(revision.revision.graph, unsafe);
  assertDuplicateRefund(revision.revision.diagnostics.scenarios[0]);
  assert.deepEqual(Object.keys(revision).sort(), ['catalog', 'requirements', 'revision', 'workflowExports']);
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'passed');
  assert.equal(report.attempts.length, 2);
  assertDuplicateRefund(report.attempts[0].scenarios[0]);
  assert.deepEqual(report.attempts[1].scenarios[0].violations, []);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), repaired);
  for (const [path, contents] of developerFiles) assert.equal(await readFile(path, 'utf8'), contents);
});

test('author stops at the attempt limit and leaves the output path empty', async (t) => {
  const unsafe = rescheduledRefund('retry:');
  const { output, stdout, requests } = await runModelCommand(t, [{ status: 'graph', graph: unsafe }], 1,
    async ({ directory, output }) => {
      const { scenarioFile } = await singleAttemptRefundSuite(directory);
      return ['author', join(example, 'behavior-prompt.md'), scenarioFile, '--out', output, '--max-attempts', '1'];
    });
  assert.equal(requests.length, 1);
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'attempt-limit');
  assert.equal(report.limit, 1);
  assertDuplicateRefund(report.attempts[0].scenarios[0]);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test('author stops to ask for a business decision without saving a graph', async (t) => {
  const question = 'Should the workflow surface terminal failure or complete without a receipt?';
  const { output, stdout, requests } = await runModelCommand(t, [
    { status: 'clarification', questions: [question] },
  ], 3, ({ output }) => ['author', join(example, 'needs-clarification.md'), suite, '--out', output]);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(stdout), { status: 'clarification', questions: [question], attempts: [] });
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});
