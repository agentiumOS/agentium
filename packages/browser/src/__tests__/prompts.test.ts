import { describe, expect, it } from "vitest";
import { buildSystemPrompt, buildUserMessage, summarizeAction } from "../prompts.js";

describe("buildSystemPrompt", () => {
  it("includes viewport dimensions", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain("1280");
    expect(prompt).toContain("720");
  });

  it("includes available actions", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain("click");
    expect(prompt).toContain("type");
    expect(prompt).toContain("scroll");
    expect(prompt).toContain("navigate");
    expect(prompt).toContain("done");
    expect(prompt).toContain("fail");
  });

  it("tells the planner not to click captcha widgets", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain("Do NOT click reCAPTCHA, hCaptcha, or Cloudflare challenge widgets");
  });

  it("includes extra instructions when provided", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, "Focus on accessibility");
    expect(prompt).toContain("Focus on accessibility");
  });

  it("includes credential keys section when provided", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, undefined, ["email", "password"]);
    expect(prompt).toContain("Secure Credentials");
    expect(prompt).toContain("{{email}}");
    expect(prompt).toContain("{{password}}");
  });

  it("does not include credential section when keys are empty", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, undefined, []);
    expect(prompt).not.toContain("Secure Credentials");
  });
});

describe("buildUserMessage", () => {
  it("includes task and URL", () => {
    const msg = buildUserMessage("Find prices", "https://example.com", "Example", 0, []);
    expect(msg).toContain("Find prices");
    expect(msg).toContain("https://example.com");
  });

  it("includes step number (1-indexed)", () => {
    const msg = buildUserMessage("task", "url", "title", 4, []);
    expect(msg).toContain("Step:** 5");
  });

  it("includes action history", () => {
    const msg = buildUserMessage("task", "url", "title", 1, ["Clicked button", "Typed hello"]);
    expect(msg).toContain("Clicked button");
    expect(msg).toContain("Typed hello");
  });

  it("includes DOM snapshot when provided", () => {
    const msg = buildUserMessage("task", "url", "title", 0, [], "<dom>content</dom>");
    expect(msg).toContain("<dom>content</dom>");
  });
});

describe("summarizeAction", () => {
  it("summarizes click action (coordinate)", () => {
    expect(summarizeAction({ action: "click", x: 100, y: 200, description: "button" })).toContain("Clicked");
  });

  it("summarizes click action (indexed)", () => {
    const out = summarizeAction({ action: "click", index: 7, description: "the 'Cheapest' tab" });
    expect(out).toContain("[7]");
    expect(out).toContain("Cheapest");
  });

  it("summarizes type action (indexed)", () => {
    const out = summarizeAction({ action: "type", index: 3, text: "hello" });
    expect(out).toContain("[3]");
    expect(out).toContain("hello");
  });

  it("summarizes find_text / send_keys / select_dropdown / extract / tool / search / tabs", () => {
    expect(summarizeAction({ action: "find_text", text: "Annual" })).toContain("Annual");
    expect(summarizeAction({ action: "send_keys", keys: "Tab Enter" })).toContain("Tab Enter");
    expect(summarizeAction({ action: "select_dropdown", index: 2, text: "US" })).toContain('"US"');
    expect(summarizeAction({ action: "extract", query: "prices" })).toContain("prices");
    expect(summarizeAction({ action: "tool", name: "get_2fa" })).toContain("get_2fa");
    expect(summarizeAction({ action: "search", query: "cats", engine: "google" })).toContain("cats");
    expect(summarizeAction({ action: "switch_tab", tabId: "tab-2" })).toContain("tab-2");
    expect(summarizeAction({ action: "search_page", pattern: "Total" })).toContain("Total");
    expect(summarizeAction({ action: "find_elements", selector: "a" })).toContain("a");
    expect(summarizeAction({ action: "navigate", url: "https://x.com", newTab: true })).toContain("new tab");
  });

  it("summarizes done action", () => {
    expect(summarizeAction({ action: "done", result: "Task complete" })).toContain("Task complete");
  });

  it("summarizes fail action", () => {
    expect(summarizeAction({ action: "fail", reason: "Page not found" })).toContain("Page not found");
  });

  it("falls back to JSON for unknown actions", () => {
    const result = summarizeAction({ action: "custom", data: 42 });
    expect(result).toContain("custom");
  });
});

