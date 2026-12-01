import { describe, expect, it } from "vitest";
import { searchResultLines } from "../action-space.js";
import { buildJudgeMessages, parseJudgement } from "../judge.js";
import type { BrowserStep } from "../types.js";

function step(index: number, partial: Partial<BrowserStep>): BrowserStep {
  return {
    index,
    action: { action: "wait", ms: 100 },
    screenshot: Buffer.alloc(0),
    pageUrl: "https://shop.example/cart",
    pageTitle: "Cart",
    timestamp: new Date(0),
    ...partial,
  };
}

describe("parseJudgement", () => {
  it("reads a full verdict", () => {
    const verdict = parseJudgement(
      JSON.stringify({
        success: false,
        failureReason: "The order was never placed.",
        description: "The agent filled the cart and stopped at payment.",
        promptInjection: true,
        botOrCaptcha: false,
        gotchas: ["Payment needs a saved card."],
      }),
    );
    expect(verdict).toEqual({
      success: false,
      failureReason: "The order was never placed.",
      description: "The agent filled the cart and stopped at payment.",
      promptInjection: true,
      botOrCaptcha: false,
      gotchas: ["Payment needs a saved card."],
    });
  });

  it("accepts a fenced reply and snake_case keys", () => {
    const verdict = parseJudgement(
      '```json\n{"success": true, "failure_reason": null, "description": "Done.", "prompt_injection": false, "bot_or_captcha": true, "gotchas": []}\n```',
    );
    expect(verdict).toMatchObject({ success: true, failureReason: null, botOrCaptcha: true });
  });

  it("fills safe defaults for missing fields and keeps at most 5 gotchas", () => {
    const verdict = parseJudgement(JSON.stringify({ success: true, gotchas: ["a", "", 3, "b", "c", "d", "e", "f"] }));
    expect(verdict).toEqual({
      success: true,
      failureReason: null,
      description: "",
      promptInjection: false,
      botOrCaptcha: false,
      gotchas: ["a", "b", "c", "d", "e"],
    });
  });

  it.each([
    ["prose", "Looks good to me."],
    ["broken JSON", '{"success": tru'],
    ["no boolean verdict", '{"success": "yes"}'],
    ["empty", ""],
  ])("returns null for %s", (_label, raw) => {
    expect(parseJudgement(raw)).toBeNull();
  });
});

describe("buildJudgeMessages", () => {
  it("puts the task, the claim, the trace and the screenshot in front of the judge", () => {
    const messages = buildJudgeMessages({
      task: "Order two coffees",
      result: "Ordered.",
      success: true,
      finalUrl: "https://shop.example/thanks",
      screenshot: Buffer.from("png"),
      steps: [
        step(0, { action: { action: "click", index: 4, description: "Add 'Coffee'" } }),
        step(1, { action: { action: "click", index: 9 }, ok: false, output: "locator timeout" }),
      ],
    });
    expect(messages[0].role).toBe("system");
    const parts = messages[1].content as Array<{ type: string; text?: string }>;
    expect(parts[0].type).toBe("image");
    const text = parts[1].text ?? "";
    expect(text).toContain("Task: Order two coffees");
    expect(text).toContain("Agent's claim: succeeded");
    expect(text).toContain("1. [ok] Clicked [4]: Add 'Coffee' (on https://shop.example/cart)");
    expect(text).toContain("2. [failed] Clicked [9]: (on https://shop.example/cart) → locator timeout");
  });

  it("masks the trace and sends no image when there is no screenshot", () => {
    const messages = buildJudgeMessages({
      task: "Log in",
      result: "Logged in.",
      success: true,
      finalUrl: "",
      steps: [step(0, { action: { action: "evaluate", code: "x" }, output: "token=hunter2" })],
      mask: (text) => text.replaceAll("hunter2", "***"),
    });
    const parts = messages[1].content as Array<{ type: string; text?: string }>;
    expect(parts).toHaveLength(1);
    expect(parts[0].text).toContain("token=***");
    expect(parts[0].text).not.toContain("hunter2");
  });

  it("keeps only the last 60 steps of a long run", () => {
    const steps = Array.from({ length: 75 }, (_, i) => step(i, {}));
    const messages = buildJudgeMessages({ task: "t", result: "r", success: false, finalUrl: "", steps });
    const text = (messages[1].content as Array<{ text?: string }>)[0].text ?? "";
    expect(text).toContain("Steps (the first 15 are not shown):");
    expect(text).not.toMatch(/^15\. /m);
    expect(text).toMatch(/^16\. /m);
  });
});

describe("searchResultLines", () => {
  it("keeps one title and URL per result", () => {
    const raw =
      "Answer: 42\n\n---\nTitle: First result page\nURL: https://a.example/1\nSnippet: text\n\n---\nTitle: Second result page\nURL: https://b.example/2\nSnippet: more\n";
    expect(searchResultLines(raw)).toBe(
      "1. First result page — https://a.example/1\n2. Second result page — https://b.example/2",
    );
  });

  it("passes through text with no results in it", () => {
    expect(searchResultLines("No results found.")).toBe("No results found.");
  });
});
