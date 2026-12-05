import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@agentium/core";
import { CostTracker, EventBus } from "@agentium/core";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod/v3";
import { z as z4 } from "zod/v4";
import { BrowserAgent } from "../browser-agent.js";
import { CredentialVault } from "../credential-vault.js";
import type { BrowserAction, BrowserAgentConfig, BrowserDialog } from "../types.js";

// BrowserAgent against a scripted planner and a browser double. Covers what
// the options added in 4.14 do to the loop; real-browser behaviour is in
// real-browser.test.ts.

const browser = vi.hoisted(() => {
  const state = {
    url: "https://example.test/",
    tabs: [{ id: "tab-0", url: "https://example.test/", active: true }],
    opened: [] as string[],
    dialog: null as { type: string; message: string } | null,
  };
  return {
    state,
    launch: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getPageInfo: vi.fn(async () => ({ url: state.url, title: "Fixture" })),
    listTabs: vi.fn(() => state.tabs.map((tab) => ({ ...tab }))),
    screenshot: vi.fn(async () => Buffer.alloc(0)),
    captchaSignals: vi.fn(async () => ({ url: state.url, text: "", frameUrls: [] })),
    pageText: vi.fn(async () => "page text long enough"),
    click: vi.fn(async (_x: number, _y: number) => {}),
    clickByIndex: vi.fn(async (_index: number) => true),
    navigate: vi.fn(async (url: string) => {
      state.url = url;
    }),
    back: vi.fn(async () => {}),
    blank: vi.fn(async () => {
      state.url = "about:blank";
    }),
    currentUrl: vi.fn(() => state.url),
    sendKeys: vi.fn(async (_keys: string) => {}),
    pressKey: vi.fn(async (_key: string) => {}),
    evaluate: vi.fn(async (_code: string) => "evaluated"),
    switchTab: vi.fn(async (tabId: string) => {
      for (const tab of state.tabs) tab.active = tab.id === tabId;
      state.url = state.tabs.find((tab) => tab.id === tabId)?.url ?? state.url;
    }),
    closeTab: vi.fn(async (tabId: string) => {
      state.tabs = state.tabs.filter((tab) => tab.id !== tabId);
    }),
    takeOpenedTabs: vi.fn(() => state.opened.splice(0)),
    waitForTab: vi.fn(async (_tabId: string) => {}),
    get currentTabId() {
      return state.tabs.find((tab) => tab.active)?.id ?? "tab-0";
    },
    activePage: { fake: "page" },
    browserContext: { fake: "context" },
    pendingDialog: vi.fn((): BrowserDialog | null => state.dialog as BrowserDialog | null),
    untilDialog: vi.fn(async (work: Promise<unknown>) => ({ value: await work })),
    dismissDialogs: vi.fn(async () => {}),
    takeNotices: vi.fn(() => []),
    takeDownloads: vi.fn(async () => []),
  };
});
vi.mock("../browser-provider.js", () => ({
  BrowserProvider: class {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: injected browser double preserves shared spies.
      return browser;
    }
  },
}));

let workspaceDir: string;
beforeEach(() => {
  vi.clearAllMocks();
  browser.state.url = "https://example.test/";
  browser.state.tabs = [{ id: "tab-0", url: "https://example.test/", active: true }];
  browser.state.opened = [];
  browser.state.dialog = null;
  workspaceDir = mkdtempSync(join(tmpdir(), "browser-agent-options-"));
});
afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

/** An agent whose planner answers with `script`, one entry per model call. */
function scripted(script: unknown[], overrides: Partial<BrowserAgentConfig<any>> = {}) {
  const generate = vi.fn(async (_messages?: unknown, _options?: Record<string, unknown>) => ({
    message: {
      role: "assistant",
      content: JSON.stringify({ action: script.shift() ?? { action: "done", result: "script ran out" } }),
    },
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    finishReason: "stop",
    raw: null,
  }));
  const model = { providerId: "fixture", modelId: "fixture-1", generate } as unknown as ModelProvider;
  const config = {
    name: "rates",
    model,
    maxSteps: 8,
    useVision: false as const,
    useDOM: false,
    waitAfterAction: 0,
    directlyOpenUrl: false,
    workspaceDir,
    ...overrides,
  };
  /** What the planner was shown on its nth call, as one string. */
  const shown = (call: number) => JSON.stringify(generate.mock.calls[call]?.[0] ?? null);
  return { agent: new BrowserAgent<any>(config), generate, shown };
}

