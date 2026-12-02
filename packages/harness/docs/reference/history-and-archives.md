# History and archives

Canonical history lives in the session store and is never rewritten by request shaping. Three opt-in mechanisms keep long conversations bounded: a context policy reshapes each model request, a summary policy compacts older turns in that request, and resident history moves old closed turns into a host archive.

## Context policies

`contextPolicy: { id, grouping?, project(input, ctx) }` receives the history and fetched context entries (plus recall and task summary when those are enabled) and returns `{ messages, provenance }`. A context policy returns an immutable request projection and provenance; canonical history stays intact. Opaque provider continuation cannot migrate between model roles. `continuityContextPolicy` is the projection used with recall and task summaries; see the [dependability guide](../../DEPENDABILITY.md#3-evidence-continuity-verified-completion-and-optional-evaluation).

## Budgeted summaries

Use `reflectionPolicy` and `summaryContextPolicy` for model-backed completion and context processing under controlled execution. Their auxiliary models are explicit host bindings:

```ts
import { agentDriver, HarnessRuntime, reflectionPolicy, summaryContextPolicy } from "@agentium/harness";

const runtime = new HarnessRuntime({
  driver: agentDriver(agent),
  grants: { toolIds: [], modelRoles: ["main", "critic", "summary"] },
  models: {
    critic: { provider: criticModel, options: ["maxTokens"] },
    summary: { provider: summaryModel, options: ["maxTokens"] },
  },
  budgets: { maxModelCalls: 12, maxTokens: 16000, maxRevisions: 1 },
  completionPolicy: reflectionPolicy({
    modelRole: "critic", criteria: "Support factual claims with supplied evidence.",
    maxTokens: 512,
  }),
  contextPolicy: summaryContextPolicy({
    modelRole: "summary", maxContextTokens: 6000, keepRecentTurns: 2,
    summaryMaxTokens: 1000,
  }),
});
```

The critic must return a strict JSON completion decision. Malformed decisions, truncated responses and unexpected tool requests fail closed. Revisions share the runtime's aggregate budgets and cannot introduce effects unless the host enables `allowRevisionEffects`. The policies themselves never execute tools.

Summaries replace only older complete turns in the model request. Host instructions and the selected recent whole turns remain intact, including opaque provider continuation and tool/result groups. Summaries are labelled untrusted historical data; canonical history remains unchanged. The helper rejects an indivisible recent turn, oversized source or oversized summary instead of silently truncating it. `maxInputBytes` defaults to 65536. Token sizing is an estimate; provider context accounting can differ. Already bounded requests make no summary call. A new oversized projection may incur another bounded summary call.

`grouping: "tool_roundtrip"` also compacts completed tool rounds within one long user turn, and `compaction.*` events report each summary; see [Conversational runs](../../CONVERSATIONAL-RUNS.md#compact-completed-tool-rounds).

## Resident history and host archives

Request context projection still leaves canonical records intact. Opt into `residentHistory: { maxMessages, maxBytes?, archive, canEvict? }` to move old closed turns from resident memory into a host-owned archive. `archive.write(scope, reference, messages)` must acknowledge storage before resolving; `archive.read(scope, reference)` returns the original records. No storage backend is bundled. References include a conversation ID, count, and SHA-256 digest and are persisted as `HarnessSessionSnapshot.archivedHistory`.

Limits apply per conversation at model/session boundaries. Whole user turns are atomic, including every parallel tool call/result and opaque replay item. Host instructions and the latest turn stay resident; an oversized indivisible turn fails with `HistoryRetentionError`. An archive failure leaves local records intact. The failure snapshot retains evidence even when it cannot fit the requested limit. Closed OpenAI Responses/Anthropic replay groups are supported. Unknown opaque payloads require an explicit `canEvict` host attestation or provider `capabilities.historyEviction: "closed_turns"`; an explicit `"unsupported"` rejects eviction. Never declare support for providers that require evicted continuation.

`services.history` is the resident replay window; `services.archivedHistory` lists archive references. Retrieve a reference using `services.retrieveHistory(id)` in an active run or `runtime.retrieveHistory(identity, sessionId, id)` between runs. Retrieval verifies count/digest and tool structure; it does not automatically insert retrieved records into trusted model context. The host can present retrieved records as source data through its context policy. Built-in Agent loops release evicted initial/transcript copies. Custom drivers own their extra copies, and parallel active child conversations have independent resident limits. Completed child transcripts are archived in full at successful session commit. Archive reference metadata, host storage retention, and aggregate limits across many sessions remain host responsibilities. Without this opt-in, existing full-history behavior remains.

```ts
import { createHarness, type HistoryArchive } from "@agentium/harness";

const archived = new Map<string, readonly import("@agentium/core").ChatMessage[]>(); // not durable: example only
const memoryArchive: HistoryArchive = {
  write: async (scope, reference, messages) => {
    archived.set(`${scope.identity.tenantId}/${scope.sessionId}/${reference.id}`, structuredClone(messages));
  },
  read: async (scope, reference) => archived.get(`${scope.identity.tenantId}/${scope.sessionId}/${reference.id}`) ?? [],
};
const harness = createHarness({ agent: agentConfig, residentHistory: { maxMessages: 40, archive: memoryArchive } });
```

## Session snapshots

`HarnessSessionSnapshot` holds `history`, delegated `conversations`, application `state`, `revision`, `replayable`, and, when enabled, `archivedHistory`, `taskSummaries` and `memoryScope`. Session snapshots persist conversation/state; they do not restore a live run. Durable recovery requires versioned execution checkpoints, pending-input state and safe continuation of effects; see [Guarantees and limits](guarantees-and-limits.md).
