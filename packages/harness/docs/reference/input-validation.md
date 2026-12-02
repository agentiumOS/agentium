# Input validation

Validate untrusted user input before it reaches `start`, `send` or `reply`, using exactly the rules those methods enforce.

```ts
import { createHarness, HarnessInputError, parseRunInput, RUN_INPUT_LIMITS } from "@agentium/harness";

const harness = createHarness({ agent: agentConfig });

export async function onSubmit(body: string) {
  try {
    const input = parseRunInput(body); // body is JSON-encoded MessageContent
    return await harness.run(input);
  } catch (error) {
    if (error instanceof HarnessInputError) return { rejected: error.code, limit: RUN_INPUT_LIMITS.maxEncodedBytes };
    throw error;
  }
}
```

## Public input prevalidation

Import `parseRunInput`, `validateRunInput`, `RUN_INPUT_LIMITS`, and `HarnessInputError` from `@agentium/harness`. `parseRunInput(encodedJSON)` bounds UTF-8 bytes before parsing and validates a JSON-encoded **MessageContent value**, not an entire reply envelope. `validateRunInput(unknownValue)` returns a validated copy using exactly the rules enforced by `start`, `send`, and `reply`.

The frozen limits expose `maxEncodedBytes`/`maxNormalizedBytes` (65,536), `maxQuestionBytes` (32,768), and `maxChoices` (100). Bytes include JSON quotes and escaping; the encoded limit also counts whitespace. Validation permits empty strings but requires nonempty arrays of strictly shaped content parts. Media payloads are shape-checked; provider-specific media support remains a later check. Prevalidation does not claim a pending request. Run state, request correlation, already-resolved replies, cancellation, and timeouts are rechecked atomically when `reply(requestId, value)` consumes it.

Use `HarnessInputError.code` (`HarnessInputErrorCode`), not message text, to decide how to respond.
