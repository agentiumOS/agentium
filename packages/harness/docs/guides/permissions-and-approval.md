# Permissions and approval

Three layers decide whether a tool call runs:

1. **Grants**: the tools and model roles a run may use at all. An ungranted tool is never offered to the model.
2. **Execution policy**: your code inspects each validated call and returns `allow`, `ask` or `deny`.
3. **Approval manager**: answers `ask`, usually by asking a person.

```ts
import { ApprovalManager, defineTool } from "@agentium/core";
import { createHarness } from "@agentium/harness";
import { z } from "zod";

const refund = defineTool({
  name: "refund", description: "Refund an order",
  parameters: z.object({ orderId: z.string(), amount: z.number() }),
  execute: async ({ orderId, amount }) => `Refunded ${amount} on ${orderId}`,
});
const harness = createHarness({
  agent: { name: "support", model, tools: [lookup, refund, sendEmail] },
  grants: { toolIds: ["lookup", "refund"] }, // sendEmail is never offered
  executionPolicy: {
    decide: (call) =>
      call.toolName === "refund" ? { action: "ask", reason: "Refunds need a person" } : { action: "allow" },
    resolveEffect: (call) => (call.toolName === "lookup" ? "read" : "write"),
  },
  approvalManager: new ApprovalManager({
    policy: "none", // only calls the execution policy marks "ask" need approval
    onApproval: async (request) => ({ approved: await host.reviewer.decide(request) }),
    timeout: 5 * 60_000,
  }),
});
const user = await host.authenticate(request); // never from model output
const result = await harness.run("Refund order 1042 in full", { identity: user });
```

A denied call does not fail the run. The model receives the denial as the tool result, and the `tool.complete` event reports `denied: true` with `outcome: "denied"`.

## Grants

`grants: { toolIds, modelRoles?, requiredToolIds? }`.

- **Defaults.** `createHarness` grants every tool on the agent, in `tools` and in abilities, plus the `main` model role. Supplying `toolIds` or `modelRoles` replaces that default for the field you supply.
- **Per run.** `harness.run(input, { grants: { toolIds: ["lookup"], modelRoles: ["main"] } })` narrows one run. A run can never widen the harness grants; trying throws `Cannot widen tool grants`.
- **`requiredToolIds`** must stay active on every step. They must also be granted, and a controller that omits one fails closed.
- **Model roles.** Helper models such as a critic or summarizer use named roles. Bind them in `models` and grant them in `modelRoles`; see [Completion checks](completion-checks.md).

Grants are upper bounds. Controllers select only approved tools and model roles, and selecting unsupported model options fails closed. Definitions and model output cannot widen grants, policy or identity.

## Execution policy

`executionPolicy: { decide(call, ctx), resolveEffect?(call, ctx) }` is mandatory host policy over every tool call, including calls made by delegated agents and workflow steps. `call` contains `toolName`, `toolCallId` and the validated `args`. Mutating reviewed arguments fails closed before execution.

`resolveEffect` classifies a call as `read`, `write`, `execute`, `external` or `unknown`. It matters in **plan mode**: `harness.run(input, { runMode: "plan" })` allows only `read` effects, sends `unknown` effects to approval and denies the rest.

A delegated `RunOpts.executionPolicy` is an additional restriction: it cannot relax the Agent's policy or the runtime grants.

## Approval manager

`approvalManager` is a core `ApprovalManager` that the host owns and may share across runs. When the policy returns `ask`, every configured manager is asked; with `policy: "none"` the manager asks about nothing else. Its `onApproval(request)` callback receives the tool name, arguments, run ID and the verified `tenantId` and `userId`. Without `onApproval`, approve or deny pending requests from elsewhere with `manager.listPending(scope)`, `manager.approve(requestId)` and `manager.deny(requestId)`. A timeout denies by default (`timeoutAction`).

If the policy returns `ask` and no approval manager is configured, the call is denied with `approval_required`; so is a call to a tool marked `requiresApproval: true`.

## Requirements

Abilities declare host capabilities they need, such as `filesystem:read` for `fileContext`. `createHarness` treats the declared requirements of the abilities you pass as provided. Pass `requirements` to state exactly what the host provides instead; a missing one fails the run with `missing host-provided requirement`. With `HarnessRuntime` you always pass `requirements` yourself. Requirements are explicit host grants, not dependency installation.

## Trust boundaries

Host tools, policies, drivers and ability bindings are trusted application code; this package is not a JavaScript sandbox and does not intercept arbitrary network calls. Host-file confinement checks static path escapes; use OS isolation against hostile concurrent filesystem changes. See [Guarantees and limits](../reference/guarantees-and-limits.md).
