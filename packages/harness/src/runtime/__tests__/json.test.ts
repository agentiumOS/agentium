import { durableCanonical } from "@agentium/core";
import { describe, expect, it } from "vitest";
import { canonicalJSONText, copyStrictJSON, durableJSON, jsonValueSchema, omitUndefined } from "../json.js";

const fail = (message: string): never => {
  throw new Error(message);
};

describe("shared JSON helpers", () => {
  it("produces stable sorted text that matches the durable canonical form", () => {
    const value = { b: [3, { y: 1, x: "two" }], a: null, c: true };
    expect(canonicalJSONText(value)).toBe('{"a":null,"b":[3,{"x":"two","y":1}],"c":true}');
    expect(canonicalJSONText(value)).toBe(durableCanonical(value));
  });

  it("copies durable JSON and rejects host objects", () => {
    const source = { z: 1, a: [1, "x"] };
    const copy = durableJSON(source);
    expect(copy).toEqual(source);
    expect(copy).not.toBe(source);
    expect(() => durableJSON({ when: new Date() })).toThrow();
    expect(() => durableJSON({ value: Number.NaN })).toThrow();
    expect(jsonValueSchema.safeParse({ a: [1, null, "x"] }).success).toBe(true);
    expect(jsonValueSchema.safeParse({ a: Number.POSITIVE_INFINITY }).success).toBe(false);
  });

  it("drops undefined object fields but leaves other values for validation", () => {
    expect(omitUndefined({ a: 1, b: undefined, c: [{ d: undefined, e: 2 }] })).toEqual({ a: 1, c: [{ e: 2 }] });
    const date = new Date(0);
    expect((omitUndefined({ date }) as { date: Date }).date).toBe(date);
  });

  it("copies strictly without invoking getters", () => {
    expect(copyStrictJSON({ a: [1, { b: "c" }] }, 8, fail)).toEqual({ a: [1, { b: "c" }] });
    let invoked = false;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get: () => {
        invoked = true;
        return 1;
      },
    });
    expect(() => copyStrictJSON(accessor, 8, fail)).toThrow("Unsafe JSON field");
    expect(invoked).toBe(false);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => copyStrictJSON(cycle, 8, fail)).toThrow("Circular");
    const sparse: number[] = new Array(3);
    sparse[0] = 1;
    sparse[2] = 3;
    expect(() => copyStrictJSON(sparse, 8, fail)).toThrow("concrete values");
    expect(() => copyStrictJSON(Object.assign([1], { extra: 2 }), 8, fail)).toThrow("extra fields");
    expect(() => copyStrictJSON(new Map(), 8, fail)).toThrow("Plain JSON objects");
    expect(() => copyStrictJSON({ [Symbol("s")]: 1 }, 8, fail)).toThrow("symbol");
    expect(() => copyStrictJSON(JSON.parse('{"__proto__":{}}'), 8, fail)).toThrow("Unsafe JSON field");
    expect(() => copyStrictJSON({ a: { b: { c: 1 } } }, 1, fail)).toThrow("depth 1");
  });
});
