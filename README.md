# OpenTemporal

**An agent for authoring and testing Temporal workflows.** Give it plain-English requirements, an Activity catalog, and failure scenarios. With `author`, the agent drafts a graph, compiles it to TypeScript, runs it on Temporal, and revises it from the failures. You own the contracts and assertions. You review the passing graph.

## Try the refund demo

Use Node.js 24 LTS. The demo uses a local Temporal dev server and mocked Activities. It uses the `temporal` binary on your PATH, the binary at `TEMPORAL_CLI`, or a first-run download through the SDK. [Install Temporal](https://docs.temporal.io/cli)

```sh
npm ci
npm run demo
```

The provider issues a refund, then its response times out. The retry must reuse the same refund ID and idempotency key, issue exactly one refund in total, and return the original receipt. A second scenario checks that a payment decline releases the matching inventory reservation. [Demo workflows and fixtures](examples/refunds/)

## Author and check in one command

Configure a model for live authoring.

- **OpenAI.** Set `OPENAI_API_KEY`. The default is `gpt-5.4-mini`. Override it with `OPENAI_MODEL` or set `OPENAI_BASE_URL` for a compatible Responses endpoint. [OpenAI setup](https://developers.openai.com/api/docs/quickstart)
- **Vertex Gemini.** Set `TEMPORAL_DRAFT_PROVIDER=vertex` and `GOOGLE_CLOUD_PROJECT` with Google Application Default Credentials, or use `VERTEX_API_KEY` for express mode. The defaults are `gemini-3.5-flash` and `global`. Override them with `VERTEX_MODEL` and `GOOGLE_CLOUD_LOCATION`. [Google Cloud setup](https://docs.cloud.google.com/gemini/platform/models/start)

```sh
npm run build
node dist/cli.js author examples/refund-draft/behavior-prompt.md \
  examples/refund-draft/workflow-check.json --out refund.graph.json
```

The check file points to the [Activity catalog](examples/refund-draft/activity-catalog.json). On failure, the agent sends the candidate and check diagnostics, including fixture assertion messages, to the model for revision. It saves a new JSON graph only when every scenario passes. It stops for a business decision, an unsupported request, or the attempt limit. The default is three attempts. Set `--max-attempts` to a value from one to ten.

Review and check in the graph. You can edit, compile, and test it without model credentials. Temporal runs the reviewed TypeScript workflow. [Example generated graph](examples/refund-draft/live-refund.graph.json)

| Command | What it does |
| --- | --- |
| `author requirements.md workflow-check.json --out graph.json` | Draft, check, and revise a graph. |
| `draft requirements.md activity-catalog.json --out graph.json` | Make one draft for review. |
| `compile graph.json workflow-check.json` | Write Temporal TypeScript to stdout. |
| `check workflow-check.json --graph graph.json` | Compile and test a saved graph. Omit `--graph` to test existing TypeScript. |

Use `--json` with `author`, `draft`, or `check`. Exit codes are `0` for success, `1` for failed checks or an exhausted attempt limit, `2` for errors, `3` for clarification, and `4` for unsupported requests.

## Run your own checks in CI

Build the package with `npm ci && npm pack`, then install the tarball with `npm install --save-dev /path/to/opentemporal-0.1.0.tgz`.

1. Copy the [example check file](examples/refunds/workflow-check.json) into your project. Set `workflows` to your TypeScript entry point, or use `--graph`.
2. Declare the Activity contracts inline in `activities` or reference an `activityCatalog`. Set the fixture module path and add scenarios with workflow inputs, an injected fault, and an expected outcome. Paths are relative to the check file.
3. Add `npx opentemporal check workflow-check.json --json` to CI. [Example GitHub Actions job](.github/workflows/check.yml)

### Contracts, fixtures, and graphs

- **Contracts.** Set `retry.maximumAttempts` (`0` means unlimited) and optionally declare retry intervals, backoff, and non-retryable error types. Key pointers such as `/0/refundId` resolve into the Activity arguments. Declare uncertain outcomes as `repeatable`, `deduplicate`, `lookup`, or `unsupported`. Deduplication requires operation and idempotency keys. Lookup requires one automatic attempt and a recovery Activity. A declared recovery must complete for the same operation after the failure. [Activity catalog example](examples/order-draft/activity-catalog.json)
- **Fixtures.** Export `createFixture(scenario)` with an `activities` map and `verify(outcome)`. Create fresh provider state for each scenario. Use `after-effect-timeout` to inject a retryable failure after the mock runs, or `permanent-failure` to fail before it runs. Scenarios can expect completion or a specific failure type. [Fixture example](examples/refunds/fixtures.mjs)
- **Graphs.** Version 1 graphs name a start state and link sequential Activity calls through success and failure edges to return or throw states. Arguments can bind workflow inputs, prefix string inputs, assemble objects, or use JSON literals. Loops are rejected. [Graph example](examples/refunds/baseline.graph.json)

The agent targets Temporal TypeScript SDK 1.28.0, regular Activities on one task queue per suite, and the default data converter. Results cover the scenarios you run and the provider behavior you model.

## Tests

- `npm test` runs without model credentials. The repair regression proves that a valid graph can issue two refunds and that a revised graph passes the same scenario.
- `npm run test:live` uses your configured model to draft and execute the refund and order workflows. It also tests clarification and unsupported requests.
- `npm run demo:graph` tests a hand-written graph and a saved model draft.
