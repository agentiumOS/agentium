import { type DurableJSON, durableCanonical } from "@agentium/core";
import { z } from "zod/v3";

/** Any finite JSON value. */
export const jsonValueSchema: z.ZodType<DurableJSON> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);

/** A detached copy with sorted keys. Rejects non-finite numbers, class instances and unsafe keys. */
export function durableJSON(value: unknown): DurableJSON {
  return JSON.parse(durableCanonical(value));
}

/** Drop undefined plain-object properties so optional SDK fields serialize; other values are left for validation. */
export function omitUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefined);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, omitUndefined(item)]),
    );
  return value;
}

/** Stable text for hashing: object keys sorted at every level. The input must already be JSON. */
export function canonicalJSONText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSONText).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJSONText((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

const unsafeKeys = new Set(["__proto__", "constructor", "prototype"]);
const indexKey = /^(0|[1-9]\d*)$/;

/** Copy untrusted data as JSON without invoking getters. Rejects cycles, accessors, symbols,
 * sparse or decorated arrays, host objects and unsafe keys; `fail` chooses the error type. */
export function copyStrictJSON(
  value: unknown,
  maxDepth: number,
  fail: (message: string) => never,
  depth = 0,
  ancestors = new Set<object>(),
): DurableJSON {
  if (depth > maxDepth) return fail(`JSON exceeds depth ${maxDepth}`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || !value) return fail("Finite JSON values are required");
  if (ancestors.has(value)) return fail("Circular JSON values are unsupported");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length) return fail("JSON symbol fields are unsupported");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(descriptors).some((key) => key !== "length" && !indexKey.test(key)))
        return fail("JSON arrays cannot contain extra fields");
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = descriptors[index];
        if (!descriptor || !("value" in descriptor)) return fail("JSON arrays require concrete values");
        return copyStrictJSON(descriptor.value, maxDepth, fail, depth + 1, ancestors);
      });
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value)))
      return fail("Plain JSON objects are required");
    const output: Record<string, DurableJSON> = {};
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (unsafeKeys.has(key) || !("value" in descriptor) || !descriptor.enumerable)
        return fail("Unsafe JSON field or property descriptor");
      output[key] = copyStrictJSON(descriptor.value, maxDepth, fail, depth + 1, ancestors);
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}