const click: BrowserAction = { action: "click", index: 3, description: "Search" };
const Rates = z.object({
  rates: z.array(z.object({ carrier: z.string(), usd: z.number() })).min(1),
});

describe("structuredOutput", () => {
  it("returns the validated value, whether the answer came as JSON, JSON text or text encoded twice", async () => {
    const value = { rates: [{ carrier: "MSC", usd: 1820 }] };
    for (const result of [value, JSON.stringify(value), JSON.stringify(JSON.stringify(value))]) {
      const { agent } = scripted([{ action: "done", result }], { structuredOutput: Rates });
      const output = await agent.run("Get rates");
      expect(output).toMatchObject({ success: true, structured: value, result: JSON.stringify(value) });
      expect(output.structuredError).toBeUndefined();
    }
  });

  it("refuses an answer that does not match, names the wrong fields, and accepts the corrected one", async () => {
    const { agent, shown, generate } = scripted(
      [
        { action: "done", result: { rates: [{ carrier: "MSC", usd: "1,820" }] } },
        { action: "done", result: { rates: [{ carrier: "MSC", usd: 1820 }] } },
      ],
      { structuredOutput: Rates },
    );
    const output = await agent.run("Get rates");
    expect(output.success).toBe(true);
    expect(output.structured).toEqual({ rates: [{ carrier: "MSC", usd: 1820 }] });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(shown(1)).toContain("done refused: the result does not match the required schema. rates.0.usd:");
    // The refused attempt is on the record as a failed step.
    expect(output.steps).toHaveLength(1);
    expect(output.steps[0]).toMatchObject({ ok: false, action: { action: "done" } });
    expect(output.steps[0].output).toContain("rates.0.usd");
  });

  it("ends as a failure with the issues once the retries run out", async () => {
    const bad = { action: "done" as const, result: "Rates are on the page." };
    const { agent, generate } = scripted([bad, bad, bad], { structuredOutput: Rates, structuredOutputRetries: 1 });
    const output = await agent.run("Get rates");
    expect(generate).toHaveBeenCalledTimes(2);
    expect(output.success).toBe(false);
    expect(output.structured).toBeUndefined();
    expect(output.result).toBe("Rates are on the page.");
    expect(output.structuredError?.message).toContain("done refused");
    expect(output.structuredError?.issues.length).toBeGreaterThan(0);
  });

  it("leaves structured unset when the run fails or runs out of steps", async () => {
    const failed = await scripted([{ action: "fail", reason: "Login wall" }], { structuredOutput: Rates }).agent.run(
      "x",
    );
    expect(failed).toMatchObject({ success: false, result: "Login wall" });
    expect(failed.structured).toBeUndefined();
    expect(failed.structuredError).toBeUndefined();

    const spent = await scripted([click, click], { structuredOutput: Rates, maxSteps: 1, maxRepeats: 9 }).agent.run(
      "x",
    );
    expect(spent.success).toBe(false);
    expect(spent.structured).toBeUndefined();
  });

  it("tells the planner the schema and gives it room to answer", async () => {
    const { agent, generate, shown } = scripted([{ action: "done", result: { rates: [{ carrier: "A", usd: 1 }] } }], {
      structuredOutput: Rates,
    });
    await agent.run("Get rates");
    expect(shown(0)).toContain("Final answer format");
    expect(shown(0)).toContain("carrier");
    expect(generate.mock.calls[0][1]).toMatchObject({ maxTokens: 4096, temperature: 0.1, responseFormat: "json" });
  });

  it("takes a schema for one run, typed by that schema, including a Zod 4 schema", async () => {
    const Count = z4.object({ count: z4.number() });
    const { agent } = scripted([{ action: "done", result: { count: 4 } }]);
    const output = await agent.run("Count rows", { structuredOutput: Count });
    expect(output.structured).toEqual({ count: 4 });

    const plain = await scripted([{ action: "done", result: "four" }]).agent.run("Count rows");
    expect(plain).toMatchObject({ success: true, result: "four" });
    expect(plain.structured).toBeUndefined();
  });

  it("accepts plain text for a schema that wants text, and masks vault values in the answer", async () => {
    const text = await scripted([{ action: "done", result: "2024" }], { structuredOutput: z.string() }).agent.run("x");
    expect(text.structured).toBe("2024");

    const credentials = new CredentialVault({ token: "s3cr3t-value" });
    const masked = await scripted([{ action: "done", result: { note: "token is s3cr3t-value" } }], {
      structuredOutput: z.object({ note: z.string() }),
      credentials,
    }).agent.run("x");
    expect(masked.structured).toEqual({ note: "token is {{token}}" });
    expect(masked.result).not.toContain("s3cr3t-value");
  });

  it("is refused with the Jev planner, and its answer is what asTool returns", async () => {
    expect(() => scripted([], { structuredOutput: Rates, planner: "jev" })).toThrow('needs the "vision" planner');
    const { agent } = scripted([{ action: "done", result: { rates: [{ carrier: "A", usd: 1 }] } }], {
      structuredOutput: Rates,
    });
    const tool = agent.asTool();
    await expect(tool.execute({ task: "Get rates" }, undefined as never)).resolves.toBe(
      '{"rates":[{"carrier":"A","usd":1}]}',
    );
  });
});

