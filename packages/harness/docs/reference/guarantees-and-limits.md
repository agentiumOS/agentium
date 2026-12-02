# Guarantees and limits

What the harness promises, and what it deliberately leaves to the host. Each item links to the page with details.

## Trust boundary

- The local runtime does not provide durable recovery, distributed ownership, remote policy interception, skill sandboxing, browser/media transport or a visual editor. Those require their explicit integration or recovery contracts.
- Host capabilities are trusted code, not a JavaScript security boundary. Driver implementations, ability bindings, trusted factories and host tools are not sandboxed, and the runtime does not intercept arbitrary network calls. Direct provider calls that bypass the execution services also bypass runtime budgets and telemetry. ([Custom drivers](custom-drivers.md))
- Host-file confinement checks static path escapes; use OS isolation against hostile concurrent filesystem mutation. ([Migration](../../MIGRATION.md#explicit-migration-from-agentdeep))
- Middleware cannot replace mandatory tool enforcement. Source estimates are not authority, and retrieved data cannot become host instructions. ([Context and abilities](../guides/context-and-abilities.md))
- Remote Team members fail explicitly because the runtime cannot intercept their effects. Interrupt-and-replace and remote policy coverage are unsupported; drivers that declare them, or `durable: true`, are rejected with `HarnessUnsupportedError`. ([Custom drivers](custom-drivers.md#execution-drivers-and-run-handles))

## Cancellation and effects

- Cancellation stops new model calls and tool effects; it never rolls back an effect that already started. Settlement waits for owned work to quiesce, so a provider or custom driver that ignores cancellation can delay it. ([Streaming and cancellation](../guides/streaming-and-cancellation.md))
- Controlled workflow function steps do not automatically retry effects. Hosts own external resource locking and idempotency for graph nodes. ([Custom drivers](custom-drivers.md#workflow-graphs))
- A session commit rejection can mean the write applied but its acknowledgement was lost. The runtime does not retry that write or redispatch effects; the host reconciles. ([Multi-tenant and persistence](../guides/multi-tenant-and-persistence.md#session-stores))

## Durability

- In-memory events, artifacts, sessions and pending questions are explicitly non-durable. The default session store and core `InMemoryStorage` are process-local. A local session lease is not a distributed writer lock.
- Session snapshots persist conversation and state; they do not restore a live run. Durable recovery requires versioned execution checkpoints, pending-input state and safe continuation of effects. Outside the explicit host integrations in the [dependability guide](../../DEPENDABILITY.md) and [execution graph guide](../../EXECUTION-GRAPHS.md), that work is deferred.
- Agent `checkpointing` snapshots support inspection; deleting later snapshots does not undo effects or resume a run. ([Custom drivers](custom-drivers.md#execution-services-for-custom-drivers))
- WorkflowDriver does not start checkpointing automatically or provide durable graph recovery. No per-node resume, recorded playback or exactly-once remote effects is claimed.
- Live continuation (questions, steering) does not survive a process restart. Events, pending promises and run handles remain in memory. ([Conversational runs](../../CONVERSATIONAL-RUNS.md))
- Paged skill-reference retrieval is deferred: the current built-in skill tool still reads whole files. A future paging contract should include stable offsets/revisions and truthful omission markers.

## Budgets and accounting

- Budgets are per-run projected resource budgets. Estimates cannot guarantee a hard physical-token ceiling, unknown SDK retry consumption is not visible, and an unlimited token budget cannot bound unknown output usage. Logical-call counts do not equal physical HTTP attempts. ([Budgets and resources](budgets-and-resources.md#physical-limits))
- Summary and context token sizing is an estimate; provider context accounting can differ. ([History and archives](history-and-archives.md#budgeted-summaries))
- Observation failures do not control execution; telemetry omits prompts, output text, controller explanations and tool arguments. ([Telemetry](custom-drivers.md#custom-driver-and-controller-telemetry))

## Completion and evidence

- Candidate prose and successful tool settlement do not establish verification; `unknown` verification always stops. ([Completion checks](../guides/completion-checks.md))
- Recall and summary revocation checks are not atomic with provider submission or cross-store publication. ([Dependability guide](../../DEPENDABILITY.md#3-evidence-continuity-verified-completion-and-optional-evaluation))
- `@agentium/harness/testing` checks lifecycle invariants for a fixture only. Applications must also test their own driver's effects, cancellation cooperation and control boundaries. ([Custom drivers](custom-drivers.md#workflows-teams-and-custom-drivers))

For the full responsibility matrix (Agent lifecycle, canonical history, storage identity, budgets, completion, workflows, recovery), see the [responsibility reference](../../DEPENDABILITY.md#responsibility-and-outcome-reference).
