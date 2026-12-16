import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const demo = join(root, 'examples/refunds');
const exampleConfig = join(demo, 'workflow-check.json');
const example = JSON.parse(await readFile(exampleConfig, 'utf8'));
const source = await readFile(join(demo, 'workflows.ts'), 'utf8');
const cli = join(root, 'dist/cli.js');

async function check(config, expectedExit, graph) {
  let result;
  try {
    const args = [cli, 'check', config, '--json'];
    if (graph) args.push('--graph', graph);
    result = await exec(process.execPath, args, { timeout: 45_000 });
    assert.equal(expectedExit, 0, result.stdout);
  } catch (error) {
    if (error.code !== expectedExit) throw error;
    result = error;
  }
  return { ...result, data: JSON.parse(result.stdout) };
}

async function variant(t, change, workflowSource = source) {
  const directory = await mkdtemp(join(tmpdir(), 'temporal-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'junction');
  const config = structuredClone(example);
  config.fixtures = join(demo, 'fixtures.mjs');
  change(config, directory);
  await writeFile(join(directory, 'workflows.ts'), workflowSource);
  const filename = join(directory, 'workflow-check.json');
  await writeFile(filename, JSON.stringify(config));
  return filename;
}

function hasRule(violations, activity, rule) {
  assert.ok(violations.some((issue) => issue.activity === activity && issue.rule === rule), JSON.stringify(violations));
}

test('both launch scenarios pass via the CLI and emit valid JSON', async () => {
  const { data } = await check(exampleConfig, 0);
  assert.equal(data.ok, true);
  assert.equal(data.scenarios.length, 2);
  assert.ok(data.scenarios.every(({ violations }) => violations.length === 0));
});

for (const variant of ['baseline', 'draft']) {
  test(`the ${variant} graph passes both original fault scenarios`, async () => {
    const { data } = await check(exampleConfig, 0, join(demo, `${variant}.graph.json`));
    assert.deepEqual(data.scenarios, example.scenarios.map(({ name }) => ({ name, violations: [] })));
  });
}

test('a valid graph with the compensation edge removed fails the real recovery check', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'temporal-graph-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const graph = JSON.parse(await readFile(join(demo, 'draft.graph.json'), 'utf8'));
  const { states } = graph.workflows.placeOrder;
  states.chargeOrder.onFailure = 'propagatePaymentFailure';
  delete states.releaseOrderInventory;
  delete states.propagateReleaseFailure;
  const filename = join(directory, 'graph.json');
  await writeFile(filename, JSON.stringify(graph));

  const { data } = await check(exampleConfig, 1, filename);
  assert.deepEqual(data.scenarios[0].violations, []);
  hasRule(data.scenarios[1].violations, 'chargePayment', 'MISSING_RECOVERY_PATH');
});

test('the compiler emits stable TypeScript and rejects cyclic transitions', async (t) => {
  const baseline = join(demo, 'baseline.graph.json');
  const args = [cli, 'compile', baseline, exampleConfig];
  const first = await exec(process.execPath, args);
  const second = await exec(process.execPath, args);
  assert.equal(first.stdout, second.stdout);
  assert.match(first.stdout, /proxyActivities/);

  const directory = await mkdtemp(join(tmpdir(), 'temporal-graph-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const graph = JSON.parse(await readFile(baseline, 'utf8'));
  graph.workflows.refundOrder.states.refund.onFailure = 'refund';
  const filename = join(directory, 'graph.json');
  await writeFile(filename, JSON.stringify(graph));
  await assert.rejects(exec(process.execPath, [cli, 'compile', filename, exampleConfig]), {
    code: 2,
    stderr: /Cycles are unsupported/,
  });
});

test('a provider with no deduplication or lookup fails the contract', async (t) => {
  const config = await variant(t, ({ activities }) => {
    activities.issueRefund.uncertainOutcome = 'unsupported';
  });
  const { data } = await check(config, 1);
  hasRule(data.contracts, 'issueRefund', 'MISSING_RECOVERY_PATH');
});

test('checks the scheduled retry policy and rejects an unexercised fault', async (t) => {
  const config = await variant(t, ({ activities, scenarios }) => {
    activities.issueRefund.retry.maximumAttempts = 1;
    scenarios[0].fault.call = 2;
    scenarios.pop();
  });
  const { data } = await check(config, 1);
  hasRule(data.scenarios[0].violations, 'issueRefund', 'RETRY_POLICY');
  hasRule(data.scenarios[0].violations, 'issueRefund', 'FAULT_NOT_EXERCISED');
});

test('detects a new key when the workflow reschedules the same refund', async (t) => {
  const changed = source
    .replace('maximumAttempts: 3', 'maximumAttempts: 1')
    .replace('return issueRefund({ refundId, idempotencyKey: `refund:${refundId}` });', `
      try {
        return await issueRefund({ refundId, idempotencyKey: 'refund:' + refundId });
      } catch {
        return issueRefund({ refundId, idempotencyKey: 'refund:' + refundId + ':retry' });
      }`);
  const config = await variant(t, ({ activities, scenarios }) => {
    activities.issueRefund.retry.maximumAttempts = 1;
    scenarios.pop();
  }, changed);
  const { data } = await check(config, 1);
  hasRule(data.scenarios[0].violations, 'issueRefund', 'IDEMPOTENCY_KEY_CHANGED');
  hasRule(data.scenarios[0].violations, 'issueRefund', 'FIXTURE_ASSERTION');
});

test('a release for a different order does not satisfy the recovery contract', async (t) => {
  const changed = source.replace('await releaseInventory({ orderId });', 'await releaseInventory({ orderId: "wrong-order" });');
  const config = await variant(t, ({ scenarios }) => { scenarios.shift(); }, changed);
  const { data } = await check(config, 1);
  hasRule(data.scenarios[0].violations, 'chargePayment', 'MISSING_RECOVERY_PATH');
  hasRule(data.scenarios[0].violations, 'chargePayment', 'FIXTURE_ASSERTION');
});

test('result lookup can resolve an ambiguous refund without repeating the write', async (t) => {
  const changed = `
    import { proxyActivities } from '@temporalio/workflow';
    const { issueRefund, lookUpRefund } = proxyActivities({ startToCloseTimeout: '5s', retry: { maximumAttempts: 1 } });
    export async function refundOrder(refundId) {
      try {
        return await issueRefund({ refundId });
      } catch {
        return lookUpRefund({ refundId });
      }
    }
    export async function unsafeRefund(refundId) {
      try {
        return await issueRefund({ refundId });
      } catch {
        await issueRefund({ refundId });
        return lookUpRefund({ refundId });
      }
    }
  `;
  const config = await variant(t, (value) => {
    value.fixtures = join(root, 'test', 'lookup-fixture.mjs');
    value.activities = {
      issueRefund: {
        retry: { maximumAttempts: 1 },
        operationKey: '/0/refundId',
        idempotencyKey: null,
        uncertainOutcome: 'lookup',
        recovery: { activity: 'lookUpRefund', operationKey: '/0/refundId' },
      },
      lookUpRefund: {
        retry: { maximumAttempts: 1 },
        operationKey: '/0/refundId',
        idempotencyKey: null,
        uncertainOutcome: 'repeatable',
        recovery: null,
      },
    };
    value.scenarios.pop();
    value.scenarios.push({ ...value.scenarios[0], name: 'Retry before lookup', workflow: 'unsafeRefund' });
  }, changed);
  const { data } = await check(config, 1);
  assert.deepEqual(data.scenarios[0].violations, []);
  hasRule(data.scenarios[1].violations, 'issueRefund', 'UNSAFE_RETRY');
});
