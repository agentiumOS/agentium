# Streaming and cancellation

`harness.run()` waits for the final result. `harness.start()` returns a `RunHandle` immediately, so you can show progress, stream text and cancel.

```ts
import { createHarness } from "@agentium/harness";

const harness = createHarness({
  agent: { name: "assistant", model, tools: [lookup] },
  stream: true, // emit text.delta events as the model writes
  budgets: { maxModelCalls: 8, maxToolCalls: 6, maxTokens: 8000 },
});

const handle = harness.start("Read record 42", {
  sessionId: "chat-42",
  signal: AbortSignal.timeout(60_000), // optional: cancel after one minute
});
void userClosedTab.then(() => handle.cancel("User left"));

for await (const event of handle.events()) {
  const payload = event.payload;
  if (payload.type === "text.delta") process.stdout.write(payload.text);
  if (payload.type === "tool.complete") console.log(`\n[${payload.toolName}: ${payload.outcome}]`);
}
const result = await handle.result();
console.log(result.status, handle.budget.tokens.used);
```

## Events

Every event has a `sequence` cursor, `runId`, `sessionId`, `timestamp` and a typed `payload`. The most useful payload types:

| `payload.type` | Meaning |
|---|---|
| `run.started` | The driver started. |
| `text.delta` | Answer text. With `stream: true` it arrives incrementally; otherwise all at once when the Agent finishes. |
| `message.started`, `message.delta`, `message.completed`, `message.failed` | Public message items with phases; see [Conversational runs](../../CONVERSATIONAL-RUNS.md#public-communication). |
| `model.complete` | One model call finished, with provider, model and usage. |
| `tool.complete` | A tool call settled: `outcome` is `succeeded`, `failed`, `denied` or `cancelled`. |
| `input.requested`, `input.resolved`, `run.resumed` | A live question; see [Asking the user](asking-the-user.md). |
| `input.received`, `input.applied` | Steering or follow-up input was queued, then inserted. |
| `compaction.started`, `compaction.completed`, `compaction.failed` | A summary context policy ran. |
| `completion` | A completion policy accepted, revised or stopped the answer. |
| `control` | A cancel, steer or follow-up was recorded. |
| `run.terminal` | The final result. Always the last event. |

## Options that matter

**`stream`** (harness option). Streams the Agent's text as `text.delta` events. Without it the Agent runs non-streaming and emits the full text when it finishes, split into `text.delta` events of at most 8 KB.

**`cancel(reason?)`** records intent and propagates the abort signal. Settlement and resource release wait until owned work quiesces, so `result()` resolves after started calls finish or honour cancellation. A provider or custom driver that ignores cancellation can delay settlement. Started external effects are never rolled back.

**`signal` and `deadline`** (per run). An aborted `signal` cancels the run. `deadline` is an absolute timestamp in milliseconds, including time spent waiting for the user; expiry settles with reason `deadline_exceeded`. The runtime-level `activeTimeoutMs` excludes waiting; see the [timeout table](asking-the-user.md#timeouts).

**Terminal status.** A `RunHandle` reports exactly one terminal result: `completed`, `failed`, `cancelled` or `stopped`. The `run.terminal` event carries that same result and the final cursor. `stopped` covers budget exhaustion, provider length/content-filter stops and policy stops; inspect `result.reason`, `result.partial` and `result.providerFinishReason`. A legacy driver that returns `awaiting_input` still produces that terminal status; see [Asking the user](asking-the-user.md).

**Reconnecting.** Closing an event iterator closes only that viewer; the run continues. Concurrent iterator reads are ordered. The default event history retains 256 events (`eventCapacity` changes it). Reconnect with `handle.events({ after: lastSequence })`; a cursor older than the retained window throws `HarnessEventGapError`, whose `earliestCursor` tells you where history resumes. After a gap, `handle.pendingInput` still returns any open question.

**Large outputs.** Large terminal outputs and public messages become scoped artifact references. Retrieve them with `harness.runtime.getArtifact(identity, sessionId, artifactId)`. Artifacts, like events, are in memory and non-durable. They are kept until `deleteSession` for that session, including for a session `createHarness` generated.

**Live budget.** `handle.budget` is a snapshot of tokens, model calls and tool calls (limit, used, reserved, remaining). See [Budgets and resources](../reference/budgets-and-resources.md).

## Deprecated

`HarnessRuntime.stream(input, options)` still works and yields the same events. Use `start(input, options).events()`, which also gives you `cancel`, `reply`, `send` and `result`. See [MIGRATION.md](../../MIGRATION.md#streaming-events).