describe("buildSystemPrompt (new options)", () => {
  it("advertises indexed click as preferred", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain("click — by index (preferred)");
    expect(prompt).toContain('"index"');
  });

  it("lists new actions: find_text, send_keys, select_dropdown, upload_file, extract, search, tabs, inspect", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain("find_text");
    expect(prompt).toContain("send_keys");
    expect(prompt).toContain("select_dropdown");
    expect(prompt).toContain("upload_file");
    expect(prompt).toContain("extract");
    expect(prompt).toContain('"action": "search"');
    expect(prompt).toContain("switch_tab");
    expect(prompt).toContain("search_page");
    expect(prompt).toContain("find_elements");
  });

  it("includes evaluate action only when allowEvaluate is set", () => {
    const off = buildSystemPrompt({ width: 1280, height: 720 });
    expect(off).not.toContain("### evaluate");
    const on = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, { allowEvaluate: true });
    expect(on).toContain("### evaluate");
  });

  it("always documents dialog and checkpoint", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain('{ "action": "dialog", "accept": true }');
    expect(prompt).toContain('"action": "checkpoint"');
  });

  it("documents frameUrl with evaluate, and cdp only when allowCdp is set", () => {
    const off = buildSystemPrompt({ width: 1280, height: 720 });
    expect(off).not.toContain("frameUrl");
    expect(off).not.toContain("### cdp");
    const on = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, {
      allowEvaluate: true,
      allowCdp: true,
    });
    expect(on).toContain('"frameUrl": "checkout.example.com"');
    expect(on).toContain("### cdp");
  });

  it("documents axId only when the observation carries an accessibility snapshot", () => {
    const dom = buildSystemPrompt({ width: 1280, height: 720 });
    expect(dom).not.toContain("axId");
    expect(dom).toContain("DOM snapshot");
    const both = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, { observation: "both" });
    expect(both).toContain('"axId": <id>');
    expect(both).toContain("DOM snapshot");
    const ax = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, { observation: "ax" });
    expect(ax).toContain('"axId": <id>');
    expect(ax).not.toContain('(the "DOM snapshot")');
  });

  it("describes search as an API lookup when webSearch is set", () => {
    const serp = buildSystemPrompt({ width: 1280, height: 720 });
    expect(serp).toContain("opens a search-engine results page");
    const api = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, { webSearch: true });
    expect(api).toContain("The page does not change");
    expect(api).not.toContain("opens a search-engine results page");
  });

  it("lists registered custom tools when provided", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, {
      tools: [
        {
          name: "get_2fa",
          description: "Fetch the current 2FA code",
          parameters: { _def: {} } as any,
          execute: async () => "123456",
        },
      ],
    });
    expect(prompt).toContain("get_2fa");
    expect(prompt).toContain("Fetch the current 2FA code");
  });

  it("honors overrideSystemMessage but still appends credentials + format", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, undefined, ["email"], {
      overrideSystemMessage: "You are a TOTALLY CUSTOM agent.",
    });
    expect(prompt).toContain("You are a TOTALLY CUSTOM agent.");
    expect(prompt).toContain("{{email}}");
    expect(prompt).toContain("Response Format");
  });

  it("notes vision disabled when useVision=false", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, { useVision: false });
    expect(prompt.toLowerCase()).toContain("vision is disabled");
  });

  it("requests the structured thinking envelope when useThinking=true (default)", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 });
    expect(prompt).toContain('"thinking"');
    expect(prompt).toContain('"evaluation_previous_goal"');
    expect(prompt).toContain('"memory"');
    expect(prompt).toContain('"next_goal"');
    expect(prompt).toContain('"action"');
  });

  it("requests raw-action format when useThinking=false (flash mode)", () => {
    const prompt = buildSystemPrompt({ width: 1280, height: 720 }, undefined, undefined, { useThinking: false });
    expect(prompt).not.toContain('"thinking"');
    expect(prompt).not.toContain('"evaluation_previous_goal"');
    expect(prompt).toContain("single action object");
  });
});

