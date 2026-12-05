import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ModelProvider } from "@agentium/core";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserAgent } from "../browser-agent.js";
import { BrowserProvider } from "../browser-provider.js";
import { CredentialVault } from "../credential-vault.js";
import type { BrowserAgentConfig } from "../types.js";

// Tabs, `setup` and hooks against a real Chromium and a local site: the
// parts a browser double cannot vouch for. Skipped when Chromium is not
// installed, unless AGENTIUM_BROWSER_TESTS=1 (set in CI) makes it required.
// AGENTIUM_BROWSER_CHANNEL=chrome runs them in the installed Google Chrome,
// for machines where Playwright has no Chromium build.

const required = process.env.AGENTIUM_BROWSER_TESTS === "1";
const browserChannel = process.env.AGENTIUM_BROWSER_CHANNEL === "chrome" ? ("chrome" as const) : undefined;
const installed = (() => {
  if (browserChannel) return true;
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const PAGES: Record<string, string> = {
  "/": `<title>Rates home</title>
    <a id="blank" href="/quote" target="_blank">Open quote</a>
    <button id="script" onclick="window.open('/quote?via=script')">Open by script</button>`,
  "/quote": `<title>Quote</title><h1>Quote 77</h1><button id="bye" onclick="window.close()">Close me</button>`,
  "/login": `<title>Sign in</title>
    <form action="/rates" method="post"><input id="user" name="user"><button id="go">Sign in</button></form>`,
  "/rates": `<title>Rates</title><h1>Rates table</h1><button>MSC 1820 USD</button>`,
};

let server: Server;
let origin: string;
const seen: string[] = [];

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    let posted = "";
    for await (const chunk of request) posted += chunk;
    seen.push(`${request.method} ${url.pathname} ${posted}`.trim());
    const body = PAGES[url.pathname];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    response.end(`<!doctype html><html><body>${body ?? "Not found"}</body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

/** Wait until `check` holds. Tab events arrive a moment after the click that causes them. */
async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 5_000, interval: 25 });
}

function scripted(script: unknown[], overrides: Partial<BrowserAgentConfig<any>> = {}) {
  const generate = vi.fn(async (_messages?: unknown) => ({
    message: {
      role: "assistant",
      content: JSON.stringify({ action: script.shift() ?? { action: "done", result: "script ran out" } }),
    },
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: "stop",
    raw: null,
  }));
  const agent = new BrowserAgent<any>({
    name: "real",
    model: { providerId: "fixture", modelId: "fixture-1", generate } as unknown as ModelProvider,
    maxSteps: 6,
    useVision: false,
    waitAfterAction: 0,
    directlyOpenUrl: false,
    browserChannel,
    ...overrides,
  });
  return { agent, shown: (call: number) => JSON.stringify(generate.mock.calls[call]?.[0] ?? null) };
}

describe.skipIf(!installed && !required)("real Chromium", { timeout: 60_000 }, () => {
  describe("tabs", () => {
    it("registers tabs the site opens, and keeps its own new tabs out of the opened list", async () => {
      const provider = new BrowserProvider();
      try {
        await provider.launch({ browserChannel });
        await provider.navigate(`${origin}/`);
        await provider.activePage.click("#blank");
        await until(() => provider.listTabs().length === 2);
        expect(provider.takeOpenedTabs()).toEqual(["tab-1"]);
        expect(provider.takeOpenedTabs()).toEqual([]);
        await provider.waitForTab("tab-1");
        expect(provider.listTabs()).toEqual([
          { id: "tab-0", url: `${origin}/`, active: true },
          { id: "tab-1", url: `${origin}/quote`, active: false },
        ]);

        await provider.activePage.click("#script");
        await until(() => provider.listTabs().length === 3);
        expect(provider.takeOpenedTabs()).toEqual(["tab-2"]);

        expect(await provider.newTab(`${origin}/rates`)).toBe("tab-3");
        expect(provider.takeOpenedTabs()).toEqual([]);
        expect(provider.listTabs().map((tab) => tab.id)).toEqual(["tab-0", "tab-1", "tab-2", "tab-3"]);
      } finally {
        await provider.close();
      }
    });

    it("returns to the tab used before when the active tab closes, by the agent or by the page", async () => {
      const provider = new BrowserProvider();
      try {
        await provider.launch({ browserChannel });
        await provider.navigate(`${origin}/`);
        await provider.activePage.click("#blank");
        await provider.activePage.click("#script");
        await until(() => provider.listTabs().length === 3);
        await provider.waitForTab("tab-2");

        await provider.switchTab("tab-2");
        await provider.switchTab("tab-1");
        await provider.closeTab("tab-1");
        expect(provider.currentTabId).toBe("tab-2");
        expect(provider.listTabs().map((tab) => tab.id)).toEqual(["tab-0", "tab-2"]);

        // The page closes its own tab: nobody called closeTab.
        await provider.activePage.click("#bye");
        await until(() => provider.listTabs().length === 1);
        expect(provider.currentTabId).toBe("tab-0");
        expect(provider.currentUrl()).toBe(`${origin}/`);
        expect((await provider.getPageInfo()).title).toBe("Rates home");
      } finally {
        await provider.close();
      }
    });

    it("follows a tab an agent's click opened and reads the new page", async () => {
      const { agent, shown } = scripted(
        [
          { action: "click", description: 'the "Open quote" link' },
          { action: "done", result: "read the quote" },
        ],
        { followNewTabs: true, startUrl: `${origin}/` },
      );
      const output = await agent.run("Open the quote");
      expect(output).toMatchObject({ success: true, finalUrl: `${origin}/quote` });
      expect(output.steps[0].output).toBe(
        `This action opened tab-1 at ${origin}/quote. It is now the active tab; the previous tab is tab-0.`,
      );
      // The planner's next observation is of the new tab.
      expect(shown(1)).toContain(`**Current URL:** ${origin}/quote`);
      expect(shown(1)).toContain("Close me");
      expect(shown(1)).toContain("It is now the active tab; the previous tab is tab-0.");
    });

    it("stays on the first tab without followNewTabs, and lists the new one", async () => {
      const { agent, shown } = scripted(
        [
          { action: "click", description: 'the "Open quote" link' },
          { action: "wait", ms: 300 },
          { action: "done", result: "stayed" },
        ],
        { startUrl: `${origin}/` },
      );
      const output = await agent.run("Open the quote");
      expect(output).toMatchObject({ success: true, finalUrl: `${origin}/` });
      expect(output.steps[0].output).toBeUndefined();
      expect(shown(2)).toContain("tab-1");
    });
  });

  describe("setup and hooks", () => {
    it("runs setup with Playwright, types a credential the planner never sees, and starts the planner after it", async () => {
      seen.length = 0;
      const { agent, shown } = scripted([{ action: "done", result: "MSC 1820 USD" }], {
        startUrl: `${origin}/login`,
        credentials: new CredentialVault({ user: "ops-account-9" }),
        setup: async ({ page, context, typeCredential }) => {
          expect(context.pages()).toHaveLength(1);
          await typeCredential(page.locator("#user"), "{{user}}");
          await page.click("#go");
          await page.waitForURL("**/rates");
          return { note: `Signed in as ops-account-9; now on ${new URL(page.url()).pathname}.` };
        },
      });
      const output = await agent.run("Read the MSC rate");
      expect(output.success).toBe(true);
      expect(seen).toContain("POST /rates user=ops-account-9");
      expect(new URL(output.finalUrl).pathname).toBe("/rates");
      expect(shown(0)).toContain("(setup: Signed in as {{user}}; now on /rates.)");
      expect(shown(0)).toContain("MSC 1820 USD");
      expect(shown(0)).not.toContain("ops-account-9");
    });

    it("hands hooks the live page and its controls", async () => {
      const titles: string[] = [];
      const { agent, shown } = scripted(
        [
          { action: "navigate", url: `${origin}/quote` },
          { action: "done", result: "ok" },
        ],
        {
          startUrl: `${origin}/`,
          hooks: {
            beforeAction: async (ctx, action) => {
              if (action.action === "navigate") titles.push(await ctx.page.title());
            },
            afterAction: async (ctx, action, outcome) => {
              if (action.action !== "navigate") return;
              titles.push(await ctx.page.title());
              const heading = await ctx.browser.evaluate("return document.querySelector('h1').textContent");
              return { ...outcome, output: `Landed on ${ctx.browser.url()} with heading ${heading}` };
            },
          },
        },
      );
      const output = await agent.run("Open the quote");
      expect(titles).toEqual(["Rates home", "Quote"]);
      expect(output.steps[0].output).toContain(`Landed on ${origin}/quote with heading`);
      expect(output.steps[0].output).toContain("Quote 77");
      expect(shown(1)).toContain("with heading");
    });
  });
});
