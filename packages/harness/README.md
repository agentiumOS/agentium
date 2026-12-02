# @agentium/harness

Run an `@agentium/core` agent under rules your application sets. The harness caps model calls, tool calls and tokens; lets the model call only the tools you grant; routes risky calls through your policy or a person; keeps each conversation's history between runs; streams live events and accepts cancellation and answers while a run is in progress; and can check the final answer before accepting it. Core `Agent` still runs the model/tool loop. The harness decides what it may use, how much it may spend and when it is finished.

## Install

```sh
npm install @agentium/core @agentium/harness zod
```

Install matching versions of both packages plus your model provider's SDK. Node `^22.18.0 || ^24.11.0`. ESM and CommonJS expose the same API, and no browser, queue or provider SDK is required.

## Quickstart

Give `createHarness` an Agent configuration and, optionally, limits. It returns something you can `run`.

```ts
import { defineTool } from "@agentium/core";
import { createHarness } from "@agentium/harness";
import { z } from "zod";

const lookup = defineTool({
  name: "lookup", description: "Read a record",
  parameters: z.object({ id: z.string() }),
  execute: async ({ id }) => records.read(id),
});
const harness = createHarness({
  agent: { name: "assistant", model, tools: [lookup] }, // model is your ModelProvider
  budgets: { maxModelCalls: 8, maxToolCalls: 6, maxTokens: 8000 },
});
const result = await harness.run("Read record 42");
console.log(result.status, result.text);
```

