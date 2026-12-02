# Custom drivers and run handles

`createHarness` builds a `HarnessRuntime` for you. Construct the runtime directly when you need a definition with Agent defaults, a workflow or team driver, a driver of your own, a step controller or telemetry. `createHarness({ driver, ... })` also accepts any driver below.

## HarnessRuntime directly

`HarnessRuntime` owns composition, scoped resources, canonical conversation state, aggregate budgets, events and cleanup. Core `Agent` owns ordinary model/tool execution and consumes a neutral `ExecutionServices` port; it does not construct a harness or depend on this package. Unlike `createHarness`, the runtime has no defaults: you pass a driver, explicit grants and, on every run, a verified identity and session ID.

```ts
import { agentDriver, HarnessRuntime, research } from "@agentium/harness";

// model is the application's existing ModelProvider.
const definition = research({
  text: {
    id: "project-notes",
    entries: [{ id: "scope", text: "The project investigates shipping delays.", uri: "notes:project" }],
  },
});
const runtime = new HarnessRuntime({
  definition,
  driver: agentDriver({
    name: "research-assistant", model,
    instructions: "Answer questions using the supplied sources and cite them.",
  }),
  grants: { toolIds: [], modelRoles: ["main"] },
  budgets: { maxModelCalls: 4, maxToolCalls: 0, maxTokens: 8000 },
});
const result = await runtime.run("What is this project investigating?", {
  identity: { tenantId: verifiedTenant, userId: verifiedActor },
  sessionId: "research-42",
});
```

`research` performs no implicit web search. Text and files are labelled source data. Search and business tools come from the host, and their names must be granted before a model can use them. Identity comes from trusted application authentication, never model input.

Definitions can contribute tools, source context, prompt fragments and ordered middleware. Define, extend and inspect are synchronous and perform no filesystem scans, provider calls or client initialization. Binding and execution begin when the runtime starts a run. Configure a definition on the runtime: core Agent has no harness composition option. Runtime bindings apply their tools, prompts, context sources and middleware to custom-driver model/effect services as well. See [Definitions and portable manifests](definitions-and-manifests.md).

## Agent ownership and configuration

`agentDriver(config)` creates one run-owned Agent, applies definition defaults outside core, and reuses that instance across follow-ups and completion revisions within that run. A different run gets a different Agent. The runtime closes the owned Agent once after owned work settles; cleanup failures are diagnostic and do not replace a primary failure. Host-supplied backing stores remain borrowed and are not closed by this driver.

`agentDriver(existingAgent)` borrows an already configured Agent. The host closes it. A definition with Agent defaults or limits is rejected for a borrowed Agent: choose one configuration owner. Abilities, runtime grants, budgets and policies remain available with a borrowed Agent when its definition has no Agent defaults or limits.

Explicit Agent configuration overrides definition defaults, including `false` to disable a feature. Definition limits cap configured Agent tool roundtrips and child depth; runtime `budgets` independently bound aggregate model/tool/token use across delegates and revisions. `projectRoot` is captured by the runtime and resolves relative workspace and skill paths. Portable manifest paths remain relative for hashing.

Canonical conversations belong to the runtime's session store. The Agent adapter supplies history through the neutral execution-services port and uses ephemeral Agent session semantics, avoiding duplicate session persistence or automatic memory extraction. Explicit memory tools and standing notes are separate capabilities. Tenant/user identity on a run does not automatically namespace an arbitrary host storage client: provide tenant/actor-scoped stores and clients, and keep their shutdown with the host.

## Execution drivers and run handles

`HarnessRuntime` owns a scoped session lease, aggregate call budgets, mandatory execution policy, event history, completion checks, and cleanup. A driver controls progress through `start(request, services)`. The supplied services perform model calls and dispatch effects through the same approval and execution boundary used by `Agent`. Driver implementations and host bindings are trusted application code; this interface does not sandbox JavaScript or intercept arbitrary network calls.

```ts
import { Agent, defineTool } from "@agentium/core";
import { HarnessRuntime, agentDriver } from "@agentium/harness";
import { z } from "zod";

// model is the application's existing ModelProvider.
const lookup = defineTool({
  name: "lookup", description: "Read an approved record",
  parameters: z.object({ id: z.string() }),
  execute: async ({ id }) => records.read(id), // host-owned record service
});
const agent = new Agent({ name: "assistant", model, tools: [lookup] });
const runtime = new HarnessRuntime({
  driver: agentDriver(agent, { stream: true }),
  grants: { toolIds: ["lookup"], modelRoles: ["main"] },
  budgets: { maxModelCalls: 8, maxToolCalls: 6, maxTokens: 8000 },
  executionPolicy: {
    decide: () => ({ action: "allow" }),
    resolveEffect: () => "read",
  },
});
const handle = runtime.start("Read record 42", {
  identity: { tenantId: verifiedTenant, userId: verifiedActor },
  sessionId: "conversation-42",
});
for await (const event of handle.events()) render(event);
const result = await handle.result();
// runtime.run(input, options) returns that same terminal result.
```