describe("structured typing", () => {
  const model = {} as ModelProvider;
  type Output<T extends { run: (...args: never[]) => unknown }> = Awaited<ReturnType<T["run"]>>;

  it("types structured from the agent's schema, or as unknown without one", () => {
    const typed = new BrowserAgent({ name: "typed", model, structuredOutput: Rates });
    expectTypeOf<Output<typeof typed>["structured"]>().toEqualTypeOf<
      { rates: { carrier: string; usd: number }[] } | undefined
    >();

    const plain = new BrowserAgent({ name: "plain", model });
    expectTypeOf<Output<typeof plain>["structured"]>().toEqualTypeOf<unknown>();

    // Code written for 4.13 keeps compiling: an untyped config, and a typed agent where a plain one is expected.
    const config: BrowserAgentConfig = { name: "config", model };
    const fromConfig: BrowserAgent = new BrowserAgent(config);
    const widened: BrowserAgent = typed;
    expect([fromConfig.name, widened.name]).toEqual(["config", "typed"]);
  });

  it("types structured from a schema passed to one run", () => {
    const plain = new BrowserAgent({ name: "plain", model });
    const Count = z4.object({ count: z4.number() });
    const perRun = () => plain.run("Count rows", { structuredOutput: Count });
    expectTypeOf<Awaited<ReturnType<typeof perRun>>["structured"]>().toEqualTypeOf<{ count: number } | undefined>();
  });
});

