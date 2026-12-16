# Temporal Workflow Checker

Catch unsafe retries and missing recovery paths in existing Temporal TypeScript workflows before merge. Check in Activity contracts and failure scenarios alongside your workflows. The CLI runs the actual workflow code with a Temporal Worker and fixture Activities on an ephemeral, in-memory Temporal dev server. [Temporal TypeScript testing guide](https://docs.temporal.io/develop/typescript/best-practices/testing-suite)

## Run the demo

Use Node.js 24 LTS and npm. The checker uses the `temporal` CLI on your PATH, or downloads a dev-server binary through the Temporal SDK on the first run. To specify an installed binary, set `TEMPORAL_CLI` to its path. [Install the Temporal CLI](https://docs.temporal.io/cli)

```sh
npm ci
npm run demo
```

The demo runs two workflows from [workflows.ts](examples/refunds/workflows.ts).

- **Refund response timeout.** The provider records a refund, then the checker injects a retryable timeout before the Activity can return its response. Temporal retries the Activity. The simulated provider must receive the same business operation and idempotency key and issue exactly one refund.
- **Payment failure.** After inventory is reserved, the checker injects a permanent payment decline. The workflow must release the same order’s reservation and surface the decline.

Run `npm test` for the regression suite, including changes that introduce duplicate refunds, release the wrong reservation, or retry a write before checking its result.

## Check your workflows

1. Build a package from this repository with `npm ci && npm pack`. Install the generated tarball as a dev dependency in your workflow repository with `npm install --save-dev /path/to/temporal-workflow-checker-0.1.0.tgz`.
2. Copy [workflow-check.json](examples/refunds/workflow-check.json) and point `workflows` to the TypeScript module that exports your workflows. Set `fixtures` to a JavaScript module that exports `createFixture(scenario)`. Paths are relative to the contract file.
3. Declare each Activity your scenarios exercise. Add a fault scenario with a workflow export, input arguments, fault, and expected workflow outcome. The checker turns each declaration into a runnable test.
4. Run the same command locally and in your pull-request CI job. See [the example GitHub Actions job](.github/workflows/check.yml) for installing Temporal in CI.

```sh
npx temporal-workflow-checker check workflow-check.json
npx temporal-workflow-checker check workflow-check.json --json
```

The CLI exits with `0` when all checks pass, `1` for a rule violation, or `2` for configuration or setup errors. Rule violations identify the scenario, Activity, and rule. JSON reports go to stdout and setup errors go to stderr.

### Activity contract

```json
{
  "retry": { "maximumAttempts": 3, "initialIntervalMs": 100 },
  "operationKey": "/0/refundId",
  "idempotencyKey": "/0/idempotencyKey",
  "uncertainOutcome": "deduplicate",
  "recovery": null
}
```

- **Retry policy.** The checker compares declared fields against the policy Temporal recorded in workflow history. `maximumAttempts` is required. Use `0` to declare unbounded attempts or `1` for a single attempt. Optional fields include `initialIntervalMs`, `maximumIntervalMs`, `backoffCoefficient`, and `nonRetryableErrorTypes`.
- **Keys.** Use JSON Pointers into the Activity’s argument array. Each declared pointer must resolve to a non-empty string. The operation key identifies the logical business action. The idempotency key is the value the provider uses to deduplicate requests. When both are present, the checker detects key changes across attempts and reuse across distinct operations of the same Activity in a scenario.
- **Uncertain outcome.** Use `repeatable` for an inherently safe repeat, `deduplicate` if the provider enforces the key, `lookup` if recovery queries the provider, or `unsupported` when the provider offers neither. `deduplicate` requires both keys. `lookup` requires a single automatic attempt and a recovery Activity. `unsupported` fails the contract. [Temporal guide to idempotency](https://temporal.io/blog/idempotent-workflows-temporal)
- **Recovery.** Use `null` or an object with `activity` and `operationKey`. The pointer here targets the recovery Activity’s arguments. When the original Activity fails, the checker expects the named recovery Activity to complete afterward for the same operation. A lookup must complete before the workflow repeats the write. Use fixture assertions to check the recovered business state.

### Scenarios and fixtures

Each scenario selects one Activity fault. Use `after-effect-timeout` to run the mock, then throw a retryable provider response timeout, or `permanent-failure` to fail before the mock runs. `type` supplies the injected application failure type. `call` defaults to the first invocation of the target Activity, including retry attempts. An unreached fault fails the scenario.

Set `expect.status` to `completed` or `failed`. For failure, set `expect.failureType` to a type expected in the workflow’s failure chain. The workflow execution timeout defaults to 20 seconds and can be set per scenario with `timeoutMs`.

Return an `activities` map and a `verify(outcome)` function from `createFixture`. Create fresh provider state in the factory and model the provider’s actual behavior. The checker invokes `verify` with either `{ status: 'completed', result }` or `{ status: 'failed', error }`. Throw a descriptive assertion error if the business state is wrong. See [the demo fixture](examples/refunds/fixtures.mjs).

The MVP uses Temporal TypeScript SDK 1.28.0. Use the same SDK version in the workflow project. The checker covers regular Activities on one task queue per suite, with the default Temporal data converter and unique Activity IDs within a workflow run. It observes the workflow’s Activity arguments and the simulated downstream behavior for the scenarios you declare. Validate provider guarantees separately, and keep production execution on your existing Temporal deployment.

## Draft a workflow from plain English

Install dependencies with `npm ci` and build with `npm run build`. Configure either model provider before running `draft`.

- **Vertex Gemini.** Set `TEMPORAL_DRAFT_PROVIDER=vertex` and `GOOGLE_CLOUD_PROJECT` with Google Application Default Credentials. Set `GOOGLE_CLOUD_LOCATION` if you need a location other than `global`. For Vertex express mode, set `VERTEX_API_KEY` in place of the project and credentials. The default model is `gemini-3.5-flash` and can be overridden with `VERTEX_MODEL`. [Google Cloud authentication and setup](https://docs.cloud.google.com/gemini/platform/models/start)
- **OpenAI.** Set `OPENAI_API_KEY`. The default is `gpt-5.4-mini` and can be overridden with `OPENAI_MODEL`. An OpenAI-compatible Responses endpoint can be configured with `OPENAI_BASE_URL`. [OpenAI API quickstart](https://developers.openai.com/api/docs/quickstart)

### Live refund demo

```sh
node dist/cli.js draft examples/refund-draft/requirements.md \
  examples/refund-draft/activity-catalog.json --out refund.graph.json
node dist/cli.js check examples/refund-draft/workflow-check.json --graph refund.graph.json
```

`draft` sends the requirements and catalog to the selected model. The demo's [Activity catalog](examples/refund-draft/activity-catalog.json) describes the Activity, its positional arguments, and its result alongside the retry, idempotency, and recovery contract. The [check file](examples/refund-draft/workflow-check.json) references the same catalog through `activityCatalog`. Existing check files can continue declaring contracts inline through `activities`.

The command saves a compiler-validated JSON graph for review. If it asks a clarification question, update the requirements with your answer and rerun. It reports unsupported requests with a reason. Either outcome leaves the output path untouched. Use `--json` for automation. The `draft` exit codes are `0` for a saved graph, `2` for an input, provider, or invalid graph error, `3` for clarification, and `4` for an unsupported request. Use a new output path to draft another version.

The checker runs the generated workflow on a local Temporal dev server. It simulates a provider that issues a refund but loses the response. A passing run must retry using the same key, and the mock provider must record one refund. Check the graph into Git and use `compile` or `check --graph` to review and test edits without model credentials. You can also check the [graph generated by the live demo](examples/refund-draft/live-refund.graph.json).

Run `npm run test:live` with your model provider configured. It sends the [refund prompt](examples/refund-draft/behavior-prompt.md), a [paraphrase](examples/refund-draft/behavior-paraphrase.md), and the [order prompt](examples/order-draft/requirements.md) to the model and executes each fresh graph on Temporal. The refund scenarios require exactly two attempts for the same request ID and nonempty key, one issued refund, and its original receipt. The order scenario requires the matching inventory release after a payment decline. The suite also checks the [clarification](examples/refund-draft/needs-clarification.md) and [unsupported Signal](examples/refund-draft/unsupported.md) responses.

Run `npm test` for the credential-free regression suite. It includes a graph that compiles, then fails the runtime check because a changed retry key causes the simulated provider to issue two refunds.

## Check a workflow graph

```sh
npm run demo:graph
```

The demo checks the [hand-written baseline](examples/refunds/baseline.graph.json) first, then checks the [LLM draft](examples/refunds/draft.graph.json) from the [plain-English requirements](examples/refunds/requirements.md). Both use the same Activity contracts, mock provider, and fault scenarios as the TypeScript demo. The requirements file can be given to a model alongside the contract file and the graph format below.

```sh
npx temporal-workflow-checker compile graph.json workflow-check.json > generated-workflows.ts
npx temporal-workflow-checker check workflow-check.json --graph graph.json --json
```

`compile` writes readable TypeScript. `check --graph` compiles to a temporary module and runs it with the existing Temporal checker. The graph must export a workflow for each scenario in the check file. Activity retry options come from the same checked-in contracts in both commands.

### Graph format

- A graph has `version: 1` and a `workflows` object keyed by workflow export name. Each workflow has a `start` state name and a `states` object keyed by state name.
- An `activity` state names an Activity with a contract, supplies `startToCloseTimeoutMs` and a positional `args` array, and names `onSuccess` and `onFailure` states. Temporal applies the Activity's retry policy before a failure takes the `onFailure` edge. Use that edge to model compensation.
- An argument can reference a workflow input by zero-based index with `{ "input": 0 }`. Add `"prefix": "refund:"` to derive a key from a string input. Use `{ "literal": ... }` for a JSON value and `{ "object": { ... } }` to bind the fields of an object argument.
- A `return` state uses `"value": "result"` for the latest successful Activity result or `"value": "void"` to finish without a value. A `throw` state propagates the most recent Activity failure, including after successful compensation. All transitions must reach a terminal state. The compiler rejects cycles and unreachable states.

## Roadmap

Pilot the CLI on one workflow from each of three Temporal teams. Track failures existing tests missed, continued use in CI, and interest in a paid pilot. Shared policies, exception approvals, and check history are candidates for a managed service once teams rely on the CLI.