A `RunHandle` reports exactly one terminal result: `completed`, `failed`, `cancelled`, `stopped`, or `awaiting_input`. The terminal event contains that same result and final cursor. `cancel()` records intent and propagates the signal; settlement and resource release wait until owned work quiesces. A provider or custom driver that ignores cancellation can delay settlement. Started external effects are never rolled back. Closing an event iterator closes only that viewer. Concurrent iterator reads are ordered. The default event history retains 256 events; reconnect with `events({ after: cursor })`. Older cursors receive `HarnessEventGapError`. Large terminal outputs become scoped artifact references; retrieve them with `runtime.getArtifact(identity, sessionId, artifactId)`.

Built-in drivers support queued `follow_up` input. The built-in Agent driver also supports `steer` at complete tool-roundtrip boundaries. Custom drivers may declare `steer` and consume it with `services.takeInput()`. For live questions, use `requestInputTool()` or `await services.requestInput()`, then answer with `handle.reply(requestId, input)`. `handle.state === "awaiting_input"` is nonterminal; `result()` stays pending and budgets are preserved. Returning the old terminal `awaiting_input` status is a legacy hand-back, not live suspension.

See [conversational runs](../../CONVERSATIONAL-RUNS.md) for clocks, input events, public messages, provider capabilities, streaming compatibility and compaction. Unsupported controls throw `HarnessUnsupportedError`. Interrupt-and-replace, remote policy coverage, and durable recovery remain unsupported: the runtime rejects a driver that declares `durable: true`, the `replace` control, or anything other than local, controlled policy coverage. In-memory events, artifacts, sessions and pending questions are explicitly non-durable.

Host grants are upper bounds. Controllers select only approved tools/model roles; omitting required tools or selecting unsupported model options fails closed. Opaque provider continuation cannot migrate between model roles. Budget enforcement is described in [Budgets and resources](budgets-and-resources.md), completion policies in [Completion checks](../guides/completion-checks.md).

## Workflows, teams and custom drivers

`workflowDriver(workflow)` accepts a JSON object input patch and preserves the Workflow constructor's other initial state. Every function step is dispatched as `workflow:<stepName>` through normal validation, policy, approval, and budget checks. A deterministic approval workflow can grant only `workflow:submit`, set `executionPolicy.decide` to `ask`, and inject its host `ApprovalManager`. Its pending requests include the verified tenant and actor. A denied step returns a failed terminal result and does not execute the callback. Controlled function steps do not automatically retry effects.

`teamDriver(team)` uses the existing Team algorithms. Member Agents receive the same identity, cancellation, policy, and aggregate model/tool budgets. Remote Team members fail explicitly because this runtime cannot intercept their effects. Root history and each delegated Agent's complete tool/provider conversation are retained separately in the session snapshot's `history` and `conversations`. Failed/aborted partial transcripts are retained with `replayable: false`.

```ts
import type { ExecutionDriver } from "@agentium/harness";
import { testDriverContract } from "@agentium/harness/testing";

const deterministic: ExecutionDriver = {
  id: "example/deterministic", version: 1,
  capabilities: { controls: [], durable: false, policyCoverage: "local", controlledExecution: true },
  async start(request, services) {
    services.append([{ role: "user", content: request.input }]);
    const result = await services.dispatch({ id: "read-1", name: "lookup", arguments: { id: "42" } });
    const text = result.error ?? String(result.result);
    services.append([{ role: "assistant", content: text }]);
    return { text };
  },
};
await testDriverContract(deterministic, {
  tools: [lookup], grants: { toolIds: ["lookup"], modelRoles: [] },
});
```

The explicit testing subpath has no Vitest dependency and checks terminal/result agreement, ordered identities, final cursor, and settled-result immutability. It executes a caller-supplied fixture; applications must additionally test their own driver's effects, cancellation cooperation, and control boundaries. The conformance helper also disposes resources created in its fixture session, including when validation fails, while preserving the primary failure.

### Workflow graphs

