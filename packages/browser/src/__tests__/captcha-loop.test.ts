import type { ModelProvider } from "@agentium/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserAgent } from "../browser-agent.js";
import type { CaptchaSignals } from "../captcha.js";
import type { BrowserAgentConfig } from "../types.js";

const recaptchaSignals: CaptchaSignals = {
  url: "https://shop.example/checkout",
  text: "",
  frameUrls: ["https://www.google.com/recaptcha/api2/anchor"],
};
const noneSignals: CaptchaSignals = { url: "https://example.test", text: "Hello", frameUrls: [] };

const browser = vi.hoisted(() => ({
  launch: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  getPageInfo: vi.fn(async () => ({ url: "https://example.test", title: "Fixture" })),
  listTabs: vi.fn(() => []),
  screenshot: vi.fn(async () => Buffer.alloc(0)),
  captchaSignals: vi.fn(async (): Promise<CaptchaSignals> => noneSignals),
  clickInFrame: vi.fn(async () => false),
  clickFrameGridCell: vi.fn(async () => false),
  screenshotFrame: vi.fn(async () => null),
  click: vi.fn(async () => {}),
  navigate: vi.fn(async () => {}),
  pendingDialog: vi.fn(() => null),
  untilDialog: vi.fn(async (work: Promise<unknown>) => ({ value: await work })),
  dismissDialogs: vi.fn(async () => {}),
  takeNotices: vi.fn(() => []),
  takeDownloads: vi.fn(async () => []),
}));

vi.mock("../browser-provider.js", () => ({
  BrowserProvider: class {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: injected browser double preserves shared spies.
      return browser;
    }
  },
}));

beforeEach(() => vi.clearAllMocks());

function fixture(overrides: Partial<BrowserAgentConfig> = {}) {
  const generate = vi.fn(async () => ({
    message: { role: "assistant", content: JSON.stringify({ action: "done", result: "heading read" }) },
  }));
  const model = { providerId: "fixture", modelId: "fixture", generate } as unknown as ModelProvider;
  const agent = new BrowserAgent({
    name: "captcha-loop",
    model,
    maxSteps: 2,
    useVision: false,
    useDOM: false,
    waitAfterAction: 0,
    captchaTimeoutMs: 20,
    captchaFallback: "fail",
    ...overrides,
  });
  return { agent, generate };
}

describe("BrowserAgent captcha loop", () => {
  it("does not call the planner while a widget stays up", async () => {
    browser.captchaSignals.mockResolvedValue(recaptchaSignals);
    const f = fixture();
    const result = await f.agent.run("Checkout");
    expect(result.success).toBe(false);
    expect(result.result).toBe("CAPTCHA was not cleared.");
    expect(f.generate).not.toHaveBeenCalled();
  });

  it("calls the planner after the widget disappears", async () => {
    browser.captchaSignals.mockResolvedValueOnce(recaptchaSignals).mockResolvedValue(noneSignals);
    const f = fixture();
    const result = await f.agent.run("Read the heading");
    expect(result.success).toBe(true);
    expect(f.generate).toHaveBeenCalled();
  });

  it("skips the solver when solveCaptchas is false", async () => {
    browser.captchaSignals.mockResolvedValue(recaptchaSignals);
    const f = fixture({ solveCaptchas: false });
    await f.agent.run("Checkout");
    expect(f.generate).toHaveBeenCalled();
    expect(browser.clickInFrame).not.toHaveBeenCalled();
  });
});