describe("checkpoints", () => {
  const save = (name: string, value: unknown): BrowserAction => ({ action: "checkpoint", name, value });

  it("returns every checkpoint in order and emits an event for each", async () => {
    const eventBus = new EventBus();
    const events: unknown[] = [];
    eventBus.on("browser.checkpoint", (event) => events.push(event));
    const { agent } = scripted(
      [save("msc", { usd: 1 }), click, save("cma", { usd: 2 }), { action: "fail", reason: "x" }],
      {
        eventBus,
      },
    );
    const output = await agent.run("Get rates");
    expect(output.success).toBe(false);
    expect(output.checkpoint).toEqual({ usd: 2 });
    expect(output.checkpoints.map(({ name, value, step }) => ({ name, value, step }))).toEqual([
      { name: "msc", value: { usd: 1 }, step: 0 },
      { name: "cma", value: { usd: 2 }, step: 2 },
    ]);
    expect(output.checkpoints[0].at).toBeInstanceOf(Date);
    expect(events).toEqual([
      { name: "msc", value: { usd: 1 }, step: 0 },
      { name: "cma", value: { usd: 2 }, step: 2 },
    ]);
    expect(output.steps[2].action).toMatchObject({ action: "checkpoint", name: "cma" });
  });

  it("refuses a value that does not match checkpointSchema, saves nothing, and does not use up maxFailures", async () => {
    const bad = save("rates", { usd: "cheap" });
    const { agent, shown } = scripted([bad, bad, bad, save("rates", { usd: 5 }), { action: "done", result: "ok" }], {
      checkpointSchema: z.object({ usd: z.number() }),
      maxFailures: 1,
      maxRepeats: 9,
    });
    const output = await agent.run("Get rates");
    expect(output.success).toBe(true);
    expect(output.checkpoints).toHaveLength(1);
    expect(output.checkpoint).toEqual({ usd: 5 });
    expect(output.steps[0]).toMatchObject({ ok: false });
    expect(shown(1)).toContain("checkpoint refused: the value does not match the required schema. usd:");
    expect(shown(0)).toContain("Checkpoint format");
    expect(JSON.parse(readFileSync(join(workspaceDir, "rates.json"), "utf8"))).toEqual({ usd: 5 });
  });

  it("is an empty list when nothing was saved, and survives a run that ends in an error", async () => {
    const none = await scripted([{ action: "done", result: "ok" }]).agent.run("x");
    expect(none.checkpoints).toEqual([]);
    expect(existsSync(join(workspaceDir, "rates.json"))).toBe(false);

    const controller = new AbortController();
    const { agent, generate } = scripted([save("partial", [1, 2])]);
    generate.mockImplementationOnce(async () => {
      controller.abort();
      return {
        message: { role: "assistant", content: "{}" },
        usage: undefined,
        finishReason: "stop",
        raw: null,
      } as never;
    });
    const aborted = await agent.run("x", { signal: controller.signal });
    expect(aborted.success).toBe(false);
    expect(aborted.checkpoints).toEqual([]);

    const broken = scripted([save("partial", [1, 2]), click]);
    browser.clickByIndex.mockRejectedValueOnce(new Error("boom"));
    browser.getPageInfo.mockResolvedValueOnce({ url: "https://example.test/", title: "Fixture" });
    browser.getPageInfo.mockRejectedValueOnce(new Error("page crashed"));
    const crashed = await broken.agent.run("x");
    expect(crashed.result).toContain("page crashed");
    expect(crashed.checkpoints.map((c) => c.value)).toEqual([[1, 2]]);
  });
});

