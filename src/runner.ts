import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { activityInfo, ApplicationFailure } from '@temporalio/activity';
import { WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import type { Config, Scenario } from './config.js';
import { checkExecution, type Attempt, type Violation } from './rules.js';

type Outcome = { status: 'completed'; result: unknown } | { status: 'failed'; error: WorkflowFailedError };

interface Fixture {
  activities: Record<string, (...args: unknown[]) => unknown>;
  verify: (outcome: Outcome) => unknown;
}

export interface ScenarioResult {
  name: string;
  violations: Violation[];
}

const logger = new DefaultLogger('ERROR');
Runtime.install({ logger });

async function findTemporalCli(): Promise<string | undefined> {
  if (process.env.TEMPORAL_CLI) {
    const path = resolve(process.env.TEMPORAL_CLI);
    await access(path, constants.X_OK);
    return path;
  }

  const binary = process.platform === 'win32' ? 'temporal.exe' : 'temporal';
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = resolve(directory, binary);
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Continue searching PATH.
    }
  }
}

export async function runChecks(config: Config, compiledWorkflowPath?: string): Promise<ScenarioResult[]> {
  const workflowsPath = compiledWorkflowPath ?? config.workflows;
  if (!workflowsPath) throw new Error('Set workflows in the check file or provide --graph.');
  const { createFixture } = await import(pathToFileURL(config.fixtures).href);
  if (typeof createFixture !== 'function') throw new Error('The fixture module must export createFixture(scenario).');

  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: await realpath(workflowsPath),
    logger,
    webpackConfigHook: (webpack) => {
      if (compiledWorkflowPath && webpack.resolve?.modules) {
        // The generated module lives outside the project and needs to resolve the Temporal SDK.
        const sdkPackage = createRequire(import.meta.url).resolve('@temporalio/workflow/package.json');
        webpack.resolve.modules.push(resolve(sdkPackage, '../../..'));
      }
      return webpack;
    },
  });
  const cli = await findTemporalCli();
  const environment = await TestWorkflowEnvironment.createLocal({
    server: {
      startupTimeout: '15s',
      log: { format: 'pretty', level: 'error' },
      extraArgs: ['--output', 'none'],
      executable: cli ? { type: 'existing-path', path: cli } : { type: 'cached-download' },
    },
  });

  try {
    const results: ScenarioResult[] = [];
    for (const scenario of config.scenarios) {
      const fixture: Fixture = await createFixture(structuredClone(scenario));
      if (!fixture?.activities || typeof fixture.activities !== 'object' || typeof fixture.verify !== 'function'
        || Object.values(fixture.activities).some((mock) => typeof mock !== 'function')) {
        throw new Error(`[${scenario.name}] createFixture must return an activities map and a verify(outcome) function.`);
      }

      const attempts: Attempt[] = [];
      const violations: Violation[] = [];
      let targetCalls = 0;
      let injected: Attempt | undefined;
      const names = new Set([...Object.keys(config.activities), ...Object.keys(fixture.activities)]);
      const activities = Object.fromEntries([...names].map((activity) => [activity, async (...args: unknown[]) => {
        const attempt = { activity, id: activityInfo().activityId, args: structuredClone(args) };
        attempts.push(attempt);
        if (!Object.hasOwn(fixture.activities, activity)) {
          violations.push({ activity, rule: 'MISSING_MOCK', message: 'Provide a mock implementation for this Activity.' });
          throw ApplicationFailure.nonRetryable('Missing Activity mock', 'OpenTemporalMissingMock');
        }
        const fault = scenario.fault;
        const inject = activity === fault.activity && ++targetCalls === fault.call;
        if (inject && fault.kind === 'permanent-failure') {
          injected = attempt;
          throw ApplicationFailure.nonRetryable('Injected permanent Activity failure', fault.type);
        }
        const result = await fixture.activities[activity](...args);
        if (inject) {
          injected = attempt;
          throw ApplicationFailure.retryable('Injected provider response timeout after the effect', fault.type);
        }
        return result;
      }]));

      const worker = await Worker.create({
        connection: environment.nativeConnection,
        taskQueue: config.taskQueue,
        workflowBundle,
        activities,
        shutdownForceTime: '5s',
      });

      const { outcome, events } = await worker.runUntil(async () => {
        const handle = await environment.client.workflow.start(scenario.workflow, {
          args: scenario.args,
          taskQueue: config.taskQueue,
          workflowId: randomUUID(),
          workflowExecutionTimeout: scenario.timeoutMs,
          followRuns: false,
        });
        let outcome: Outcome;
        try {
          outcome = { status: 'completed', result: await handle.result() };
        } catch (error) {
          if (!(error instanceof WorkflowFailedError)) throw error;
          outcome = { status: 'failed', error };
        }
        const { events } = await handle.fetchHistory();
        return { outcome, events: events ?? [] };
      });

      const target = scenario.fault.activity;
      violations.push(...checkExecution(config, events, attempts, scenario.fault.kind === 'after-effect-timeout' ? injected : undefined));
      if (!injected) {
        violations.push({ activity: target, rule: 'FAULT_NOT_EXERCISED', message: `The configured ${scenario.fault.kind} fault did not fire on call ${scenario.fault.call}.` });
      }

      if (scenario.expect.status === 'completed' && outcome.status !== 'completed') {
        violations.push({ activity: target, rule: 'WORKFLOW_OUTCOME', message: 'Expected the Workflow to complete successfully.' });
      }
      if (scenario.expect.status === 'failed' && (outcome.status !== 'failed' || !hasFailureType(outcome.error, scenario.expect.failureType))) {
        violations.push({ activity: target, rule: 'WORKFLOW_OUTCOME', message: `Expected the Workflow to fail with ${scenario.expect.failureType}.` });
      }

      try {
        await fixture.verify(outcome);
      } catch (error) {
        violations.push({ activity: target, rule: 'FIXTURE_ASSERTION', message: error instanceof Error ? error.message : String(error) });
      }
      results.push({ name: scenario.name, violations });
    }
    return results;
  } finally {
    await environment.teardown();
  }
}

function hasFailureType(error: unknown, type: string): boolean {
  while (error instanceof Error) {
    if (error instanceof ApplicationFailure && error.type === type) return true;
    error = error.cause;
  }
  return false;
}
