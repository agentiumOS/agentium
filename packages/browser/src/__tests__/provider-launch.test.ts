import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserProvider } from "../browser-provider.js";

// BrowserProvider.launch against a stand-in for Playwright: which browser it
// starts, what it tells the context, and how the user agent is kept honest.
// What a real browser then reports is checked by hand (see the browser README).

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)";

const pw = vi.hoisted(() => {
  const state = {
    /** What the stand-in browser says about itself. */
    reported: { userAgent: "", hints: null as Record<string, unknown> | null },
    /** Where full Chromium would be installed. */
    executablePath: "/nowhere/chromium",
    /** Everything that happened, in order. */
    log: [] as Array<{ what: string; [key: string]: unknown }>,
  };
  let pageCount = 0;
  const page = () => {
    const id = ++pageCount;
    return {
      id,
      route: async () => {},
      goto: async (url: string) => void state.log.push({ what: "goto", page: id, url }),
      evaluate: async () => state.reported,
      on: () => {},
    };
  };
  const context = (opts: unknown) => {
    const pages: Array<ReturnType<typeof page>> = [];
    return {
      opts,
      pages: () => pages,
      newPage: async () => {
        const created = page();
        pages.push(created);
        return created;
      },
      newCDPSession: async (target: { id: number }) => ({
        send: async (method: string, params: unknown) =>
          void state.log.push({ what: "cdp", page: target.id, method, params }),
        detach: async () => {},
      }),
      on: () => {},
      close: async () => void state.log.push({ what: "context closed", opts }),
      browser: () => null,
    };
  };
  const chromium = {
    executablePath: () => state.executablePath,
    launch: async (opts: unknown) => {
      state.log.push({ what: "launch", opts });
      return {
        newContext: async (contextOpts: unknown) => {
          state.log.push({ what: "newContext", opts: contextOpts });
          return context(contextOpts);
        },
        close: async () => void state.log.push({ what: "browser closed" }),
      };
    },
    launchPersistentContext: async (dir: string, opts: unknown) => {
      state.log.push({ what: "persistent", dir, opts });
      const created = context(opts);
      await created.newPage();
      return created;
    },
  };
  return { state, chromium };
});

vi.mock("playwright", () => ({ chromium: pw.chromium }));

const of = (what: string) => pw.state.log.filter((entry) => entry.what === what);
const headlessChrome = {
  userAgent: `${MAC} HeadlessChrome/158.0.0.0 Safari/537.36`,
  hints: {
    platform: "macOS",
    platformVersion: "27.0.0",
    architecture: "arm",
    brands: [{ brand: "Google Chrome", version: "158" }],
  },
};

beforeEach(() => {
  pw.state.log.length = 0;
  pw.state.reported = headlessChrome;
  pw.state.executablePath = "/nowhere/chromium";
});
afterEach(() => vi.restoreAllMocks());