describe("action hooks", () => {
  it("lets beforeAction refuse an action and tells the planner why", async () => {
    const beforeAction = vi.fn((_ctx, action: BrowserAction) =>
      action.action === "click" ? { refuse: "Do not search yet: fill the port first." } : undefined,
    );
    const { agent, shown } = scripted([click, { action: "done", result: "ok" }], { hooks: { beforeAction } });
    const output = await agent.run("Get rates");
    expect(browser.clickByIndex).not.toHaveBeenCalled();
    expect(output.steps[0]).toMatchObject({ ok: false, output: "Do not search yet: fill the port first." });
    expect(shown(1)).toContain("(refused: Do not search yet: fill the port first.)");
    // Seen by the hook: the click, then `done`.
    expect(beforeAction.mock.calls.map(([ctx, action]) => [ctx.source, ctx.step, action.action])).toEqual([
      ["model", 0, "click"],
      ["model", 1, "done"],
    ]);
    expect(beforeAction.mock.calls[0][0].page).toBe(browser.activePage);
    expect(beforeAction.mock.calls[0][0].browser.url()).toBe("https://example.test/");
  });

  it("lets beforeAction replace an action, and checks the replacement against blockActions", async () => {
    const replaced = scripted([click, { action: "done", result: "ok" }], {
      hooks: {
        beforeAction: (_ctx, action) => (action.action === "click" ? { replace: { ...action, index: 9 } } : undefined),
      },
    });
    const output = await replaced.agent.run("x");
    expect(browser.clickByIndex).toHaveBeenCalledWith(9);
    expect(output.steps[0].action).toMatchObject({ index: 9 });
    expect(replaced.shown(1)).toContain("a hook replaced this action with");

    vi.clearAllMocks();
    const blocked = scripted([click, { action: "done", result: "ok" }], {
      hooks: {
        beforeAction: (_ctx, action) => (action.action === "click" ? { replace: { action: "back" } } : undefined),
      },
      blockActions: [{ action: "back", message: "Never go back on this site." }],
    });
    const second = await blocked.agent.run("x");
    expect(browser.back).not.toHaveBeenCalled();
    expect(second.steps[0]).toMatchObject({ ok: false, output: "Never go back on this site." });
  });

  it("can hold back done until the hook is satisfied", async () => {
    let carriers = 1;
    const { agent, shown } = scripted(
      [
        { action: "done", result: "one carrier" },
        { action: "done", result: "two carriers" },
      ],
      {
        hooks: {
          beforeAction: (_ctx, action) =>
            action.action === "done" && carriers++ < 2 ? { refuse: "Only 1 of 2 carriers collected." } : undefined,
        },
      },
    );
    const output = await agent.run("x");
    expect(output).toMatchObject({ success: true, result: "two carriers" });
    expect(shown(1)).toContain("Only 1 of 2 carriers collected.");
  });

  it("lets afterAction change what the planner reads, and counts ok: false as a failure", async () => {
    const afterAction = vi.fn(async (_ctx, _action, outcome) => ({
      ...outcome,
      output: "The rate table has 12 rows.",
    }));
    const first = scripted([click, { action: "done", result: "ok" }], { hooks: { afterAction } });
    const output = await first.agent.run("x");
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(afterAction.mock.calls[0][2]).toMatchObject({ ok: true });
    expect(output.steps[0]).toMatchObject({ ok: true, output: "The rate table has 12 rows." });
    expect(first.shown(1)).toContain("(The rate table has 12 rows.)");

    // Failures add up within one planner step, as they do for an action that throws.
    const hooks = { afterAction: () => ({ ok: false, error: "The page shows a session-expired banner." }) };
    const failing = scripted([[click, click, click]], { hooks, maxFailures: 1, maxRepeats: 9 });
    const second = await failing.agent.run("x");
    expect(second.success).toBe(false);
    expect(second.result).toContain("failed 2 times. Last error: The page shows a session-expired banner.");

    const told = scripted([click, { action: "done", result: "ok" }], { hooks });
    await told.agent.run("x");
    expect(told.shown(1)).toContain("(error: The page shows a session-expired banner.)");
  });

  it("treats a hook that throws as a failed action, and hands afterAction the error of a failed one", async () => {
    const thrower = scripted([click, { action: "done", result: "ok" }], {
      hooks: {
        beforeAction: (_ctx, action) => {
          if (action.action === "click") throw new Error("hook bug");
        },
      },
    });
    const output = await thrower.agent.run("x");
    expect(output.success).toBe(true);
    expect(output.steps[0]).toMatchObject({ ok: false });
    expect(thrower.shown(1)).toContain("(error: beforeAction hook failed: hook bug)");

    const afterAction = vi.fn((_ctx, _action, _outcome) => ({ ok: true, output: "Recovered by reloading." }));
    const recovering = scripted([click, { action: "done", result: "ok" }], { hooks: { afterAction }, maxFailures: 0 });
    browser.clickByIndex.mockRejectedValueOnce(new Error("element detached"));
    const second = await recovering.agent.run("x");
    expect(afterAction.mock.calls[0][2]).toEqual({ ok: false, error: "element detached" });
    expect(second.success).toBe(true);
    expect(second.steps[0]).toMatchObject({ ok: true, output: "Recovered by reloading." });
  });

  it("blocks actions by rule: every action of a type, a pattern on the summary, or a function", async () => {
    const { agent, shown } = scripted(
      [
        { action: "back" },
        { action: "navigate", url: "https://example.test/logout" },
        { action: "send_keys", keys: "Control+W" },
        { action: "navigate", url: "https://example.test/rates" },
        { action: "done", result: "ok" },
      ],
      {
        blockActions: [
          { action: "back", message: "Back loses the form." },
          { action: "navigate", match: /logout/g, message: "Stay signed in." },
          {
            action: "send_keys",
            match: (a) => a.action === "send_keys" && a.keys.includes("W"),
            message: "No closing.",
          },
        ],
      },
    );
    const output = await agent.run("x");
    expect(output.success).toBe(true);
    expect(browser.back).not.toHaveBeenCalled();
    expect(browser.sendKeys).not.toHaveBeenCalled();
    expect(browser.navigate.mock.calls).toEqual([["https://example.test/rates"]]);
    expect(output.steps.map((step) => step.ok)).toEqual([false, false, false, true]);
    expect(shown(1)).toContain("(refused: Back loses the form.)");
    expect(shown(2)).toContain("(refused: Stay signed in.)");
    expect(shown(3)).toContain("(refused: No closing.)");
  });

  it("refuses fail when allowFail is false, and says so in the prompt", async () => {
    const { agent, shown } = scripted(
      [
        { action: "fail", reason: "Too hard" },
        { action: "done", result: "partial" },
      ],
      {
        allowFail: false,
      },
    );
    const output = await agent.run("x");
    expect(output).toMatchObject({ success: true, result: "partial" });
    expect(shown(0)).toContain("No fail action");
    expect(shown(1)).toContain("(refused: fail is turned off for this agent.");

    const normal = scripted([{ action: "fail", reason: "Too hard" }]);
    expect(await normal.agent.run("x")).toMatchObject({ success: false, result: "Too hard" });
    expect(normal.shown(0)).not.toContain("No fail action");
  });

  it("runs beforeRun and afterRun around a run, and onError in place of afterRun when it breaks", async () => {
    const order: string[] = [];
    const hooks = {
      beforeRun: vi.fn(async () => void order.push("beforeRun")),
      afterRun: vi.fn(async () => void order.push("afterRun")),
      onError: vi.fn(async () => void order.push("onError")),
    };
    const ok = scripted([{ action: "done", result: "ok" }], { hooks });
    const output = await ok.agent.run("x");
    expect(order).toEqual(["beforeRun", "afterRun"]);
    expect(hooks.afterRun.mock.calls[0]).toEqual([expect.objectContaining({ runId: expect.any(String) }), output]);

    order.length = 0;
    browser.launch.mockRejectedValueOnce(new Error("no browser"));
    const broken = await scripted([], { hooks }).agent.run("x");
    expect(broken.result).toBe("Error: no browser");
    expect(order).toEqual(["beforeRun", "onError"]);
    expect((hooks.onError.mock.calls[0] as unknown[])[1]).toBeInstanceOf(Error);
  });
});

