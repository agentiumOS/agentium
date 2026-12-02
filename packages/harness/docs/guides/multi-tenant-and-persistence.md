# Multi-tenant and persistence

By default a harness keeps sessions, events and artifacts in process memory under one local identity. To serve several users, pass a verified identity on every run. To keep conversations across restarts or processes, supply a session store.

```ts
import { createHarness } from "@agentium/harness";

const harness = createHarness({
  agent: agentConfig,
  sessionStore, // your HarnessSessionStore, e.g. backed by your database
  residentHistory: { maxMessages: 40, maxBytes: 65_536, archive }, // optional
  budgets: { maxModelCalls: 8, maxToolCalls: 12, maxTokens: 16_000 },
});

export async function handleChat(req: { chatId: string; message: string }) {
  const identity = await host.authenticate(req); // { tenantId, userId } from your auth layer
  const result = await harness.run(req.message, { identity, sessionId: req.chatId });
  return result.status === "completed" ? result.text : `Run ${result.status}: ${result.reason?.message}`;
}
```

With a custom `sessionStore`, `createHarness` requires `identity` on every run and throws `A verified identity is required with a custom session store` otherwise.

## Identity

`identity: { tenantId, userId }` scopes sessions, archives, artifacts, resources, approval requests and recall. It must come from trusted application authentication, never from model input. A run's identity does not namespace your own storage clients automatically: give each run tenant- and actor-scoped stores and clients, and keep their shutdown with the host.

## Session stores

`HarnessSessionStore` has one method, `acquire(identity, sessionId)`, returning a lease with `read()`, `commit(snapshot)` and `release()`, plus a `guarantees` declaration (`durable`, `compareAndSwap`, `singleWriter: "process" | "distributed"`).

- `commit()` and `release()` may be asynchronous and must acknowledge completion. A commit rejection can mean the write applied but its acknowledgement was lost; the runtime does not retry that uncertain write or redispatch effects. It returns `session_commit_failed` with retained partial evidence, and the host reconciles its store.
- The default `InMemoryHarnessSessionStore` declares process-local single-writer safety, no compare-and-swap and no durability. A second writer to the same tenant/user/session fails with `HarnessSessionConflict`; different tenants stay isolated. A local lease is not a distributed writer lock.
- `InMemoryHarnessSessionStore.importLegacy(identity, sessionId, history)` imports a display-only transcript, marked `replayable: false`.

The application owns session and artifact retention and explicit session cleanup.

## Bounded resident history

`residentHistory: { maxMessages, maxBytes?, archive, canEvict? }` moves old closed turns from memory into a host-owned `HistoryArchive` (`write` must acknowledge storage; `read` returns the original records). No storage backend is bundled. Archived references are kept in the session snapshot and can be read back with `harness.runtime.retrieveHistory(identity, sessionId, referenceId)`. Without this option, full history stays resident. Details and limits: [History and archives](../reference/history-and-archives.md).

## Resources

`harness.runtime.resources` is the `HarnessResourcePool` for clients a driver or ability acquires with `services.resource(id, scope, initialize)`:

- `"run"` resources close once, in reverse acquisition order, when the run settles.
- `"session"` resources are reused across runs until `await harness.runtime.resources.closeSession(identity, sessionId)` after all leases release. It returns the IDs whose disposal failed.
- `"host"` resources must declare `ownership: "host"` and are never disposed by the runtime.

Cleanup diagnostics appear in `result.cleanupDiagnostics` and do not replace the primary result. See [Budgets and resources](../reference/budgets-and-resources.md#scoped-resources).

## What is not durable

In-memory events, artifacts, sessions and pending questions are explicitly non-durable, and session snapshots do not restore a live run. Durable recovery needs the host-integrated paths in the [dependability guide](../../DEPENDABILITY.md) and the [execution graph guide](../../EXECUTION-GRAPHS.md). See [Guarantees and limits](../reference/guarantees-and-limits.md).