describe("user agent", () => {
  it("headless: asks the browser what it is and uses that without the word Headless", async () => {
    await new BrowserProvider().launch({ headless: true });
    const [learning, real] = of("newContext");
    // The question is asked in a context nothing was overridden in.
    expect(learning.opts).toBeUndefined();
    expect(real.opts).toEqual({
      viewport: { width: 1280, height: 720 },
      userAgent: `${MAC} Chrome/158.0.0.0 Safari/537.36`,
    });
  });

  it("headless: hands the page the browser's own client hints, not Playwright's guess", async () => {
    await new BrowserProvider().launch({ headless: true });
    const overrides = of("cdp");
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toMatchObject({
      method: "Emulation.setUserAgentOverride",
      params: { userAgent: `${MAC} Chrome/158.0.0.0 Safari/537.36`, userAgentMetadata: headlessChrome.hints },
    });
  });

  it("with a window: changes nothing", async () => {
    pw.state.reported = { userAgent: `${MAC} Chrome/158.0.0.0 Safari/537.36`, hints: headlessChrome.hints };
    await new BrowserProvider().launch({ headless: false });
    expect(of("newContext").map((entry) => entry.opts)).toEqual([{ viewport: { width: 1280, height: 720 } }]);
    expect(of("cdp")).toEqual([]);
  });

  it("a user agent from config is used as given, and its client hints are left to Playwright", async () => {
    await new BrowserProvider().launch({ headless: true, stealth: { userAgent: "Custom/1.0" } });
    expect(of("newContext")).toHaveLength(1);
    expect(of("newContext")[0].opts).toMatchObject({ userAgent: "Custom/1.0" });
    expect(of("cdp")).toEqual([]);
  });

  it("keeps the locale's Accept-Language, which the same command would otherwise reset", async () => {
    await new BrowserProvider().launch({ headless: true, stealth: { locale: "de-DE" } });
    expect(of("cdp")[0].params).toMatchObject({ acceptLanguage: "de-DE" });
  });

  it("a new tab gets its client hints before it loads anything", async () => {
    const provider = new BrowserProvider();
    await provider.launch({ headless: true });
    pw.state.log.length = 0;
    await provider.newTab("https://example.com/");
    expect(pw.state.log.map((entry) => entry.what)).toEqual(["cdp", "goto"]);
  });

  it("with a profile directory: finds out from a throwaway browser, since the profile's context starts with the launch", async () => {
    await new BrowserProvider().launch({ headless: true, userDataDir: "/tmp/profile" });
    expect(pw.state.log.map((entry) => entry.what)).toEqual([
      "launch",
      "newContext",
      "goto",
      "context closed",
      "browser closed",
      "persistent",
      "cdp",
    ]);
    expect(of("persistent")[0].opts).toMatchObject({ userAgent: `${MAC} Chrome/158.0.0.0 Safari/537.36` });
  });

  it("carries on with the browser's own user agent when it cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    pw.state.reported = null as never;
    await new BrowserProvider().launch({ headless: true });
    expect(of("newContext")[1].opts).toEqual({ viewport: { width: 1280, height: 720 } });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("stealth", () => {
  it("runs full Chromium, not the headless shell, when it is installed", async () => {
    pw.state.executablePath = process.execPath; // any file that exists
    await new BrowserProvider().launch({ headless: true, stealth: true });
    expect(of("launch")[0].opts).toMatchObject({ headless: true, channel: "chromium" });
    expect((of("launch")[0].opts as { args: string[] }).args).toContain(
      "--disable-blink-features=AutomationControlled",
    );
  });

  it("warns and uses the headless shell when full Chromium is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await new BrowserProvider().launch({ headless: true, stealth: true });
    expect(of("launch")[0].opts).not.toHaveProperty("channel");
    expect(warn.mock.calls[0][0]).toContain("npx playwright install chromium");
  });

  it("uses installed Chrome when asked, without checking for Chromium", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await new BrowserProvider().launch({ headless: true, stealth: true, browserChannel: "chrome" });
    expect(of("launch")[0].opts).toMatchObject({ channel: "chrome" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("gives the page a desktop screen and leaves locale and timezone to the machine", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await new BrowserProvider().launch({ headless: true, stealth: true });
    const opts = of("newContext")[1].opts as Record<string, unknown>;
    expect(opts.screen).toEqual({ width: 1920, height: 1080 });
    expect(opts).not.toHaveProperty("locale");
    expect(opts).not.toHaveProperty("timezoneId");
  });

  it("without stealth: plain launch, no channel, no flags", async () => {
    await new BrowserProvider().launch({ headless: true });
    expect(of("launch")[0].opts).toEqual({ headless: true });
  });
});

describe("humanize", () => {
  type Internals = { page: unknown; _humanize: unknown; _pointer: unknown; sleep(ms: number): Promise<void> };

  function humanized() {
    const provider = new BrowserProvider();
    const internals = provider as unknown as Internals;
    const moves: Array<[number, number]> = [];
    const clicks: unknown[][] = [];
    const typed: string[] = [];
    internals.page = {
      mouse: {
        move: async (x: number, y: number) => void moves.push([x, y]),
        click: async (...args: unknown[]) => void clicks.push(args),
      },
      keyboard: { type: async (text: string) => void typed.push(text) },
    };
    internals._humanize = { typingDelay: [0, 0], clickJitter: 0, actionDelay: [0, 0], mouseMovement: true };
    internals.sleep = async () => {};
    return { provider, moves, clicks, typed };
  }

  it("starts each pointer move where the last click left it", async () => {
    const { provider, moves } = humanized();
    await provider.click(100, 100);
    const firstPath = moves.length;
    await provider.click(900, 500);
    const [x, y] = moves[firstPath];
    // The first step of the second path is still close to the first click, not back at some fixed origin.
    expect(Math.hypot(x - 100, y - 100)).toBeLessThan(120);
    expect(moves.at(-1)).toEqual([900, 500]);
    expect(moves.length - firstPath).toBeGreaterThan(8);
  });

  it("holds the button down for a moment", async () => {
    const { provider, clicks } = humanized();
    await provider.click(100, 100);
    const [, , options] = clicks[0] as [number, number, { delay: number }];
    expect(options.delay).toBeGreaterThanOrEqual(40);
    expect(options.delay).toBeLessThanOrEqual(110);
  });

  it("types one key at a time so each gets its own delay", async () => {
    const { provider, typed } = humanized();
    await provider.type("héllo");
    expect(typed).toEqual(["h", "é", "l", "l", "o"]);
  });

  it("clicks an element at a point inside it, after moving there", async () => {
    const { provider, moves } = humanized();
    const click = vi.fn(async (_opts: { position: { x: number; y: number }; delay: number; timeout: number }) => {});
    const loc = {
      scrollIntoViewIfNeeded: async () => {},
      boundingBox: async () => ({ x: 200, y: 300, width: 100, height: 40 }),
      click,
    };
    (provider as unknown as { _lastDom: unknown[] })._lastDom = [{ index: 7 }];
    (provider as unknown as { page: { locator: unknown } }).page.locator = () => ({ first: () => loc });
    expect(await provider.clickByIndex(7)).toBe(true);
    const { position, delay } = click.mock.calls[0][0];
    expect(position.x).toBeGreaterThanOrEqual(30);
    expect(position.x).toBeLessThanOrEqual(70);
    expect(position.y).toBeGreaterThanOrEqual(12);
    expect(position.y).toBeLessThanOrEqual(28);
    expect(delay).toBeGreaterThanOrEqual(40);
    // The pointer arrived at that same point before the click.
    expect(moves.at(-1)).toEqual([200 + position.x, 300 + position.y]);
  });
});
