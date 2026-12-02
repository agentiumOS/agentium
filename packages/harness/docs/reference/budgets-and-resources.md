# Budgets and resources

## Budget fields

`budgets` (`HarnessBudgets`) bound one run, including its delegates, revisions and helper model calls. Omitted fields are unlimited.

| Field | Bounds |
|---|---|
| `maxModelCalls` | Logical model calls (not HTTP attempts or SDK retries). Exhaustion ends the run `stopped`. |
| `maxToolCalls` | Tool attempts admitted by policy. Further calls are denied and the model sees the denial. |
| `maxTokens` | Aggregate input + output tokens, including control, summary and finishing calls. Exhaustion ends the run `stopped`. |
| `maxRevisions` | Completion-policy revisions. |
| `finishingTokens` | Protected portion of `maxTokens` reserved for finishing work, not an additional allowance. |
| `finishingModelCalls` | Protected portion of `maxModelCalls` for tool-free finishing calls. |

A run that stops on a budget reports `reason.code === "budget_exhausted"`.

## Resource budgets and finishing work

`HarnessRuntime` reserves projected input plus output before submitting each model call. Input includes the projected messages, tool schemas, and opaque provider continuation. A synchronous `estimateInputTokens({ provider, messages, tools })` option can supply a provider-specific conservative bound; the default estimator is advisory. Output is capped to the available balance after projected input. Concurrent task, control, and finishing operations share admission. Call slots are reserved before controllers/context projection, and released on preparation failure without consuming a logical call.

Model output limits are clamped to the remaining token allowance and reservations prevent concurrent calls from sharing that allowance. Reported usage includes input and provider reasoning tokens, so a provider's actual accounting may exceed an output estimate; the runtime blocks subsequent calls when exhausted. Model call/tool attempt limits are enforced independently.

```ts
import { HarnessRuntime } from "@agentium/harness";

const runtime = new HarnessRuntime({
  driver,
  grants: { toolIds: [], modelRoles: ["main", "finisher"] },
  models: { finisher: { provider: model, options: ["maxTokens"] } },
  budgets: {
    maxModelCalls: 12,
    maxTokens: 80_000,
    finishingModelCalls: 1,
    finishingTokens: 6_000,
  },
  completionPolicy,
});
const handle = runtime.start("task", { identity, sessionId });
console.log(handle.budget.tokens); // limit, used, reserved, remaining,
                                  // finishingReserved, ordinaryRemaining
```

Snapshots are available from `handle.budget`, `services.budget`, and `result.budget`. Counts use logical model calls, tool attempts admitted by policy, and total input + output tokens. `null` limits/remaining mean unlimited. `remaining = max(0, limit - used - reserved)`; `finishingReserved` is the protected uncommitted remainder inside that total, and `ordinaryRemaining` excludes it. Known usage replaces projected token reservations, including late usage after cancellation. Reservations are always released. Requests that started but have no complete usage consume their projection conservatively and increment `unknownUsageCalls`. Reported `result.usage` remains actual received evidence; it can differ from conservatively charged `result.budget.tokens.used`.

## Finishing capacity

A trusted driver or completion controller can call `services.finishModel("finisher", messages, { maxTokens: 2_000 })`. This explicitly uses finishing capacity (plus available ordinary capacity), requires a granted, explicitly bound role, and only accepts complete tool-free responses. Returning that candidate from the driver still invokes `completionPolicy`; finishing does not bypass evidence validation or authorize tools/effects. Ordinary work and repeated budget denials cannot consume the finishing reserve. No extra allowance is added above the configured total.

## Physical limits

These are per-run projected resource budgets, separate from core's store-backed currency reservations. Actual provider overages are recorded and reduce future admission; estimates cannot guarantee a hard physical-token ceiling. Unknown SDK retry consumption is not visible here. For a strict host bound, supply conservative input estimates, bounded outputs, disable internal retries, and choose an explicit host retry/accounting policy. An unlimited token budget without a maxTokens value cannot conservatively bound unknown output usage.

Recovery adapters persist and restore budget state through `HarnessStartOptions.recovery.persistBudget` and `budgetState`; restored limits must exactly match the host budgets. `parseHarnessBudgetState(value)` validates a stored state. See the [dependability guide](../../DEPENDABILITY.md#native-decision-journal-explicit-host-integration).

## Scoped resources

Drivers and abilities acquire clients through `services.resource(id, scope, initialize)`, where `initialize` returns `{ value, ownership: "host" | "runtime", dispose? }`.

The default store rejects a second writer to the same tenant/actor/session with `HarnessSessionConflict`. Its declared guarantees are process-local single-writer safety, no compare-and-swap, and no durability. Different tenants remain isolated. Session resources acquired through `services.resource(id, "session", initialize)` are reused until `runtime.resources.closeSession(identity, sessionId)` after all leases release. Run resources close once in reverse acquisition order; host-owned clients are never disposed. Cleanup diagnostics do not replace the primary result. Applications own retention of session/artifact stores and explicit session cleanup: `runtime.deleteSession(identity, sessionId)` (or `harness.deleteSession`) deletes the snapshot when the store implements the optional `delete`, closes session resources and drops the session's artifacts. `createHarness` does the first two automatically for sessions it generates.

`"host"` scope requires `ownership: "host"`; a host-scoped resource that claims runtime ownership is disposed and rejected. `closeSession` throws `HarnessSessionConflict` while a lease or initialization is still active, and returns the IDs whose disposal failed. Share one `HarnessResourcePool` across runtimes with the `resources` option.
