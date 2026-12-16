import type { WorkflowHandle } from '@temporalio/client';
import { keyAt, type Config } from './config.js';

type Event = NonNullable<Awaited<ReturnType<WorkflowHandle['fetchHistory']>>['events']>[number];

export interface Attempt {
  id: string;
  activity: string;
  args: unknown[];
}

export interface Violation {
  activity: string;
  rule: string;
  message: string;
}

interface Scheduled {
  event: bigint;
  id: string;
  name: string;
  args?: unknown[];
  completed?: bigint;
  failed?: bigint;
}

export function checkContracts(config: Config): Violation[] {
  const issues: Violation[] = [];
  for (const [activity, contract] of Object.entries(config.activities)) {
    const { uncertainOutcome, retry, recovery, operationKey, idempotencyKey } = contract;
    const report = (rule: string, message: string) => issues.push({ activity, rule, message });
    if (uncertainOutcome === 'unsupported' || (uncertainOutcome === 'lookup' && !recovery)) {
      report('MISSING_RECOVERY_PATH', 'The provider must deduplicate the operation or expose a result lookup with a declared recovery Activity.');
    }
    if (uncertainOutcome === 'lookup' && retry.maximumAttempts !== 1) {
      report('UNSAFE_RETRY', 'Set maximumAttempts to 1 for lookup-based recovery so an ambiguous operation is resolved before it can be repeated.');
    }
    if (uncertainOutcome === 'deduplicate' && (operationKey === null || idempotencyKey === null)) {
      report('IDEMPOTENCY_KEY', 'Declare both the business operation and idempotency key pointers for deduplication.');
    }
    if (recovery && (operationKey === null || recovery.activity === activity || !Object.hasOwn(config.activities, recovery.activity))) {
      report('RECOVERY_CONTRACT', 'Declare an operation key and a different, declared Activity for recovery.');
    }
  }
  return issues;
}

