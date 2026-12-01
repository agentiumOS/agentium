# @agentium/browser

Browser automation agent for Agentium using Playwright.

## Custom tool execution boundary

Custom ToolDefs execute through the core ToolExecutor, including Zod validation, mandatory `executionPolicy`, and `approval`/`approvalManager` decisions. Explicit approval requirements fail closed without an approver. `run(task, { context })` accepts an inherited RunContext; `asTool()` forwards the parent context automatically, preserving identity, tenant, session, policy, and cancellation. Completing a nested browser run leaves unrelated parent approvals pending.

Standalone runs accept `sessionId`, `userId`, `tenantId`, `signal`, and `runMode`. Plan mode rejects browser execution before launch because native browser actions do not yet have a host-owned effect classifier. In execute mode, the custom-tool policy does **not** govern native click/type/navigation/evaluate/cdp actions. Configure the existing browser controls for those operations; this change does not claim native browser sandboxing.

## Install

```bash
npm install @agentium/browser playwright
```

## Quick Start

```typescript
import { BrowserAgent } from "@agentium/browser";
import { openai } from "@agentium/core";

const agent = new BrowserAgent({
  name: "browser-bot",
  model: openai("gpt-4o"),
  instructions: "Navigate websites and extract information.",
});

const result = await agent.run("Go to example.com and get the page title");
console.log(result.result);
```

## CAPTCHAs

When a reCAPTCHA or hCaptcha widget renders, `BrowserAgent` pauses the task planner and clicks the challenge in the same tab — checkbox first, then image-grid tiles via the vision model. `solveCaptchas` defaults to `true`. Cloudflare interstitial walls are not solved this way; use `stealth` (and a proxy if you have one). Turnstile is checkbox-only. FunCaptcha and GeeTest are out of scope.

```typescript
const agent = new BrowserAgent({
  name: "browse",
  model: openai("gpt-4o"),
  stealth: true,
  solveCaptchas: true, // default
  captchaTimeoutMs: 120_000,
  captchaFallback: "fail", // or "human" on a headed window
});

agent.eventBus.on("browser.captcha", ({ kind }) => {
  console.log("solving", kind);
});
```

Headed demo: `OPENAI_API_KEY=... npx tsx examples/browser-captcha.ts`

Jev can pick the next click from a closed per-step list (`planner: "jev"`). Do not set `model: jev()`.

```typescript
const agent = new BrowserAgent({
  name: "jev-browser",
  model: openai("gpt-4o-mini"),
  planner: "jev",
});
```

## Looking like a browser someone is using

Bot detectors compare what a browser says about itself in many places and look for disagreement. So the agent runs a real browser and changes as little as it can. Nothing is patched from page script: a patched `navigator` is easier to spot than the value it hides.

```typescript
const agent = new BrowserAgent({
  name: "browse",
  model: openai("gpt-4o"),
  stealth: {
    proxy: { server: "http://gate.example:8000", username: "user", password: "pass" },
    locale: "de-DE", // match the proxy's country
    timezone: "Europe/Berlin",
  },
  humanize: true,
  browserChannel: "chrome", // installed Google Chrome
  userDataDir: "./profiles/buyer-1", // cookies and history build up between runs
  headless: false,
});
```

**User agent (always on).** A headless browser puts `HeadlessChrome` in its user agent. The agent asks the browser what it reports and uses exactly that with the word removed, in the header, in `navigator`, and in workers. The client hints (`Sec-CH-UA-*`, `navigator.userAgentData`) stay the browser's own, so version, platform and architecture agree with the user agent. With a window there is nothing to fix and nothing is overridden.

**`stealth: true`** adds:

- Full Chromium in place of the headless shell when `headless` is true. The shell is a different program: no `window.chrome`, no plugins, no WebGL. If full Chromium is not installed the agent warns and uses the shell; run `npx playwright install chromium`, or set `browserChannel: "chrome"`.
- `navigator.webdriver` is `false`, set by a browser flag, so its getter is still native.
- `window.screen` is a desktop screen (1920×1080 for the default viewport) and no longer the exact size of the viewport. Override with `stealth.screen`.
- `stealth.proxy` routes traffic through a proxy and stops WebRTC from opening connections around it.
- `stealth.locale`, `stealth.timezone` and `stealth.geolocation` are applied when given. By default the machine's own are used, which is right when there is no proxy. With a proxy, set them to where the proxy exits.