Use core `Workflow` graph/repeat steps with the existing `workflowDriver`. No graph database, additional driver or second agent loop is needed. A complete [Workflow guide](https://github.com/agentiumOS/agentium/blob/main/packages/core/src/workflow/README.md#dependency-graphs-and-bounded-replanning) defines data/control edges, joins, scoped identities, repair bounds and checkpoint limitations.

```ts
import { Workflow } from "@agentium/core";
import { HarnessRuntime, workflowDriver } from "@agentium/harness";

const workflow = new Workflow({
  name: "graph-example", register: false,
  initialState: { left: 0, right: 0, total: 0 },
  steps: [{
    name: "calculate", maxConcurrency: 2,
    graph: [
      { id: "left", step: { name: "read", run: async () => ({ left: 2 }) } },
      { id: "right", step: { name: "read", run: async () => ({ right: 3 }) } },
      { id: "sum", inputsFrom: ["left", "right"],
        step: { name: "sum", run: async (state) => ({ total: state.left + state.right }) } },
    ],
  }],
});
const runtime = new HarnessRuntime({
  driver: workflowDriver(workflow),
  grants: {
    toolIds: ["workflow:calculate/left/read", "workflow:calculate/right/read", "workflow:calculate/sum/sum"],
    modelRoles: [],
  },
  budgets: { maxToolCalls: 3, maxModelCalls: 0 },
});
const result = await runtime.run("{}", {
  identity: { tenantId: "verified-tenant", userId: "verified-user" }, sessionId: "calculation-1",
});
// result.structured.total = 5; trusted functions use the existing controlled effect port.
```

Graph node functions and Agent tools retain the host's grants, approval policy, cancellation and aggregate budget. Nested node work can exceed the outer node concurrency, and hosts own external resource locking/idempotency. WorkflowDriver returns final state and aggregate reason; direct Workflow results contain node diagnostics. `workflow_iteration_limit` survives driver/eval composition. Default graph joins reject incomparable writes; existing serial/parallel callers keep their behavior.

Persistence remains explicit core boundary continuation. WorkflowDriver does not start checkpointing automatically or provide durable graph recovery. No per-node resume, recorded playback or exactly-once remote effects is claimed. For fenced, recoverable graphs see the [execution graph guide](../../EXECUTION-GRAPHS.md).

## Step controllers

`controller: { id, prepareRun?(ctx), prepareStep?({ index, tools }, ctx) }` returns optional `StepOverrides` before the run and before each model step: `activeToolIds`, `modelRole`, model `options`, a `contextPolicy`, or `stop: { reason }`. Overrides can only narrow: tools and roles must be granted, required tools must stay active, model options must be allowed by the role's binding (`models[role].options`), and `stop` ends the run `stopped`. Controller spans appear in [telemetry](#custom-driver-and-controller-telemetry).

## Execution services for custom drivers

Custom drivers can use `services.controlModel(role, messages, options)`. A harness-specific policy can narrow its neutral `ctx.executionServices` to `HarnessExecutionServices` to access that extension. This requires an explicitly granted and bound role, with allowed option keys. Calls share model/token budgets, cancellation, event accounting and owned-work settlement. They carry no tools or provider continuation and do not change the task's active role/tools. They skip task controllers, context projections and ability middleware to prevent policy recursion; their authority comes from the explicit host role grant. Legacy Agent reflection/compression configuration remains guarded under controlled execution: choose these policy ports explicitly.

Custom drivers can register additional asynchronous delegated work through `services.runOwned(operation)`; the runtime waits for that work before releasing its session lease and resources. Built-in Agent tool execution uses this ownership path. Team broadcast and collaboration wait for every started member, including binding cleanup, to settle when one fails.

`services.finishModel(role, messages, options)` uses protected finishing capacity, and `services.resource(id, scope, initialize)` acquires scoped resources; both are described in [Budgets and resources](budgets-and-resources.md). `services.history`, `services.archivedHistory` and `services.retrieveHistory(id)` are described in [History and archives](history-and-archives.md).

Controlled execution rejects ordinary Agent reflection, model-backed compression/tool-result summarization, and exception-based handoff before starting work. Use `completionPolicy`, `contextPolicy`, or Team/custom-driver delegation, respectively, so every model call and revision remains subject to the runtime's budgets and effect policy. Pure context trimming remains available. Ordinary Agent configurations retain their existing behavior. A delegated `RunOpts.executionPolicy` is an additional mandatory restriction and cannot relax either the Agent policy or runtime grants.

`Agent`'s `checkpointing` option records tool-roundtrip transcript/state snapshots and exposes the configured `checkpointManager`. These snapshots support inspection; deleting later snapshots does not undo effects or resume a run. Durable execution requires the separate recovery and operation-ledger contracts described in the [dependability guide](../../DEPENDABILITY.md#native-decision-journal-explicit-host-integration) and the [execution graph guide](../../EXECUTION-GRAPHS.md).

## Custom driver and controller telemetry

```ts
import { EventBus } from "@agentium/core";
import { HarnessRuntime } from "@agentium/harness";
import { instrumentBus } from "@agentium/observability";

const telemetry = new EventBus();
const observation = instrumentBus(telemetry, { exporters: ["console"] });
const runtime = new HarnessRuntime({ ...runtimeConfig, telemetry });
await runtime.run("task", { identity, sessionId });
await observation.shutdown();
```

The runtime emits one run lifecycle, uniquely identified model invocations for `services.model`, `streamModel` and `controlModel`, and controller spans for `prepareRun`, `prepareStep` and completion evaluation. Decisions include action, selected model role and active tool count. Success, failure and cancellation close their spans. Observation failures do not control execution. Prompts, output text, controller explanations and tool arguments are omitted from these events.

Use this bus with its own collector when observing the harness. Do not attach the same tracer or metrics collector to both the harness bus and the wrapped Agent bus: those layers share execution IDs and describe overlapping work. Direct provider calls that bypass the execution services also bypass runtime budgets and telemetry; custom drivers should use the services. Transport/toolkit-specific tracing remains available on their existing buses.
