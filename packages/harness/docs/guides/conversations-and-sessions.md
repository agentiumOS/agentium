# Conversations and sessions

A session is one conversation. Runs that share an identity and a `sessionId` continue the same history. Omit `sessionId` and each run starts a fresh session that is forgotten when the run ends.

```ts
import { createHarness } from "@agentium/harness";

const harness = createHarness({
  agent: { name: "assistant", model, instructions: "Answer briefly." },
  budgets: { maxModelCalls: 4, maxTokens: 8000 },
});
const user = { tenantId: "acme", userId: "user-7" }; // from your authentication

await harness.run("My order number is 1042.", { identity: user, sessionId: "chat-42" });
const reply = await harness.run("What was my order number?", { identity: user, sessionId: "chat-42" });
console.log(reply.text); // The second run sees the first exchange.

// Read the canonical history between runs.
const lease = await harness.runtime.sessions.acquire(user, "chat-42");
try {
  console.log(lease.read().history.map((message) => message.role));
} finally {
  await lease.release();
}
```

## Options that matter

**`sessionId`** (per run). Reuse it to continue a conversation. Without it, `createHarness` generates a new ID for every run, so nothing carries over, and forgets that session when the run ends: its history is deleted and its session resources are closed. Its artifacts stay readable with `result.sessionId` until you call `harness.deleteSession(result.sessionId)`.

**`identity`** (per run). Sessions are scoped by tenant, user and session ID: the same `sessionId` under another identity is a different conversation. Without `identity`, `createHarness` uses a fixed local identity, which suits a single-user process. Pass a verified identity as soon as more than one person uses the harness; see [Multi-tenant and persistence](multi-tenant-and-persistence.md).

**One run at a time per session.** The default store admits one writer per tenant/user/session. A second run on a session that is still busy settles `failed` with `reason.code === "session_conflict"`; it does not interleave with the first. Wait for the first run's result, or send it more input with `handle.send()` (see [Asking the user](asking-the-user.md)).

**`agent`: configuration or instance.** Passing an `AgentConfig` makes each run create its own Agent, reuse it across follow-ups and completion revisions within that run, and close it once owned work settles. A different run gets a different Agent. Cleanup failures are diagnostic and do not replace a primary failure. Passing an existing `Agent` borrows it: the harness never closes it, and you close it when you are done.

```ts
import { Agent } from "@agentium/core";
import { createHarness } from "@agentium/harness";

const shared = new Agent({ name: "assistant", model });
const harness = createHarness({ agent: shared });
await harness.run("hello", { sessionId: "chat-43" });
await shared.close(); // The borrowed Agent stays yours.
```

A definition with Agent defaults or limits is rejected for a borrowed Agent: choose one configuration owner. Abilities, grants, budgets and policies still apply to a borrowed Agent.

## Ending a conversation

The default store keeps a named session in memory until the process exits. When a conversation is over, delete it:

```ts
import { createHarness } from "@agentium/harness";

const harness = createHarness({ agent: { name: "assistant", model } });
const user = { tenantId: "acme", userId: "user-7" };
await harness.run("Hello", { identity: user, sessionId: "chat-44" });
const failed = await harness.deleteSession("chat-44", { identity: user });
if (failed.length) console.warn("Resources that failed to close:", failed);
```

`deleteSession` deletes the history, closes the session's resources and drops its artifacts. It rejects with `HarnessSessionConflict` while a run is using the session. A custom session store supports it by implementing the optional `delete(identity, sessionId)` method; without it, only resources and artifacts are released. `HarnessRuntime` has the same method as `runtime.deleteSession(identity, sessionId)`.

## Where history lives

Canonical conversations belong to the harness session store (`harness.runtime.sessions`). The Agent receives that history through the neutral execution-services port and runs with ephemeral session semantics, so there is no duplicate session record and no automatic memory extraction. Explicit memory tools and standing notes are separate capabilities with their own storage.

That separation has one visible consequence: Agent's `search_past_sessions` tool searches sessions in the Agent's configured backing storage, not the harness session store. Outside a harness, `agent.run` and `agent.stream` accept `ephemeral: true` to use externally owned history without automatic session/memory persistence.

A session snapshot stores the conversation (`history`), each delegated Agent's complete transcript (`conversations`), application `state`, a `revision` and a `replayable` flag. Failed or aborted partial transcripts are kept with `replayable: false`. Snapshots persist conversation and state; they do not restore a live run.

## Long conversations

Two opt-in tools keep long sessions bounded:

- `contextPolicy: summaryContextPolicy({ ... })` summarizes older turns in each model request while leaving canonical history unchanged. See [History and archives](../reference/history-and-archives.md#budgeted-summaries).
- `residentHistory: { maxMessages, archive }` moves old closed turns out of memory into a host archive. See [Multi-tenant and persistence](multi-tenant-and-persistence.md#bounded-resident-history).

## See also

- [Streaming and cancellation](streaming-and-cancellation.md) for live progress within a run.
- [Custom drivers and run handles](../reference/custom-drivers.md#agent-ownership-and-configuration) for definition defaults and Agent configuration ownership.