**`humanize: true`** changes how input looks to the page's event listeners. The pointer moves along a curved path from where it last was, lands at a point inside the element and not its exact centre, and the button is held for 40–110 ms. Each key waits its own time. Without it, Playwright jumps to the centre, releases in the same millisecond, and types at a fixed rhythm.

**Strongest setup.** Run with a window: `headless: false`, installed Chrome, a dedicated `userDataDir`, a residential or mobile proxy, and `humanize`. On a Linux server, give it a virtual display: `xvfb-run -a node app.js`. Headless mode has three things a window does not:

- `outerWidth`/`outerHeight` equal the viewport, as if the browser had no frame.
- Cross-site iframes get Playwright's guess for two client hints (architecture `x86`, a platform version copied from the user agent). The main page, same-site frames, new tabs and popups get the real values.
- On a machine without a GPU, WebGL reports a software renderer.

**Patchright.** [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs) is a Playwright build that removes traces of automation in how the library talks to Chrome. Install it and name it; everything else stays the same. Tested with patchright 1.64.

```bash
npm install patchright
```

```typescript
const agent = new BrowserAgent({ name: "browse", model: openai("gpt-4o"), driver: "patchright", browserChannel: "chrome", stealth: true });
```

**Anti-detect browsers.** Products that give every profile its own fingerprint inside the browser engine (Multilogin, GoLogin, AdsPower, Kameleo, or a hosted browser) start a profile through their own API and return a DevTools address. Pass it as `cdpUrl`. The agent attaches to that browser as it is: `stealth`, `headless` and `browserChannel` are ignored, `humanize` still applies.

```typescript
const agent = new BrowserAgent({ name: "browse", model: openai("gpt-4o"), cdpUrl: "http://127.0.0.1:35000", humanize: true });
```

**What none of this changes.** The IP address decides most outcomes: a datacenter address is refused by well-protected sites whatever the browser looks like. The DOM snapshot marks elements with a `data-bua-idx` attribute that page script can read; `observation: "ax"` reads the accessibility tree over DevTools and writes nothing to the page. Cloudflare interstitials are not solved; they pass or not on the signals above.

## Dialogs, downloads, and where the page may go

```typescript
const agent = new BrowserAgent({
  name: "browse",
  model: openai("gpt-4o"),
  dialogPolicy: "ask", // default; or "accept" / "dismiss"
  downloadDir: "./browser-downloads", // default
  allowedDomains: ["*.example.com"],
  blockIpAddresses: true,
});

const result = await agent.run("Download last month's invoice");
console.log(result.downloads); // [{ name: "invoice.pdf", path: "/abs/browser-downloads/invoice.pdf", bytes: 48211 }]
```

**Dialogs.** A JavaScript `alert`, `confirm` or `prompt` freezes its page. With `dialogPolicy: "ask"` the planner is shown the dialog's type and message and answers with `{ "action": "dialog", "accept": true }`; every other page action is refused until it does. `"accept"` and `"dismiss"` answer immediately and tell the planner what was shown. `beforeunload` prompts are always accepted. A dialog still open when the run ends is dismissed.

**Downloads.** Files are saved under `downloadDir` with the name the site suggested (`name (1).ext` if that is taken) and listed in `result.downloads`. At the end of a run the agent waits for downloads that are still being saved or that the last action has only just started, up to 30 seconds. This adds about half a second to every run.

**URL guard.** `allowedDomains` and `prohibitedDomains` are checked on the URL the planner asks for and again on the URL the tab is actually on: before each step, after each action, and before the final screenshot. A click, script or redirect that lands on a blocked host is undone with Back (a blank page if Back does not help), the step is marked failed, and the planner is told which host was blocked. `blockIpAddresses: true` also refuses hosts that are IPv4 or IPv6 literals. The guard covers the top-level page, not iframes or subresources. A page that redirects to a blocked host as soon as it loads will bounce: each step goes back and reports it.

## Accessibility snapshot

```typescript
const agent = new BrowserAgent({ name: "browse", model: openai("gpt-4o"), observation: "both" });
```

