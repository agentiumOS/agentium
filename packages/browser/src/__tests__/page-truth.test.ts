import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@agentium/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserAgent } from "../browser-agent.js";
import { CredentialVault } from "../credential-vault.js";
import type { BrowserAction, BrowserAgentConfig, BrowserDialog, BrowserDownload } from "../types.js";

// Browser double with just enough state to act like a page: a URL, at most
// one open dialog, and a click that can be made to hang the way a real click
// hangs while its dialog is open.
const page = vi.hoisted(() => ({
  url: "https://example.test/",
  dialog: null as { type: string; message: string } | null,
  onDialog: null as (() => void) | null,
  release: null as (() => void) | null,
  downloads: [] as Array<{ name: string; path: string; bytes: number }>,
}));

const browser = vi.hoisted(() => ({
  launch: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  getPageInfo: vi.fn(async () => ({ url: page.url, title: "Fixture" })),
  listTabs: vi.fn(() => [{ id: "tab-0", url: page.url, active: true }]),
  listFrames: vi.fn(() => ["https://pay.example.test/frame"]),
  screenshot: vi.fn(async () => Buffer.from("png")),
  captchaSignals: vi.fn(async () => ({ url: page.url, text: "", frameUrls: [] })),
  pageText: vi.fn(async () => "page text"),
  click: vi.fn(async () => {}),
  clickByAx: vi.fn(async () => true),
  typeByAx: vi.fn(async () => true),
  type: vi.fn(async () => {}),
  extractAx: vi.fn(async () => ({
    text: '[ax1] button: "Save"\n[ax2] textbox: "Email"',
    elements: [
      { id: 1, role: "button", name: "Save", backendNodeId: 11 },
      { id: 2, role: "textbox", name: "Email", backendNodeId: 12 },
    ],
  })),
  navigate: vi.fn(async (url: string) => {
    page.url = url;
  }),
  back: vi.fn(async () => {
    page.url = "https://example.test/";
  }),
  blank: vi.fn(async () => {
    page.url = "about:blank";
  }),
  currentUrl: vi.fn(() => page.url),
  evaluate: vi.fn(async () => "frame body"),
  cdp: vi.fn(async () => '{"cssLayoutViewport":{"clientWidth":1280}}'),
  pendingDialog: vi.fn((): BrowserDialog | null => page.dialog),
  answerDialog: vi.fn(async (): Promise<BrowserDialog | null> => {
    const answered = page.dialog;
    page.dialog = null;
    page.release?.();
    return answered;
  }),
  dismissDialogs: vi.fn(async () => {
    page.dialog = null;
    page.release?.();
  }),
  untilDialog: vi.fn(async (work: Promise<unknown>) => {
    const opened = new Promise<null>((resolve) => {
      page.onDialog = () => resolve(null);
      // The double's click opens its dialog before this is called; a real one opens it after.
      if (page.dialog) resolve(null);
    });
    const winner = await Promise.race([work.then((value) => ({ value })), opened]);
    if (winner) return winner;
    return {
      dialog: page.dialog,
      settled: work.then(
        () => {},
        () => {},
      ),
    };
  }),
  takeNotices: vi.fn((): string[] => []),
  takeDownloads: vi.fn(async (): Promise<BrowserDownload[]> => page.downloads),
}));

vi.mock("../browser-provider.js", () => ({
  BrowserProvider: class {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: injected browser double preserves shared spies.
      return browser;
    }
  },
}));

