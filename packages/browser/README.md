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
- `{ "action": "checkpoint", "name": "rows", "value": { ... } }` writes `<workspaceDir>/rows.json` and sets `result.checkpoint`. The last checkpoint is returned even when the run fails or runs out of steps. `result.checkpoints` lists all of them.
- `browserChannel: "chrome"` launches the installed Google Chrome. `userDataDir` keeps cookies and logins in that directory between launches. Chrome locks a profile that is already open, so use a dedicated directory, not the one your own Chrome is using. `userDataDir` cannot be combined with `storageState`. To drive a browser that is already running, use `cdpUrl`.

## Typed answers, hooks, tabs, and your own setup code

These options are new in 4.14. Each is off until you set it; an agent that sets none of them runs as it did in 4.13. Where core `Agent` has the same option, the name and shape are the same: `structuredOutput`, `hooks`, `temperature`, `maxTokens`, `reasoning`, `providerOptions`, and `structured` and `costs` on the result.

### A typed answer

```typescript
import { BrowserAgent } from "@agentium/browser";
import { openai } from "@agentium/core";
import { z } from "zod";

const Rates = z.object({
  rates: z.array(z.object({ carrier: z.string(), usd: z.number(), transitDays: z.number() })).min(1),
});

const agent = new BrowserAgent({
  name: "rates",
  model: openai("gpt-6.1-sol"),
  structuredOutput: Rates,
});

const result = await agent.run("Get the Shanghai to Rotterdam rates for a 40ft container");
if (result.structured) console.log(result.structured.rates[0].usd); // typed from the schema
else console.log(result.structuredError?.issues ?? result.result);
```

- The planner is shown the schema. Its `done` answer is checked against it. A valid answer is returned as `result.structured`, and `result.result` is the same value as JSON text.
- An answer that does not match is refused. The planner is told which fields are wrong (`rates.0.usd: Expected number, received string`) and answers again. After `structuredOutputRetries` more tries (default `2`) the run ends with `success: false`, the issues in `result.structuredError`, and the last answer as text in `result.result`.
- `structured` is unset when the run ends with `fail`, an error, or no steps left.
- `maxTokens` defaults to `4096` with a schema and `1024` without one. Raise it for large answers: an answer cut off at the limit cannot be parsed.
- Pass `structuredOutput` to `run()` to use a schema for one run. It needs the `"vision"` planner; the constructor throws with `planner: "jev"`.
- `asTool()` returns the JSON text of the answer.

### Hooks and block rules

```typescript
const agent = new BrowserAgent({
  name: "rates",
  model: openai("gpt-6.1-sol"),
  blockActions: [
    { action: "back", message: "Going back clears this form. Use the Edit button." },
    { action: "navigate", match: /logout/, message: "Stay signed in." },
  ],
  allowFail: false,
  hooks: {
    beforeAction: async (ctx, action) => {
      if (action.action === "click" && (await ctx.page.locator(".session-expired").count())) {
        return { refuse: "The session expired. Sign in again before clicking anything." };
      }
    },
    afterAction: async (ctx, action, outcome) => {
      if (action.action !== "click") return;
      const rows = await ctx.page.locator("table.rates tr").count();
      return { ...outcome, output: `The rates table now has ${rows} rows.` };
    },
  },
});
```

Every action, including each of the `initialActions`, `done` and `fail`, goes through these checks in order:

1. `blockActions`: the first rule whose `action` and `match` fit refuses the action with its `message`. `match` is a pattern tested against the action's one-line summary, or a function given the action. Leave it out to block every action of that type.
2. `allowFail: false` refuses `fail`, so the agent keeps working or returns `done` with what it has. Default: `true`.
3. `hooks.beforeAction(ctx, action)` returns nothing to let the action run, `{ refuse: "why" }` to skip it, or `{ replace: otherAction }` to run another action in its place. A replacement is checked against `blockActions` again.
4. The action runs.
5. `hooks.afterAction(ctx, action, outcome)` returns nothing, or a new outcome `{ ok, output?, didNavigate?, error? }`. `output` is what the planner reads next. `ok: false` counts towards `maxFailures`.

A refused action is recorded in `steps` with `ok: false` and the planner reads the message on its next step. A hook that throws counts as a failed action. `afterAction` is not called for `done`, `fail`, a refused action, or while a JavaScript dialog has the page frozen.

`ctx` is `{ run, step, source, page, browser, history, dialog, signal }`. `run` is the same `RunContext` core `Agent` hooks receive. `source` is `"model"` or `"initialAction"`. `page` is the active tab as a Playwright `Page`. `browser` has `url()`, `sendKeys()`, `pressKey()`, `evaluate()`, `listTabs()`, `switchTab()` and `closeTab()`. Hooks are your own code and are trusted: they see the page as it is, including text the planner sees masked. Actions arrive with credential placeholders such as `{{password}}` not yet replaced.