describe("followNewTabs", () => {
  const openTab = (url: string) => () => {
    browser.state.tabs.push({ id: "tab-1", url, active: false });
    browser.state.opened.push("tab-1");
    return Promise.resolve(true);
  };

  it("switches to the tab an action opened and tells the planner which tab it left", async () => {
    browser.clickByIndex.mockImplementationOnce(openTab("https://example.test/quote/77"));
    const { agent, shown } = scripted([[click, click], { action: "done", result: "ok" }], { followNewTabs: true });
    const output = await agent.run("x");
    expect(browser.waitForTab).toHaveBeenCalledWith("tab-1");
    expect(browser.switchTab).toHaveBeenCalledWith("tab-1");
    const note =
      "This action opened tab-1 at https://example.test/quote/77. It is now the active tab; the previous tab is tab-0.";
    expect(output.steps[0].output).toBe(note);
    expect(shown(1)).toContain(note);
    // The page changed, so the second click of that step was not run blind.
    expect(browser.clickByIndex).toHaveBeenCalledTimes(1);
    expect(output.finalUrl).toBe("https://example.test/quote/77");
  });

  it("closes a new tab on a host the run may not visit", async () => {
    browser.clickByIndex.mockImplementationOnce(openTab("https://ads.example/promo"));
    const { agent, shown } = scripted([click, { action: "done", result: "ok" }], {
      followNewTabs: true,
      allowedDomains: ["example.test"],
    });
    await agent.run("x");
    expect(browser.closeTab).toHaveBeenCalledWith("tab-1");
    expect(browser.switchTab).not.toHaveBeenCalled();
    expect(shown(1)).toContain(
      "This action opened a new tab, which was closed. Blocked: ads.example is not in allowedDomains.",
    );
  });

  it("stays on the current tab by default", async () => {
    browser.clickByIndex.mockImplementationOnce(openTab("https://example.test/quote/77"));
    const { agent } = scripted([click, { action: "done", result: "ok" }]);
    const output = await agent.run("x");
    expect(browser.takeOpenedTabs).not.toHaveBeenCalled();
    expect(browser.switchTab).not.toHaveBeenCalled();
    expect(output.steps[0].output).toBeUndefined();
  });
});