export function checkExecution(config: Config, events: Event[], attempts: Attempt[], fault?: Attempt): Violation[] {
  const violations: Violation[] = [];
  const report = (activity: string, rule: string, message: string) => violations.push({ activity, rule, message });
  const schedules = new Map<string, Scheduled>();
  const schedulesById = new Map<string, Scheduled>();
  const firstAttempts = new Map<string, Attempt>();
  for (const attempt of attempts) {
    if (!firstAttempts.has(attempt.id)) firstAttempts.set(attempt.id, attempt);
  }

  for (const event of events) {
    const scheduled = event.activityTaskScheduledEventAttributes;
    const completed = event.activityTaskCompletedEventAttributes;
    const failed = event.activityTaskFailedEventAttributes ?? event.activityTaskTimedOutEventAttributes;
    const eventId = BigInt(event.eventId?.toString() ?? '0');
    if (scheduled) {
      const name = scheduled.activityType?.name ?? '(unknown)';
      const id = scheduled.activityId ?? '';
      const work = { event: eventId, id, name, args: firstAttempts.get(id)?.args };
      schedules.set(eventId.toString(), work);
      if (schedulesById.has(id)) report(name, 'UNSUPPORTED_ACTIVITY_ID', 'Use unique Activity IDs within a checked Workflow run.');
      schedulesById.set(id, work);

      if (scheduled.taskQueue?.name !== config.taskQueue) {
        report(name, 'ACTIVITY_TASK_QUEUE', 'The Activity must use the task queue configured for this check.');
      }
      const contract = Object.hasOwn(config.activities, name) ? config.activities[name] : undefined;
      if (!contract) {
        report(name, 'UNDECLARED_ACTIVITY', 'Declare a retry and recovery contract for this Activity.');
        continue;
      }
      const actual = scheduled.retryPolicy;
      const limit = actual?.maximumAttempts ?? 0;
      if (contract.uncertainOutcome === 'lookup' && limit !== 1) {
        report(name, 'UNSAFE_RETRY', 'The scheduled Activity can retry before its declared lookup runs.');
      }
      const mismatch = (field: string, expected: unknown, observed: unknown) => {
        if (expected !== undefined && expected !== observed) {
          report(name, 'RETRY_POLICY', `${field} expected ${expected}, scheduled ${observed}.`);
        }
      };
      mismatch('maximumAttempts', contract.retry.maximumAttempts, limit);
      mismatch('initialIntervalMs', contract.retry.initialIntervalMs, durationMs(actual?.initialInterval));
      mismatch('maximumIntervalMs', contract.retry.maximumIntervalMs, durationMs(actual?.maximumInterval));
      mismatch('backoffCoefficient', contract.retry.backoffCoefficient, actual?.backoffCoefficient);
      if (contract.retry.nonRetryableErrorTypes) {
        const normalized = (types: string[]) => JSON.stringify([...new Set(types)].sort());
        mismatch('nonRetryableErrorTypes', normalized(contract.retry.nonRetryableErrorTypes), normalized(actual?.nonRetryableErrorTypes ?? []));
      }
    }
    if (completed) {
      const work = schedules.get(completed.scheduledEventId?.toString() ?? '');
      if (work) work.completed = eventId;
    }
    if (failed) {
      const work = schedules.get(failed.scheduledEventId?.toString() ?? '');
      if (work) work.failed = eventId;
    }
    if (event.startChildWorkflowExecutionInitiatedEventAttributes || event.workflowExecutionContinuedAsNewEventAttributes
      || event.markerRecordedEventAttributes?.markerName === 'core_local_activity') {
      report('(workflow)', 'UNSUPPORTED_EXECUTION', 'Checks cover one Workflow run and regular Activities on its task queue.');
    }
  }

  const keysByActivity = new Map<string, { byOperation: Map<string, string>; byKey: Map<string, string> }>();
  for (const attempt of attempts) {
    if (!Object.hasOwn(config.activities, attempt.activity)) continue;
    const contract = config.activities[attempt.activity];
    const operation = keyAt(attempt.args, contract.operationKey);
    const key = keyAt(attempt.args, contract.idempotencyKey);
    if (contract.operationKey && !operation) report(attempt.activity, 'OPERATION_KEY', 'The declared business operation key must be a non-empty string.');
    if (contract.idempotencyKey && !key) report(attempt.activity, 'IDEMPOTENCY_KEY', 'The declared idempotency key must be a non-empty string.');
    if (!operation || !key) continue;
    let keys = keysByActivity.get(attempt.activity);
    if (!keys) {
      keys = { byOperation: new Map(), byKey: new Map() };
      keysByActivity.set(attempt.activity, keys);
    }
    if (keys.byOperation.has(operation) && keys.byOperation.get(operation) !== key) {
      report(attempt.activity, 'IDEMPOTENCY_KEY_CHANGED', 'Attempts for the same business operation used different idempotency keys.');
    }
    if (keys.byKey.has(key) && keys.byKey.get(key) !== operation) {
      report(attempt.activity, 'IDEMPOTENCY_KEY_REUSED', 'Distinct business operations used the same idempotency key.');
    }
    keys.byOperation.set(operation, key);
    keys.byKey.set(key, operation);
  }

  for (const work of schedules.values()) {
    if (!Object.hasOwn(config.activities, work.name)) continue;
    const contract = config.activities[work.name];
    const faulted = fault?.id === work.id;
    const failure = work.failed;
    const needsLookup = contract.uncertainOutcome === 'lookup' && (faulted || failure !== undefined);
    const operation = work.args && keyAt(work.args, contract.operationKey);
    const recovery = contract.recovery;
    const recoveryCall = recovery && failure !== undefined && operation
      ? [...schedules.values()].find((candidate) =>
        candidate.event > failure && candidate.completed !== undefined && candidate.name === recovery.activity
        && candidate.args && keyAt(candidate.args, recovery.operationKey) === operation)
      : undefined;

    if ((failure !== undefined || needsLookup) && recovery && !recoveryCall) {
      report(work.name, 'MISSING_RECOVERY_PATH', `Expected ${recovery.activity} to complete after the failure for the same business operation.`);
    }
    if (faulted && contract.uncertainOutcome === 'deduplicate' && !recoveryCall) {
      const laterAttempts = attempts.slice(attempts.indexOf(fault) + 1);
      const resolved = operation && laterAttempts.some((retry) =>
        retry.activity === work.name && keyAt(retry.args, contract.operationKey) === operation
        && schedulesById.get(retry.id)?.completed !== undefined);
      if (!resolved) report(work.name, 'TIMEOUT_NOT_RECOVERED', 'The response timed out after the effect. A repeat attempt or recovery must complete for the same business operation.');
    }
    if (needsLookup && operation) {
      for (const next of schedules.values()) {
        if (next.event > work.event && next.name === work.name && next.args && keyAt(next.args, contract.operationKey) === operation
          && (recoveryCall?.completed === undefined || next.event < recoveryCall.completed)) {
          report(work.name, 'UNSAFE_RETRY', 'The workflow repeated the operation before the matching lookup completed.');
          break;
        }
      }
    }
  }
  return violations.filter((item, index) => violations.findIndex((other) => other.activity === item.activity
    && other.rule === item.rule && other.message === item.message) === index);
}

function durationMs(value: { seconds?: { toString(): string } | number | string | null; nanos?: number | null } | null | undefined) {
  if (value == null) return undefined;
  return Number(value.seconds ?? 0) * 1000 + (value.nanos ?? 0) / 1_000_000;
}
