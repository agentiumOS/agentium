# Completion checks

A completion policy decides whether the agent's answer is finished. It can accept the answer, ask for a revision, stop the run, or hand back to the user. Revisions reuse the same run and share its budgets.

```ts
import { createHarness, verifiedCompletionPolicy } from "@agentium/harness";

const harness = createHarness({
  agent: { name: "release-helper", model, tools: [lookup] },
  budgets: { maxModelCalls: 12, maxTokens: 16_000, maxRevisions: 1 },
  completionPolicy: verifiedCompletionPolicy({
    verifier: {
      // Read current host facts; never trust the answer's own claims.
      async verify() {
        const build = await records.read("build-42");
        return build === "passed"
          ? { verdict: "pass", reason: "Build 42 passed", evidence: ["build:42"] }
          : { verdict: "fail", reason: `Build 42 is ${build}` };
      },
    },
    onFailure: { action: "revise", instruction: "The build has not passed. Check it again or explain what blocks it." },
  }),
});
const result = await harness.run("Confirm that build 42 is ready to release");
console.log(result.status, result.completion?.decision.reason);
```

## Options that matter

**`completionPolicy: { id, evaluate(response, ctx) }`** receives `{ text, structured?, revision }` and returns one decision:

```ts
const completionPolicy = {
  id: "require-evidence",
  evaluate: async ({ text }: { text: string }) => text.includes("Evidence:")
    ? { action: "accept" as const, reason: "Evidence included" }
    : { action: "revise" as const, reason: "Missing evidence", instruction: "Include Evidence: and its source." },
};
```

| Decision | Effect |
|---|---|
| `{ action: "accept", reason, evidence? }` | The run completes. |
| `{ action: "revise", reason, instruction, evidence? }` | The instruction is sent back to the agent for another attempt, if `maxRevisions` allows. |
| `{ action: "stop", reason }` | The run ends `stopped`. |
| `{ action: "await_input", reason }` | Legacy terminal hand-back; prefer a [live question](asking-the-user.md). |

Decisions are validated and bounded to 32 evidence references and 8192 serialized bytes. The final decision is on `result.completion` (`policyId`, `revision`, `decision`) and each one is emitted as a `completion` event.

**`budgets.maxRevisions`** caps revisions. Revisions share the run's aggregate model, tool and token budgets.

**`allowRevisionEffects`** defaults to false: revisions cannot execute tool effects unless the host explicitly sets it to true. The policies themselves never execute tools.

**`verifiedCompletionPolicy({ verifier, onFailure?, maxEvidenceEntries?, maxEvidenceBytes? })`**: the verifier reads current host evidence such as artifact digests and test records. `pass` permits acceptance; `fail` stops by default or requests the configured revision; `unknown` always stops. Candidate prose and successful tool settlement do not establish verification.

## Critic model review

`reflectionPolicy` asks a separate critic model to judge the answer. The critic is an explicit host binding with its own model role, so grant that role:

```ts
import { createHarness, reflectionPolicy } from "@agentium/harness";

const harness = createHarness({
  agent: { name: "researcher", model },
  models: { critic: { provider: criticModel, options: ["maxTokens"] } },
  grants: { modelRoles: ["main", "critic"] },
  budgets: { maxModelCalls: 12, maxTokens: 16_000, maxRevisions: 1 },
  completionPolicy: reflectionPolicy({
    modelRole: "critic", criteria: "Support factual claims with supplied evidence.",
    maxTokens: 512,
  }),
});
```

The critic must return a strict JSON completion decision. Malformed decisions, truncated responses and unexpected tool requests fail closed. `criteria` is host-authored, not retrieved text. `maxInputBytes` (default 65536) bounds what is sent to the critic. Critic calls count against the run's model and token budgets.

Controlled runs reject an Agent's own `reflection` configuration, model-backed compression or tool-result summarization, and exception-based handoff before starting work. Use `completionPolicy`, `contextPolicy` or Team/custom-driver delegation instead, so every model call and revision stays under the runtime's budgets and effect policy. Pure context trimming remains available, and ordinary Agents outside a harness keep their existing behavior.

## See also

- [Budgets and resources](../reference/budgets-and-resources.md#finishing-capacity) for reserving tokens to finish an answer.
- The [dependability guide](../../DEPENDABILITY.md#3-evidence-continuity-verified-completion-and-optional-evaluation) for verified completion with recall, task summaries and evaluation.