let workspace: string;
beforeEach(() => {
  vi.clearAllMocks();
  page.url = "https://example.test/";
  page.dialog = null;
  page.onDialog = null;
  page.release = null;
  page.downloads = [];
  workspace = mkdtempSync(join(tmpdir(), "browser-agent-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(workspace, { recursive: true, force: true });
});

/** An agent whose planner replies with `script`, one entry per model call. */
function fixture(script: Array<BrowserAction | BrowserAction[] | string>, overrides: Partial<BrowserAgentConfig> = {}) {
  const replies = [...script];
  const generate = vi.fn(async (_messages: unknown) => {
    const next = replies.shift() ?? { action: "fail", reason: "script ran out" };
    return {
      message: { role: "assistant", content: typeof next === "string" ? next : JSON.stringify({ action: next }) },
    };
  });
  const agent = new BrowserAgent({
    name: "page-truth",
    model: { providerId: "fixture", modelId: "fixture", generate } as unknown as ModelProvider,
    maxSteps: script.length,
    useVision: false,
    useDOM: false,
    solveCaptchas: false,
    waitAfterAction: 0,
    workspaceDir: workspace,
    ...overrides,
  });
  /** The user text of the nth planner call (0-based). */
  const prompt = (call: number): string => {
    const messages = generate.mock.calls[call][0] as Array<{ role: string; content: unknown }>;
    const content = messages[messages.length - 1].content as Array<{ type: string; text?: string }>;
    return content.find((part) => part.type === "text")?.text ?? "";
  };
  return { agent, generate, prompt };
}

describe("JavaScript dialogs", () => {
  it("shows an open dialog to the planner and refuses page actions until it is answered", async () => {
    page.dialog = { type: "confirm", message: "Delete 3 files?" };
    const f = fixture([
      { action: "click", x: 10, y: 10 },
      { action: "dialog", accept: true },
      { action: "done", result: "deleted" },
    ]);
    const result = await f.agent.run("Delete the files");

    expect(f.prompt(0)).toMatch(/^\*\*⚠ A dialog is open\*\* \(confirm\): "Delete 3 files\?"/);
    expect(browser.click).not.toHaveBeenCalled();
    expect(result.steps[0]).toMatchObject({ ok: false });
    expect(browser.answerDialog).toHaveBeenCalledWith(true, undefined);
    expect(result.steps[1]).toMatchObject({ ok: true, output: 'Accepted the confirm dialog "Delete 3 files?"' });
    expect(f.prompt(2)).not.toContain("A dialog is open");
    expect(result.success).toBe(true);
  });

  it("does not read a frozen page", async () => {
    page.dialog = { type: "alert", message: "Session expired" };
    const f = fixture([{ action: "dialog", accept: true }], { useVision: true });
    await f.agent.run("Read the page");
    // One planner call happened with the dialog open; the page was only read afterwards, to finish.
    expect(browser.getPageInfo.mock.invocationCallOrder[0]).toBeGreaterThan(
      browser.answerDialog.mock.invocationCallOrder[0],
    );
  });

  it("stops waiting on a click that opened a dialog and lets it finish once answered", async () => {
    let clickFinished = false;
    browser.click.mockImplementationOnce(async () => {
      page.dialog = { type: "confirm", message: "Leave checkout?" };
      page.onDialog?.();
      await new Promise<void>((resolve) => {
        page.release = resolve;
      });
      clickFinished = true;
    });
    const f = fixture([
      [
        { action: "click", x: 10, y: 10 },
        { action: "click", x: 20, y: 20 },
      ],
      { action: "dialog", accept: false },
      { action: "done", result: "stayed" },
    ]);
    const result = await f.agent.run("Go back to the cart");

    expect(result.steps[0].output).toBe(
      'A confirm dialog opened: "Leave checkout?". The page is frozen until it is answered.',
    );
    // The second click of the batch never ran: the page had changed under it.
    expect(browser.click).toHaveBeenCalledTimes(1);
    expect(f.prompt(1)).toContain("A dialog is open");
    expect(browser.answerDialog).toHaveBeenCalledWith(false, undefined);
    expect(clickFinished).toBe(true);
    expect(result.success).toBe(true);
  });

  it("dismisses a dialog nobody answered before taking the final screenshot", async () => {
    page.dialog = { type: "confirm", message: "Sure?" };
    const f = fixture([{ action: "done", result: "gave up on it" }]);
    await f.agent.run("Anything");
    expect(browser.dismissDialogs.mock.invocationCallOrder[0]).toBeLessThan(
      browser.screenshot.mock.invocationCallOrder[0],
    );
  });
});

describe("URL guard", () => {
  it("undoes a click that left the allowed hosts and tells the planner", async () => {
    browser.click.mockImplementationOnce(async () => {
      page.url = "https://evil.test/landing";
    });
    const f = fixture(
      [
        { action: "click", x: 10, y: 10 },
        { action: "done", result: "ok" },
      ],
      { allowedDomains: ["example.test"] },
    );
    const result = await f.agent.run("Click the offer");

    expect(browser.back).toHaveBeenCalledTimes(1);
    expect(result.steps[0]).toMatchObject({
      ok: false,
      output: "Blocked: evil.test is not in allowedDomains. Went back.",
    });
    expect(f.prompt(1)).toContain("(Blocked: evil.test is not in allowedDomains. Went back.)");
    expect(page.url).toBe("https://example.test/");
  });

  it("catches a redirect that lands between steps", async () => {
    const f = fixture(
      [
        { action: "wait", ms: 1 },
        { action: "done", result: "ok" },
      ],
      { prohibitedDomains: ["*.tracker.test"] },
    );
    browser.currentUrl
      .mockImplementationOnce(() => page.url) // check at the top of step 1
      .mockImplementationOnce(() => {
        // Check after the wait action passes; the redirect fires right behind it.
        setTimeout(() => {
          page.url = "https://ads.tracker.test/";
        }, 0);
        return page.url;
      });
    await f.agent.run("Wait for the page");
    expect(browser.back).toHaveBeenCalledTimes(1);
    expect(f.prompt(1)).toContain("ads.tracker.test is in prohibitedDomains");
  });

  it("does not show the planner a page that moved to a blocked host while it was being read", async () => {
    browser.getPageInfo.mockImplementationOnce(async () => {
      page.url = "https://evil.test/";
      return { url: page.url, title: "Evil" };
    });
    const f = fixture([{ action: "done", result: "ok" }], { allowedDomains: ["example.test"], maxSteps: 2 });
    await f.agent.run("Read the page");
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.prompt(0)).toContain("**Current URL:** https://example.test/");
    expect(f.prompt(0)).toContain("(Blocked: evil.test is not in allowedDomains. Went back.)");
  });

  it("opens a blank page when going back does not leave the blocked host", async () => {
    browser.click.mockImplementationOnce(async () => {
      page.url = "https://evil.test/a";
    });
    browser.back.mockImplementationOnce(async () => {
      page.url = "https://evil.test/b";
    });
    const f = fixture([{ action: "click", x: 1, y: 1 }], { allowedDomains: ["example.test"] });
    const result = await f.agent.run("Click");
    expect(browser.blank).toHaveBeenCalledTimes(1);
    expect(result.steps[0].output).toContain("Opened a blank page instead");
  });

  it.each(["http://127.0.0.1:8080/admin", "http://[::1]/", "http://2130706433/"])(
    "refuses %s when blockIpAddresses is on",
    async (url) => {
      const f = fixture([{ action: "navigate", url }], { blockIpAddresses: true });
      const result = await f.agent.run("Open the admin panel");
      expect(browser.navigate).not.toHaveBeenCalled();
      expect(result.steps[0].ok).toBe(false);
    },
  );

  it("still allows named hosts when blockIpAddresses is on", async () => {
    const f = fixture([{ action: "navigate", url: "https://example.test/docs" }], { blockIpAddresses: true });
    const result = await f.agent.run("Open the docs");
    expect(browser.navigate).toHaveBeenCalledWith("https://example.test/docs");
    expect(result.steps[0].ok).toBe(true);
  });
});

describe("evaluate and cdp", () => {
  it("refuses evaluate with frameUrl while allowEvaluate is off", async () => {
    const f = fixture([{ action: "evaluate", code: "return 1", frameUrl: "pay.example.test" }]);
    const result = await f.agent.run("Read the payment frame");
    expect(browser.evaluate).not.toHaveBeenCalled();
    expect(result.steps[0].ok).toBe(false);
  });

  it("runs evaluate in the named frame and hands the result to the planner", async () => {
    const f = fixture(
      [
        { action: "evaluate", code: "return document.body.innerText", frameUrl: "pay.example.test" },
        { action: "done", result: "read" },
      ],
      { allowEvaluate: true },
    );
    await f.agent.run("Read the payment frame");
    expect(browser.evaluate).toHaveBeenCalledWith("return document.body.innerText", "pay.example.test");
    expect(f.prompt(0)).toContain("https://pay.example.test/frame");
    expect(f.prompt(1)).toContain("evaluate → frame body");
  });

  it("refuses cdp while allowCdp is off", async () => {
    const f = fixture([{ action: "cdp", method: "Network.getAllCookies" }]);
    const result = await f.agent.run("Read cookies");
    expect(browser.cdp).not.toHaveBeenCalled();
    expect(result.steps[0].ok).toBe(false);
  });

  it("sends one cdp command and hands the result to the planner", async () => {
    const f = fixture(
      [
        { action: "cdp", method: "Page.getLayoutMetrics" },
        { action: "done", result: "measured" },
      ],
      { allowCdp: true },
    );
    await f.agent.run("Measure the page");
    expect(browser.cdp).toHaveBeenCalledWith("Page.getLayoutMetrics", undefined);
    expect(f.prompt(1)).toContain('cdp Page.getLayoutMetrics → {"cssLayoutViewport"');
  });

  it("masks credential values in evaluate and cdp results", async () => {
    browser.evaluate.mockResolvedValueOnce("value is hunter2-secret");
    const f = fixture(
      [
        { action: "evaluate", code: "return document.querySelector('input').value" },
        { action: "done", result: "read" },
      ],
      { allowEvaluate: true, credentials: new CredentialVault({ password: "hunter2-secret" }) },
    );
    const result = await f.agent.run("Read the field");
    expect(result.steps[0].output).not.toContain("hunter2-secret");
    expect(f.prompt(1)).not.toContain("hunter2-secret");
  });
});

describe("accessibility observation", () => {
  it("shows the accessibility snapshot and acts on axId", async () => {
    const f = fixture(
      [
        [
          { action: "type", axId: 2, text: "a@b.test" },
          { action: "click", axId: 1 },
        ],
        { action: "done", result: "saved" },
      ],
      { observation: "ax", useDOM: true },
    );
    const result = await f.agent.run("Save the email");
    expect(f.prompt(0)).toContain('[ax2] textbox: "Email"');
    expect(browser.typeByAx).toHaveBeenCalledWith(2, "a@b.test", { clear: undefined, submit: false });
    expect(browser.clickByAx).toHaveBeenCalledWith(1);
    expect(result.success).toBe(true);
  });

  it("does not type into whatever has focus when the ax control is gone", async () => {
    browser.typeByAx.mockResolvedValueOnce(false);
    const f = fixture([{ action: "type", axId: 9, text: "{{password}}" }], {
      observation: "ax",
      credentials: new CredentialVault({ password: "hunter2-secret" }),
    });
    const result = await f.agent.run("Log in");
    expect(browser.type).not.toHaveBeenCalled();
    expect(result.steps[0].ok).toBe(false);
  });
});

describe("checkpoints and downloads", () => {
  it("returns the last checkpoint and the downloads even when the run fails", async () => {
    page.downloads = [{ name: "report.pdf", path: "/tmp/dl/report.pdf", bytes: 2048 }];
    const f = fixture([
      { action: "checkpoint", name: "../rows", value: { rows: [1, 2] } },
      { action: "checkpoint", name: "rows", value: { rows: [1, 2, 3] } },
      { action: "fail", reason: "site went down" },
    ]);
    const result = await f.agent.run("Collect the rows");

    expect(result.success).toBe(false);
    expect(result.checkpoint).toEqual({ rows: [1, 2, 3] });
    expect(result.downloads).toEqual(page.downloads);
    // The name cannot climb out of workspaceDir.
    expect(JSON.parse(readFileSync(join(workspace, "rows.json"), "utf8"))).toEqual({ rows: [1, 2, 3] });
    expect(existsSync(join(workspace, "..", "rows.json"))).toBe(false);
  });

  it("returns the checkpoint when the step budget runs out", async () => {
    const f = fixture([{ action: "checkpoint", name: "partial", value: ["first row"] }]);
    const result = await f.agent.run("Collect the rows");
    expect(result.success).toBe(false);
    expect(result.checkpoint).toEqual(["first row"]);
  });

  it("omits the fields when there is nothing to report", async () => {
    const f = fixture([{ action: "done", result: "nothing to save" }]);
    const result = await f.agent.run("Look around");
    expect(result).not.toHaveProperty("checkpoint");
    expect(result).not.toHaveProperty("downloads");
    expect(result).not.toHaveProperty("judgement");
  });
});

describe("keepAlive", () => {
  it("launches once, keeps the page between runs, and closes on close()", async () => {
    const f = fixture(
      [
        { action: "done", result: "first" },
        { action: "done", result: "second" },
      ],
      { keepAlive: true, maxSteps: 1, startUrl: "https://example.test/start" },
    );
    await f.agent.run("First task");
    await f.agent.run("Second task");

    expect(browser.launch).toHaveBeenCalledTimes(1);
    // The config startUrl opens the first run only; the second continues where the first stopped.
    expect(browser.navigate).toHaveBeenCalledTimes(1);
    expect(browser.close).not.toHaveBeenCalled();

    await f.agent.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    await f.agent.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it("closes the browser after each run without keepAlive", async () => {
    const f = fixture([{ action: "done", result: "only" }]);
    await f.agent.run("Task");
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it("refuses a second run while the first is still using the browser", async () => {
    const f = fixture(
      [
        { action: "wait", ms: 20 },
        { action: "done", result: "first" },
      ],
      { keepAlive: true },
    );
    const first = f.agent.run("First task");
    const second = await f.agent.run("Second task");
    expect(second.success).toBe(false);
    expect(second.result).toMatch(/already running/);
    expect((await first).success).toBe(true);
    expect(browser.launch).toHaveBeenCalledTimes(1);
  });

  it("does not keep a browser whose run threw", async () => {
    browser.getPageInfo.mockRejectedValueOnce(new Error("Target closed"));
    const f = fixture([{ action: "done", result: "x" }], { keepAlive: true });
    const result = await f.agent.run("Task");
    expect(result.success).toBe(false);
    expect(browser.close).toHaveBeenCalledTimes(1);
    await f.agent.run("Task again");
    expect(browser.launch).toHaveBeenCalledTimes(2);
  });
});

describe("webSearch", () => {
  it("answers search from the API without loading a results page", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: unknown) => ({
      ok: true,
      json: async () => ({
        results: [
          { title: "Agentium docs: browser agents", url: "https://agentium.in/docs/browser", content: "…" },
          { title: "Playwright dialogs explained", url: "https://playwright.dev/docs/dialogs", content: "…" },
        ],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const f = fixture(
      [
        { action: "search", query: "browser agent dialogs" },
        { action: "done", result: "found" },
      ],
      { webSearch: { provider: "tavily", apiKey: "test-key", maxResults: 2 } },
    );
    const result = await f.agent.run("Find docs on dialogs");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.tavily.com/search");
    expect(browser.navigate).not.toHaveBeenCalled();
    expect(result.steps[0].output).toBe(
      "1. Agentium docs: browser agents — https://agentium.in/docs/browser\n2. Playwright dialogs explained — https://playwright.dev/docs/dialogs",
    );
    expect(f.prompt(1)).toContain("1. Agentium docs: browser agents — https://agentium.in/docs/browser");
  });
});

describe("judge", () => {
  const verdict = {
    success: false,
    failureReason: "The answer names a price the page never showed.",
    description: "The agent opened the product page and reported a price.",
    promptInjection: false,
    botOrCaptcha: true,
    gotchas: ["The price loads after a cookie banner is dismissed."],
  };

  it("adds the verdict without changing the run's own success", async () => {
    const f = fixture([{ action: "done", result: "The price is $10" }, JSON.stringify(verdict)], {
      judge: true,
      maxSteps: 1,
    });
    const result = await f.agent.run("Find the price");

    expect(result.success).toBe(true);
    expect(result.judgement).toEqual(verdict);
    // The judge saw the task, the claim, and the final screenshot.
    const judgeMessages = f.generate.mock.calls[1][0] as Array<{ content: unknown }>;
    const parts = judgeMessages[1].content as Array<{ type: string; text?: string }>;
    expect(parts.some((part) => part.type === "image")).toBe(true);
    expect(parts.find((part) => part.type === "text")?.text).toContain("Task: Find the price");
  });

  it("leaves judgement unset when the reply is not a verdict", async () => {
    const f = fixture([{ action: "done", result: "ok" }, "I think it went fine."], { judge: true, maxSteps: 1 });
    const result = await f.agent.run("Task");
    expect(result.success).toBe(true);
    expect(result.judgement).toBeUndefined();
  });

  it("makes no extra model call when judge is off", async () => {
    const f = fixture([{ action: "done", result: "ok" }]);
    await f.agent.run("Task");
    expect(f.generate).toHaveBeenCalledTimes(1);
  });
});
