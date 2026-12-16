import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

const name = z.string().trim().min(1);
const pointer = z.string().regex(/^\/(?:[^~/]|~[01]|\/)*$/, 'Use a JSON Pointer into the Activity argument array, such as /0/orderId');
const duration = z.number().int().positive();

const activity = z.strictObject({
  retry: z.strictObject({
    maximumAttempts: z.number().int().min(0).max(2_147_483_647),
    initialIntervalMs: duration.optional(),
    maximumIntervalMs: duration.optional(),
    backoffCoefficient: z.number().min(1).optional(),
    nonRetryableErrorTypes: z.array(name).optional(),
  }),
  operationKey: pointer.nullable(),
  idempotencyKey: pointer.nullable(),
  uncertainOutcome: z.enum(['repeatable', 'deduplicate', 'lookup', 'unsupported']),
  recovery: z.strictObject({ activity: name, operationKey: pointer }).nullable(),
});

const activityCatalog = z.strictObject({
  version: z.literal(1),
  activities: z.record(name, activity.extend({
    description: name,
    arguments: z.array(name),
    returns: name,
  })).refine((activities) => Object.keys(activities).length > 0, 'Declare at least one Activity'),
});

const scenario = z.strictObject({
  name,
  workflow: name,
  args: z.array(z.json()),
  fault: z.strictObject({
    activity: name,
    kind: z.enum(['after-effect-timeout', 'permanent-failure']),
    type: name,
    call: z.number().int().positive().default(1),
  }),
  expect: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('completed') }),
    z.strictObject({ status: z.literal('failed'), failureType: name }),
  ]),
  timeoutMs: duration.max(300_000).default(20_000),
});

const config = z.strictObject({
  version: z.literal(1),
  workflows: name.optional(),
  fixtures: name,
  taskQueue: name.default('workflow-check'),
  activities: z.record(name, activity).optional(),
  activityCatalog: name.optional(),
  scenarios: z.array(scenario).min(1),
}).superRefine((value, context) => {
  if (Boolean(value.activities) === Boolean(value.activityCatalog)) {
    context.addIssue({ code: 'custom', path: ['activities'], message: 'Declare activities or reference an activityCatalog' });
  }
  const scenarioNames = new Set<string>();
  for (const [index, item] of value.scenarios.entries()) {
    if (scenarioNames.has(item.name)) {
      context.addIssue({ code: 'custom', path: ['scenarios', index, 'name'], message: 'Scenario name must be unique' });
    }
    scenarioNames.add(item.name);
  }
});

export type ActivityContracts = Record<string, z.output<typeof activity>>;
export type ActivityCatalog = z.output<typeof activityCatalog>;
export type Config = Omit<z.output<typeof config>, 'activities' | 'activityCatalog'> & {
  activities: ActivityContracts;
  catalog?: ActivityCatalog;
};
export type Scenario = Config['scenarios'][number];

export async function loadActivityCatalog(filename: string): Promise<ActivityCatalog> {
  return activityCatalog.parse(JSON.parse(await readFile(filename, 'utf8')));
}

export async function loadConfig(filename: string): Promise<Config> {
  const { activityCatalog: catalogPath, activities: inlineActivities, ...value } =
    config.parse(JSON.parse(await readFile(filename, 'utf8')));
  const directory = dirname(resolve(filename));
  const catalog = catalogPath ? await loadActivityCatalog(resolve(directory, catalogPath)) : undefined;
  const activities = catalog?.activities ?? inlineActivities!;
  for (const scenario of value.scenarios) {
    if (!Object.hasOwn(activities, scenario.fault.activity)) {
      throw new Error(`Scenario "${scenario.name}" needs a contract for Activity "${scenario.fault.activity}".`);
    }
  }
  return {
    ...value,
    activities,
    catalog,
    workflows: value.workflows && resolve(directory, value.workflows),
    fixtures: resolve(directory, value.fixtures),
  };
}

export function keyAt(args: unknown[], path: string | null): string | undefined {
  if (path === null) return undefined;
  let value: unknown = args;
  for (const part of path.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === 'string' && value.trim() ? value : undefined;
}
