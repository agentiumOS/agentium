# Asking the user

A run can pause to ask the user a question and continue in the same live run when they answer. The run keeps its session, Agent instance, transcript and remaining budget while it waits, and no model call starts until the answer arrives.

```ts
import { createHarness, requestInputTool } from "@agentium/harness";

const harness = createHarness({
  agent: {
    name: "analyst", model,
    instructions: "Analyze the available data. Ask the user when a necessary detail is missing.",
  },
  tools: [requestInputTool()], // granted automatically, like the agent's own tools
  stream: true,
  budgets: { maxModelCalls: 20, maxToolCalls: 30, maxTokens: 100_000 },
  activeTimeoutMs: 120_000,
  inputTimeoutMs: 15 * 60_000,
});

const handle = harness.start("Prepare a report", { identity, sessionId: conversationId });

// In the application's event consumer:
async function watch() {
  for await (const event of handle.events()) {
    if (event.payload.type === "input.requested") showQuestion(event.payload.request); // keep its id with the form
    else renderActivity(event);
  }
}
void watch();

// In a separate form submission handler:
await handle.reply(requestIdFromForm, userAnswer);
const result = await handle.result(); // Resolves once, after the live wait.
```

The model decides when to call the granted `request_input` tool. While a question is open, `handle.state` is `awaiting_input` and `result()` stays pending; that state is not terminal.

## Options that matter

**`requestInputTool({ name?, description?, timeoutMs? })`** creates the question tool (default name `request_input`). Pass it in `tools` or an ability so it is granted. A custom tool or driver can ask directly with `await services.requestInput({ question, choices?, timeoutMs? })` (in a tool, `ctx.executionServices.requestInput`). The returned `InputReply` contains `requestId` and `input`. `choices` are presentation suggestions; the application may validate a richer answer before submitting it. Nothing forces a question on every run.

**`handle.pendingInput`** returns a copy of the current question, which is useful when reconnecting after an event-history gap. Only one question can be pending per run. Events `input.requested`, `input.resolved` and `run.resumed` share the request ID.

**`handle.reply(requestId, input)`** claims the pending request synchronously. Duplicate, stale, wrong-run, malformed and post-completion replies reject with a `HarnessInputError` whose `code` says why. Messages are limited to 64 KB and questions to 32 KB. To check user input before you call `reply`, use [`parseRunInput` or `validateRunInput`](../reference/input-validation.md). Authenticate the actor before you expose a handle or submit a reply.

**`handle.send(input, { mode })`** adds input without a question:

```ts
await handle.send("Only include last month", { mode: "steer" });
```

`steer` is inserted before the next model call, after the whole current tool-call/result group; `follow_up` waits until the current driver turn completes. `input.received` means queued and `input.applied` means inserted. The queue holds at most 32 inputs, FIFO within each mode. Steering rejects once the Agent loop closes, including while a completion policy is evaluating, and child agents cannot consume their parent's steering inbox. Unsupported modes throw `HarnessUnsupportedError`. Details: [Conversational runs](../../CONVERSATIONAL-RUNS.md#steer-an-active-agent).

## Timeouts

| Timeout | Includes waiting? | Expiry reason code |
| --- | --- | --- |
| start option `deadline` (absolute timestamp) | Yes | `deadline_exceeded` |
| harness option `activeTimeoutMs` | No | `active_timeout` |
| harness option `inputTimeoutMs`, overridden per question | Only the current wait | `input_timeout` |

Timeouts cancel the run cooperatively, and `cancel()` also works during a question. Cleanup waits for already-started work to settle; external effects are not rolled back. Without an input timeout or deadline, a question can wait indefinitely. Work started before the question keeps its usual cancellation and lifetime contract.

## Limits

Pending questions, events and run handles live in process memory: a restart loses them. For questions that survive a worker restart, use the native decision journal described in the [dependability guide](../../DEPENDABILITY.md#native-decision-journal-explicit-host-integration).

A custom driver that **returns** the legacy `status: "awaiting_input"`, or a completion policy returning `await_input`, still produces the old terminal hand-back, which cannot resume its stack. For live conversations, await `requestInput()` inside the driver or tool instead.