`observation` is `"dom"` (default), `"ax"`, or `"both"`. The accessibility snapshot lists controls from Chrome's accessibility tree as `[ax3] checkbox: "Remember me" (checked)`. It covers the whole main document, including controls outside the viewport, and names them the way a screen reader does. The planner acts on an entry with `axId` on `click` or `type`; with `planner: "jev"` the choices are `click_ax_N` and `type_ax_N`. Field values are left out, as in the DOM snapshot. Child frames are not included. The DOM snapshot stays the default because it drops elements hidden behind overlays, which the accessibility tree does not.

## Page code: `evaluate` in frames, and `cdp`

Both are off by default. Neither receives credential values, and their results are masked by the `CredentialVault` before the planner sees them.

- `allowEvaluate: true` enables `{ "action": "evaluate", "code": "...", "frameUrl": "pay.example.com" }`. With `frameUrl` the code runs in the first frame whose URL contains that string, cross-origin frames included. The observation lists the page's frame URLs.
- `allowCdp: true` enables `{ "action": "cdp", "method": "Page.getLayoutMetrics", "params": {} }`: one Chrome DevTools Protocol command on the active tab, result cut at 8 KB, nothing kept between commands. CDP can read cookies and storage. Enable it only for tasks and sites you trust.

A navigation either one causes still goes through the URL guard.

## Sessions, checkpoints, and a Chrome profile

```typescript
const agent = new BrowserAgent({
  name: "browse",
  model: openai("gpt-4o"),
  keepAlive: true,
  workspaceDir: "./browser-workspace", // default
  browserChannel: "chrome",
  userDataDir: "./profiles/support-bot",
});

await agent.run("Log in to the dashboard with {{email}} and {{password}}");
const report = await agent.run("Open Billing and read this month's total"); // same page, still logged in
await agent.close();
```

- `keepAlive: true` leaves the browser open after `run()`. The next `run()` continues on the same page; the config `startUrl` and `initialActions` apply to the first run only. Runs on one agent must not overlap: a second `run()` while the first is going returns a failed result. A run that throws or is cancelled closes the browser. Call `close()` when finished. A `recordVideo` file is complete only after `close()`.
- `{ "action": "checkpoint", "name": "rows", "value": { ... } }` writes `<workspaceDir>/rows.json` and sets `result.checkpoint`. The last checkpoint is returned even when the run fails or runs out of steps.
- `browserChannel: "chrome"` launches the installed Google Chrome. `userDataDir` keeps cookies and logins in that directory between launches. Chrome locks a profile that is already open, so use a dedicated directory, not the one your own Chrome is using. `userDataDir` cannot be combined with `storageState`. To drive a browser that is already running, use `cdpUrl`.

## Search API and judge

```typescript
const agent = new BrowserAgent({
  name: "research",
  model: openai("gpt-4o"),
  webSearch: { provider: "tavily", maxResults: 5 }, // or "serpapi"; key from TAVILY_API_KEY / SERPAPI_API_KEY
  judge: true,
});

const result = await agent.run("Find the current LTS version of Node.js");
console.log(result.judgement);
// { success: true, failureReason: null, description: "…", promptInjection: false, botOrCaptcha: false, gotchas: [] }
```

- With `webSearch` set, the `search` action calls the search API and returns result titles and URLs. The browser does not open a results page, so there is nothing for a search engine to bot-block. Unset, `search` loads DuckDuckGo and falls back to Bing.
- `judge: true` makes one more model call after the run with the task, the step trace and the final screenshot. The verdict lands in `result.judgement`. It is advisory: `result.success` is still what the planner reported. `judgement` is absent when the call fails or the reply is not a verdict.

## Documentation

Full docs at [docs.agentium.in](https://docs.agentium.in)

## Community

Join the conversation on [Discord](https://discord.gg/T86SJshP).

## License

MIT

### DOM observation privacy

Element labels use explicit labels, ARIA text, placeholders and names; filled input, textarea and contenteditable values are excluded. This covers password, OTP and payment fields without relying on their input type. It does not redact arbitrary visible page text or screenshot pixels. Hosts should choose observation modes appropriate to the page and keep credentials behind the existing credential references.