describe("buildUserMessage (v2.2 additions)", () => {
  it("includes scroll context (pages above/below, hidden interactive count)", () => {
    const msg = buildUserMessage("task", "https://x", "Title", 0, [], "[1] [10,10] button: 'X'", undefined, {
      pagesAbove: 1,
      pagesBelow: 3,
      totalInteractive: 42,
      hiddenInteractive: 18,
    });
    expect(msg).toContain("Page stats");
    expect(msg).toContain("42 interactive elements");
    expect(msg).toContain("18 hidden");
    expect(msg).toContain("1 page above");
    expect(msg).toContain("3 pages below");
  });

  it("flags an empty / blocked page when the DOM snapshot is empty", () => {
    const msg = buildUserMessage("task", "https://x", "T", 0, [], "");
    expect(msg).toContain("Empty page");
  });

  it("includes the runtime nudge when provided", () => {
    const msg = buildUserMessage(
      "task",
      "https://x",
      "T",
      0,
      [],
      "[1] [10,10] button: 'X'",
      undefined,
      undefined,
      "the page has not changed in 5 steps",
    );
    expect(msg).toContain("Runtime hint");
    expect(msg).toContain("not changed");
  });

  it("emits a step budget when provided", () => {
    const msg = buildUserMessage("task", "https://x", "T", 2, [], "x", undefined, undefined, undefined, {
      current: 2,
      max: 30,
    });
    expect(msg).toContain("Step:** 3 of 30");
    expect(msg).toContain("27 remaining");
  });

  it("leads with an open dialog", () => {
    const msg = buildUserMessage(
      "task",
      "https://x",
      "",
      0,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      {
        dialog: { type: "prompt", message: "Coupon code?" },
      },
    );
    expect(msg.split("\n")[0]).toBe('**⚠ A dialog is open** (prompt): "Coupon code?"');
  });

  it("includes the accessibility snapshot and child frames when given", () => {
    const msg = buildUserMessage(
      "task",
      "https://x",
      "T",
      0,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      {
        axSnapshot: '[ax1] button: "Pay"',
        frames: ["https://pay.example/card"],
      },
    );
    expect(msg).toContain("**Accessibility snapshot");
    expect(msg).toContain('[ax1] button: "Pay"');
    expect(msg).toContain("- https://pay.example/card");
  });

  it("says so when the accessibility snapshot is empty", () => {
    const msg = buildUserMessage(
      "task",
      "https://x",
      "T",
      0,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      {
        axSnapshot: "",
      },
    );
    expect(msg).toContain("**Accessibility snapshot:** no controls found");
  });

  it("summarizes the new actions", () => {
    expect(summarizeAction({ action: "click", axId: 4, description: "Pay" })).toBe("Clicked [ax4]: Pay");
    expect(summarizeAction({ action: "type", axId: 2, text: "{{email}}" })).toBe('Typed into [ax2]: "{{email}}"');
    expect(summarizeAction({ action: "dialog", accept: false })).toBe("Dismissed the dialog");
    expect(summarizeAction({ action: "cdp", method: "Page.reload" })).toBe("Sent CDP Page.reload");
    expect(summarizeAction({ action: "checkpoint", name: "rows", value: [1] })).toBe('Saved checkpoint "rows"');
    expect(summarizeAction({ action: "evaluate", code: "x", frameUrl: "pay." })).toBe('Evaluated JS in frame "pay."');
  });

  it("lists open tabs", () => {
    const msg = buildUserMessage("task", "https://x", "T", 0, [], "[1]", undefined, undefined, undefined, undefined, [
      { id: "tab-1", url: "https://a.com", active: true },
      { id: "tab-2", url: "https://b.com", active: false },
    ]);
    expect(msg).toContain("Open tabs");
    expect(msg).toContain("tab-1 (active)");
    expect(msg).toContain("tab-2");
  });
});