Check `result.status` before using `result.text`: a run that runs out of model calls or tokens ends `stopped` with `result.reason`, not `completed`. A runnable version lives in [examples/harness-quickstart.ts](https://github.com/agentiumOS/agentium/blob/main/examples/harness-quickstart.ts).

Add only what you need:

| Goal | Add | Guide |
|---|---|---|
| Continue a conversation | `harness.run(input, { sessionId: "chat-42" })` | [Conversations](docs/guides/conversations-and-sessions.md) |
| Watch events or cancel | `const handle = harness.start(input)`, then `handle.events()`, `handle.cancel()` | [Streaming](docs/guides/streaming-and-cancellation.md) |
| Stream text | `stream: true` | [Streaming](docs/guides/streaming-and-cancellation.md) |
| Let the model ask the user | `tools: [requestInputTool()]`, then `handle.reply()` | [Asking the user](docs/guides/asking-the-user.md) |
| Restrict which tools the model may call | `grants: { toolIds: ["lookup"] }` | [Permissions](docs/guides/permissions-and-approval.md) |
| Require approval or apply a policy | `executionPolicy`, `approvalManager` | [Permissions](docs/guides/permissions-and-approval.md) |
| Add source context or reusable tool bundles | `abilities: [ability({ id, tools, context })]` | [Context and abilities](docs/guides/context-and-abilities.md) |
| Check the answer before accepting it | `completionPolicy` with `budgets.maxRevisions` | [Completion checks](docs/guides/completion-checks.md) |
| Serve several tenants or persist sessions | `sessionStore`, with `identity: { tenantId, userId }` on each run | [Multi-tenant](docs/guides/multi-tenant-and-persistence.md) |

Defaults: tools on the agent, in `tools` and in abilities are granted; the `main` model role is granted; ability requirements are treated as provided; and each run uses a local identity and a fresh in-memory session, forgotten when the run ends, unless you pass `identity` or `sessionId`. Call `harness.deleteSession(sessionId)` when a named conversation is over. A custom `sessionStore` requires a verified `identity` on every run. `createHarness` accepts every `HarnessRuntime` option and exposes the runtime as `harness.runtime`.

## Five concepts

**Harness.** `createHarness` wraps one agent, or a workflow, team or custom driver, with your rules and returns `{ run, start, runtime }`. Create it once and reuse it across runs and conversations. With an `AgentConfig`, each run builds and closes its own Agent; with an existing `Agent`, the harness borrows it and you close it. `harness.runtime` is the underlying `HarnessRuntime`, which you can also construct yourself for full control.

**Ability.** An ability is a named bundle of tools, source context, prompt fragments and middleware. `ability({ id, tools, context })` makes a fixed bundle; `defineAbility` makes a reusable one that takes options; `textContext`, `fileContext`, `suppliedTools` and `mcpResources` are ready-made. Context reaches the model as labelled source data, never as instructions.

**Budgets.** `budgets` caps one run's model calls, tool calls, tokens and answer revisions, counted across delegates, revisions and helper model calls. Past the tool limit, further tool calls are denied; past the model-call or token limit, the run ends `stopped` with reason `budget_exhausted`. Read live usage from `handle.budget` and the final figures from `result.budget`.

**Permissions.** Three layers decide whether a tool runs. Grants list the tools and model roles a run may use at all. An execution policy inspects each validated call and returns `allow`, `ask` or `deny`. An approval manager answers `ask`, usually by asking a person. Identity comes from your authentication, never from model output.

**Run handle.** `harness.run()` waits for the result. `harness.start()` returns a `RunHandle` at once: iterate `events()` for progress, `cancel()` it, answer a question with `reply()`, steer it with `send()`, and await `result()`. Every run settles with exactly one terminal result: `completed`, `failed`, `cancelled` or `stopped`.

## Most used exports

| Export | Use it to |
|---|---|
| `createHarness` | Build a harness from an agent or driver plus options |
| `ability` | Bundle fixed tools, context, prompts and middleware under an ID |
| `defineAbility` | Define a reusable ability that takes options |
| `textContext`, `fileContext` | Add fixed text or selected files as source context |
| `suppliedTools` | Add host tools, with optional requirements, as an ability |
| `mcpResources` | Read approved MCP resources as context |
| `requestInputTool` | Let the model ask the user a question during a run |
| `verifiedCompletionPolicy` | Accept an answer only when your verifier confirms it |
| `reflectionPolicy` | Have a critic model review the answer, within the run's budgets |
| `summaryContextPolicy` | Summarize older turns when a request grows too large |
| `InMemoryHarnessSessionStore` | Default process-local session store; implement `HarnessSessionStore` to persist |
| `HarnessRuntime` | The full runtime behind `createHarness` |
| `agentDriver`, `workflowDriver`, `teamDriver` | Run an Agent, Workflow or Team under a `HarnessRuntime` |
| `parseRunInput`, `validateRunInput` | Validate user input before calling `start` or `reply` |
| `HarnessResult`, `RunHandle`, `HarnessEvent` | Types for results, live handles and events |

## Guides

Each guide starts from `createHarness` with one complete example.

- [Conversations and sessions](docs/guides/conversations-and-sessions.md): continue a conversation, read its history, borrow an Agent.
- [Streaming and cancellation](docs/guides/streaming-and-cancellation.md): events, text deltas, cancel, deadlines, reconnecting.
- [Asking the user](docs/guides/asking-the-user.md): live questions, replies, steering and timeouts.
- [Permissions and approval](docs/guides/permissions-and-approval.md): grants, execution policy, approval manager, requirements.
- [Context and abilities](docs/guides/context-and-abilities.md): `ability`, `defineAbility`, ready-made context, MCP resources, middleware.
- [Completion checks](docs/guides/completion-checks.md): completion policies, verification, reflection, revisions.
- [Multi-tenant and persistence](docs/guides/multi-tenant-and-persistence.md): identity, session stores, history archives, resources.

## Reference

- [Custom drivers and run handles](docs/reference/custom-drivers.md): `HarnessRuntime`, drivers, execution services, workflows, teams, controllers and telemetry.
- [Definitions and portable manifests](docs/reference/definitions-and-manifests.md): `defineHarness`, `extendHarness`, `describeHarness`, manifests and the runtime registry.
- [Budgets and resources](docs/reference/budgets-and-resources.md): token reservations, budget snapshots, finishing capacity and scoped resources.
- [History and archives](docs/reference/history-and-archives.md): resident history, host archives, context projection and summaries.
- [Input validation](docs/reference/input-validation.md): `parseRunInput`, `validateRunInput` and their limits.
- [Durable watches](docs/reference/watches.md): `DurableWatch`, `defineWatch` and `gmailWatchSource`.
- [Guarantees and limits](docs/reference/guarantees-and-limits.md): what the runtime does not promise.
- [Conversational runs](CONVERSATIONAL-RUNS.md): questions, steering, public messages and compaction in one live run.
- The [dependability guide](DEPENDABILITY.md) shows three complete paths: an ordinary Agent, the same configuration under harness grants and budgets, and optional evidence continuity with verified completion and evaluation. It also defines resource ownership, source trust, incomplete outcomes, storage migration and recovery limits.
- The [execution graph guide](EXECUTION-GRAPHS.md) covers fenced graph recovery, shared root admission, approved tool-DAG planning and pending-only streamed revisions.

## Upgrading

[MIGRATION.md](MIGRATION.md) shows the shorter `createHarness` path next to the code it replaces, and how to rewrite the removed `Agent.deep()` preset explicitly. Nothing in the simpler path removes an existing API.

## Develop

From the repository root:

```sh
npm run build:core
npm run build:harness
npx vitest run packages/harness/src
AGENTIUM_TEST_PACKAGES=1 npx vitest run packages/harness/src/__tests__/package-consumption.test.ts
```

The opt-in package test installs built local tarballs into an isolated offline consumer and verifies ESM/CJS and public TypeScript usage without optional provider, browser or queue SDKs. Build first so stale output cannot stand in for source verification. `src/__tests__/docs.test.ts` checks these pages' links and type-checks their TypeScript examples.