`hooks.beforeRun(ctx)`, `hooks.afterRun(ctx, output)` and `hooks.onError(ctx, error)` work as they do on core `Agent`. `afterRun` gets every result the run returns, including `success: false`. `onError` runs in its place when the run breaks with an error.

### Tabs the site opens

A tab opened by a link, a script or a popup now gets a tab ID and appears in the planner's **Open tabs** list, so `switch_tab` and `close_tab` work on it. When the active tab closes, the tab used before it becomes active.

Set `followNewTabs: true` to switch to such a tab as soon as an action opens it. The planner is told: `This action opened tab-1 at https://…. It is now the active tab; the previous tab is tab-0.` A new tab on a host that `allowedDomains`, `prohibitedDomains` or `blockIpAddresses` rules out is closed. Default: `false`.

### Your own Playwright code before the planner starts

```typescript
import { BrowserAgent, CredentialVault } from "@agentium/browser";

const agent = new BrowserAgent({
  name: "rates",
  model: openai("gpt-6.1-sol"),
  startUrl: "https://carrier.example/login",
  credentials: new CredentialVault().fromEnv({ email: "CARRIER_EMAIL", password: "CARRIER_PASSWORD" }),
  setup: async ({ page, typeCredential }) => {
    await typeCredential(page.locator("#email"), "{{email}}");
    await typeCredential(page.locator("#password"), "{{password}}");
    await page.click("button[type=submit]");
    await page.waitForURL("**/dashboard");
    return { note: "Signed in. The dashboard is open." };
  },
});
```

- `setup` runs once per browser launch, after `startUrl` loads and before `initialActions`. It gets `{ page, context, browser, typeCredential, signal }`. No model call is made for it.
- Return `{ note }` to tell the planner what you did. If `setup` throws, the run ends with `success: false` and `result: "setup failed: <message>"`, and the planner is never called.
- `typeCredential(locator, "{{name}}")` fills the vault value into a field. The value is not logged or returned.
- A reused `keepAlive` browser skips `setup`. Set `setupOnReuse: true` to run it on every run.
- With `dialogPolicy: "ask"` (the default), a JavaScript dialog that opens during `setup` ends the run. Use `"accept"` or `"dismiss"` for pages that open dialogs while you sign in.
- `result.initialActions` lists how each of the `initialActions` ended: `{ action, ok, output?, error? }`. `initialActionsPolicy: "stop"` ends the run at the first one that fails. Default: `"continue"`, which logs the failure and carries on.

### Every checkpoint, and a schema for them

`result.checkpoints` lists every saved checkpoint, oldest first, as `{ name, value, step, at }`. It is always an array and is filled even when the run fails. `result.checkpoint` is still the last value. Each save emits a `browser.checkpoint` event with `{ name, value, step }`.

Set `checkpointSchema` to check every checkpoint value. A value that does not match is refused, nothing is saved, and the planner is told which fields are wrong. A refusal does not count towards `maxFailures`.

### Model options, costs and logs

| Option | What it does | Default |
| --- | --- | --- |
| `temperature` | Sampling temperature for planner calls. | `0.1` |
| `maxTokens` | Most output tokens per planner call. | `1024`, or `4096` with `structuredOutput` |
| `reasoning` | Reasoning settings for planner calls. | The model's own |
| `providerOptions` | Provider request options for planner calls, such as `{ serviceTier: "priority" }`. | None |
| `logger` | An object with `debug`, `info`, `warn` and `error`. It receives every log line, prefixed `[BrowserAgent:<name>]`. `logLevel` is ignored when it is set. | The built-in console logger at `logLevel` |
| `logDoneResult` | `false` logs `Done` without the answer. A number logs at most that many characters. | The whole answer; with `structuredOutput`, the line `Done (structured answer)` |

To set options for every call a model makes, including `extract` and `judge` calls, wrap the model with `withDefaults` from `@agentium/core`:

```typescript
import { openai, withDefaults } from "@agentium/core";

const model = withDefaults(openai("gpt-6.1-sol"), {
  maxTokens: 8192,
  providerOptions: { serviceTier: "priority" },
});
```

An option the call sets itself wins over the default.

`result.costs` is the cost of the run, in the same shape as core `RunOutput.costs`. It is present when you pass a `costTracker` or run the agent as a tool of an Agent that has one. The agent logs one warning when calls in a run could not be priced.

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
