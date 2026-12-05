import type { ModelProvider } from "./provider.js";
import type { ModelConfig } from "./types.js";

/** Call options a provider can be given as defaults. */
export type ModelDefaults = Pick<ModelConfig, "maxTokens" | "temperature" | "topP" | "reasoning" | "providerOptions">;

/**
 * Wrap a provider so every `generate` and `stream` call starts from these
 * options. An option the call sets itself wins, and `providerOptions` merges
 * one level deep. Every other field and method is the wrapped provider's own.
 */
export function withDefaults<T extends ModelProvider>(provider: T, defaults: ModelDefaults): T {
  const merge = (options: Record<string, unknown> = {}): Record<string, unknown> => {
    const merged: Record<string, unknown> = { ...defaults };
    for (const [key, value] of Object.entries(options)) if (value !== undefined) merged[key] = value;
    if (defaults.providerOptions && options.providerOptions)
      merged.providerOptions = { ...defaults.providerOptions, ...(options.providerOptions as object) };
    return merged;
  };
  return new Proxy(provider, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "generate" || property === "stream")
        return (messages: unknown, options?: Record<string, unknown>) => value.call(target, messages, merge(options));
      return value.bind(target);
    },
  });
}
