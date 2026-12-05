import { describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "../provider.js";
import type { ChatMessage, ModelConfig, ModelResponse } from "../types.js";
import { withDefaults } from "../with-defaults.js";

const response: ModelResponse = {
  message: { role: "assistant", content: "ok" },
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  finishReason: "stop",
  raw: null,
};

class Fixture implements ModelProvider {
  readonly providerId = "fixture";
  readonly modelId = "fixture-1";
  readonly attemptVisibility = "physical" as const;
  readonly capabilities = { vision: true } as ModelProvider["capabilities"];
  generate = vi.fn(async (_messages: ChatMessage[], _options?: ModelConfig) => response);
  stream = vi.fn(async function* (_messages: ChatMessage[], _options?: ModelConfig) {
    yield { type: "finish" as const, finishReason: "stop" as const };
  });
  describe() {
    return `${this.providerId}/${this.modelId}`;
  }
}

describe("withDefaults", () => {
  it("starts every call from the defaults and lets the call win", async () => {
    const inner = new Fixture();
    const model = withDefaults(inner, {
      maxTokens: 8192,
      providerOptions: { serviceTier: "priority", promptCache: true },
    });

    await model.generate([{ role: "user", content: "hi" }]);
    expect(inner.generate.mock.calls[0]).toEqual([
      [{ role: "user", content: "hi" }],
      { maxTokens: 8192, providerOptions: { serviceTier: "priority", promptCache: true } },
    ]);

    await model.generate([], { maxTokens: 256, temperature: undefined, providerOptions: { serviceTier: "flex" } });
    expect(inner.generate.mock.calls[1][1]).toEqual({
      maxTokens: 256,
      providerOptions: { serviceTier: "flex", promptCache: true },
    });

    for await (const _chunk of model.stream([], { temperature: 0 })) void _chunk;
    expect(inner.stream.mock.calls[0][1]).toEqual({
      maxTokens: 8192,
      temperature: 0,
      providerOptions: { serviceTier: "priority", promptCache: true },
    });
  });

  it("keeps every field and method of the wrapped provider", () => {
    const inner = new Fixture();
    const model = withDefaults(inner, { temperature: 0 });
    expect(model.providerId).toBe("fixture");
    expect(model.modelId).toBe("fixture-1");
    expect(model.attemptVisibility).toBe("physical");
    expect(model.capabilities).toBe(inner.capabilities);
    expect(model.describe()).toBe("fixture/fixture-1");
    expect(model).toBeInstanceOf(Fixture);
  });
});