describe("setup and initialActions", () => {
  it("runs setup after the start URL and before initialActions, and passes its note to the planner", async () => {
    const order: string[] = [];
    browser.navigate.mockImplementation(async (url: string) => {
      order.push(`navigate ${url}`);
      browser.state.url = url;
    });
    browser.sendKeys.mockImplementation(async (keys: string) => void order.push(`keys ${keys}`));
    const fill = vi.fn(async (_value: string) => {});
    const { agent, shown } = scripted([{ action: "done", result: "ok" }], {
      startUrl: "https://example.test/login",
      credentials: new CredentialVault({ password: "hunter2" }),
      initialActions: [{ action: "send_keys", keys: "Escape" }],
      setup: async ({ page, context, browser: controls, typeCredential }) => {
        order.push(`setup at ${controls.url()}`);
        expect(page).toBe(browser.activePage);
        expect(context).toBe(browser.browserContext);
        await typeCredential({ fill } as never, "{{password}}");
        await expect(typeCredential({ fill } as never, "otp")).rejects.toThrow('No credential named "otp"');
        return { note: "Signed in with hunter2 and opened the rates form." };
      },
    });
    const output = await agent.run("Get rates");
    expect(order).toEqual([
      "navigate https://example.test/login",
      "setup at https://example.test/login",
      "keys Escape",
    ]);
    expect(fill).toHaveBeenCalledWith("hunter2");
    expect(shown(0)).toContain("(setup: Signed in with {{password}} and opened the rates form.)");
    expect(output.initialActions).toEqual([{ action: { action: "send_keys", keys: "Escape" }, ok: true }]);
    browser.navigate.mockReset();
    browser.sendKeys.mockReset();
  });

  it("ends the run when setup throws, without calling the planner", async () => {
    const { agent, generate } = scripted([], {
      credentials: new CredentialVault({ password: "hunter2" }),
      setup: async () => {
        throw new Error("Login rejected hunter2");
      },
    });
    const output = await agent.run("x");
    expect(output).toMatchObject({ success: false, result: "setup failed: Login rejected {{password}}" });
    expect(generate).not.toHaveBeenCalled();
    expect(output.checkpoints).toEqual([]);
  });

  it("skips setup on a reused keepAlive browser unless setupOnReuse is on", async () => {
    for (const [setupOnReuse, calls] of [
      [false, 1],
      [true, 2],
    ] as const) {
      const setup = vi.fn(async () => {});
      const { agent } = scripted(
        [
          { action: "done", result: "one" },
          { action: "done", result: "two" },
        ],
        {
          keepAlive: true,
          setup,
          setupOnReuse,
        },
      );
      await agent.run("first");
      await agent.run("second");
      expect(setup).toHaveBeenCalledTimes(calls);
      await agent.close();
    }
  });

  it("reports how each initial action ended, through the same hooks as the planner's actions", async () => {
    browser.clickByIndex.mockRejectedValueOnce(new Error("no such element"));
    const beforeAction = vi.fn((_ctx, _action) => undefined);
    const { agent, generate } = scripted([{ action: "done", result: "ok" }], {
      initialActions: [click, { action: "send_keys", keys: "Escape" }],
      hooks: { beforeAction },
    });
    const output = await agent.run("x");
    expect(output.success).toBe(true);
    expect(output.initialActions).toEqual([
      { action: click, ok: false, error: "no such element" },
      { action: { action: "send_keys", keys: "Escape" }, ok: true },
    ]);
    expect(beforeAction.mock.calls.map(([ctx]) => ctx.source)).toEqual(["initialAction", "initialAction", "model"]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(output.steps).toEqual([]);
  });

  it('stops at the first failed initial action with initialActionsPolicy: "stop"', async () => {
    browser.clickByIndex.mockRejectedValueOnce(new Error("no such element"));
    const { agent, generate } = scripted([], {
      initialActions: [click, { action: "send_keys", keys: "Escape" }],
      initialActionsPolicy: "stop",
    });
    const output = await agent.run("x");
    expect(output.success).toBe(false);
    expect(output.result).toMatch(/^Initial action 1 \(.+\) failed: no such element$/);
    expect(output.initialActions).toHaveLength(1);
    expect(browser.sendKeys).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("leaves initialActions off the result when none are configured", async () => {
    const output = await scripted([{ action: "done", result: "ok" }]).agent.run("x");
    expect("initialActions" in output).toBe(false);
  });
});

describe("model options, costs and logging", () => {
  it("sends the planner the configured options, and the 4.13 ones when none are set", async () => {
    const tuned = scripted([{ action: "done", result: "ok" }], {
      temperature: 0,
      maxTokens: 6000,
      reasoning: { enabled: true, effort: "low" },
      providerOptions: { serviceTier: "priority" },
    });
    await tuned.agent.run("x");
    expect(tuned.generate.mock.calls[0][1]).toEqual({
      temperature: 0,
      maxTokens: 6000,
      apiKey: undefined,
      signal: undefined,
      responseFormat: "json",
      reasoning: { enabled: true, effort: "low" },
      providerOptions: { serviceTier: "priority" },
    });

    const plain = scripted([{ action: "done", result: "ok" }]);
    await plain.agent.run("x");
    expect(plain.generate.mock.calls[0][1]).toEqual({
      temperature: 0.1,
      maxTokens: 1024,
      apiKey: undefined,
      signal: undefined,
      responseFormat: "json",
    });
  });

  it("tells the planner when its response was cut off at the token limit", async () => {
    const { agent, generate, shown } = scripted([{ action: "done", result: "ok" }]);
    generate.mockImplementationOnce(async () => ({
      message: { role: "assistant", content: '{"action":{"action":"done","result":"Rates: MSC 18' },
      usage: { promptTokens: 10, completionTokens: 1024, totalTokens: 1034 },
      finishReason: "length",
      raw: null,
    }));
    const output = await agent.run("x");
    expect(output.success).toBe(true);
    expect(shown(1)).toContain("cut off at the output-token limit");
  });

  it("reports the run's costs when a cost tracker is set, and warns once about unpriced calls", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { agent } = scripted([click, { action: "done", result: "ok" }, { action: "done", result: "ok" }], {
      costTracker: new CostTracker(),
      logger,
    });
    const output = await agent.run("x");
    expect(output.costs).toMatchObject({ status: "available", attemptCount: 2 });
    await agent.run("again");
    const unpriced = logger.warn.mock.calls.filter(([message]) => String(message).includes("could not be priced"));
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0][1]).toEqual({ model: "fixture-1" });

    const untracked = await scripted([{ action: "done", result: "ok" }]).agent.run("x");
    expect(untracked.costs).toBeUndefined();
  });

  it("sends every log line to a custom logger with the agent's name, whatever logLevel says", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { agent } = scripted([click, { action: "done", result: "The answer." }], { logger, logLevel: "silent" });
    await agent.run("x");
    const info = logger.info.mock.calls.map(([message]) => message);
    expect(info[0]).toBe("[BrowserAgent:rates] Launching browser");
    expect(info).toContain("[BrowserAgent:rates] Step 2.1: Done: The answer.");
    expect(logger.debug).toHaveBeenCalledWith("[BrowserAgent:rates] Calling planner", expect.any(Object));
  });

  it("shortens or drops the done result in logs with logDoneResult, and by default for structured answers", async () => {
    const lastStep = async (overrides: Partial<BrowserAgentConfig<any>>, result: unknown = "A long final answer") => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      await scripted([{ action: "done", result }], { logger, ...overrides }).agent.run("x");
      return logger.info.mock.calls.map(([message]) => String(message)).find((message) => message.includes("Step 1.1"));
    };
    expect(await lastStep({})).toBe("[BrowserAgent:rates] Step 1.1: Done: A long final answer");
    expect(await lastStep({ logDoneResult: false })).toBe("[BrowserAgent:rates] Step 1.1: Done");
    expect(await lastStep({ logDoneResult: 6 })).toBe("[BrowserAgent:rates] Step 1.1: Done: A long…");
    const structured = { structuredOutput: z.object({ n: z.number() }) };
    expect(await lastStep(structured, { n: 1 })).toBe("[BrowserAgent:rates] Step 1.1: Done (structured answer)");
    expect(await lastStep({ ...structured, logDoneResult: true }, { n: 1 })).toBe(
      '[BrowserAgent:rates] Step 1.1: Done: {"n":1}',
    );
  });
});
