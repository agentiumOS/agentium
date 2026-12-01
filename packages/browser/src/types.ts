import type { CostTracker, EventBus, LogLevel, ModelProvider, ToolDef, UnifiedMemoryConfig } from "@agentium/core";
import type { CredentialVault } from "./credential-vault.js";

// ── Browser Actions ──────────────────────────────────────────────────────

/**
 * The complete set of actions a `BrowserAgent` can take during a run.
 *
 * Click / type / scroll accept EITHER an `index` (preferred — resolved
 * against the DOM tree we showed the model) OR `x`/`y` coordinates as a
 * fallback. Indexed actions are far more reliable on dynamic pages because
 * they survive layout shifts, devicePixelRatio mismatches, and "the
 * sibling 4 pixels away" failure modes.
 */
export type BrowserAction =
  | {
      action: "click";
      /** Element index from the DOM snapshot. Preferred. */
      index?: number;
      /** Control id from the accessibility snapshot (`observation: "ax" | "both"`). */
      axId?: number;
      /** Fallback x coordinate (CSS pixels). */
      x?: number;
      /** Fallback y coordinate (CSS pixels). */
      y?: number;
      /** Free-form description; if it contains a quoted label, used as a text-locator fallback. */
      description?: string;
    }
  | {
      action: "type";
      /** Element index from the DOM snapshot. Preferred. */
      index?: number;
      /** Control id from the accessibility snapshot (`observation: "ax" | "both"`). */
      axId?: number;
      text: string;
      /** Fallback x coordinate (CSS pixels). */
      x?: number;
      /** Fallback y coordinate (CSS pixels). */
      y?: number;
      /** If true (default), clear the field first. */
      clear?: boolean;
      /** If true (default), press Enter after typing when text ends with `\n`. */
      submit?: boolean;
    }
  | {
      action: "scroll";
      direction: "up" | "down";
      /** Pixels to scroll. Default: 400. */
      amount?: number;
      /** If provided, scroll the element with this index into view instead. */
      index?: number;
    }
  | { action: "navigate"; url: string /** Open the URL in a new tab, then switch to it. */; newTab?: boolean }
  | { action: "search"; query: string; engine?: SearchEngine }
  | { action: "new_tab"; url?: string }
  | { action: "switch_tab"; tabId: string }
  | { action: "close_tab"; tabId: string }
  | {
      action: "search_page";
      pattern: string;
      regex?: boolean;
      caseSensitive?: boolean;
      maxResults?: number;
    }
  | { action: "find_elements"; selector: string; maxResults?: number }
  | { action: "back" }
  | { action: "wait"; ms: number }
  | { action: "screenshot" }
  | { action: "send_keys"; keys: string }
  | { action: "find_text"; text: string }
  | {
      action: "evaluate";
      code: string;
      /** Run in the frame whose URL contains this string, cross-origin frames included. */
      frameUrl?: string;
    }
  | {
      action: "cdp";
      /** One Chrome DevTools Protocol command on the active tab, e.g. `"DOM.getDocument"`. */
      method: string;
      params?: Record<string, unknown>;
    }
  | {
      action: "dialog";
      /** Answer the open JavaScript dialog: OK (`true`) or Cancel (`false`). */
      accept: boolean;
      /** Text for a `prompt()` dialog. */
      promptText?: string;
    }
  | {
      action: "checkpoint";
      /** File name under `workspaceDir`. `.json` is added when missing. */
      name: string;
      /** Any JSON value: the partial result so far. */
      value: unknown;
    }
  | { action: "dropdown_options"; index: number }
  | { action: "select_dropdown"; index: number; text: string }
  | { action: "upload_file"; index: number; path: string }
  | {
      action: "extract";
      /** Natural-language description of what to extract. */
      query: string;
      /** Include link hrefs in the extracted content. Default: false. */
      extractLinks?: boolean;
    }
  | {
      action: "tool";
      /** Name of a custom tool registered on the BrowserAgent. */
      name: string;
      args?: Record<string, unknown>;
    }
  | { action: "done"; result: string }
  | { action: "fail"; reason: string };

// ── DOM Snapshot ────────────────────────────────────────────────────────

/**
 * One entry in the DOM snapshot the model sees. Returned by
 * `BrowserProvider.extractDOM()` alongside the human-readable string form.
 */
export interface DomElement {
  /** Stable 1-based index for this step. Used by indexed actions. */
  index: number;
  /** Center coordinate in CSS pixels (fallback for the model if needed). */
  cx: number;
  cy: number;
  /** ARIA role or tag name. */
  role: string;
  /** Input type, if applicable. */
  type?: string;
  /** Visible label (text / aria-label / placeholder / href / …). */
  label: string;
  /** Tag name. */
  tag: string;
  /** Whether it's an `<input>` / `<textarea>` / `[contenteditable]`. */
  isInput: boolean;
  /** Whether it's a `<select>`. */
  isSelect: boolean;
  /** Whether it's an `<input type="file">`. */
  isFile: boolean;
  /** Origin frame (`"main"` or the iframe `src`/path). */
  frame?: string;
}

/**
 * Scroll-context metadata returned alongside `DomElement[]`. Gives the
 * model spatial awareness so it can decide when to scroll vs when more
 * content is below / above the fold.
 */
export interface DomScrollContext {
  /** Approximate viewports of scrollable content above the current view. */
  pagesAbove: number;
  /** Approximate viewports of scrollable content below the current view. */
  pagesBelow: number;
  /** Total interactive elements found (visible + hidden combined). */
  totalInteractive: number;
  /** Count of interactive elements that exist on the page but aren't in the viewport. */
  hiddenInteractive: number;
}

/** One interactive control from Chrome's accessibility tree. */
export interface AxElement {
  /** 1-based id for this step. Used by `axId` on click / type. */
  id: number;
  role: string;
  name: string;
  disabled?: boolean;
  checked?: "true" | "false" | "mixed";
  expanded?: boolean;
  /** CDP node handle the runtime clicks and focuses. */
  backendNodeId: number;
}

/** Return value of `BrowserProvider.extractAx()`. */
export interface AxSnapshot {
  text: string;
  elements: AxElement[];
}

/** A JavaScript `alert` / `confirm` / `prompt` the page opened. */
export interface BrowserDialog {
  type: string;
  message: string;
}

/** A file the browser finished downloading during a run. */
export interface BrowserDownload {
  /** File name the site suggested. */
  name: string;
  /** Where it was saved. */
  path: string;
  bytes: number;
}

/** Post-run verdict from `judge: true`. Advisory: it does not change `success`. */
export interface BrowserJudgement {
  success: boolean;
  failureReason: string | null;
  description: string;
  /** A page or tool result tried to instruct the agent. */
  promptInjection: boolean;
  /** The run met a CAPTCHA, bot check, access block, or rate limit. */
  botOrCaptcha: boolean;
  /** Up to 5 short lessons for the next run on these sites. */
  gotchas: string[];
}

/** Combined return value of `BrowserProvider.extractDOM()`. */
export interface DomSnapshot {
  /** Human-readable string fed to the model. */
  text: string;
  /** Structured list (stable indices) for runtime resolution. */
  elements: DomElement[];
  /** Spatial/scroll context. */
  scroll: DomScrollContext;
}

// ── Config ───────────────────────────────────────────────────────────────

export type SearchEngine = "duckduckgo" | "google" | "bing";

export type BrowserPlanner = "vision" | "jev";

export interface BrowserAgentConfig {
  name: string;
  /**
   * Vision-capable model (GPT-4o, Gemini, etc.).
   * When `planner` is `"jev"`, this model is only used to invent type/search
   * strings (unless `pageExtractionLLM` is set).
   */
  model: ModelProvider;
  /**
   * Who picks the next action.
   * - `"vision"` (default): the model writes JSON from screenshot + DOM.
   * - `"jev"`: each step is a TypeSafe `choice` over this frame's controls
   *   (`click_12`, `back`, `done`, …). Needs `TYPESAFE_API_KEY`.
   */
  planner?: BrowserPlanner;
  /** Jev model id when `planner` is `"jev"`. Default: `jev-latest`. */
  jevModel?: string;
  /**
   * Max DOM elements offered as `click_N` / `type_N` choices (Jev or the
   * observation list). Default: 40.
   */
  maxActionChoices?: number;
  /** Default engine for the `search` action. Default: `duckduckgo`. */
  searchEngine?: SearchEngine;
  /**
   * Optional secondary (usually cheaper) model used for the `extract`
   * action and other text-only sub-tasks. Falls back to `model`.
   */
  pageExtractionLLM?: ModelProvider;
  /**
   * Fallback model used automatically when the primary `model` returns a
   * rate-limit / auth / 5xx error or fails to produce valid JSON several
   * times in a row. Failure-budget aware. Leave unset to disable.
   */
  fallbackModel?: ModelProvider;
  /**
   * Ask the model to emit a structured thinking/evaluation/memory/next_goal
   * envelope around its action(s). Significantly improves accuracy and
   * self-correction on multi-step tasks. Default: `true`. Set `false` for
   * a `flash_mode` that just returns the raw action(s) — useful for very
   * fast / cheap models that are bad at long outputs.
   */
  useThinking?: boolean;
  /**
   * Maximum number of recent step turns kept verbatim in the conversation
   * history sent to the model. Older turns are compacted into a single
   * summary line. Default: 6. Set 0 to disable conversation history
   * entirely (each step rebuilt from scratch — v2.0 behaviour).
   */
  historyWindow?: number;
  /** Extra instructions appended to the default system prompt. */
  instructions?: string;
  /**
   * Append additional instructions to the default system prompt.
   * Alias for `instructions` (browser-use parity). Both are concatenated.
   */
  extendSystemMessage?: string;
  /**
   * Completely replace the default system prompt with this string.
   * The credentials / DOM / coordinate sections are still appended at the
   * end automatically. Most users should use `instructions` instead.
   */
  overrideSystemMessage?: string;
  /** Max vision loop iterations. Default: 30 */
  maxSteps?: number;
  /**
   * Maximum number of consecutive step failures (action threw, invalid
   * JSON from model, locator timeout) before the agent gives up. Default: 3.
   */
  maxFailures?: number;
  /**
   * Maximum number of actions the model can return in a single step.
   * If the model returns an array, we execute them in order until the page
   * navigates or the DOM changes substantially. Default: 3.
   * Set to 1 to force one-action-per-step (the v2.0.x behaviour).
   */
  maxActionsPerStep?: number;
  /**
   * Actions to run before the LLM loop starts. Useful for boilerplate
   * (cookie-banner click, login flow, scrolling) you already know the
   * answer to — saves vision tokens.
   */
  initialActions?: BrowserAction[];
  /**
   * Vision mode. Default: `"auto"`.
   * - `true`: always send a screenshot with every step (v2.0.x behaviour).
   * - `false`: never send screenshots; DOM-only operation.
   * - `"auto"`: send a screenshot on the first step and whenever the model
   *   used the `screenshot` action in the previous step. Saves vision
   *   tokens dramatically on DOM-only-suitable workloads.
   */
  useVision?: boolean | "auto";
  /**
   * If true (default), detect a URL in the task string and navigate to it
   * before the first LLM call — saves one round trip on simple tasks.
   */
  directlyOpenUrl?: boolean;
  /** Run browser without visible window. Default: true */
  headless?: boolean;
  /** Browser viewport size. Default: 1280x720 */
  viewport?: { width: number; height: number };
  /** Initial URL to navigate to before starting the task */
  startUrl?: string;
  /** Milliseconds to wait after each action for the page to settle. Default: 1500 */
  waitAfterAction?: number;
  /** Max consecutive identical actions before the agent auto-fails. Default: 3 */
  maxRepeats?: number;
  /**
   * Include a simplified DOM/accessibility tree (each interactive element
   * tagged with its exact center coordinates) alongside the screenshot.
   * Dramatically improves click accuracy — strongly recommended.
   * Default: true
   */
  useDOM?: boolean;
  /**
   * Allow the `evaluate` action to run arbitrary JavaScript inside the
   * page. Default: false (security). Only enable if you trust the source
   * of task strings — a malicious task could exfiltrate page contents.
   */
  allowEvaluate?: boolean;
  /**
   * Allow the `cdp` action: one raw Chrome DevTools Protocol command per
   * step on the active tab, result capped at 8 KB. Default: false. CDP can
   * read cookies and storage, so enable it only for tasks you trust.
   */
  allowCdp?: boolean;
  /**
   * What the planner sees of the page. Default: `"dom"`.
   * - `"dom"`: the hit-tested DOM snapshot (`index`).
   * - `"ax"`: controls from Chrome's accessibility tree (`axId`), whole page, no scrolling needed.
   * - `"both"`: both lists.
   */
  observation?: "dom" | "ax" | "both";
  /**
   * JavaScript `alert` / `confirm` / `prompt` handling. Default: `"ask"`.
   * - `"ask"`: the planner sees the dialog and answers it with the `dialog` action.
   * - `"accept"` / `"dismiss"`: answered immediately; the planner is told what was shown.
   * `beforeunload` prompts are always accepted so navigation cannot hang.
   */
  dialogPolicy?: "ask" | "accept" | "dismiss";
  /** Where downloaded files are saved. Default: `./browser-downloads`. */
  downloadDir?: string;
  /** Where `checkpoint` actions write JSON. Default: `./browser-workspace`. */
  workspaceDir?: string;
  /**
   * Restrict navigation to specific domains. Wildcard patterns supported:
   * `"example.com"`, `"*.example.com"`, `"http*://example.com"`.
   * Checked on `navigate` and `search`, and again on the page URL after
   * every action, so a click or redirect that leaves the list is undone.
   */
  allowedDomains?: string[];
  /**
   * Block navigation to specific domains. Same pattern format as
   * `allowedDomains`. Evaluated AFTER `allowedDomains`, so if both are
   * set a URL must be in `allowedDomains` AND not in `prohibitedDomains`.
   */
  prohibitedDomains?: string[];
  /** Refuse URLs whose host is an IPv4 or IPv6 literal. Default: false. */
  blockIpAddresses?: boolean;
  /**
   * Path to a Playwright storageState JSON file.
   * Restores cookies, localStorage, and sessionStorage from a previous session.
   */
  storageState?: string;
  /**
   * Connect to an existing browser via Chrome DevTools Protocol instead
   * of launching one. Format: `"http://localhost:9222"`. When set,
   * `headless`, `stealth.args`, `recordVideo`, etc. are ignored — the
   * existing browser's configuration is used.
   */
  cdpUrl?: string;
  /**
   * `"chrome"` launches the installed Google Chrome instead of the bundled
   * Chromium. Default: `"chromium"`.
   */
  browserChannel?: "chrome" | "chromium";
  /**
   * Profile directory kept between runs (cookies, logins, extensions).
   * Chrome locks a profile that is already open, so pass a dedicated
   * directory, not the one your own Chrome is using. Cannot be combined
   * with `storageState`.
   */
  userDataDir?: string;
  /**
   * Leave the browser open after `run()`. The next `run()` continues on the
   * same page; `startUrl` and `initialActions` from config apply to the
   * first run only. Call `close()` when finished. Default: false.
   */
  keepAlive?: boolean;
  /**
   * Make the `search` action call a search API and return titles and URLs.
   * The browser does not open a results page, so search engines cannot
   * bot-block it. Key falls back to `TAVILY_API_KEY` / `SERPAPI_API_KEY`.
   */
  webSearch?: { provider: "tavily" | "serpapi"; apiKey?: string; maxResults?: number };
  /**
   * After the run, ask the model to judge the trace and final screenshot
   * against the task. Fills `BrowserRunOutput.judgement`. One extra model
   * call. Default: false.
   */
  judge?: boolean;
  /**
   * Enable video recording of the browser session.
   * Pass `true` for default dir (`./browser-videos`) or `{ dir: "/path" }`.
   */
  recordVideo?: boolean | { dir: string };
  /**
   * Secure credential vault. The LLM never sees real values — only
   * placeholders like `{{email}}`, `{{password}}`. Real values are
   * injected at execution time and scrubbed from all logs.
   */
  credentials?: CredentialVault;
  /**
   * Make the browser look like one a person is using. Runs full Chromium
   * (or Chrome) and not the headless shell, reports `navigator.webdriver`
   * as false and a desktop-sized screen, and applies the proxy, locale and
   * timezone from a `StealthConfig`. Nothing is patched from page script.
   * Pass `true` for defaults.
   */
  stealth?: boolean | StealthConfig;
  /**
   * The library that drives the browser. `"patchright"` is a patched
   * Playwright build that hides more traces of automation; install it
   * with `npm install patchright`. With it, the `evaluate` action still
   * sees page variables, but page code cannot see the agent's own scripts.
   * Default: `"playwright"`.
   */
  driver?: "playwright" | "patchright";
  /**
   * When a reCAPTCHA / hCaptcha widget renders, freeze the task planner and
   * solve it in the page (checkbox + vision-model grid clicks). Default: true.
   * Cloudflare walls are not solved this way.
   */
  solveCaptchas?: boolean;
  /** How long the in-page solver may work. Default: 120_000. */
  captchaTimeoutMs?: number;
  /**
   * After the solver times out: `fail` the run, or keep a headed window until
   * the challenge disappears (`human`). Default: `fail`.
   */
  captchaFallback?: "fail" | "human";
  /**
   * Simulate human-like behavior — jittered clicks, variable typing speed,
   * mouse movement curves, random micro-pauses.
   * Pass `true` for defaults or a `HumanizeConfig` for fine control.
   */
  humanize?: boolean | HumanizeConfig;
  /**
   * Unified memory config — persist browser sessions, decisions, and
   * summaries of past runs. Same config as Agent and VoiceAgent.
   */
  memory?: UnifiedMemoryConfig;
  /** Skills — pre-packaged or learned tool bundles. */
  skills?: Array<import("@agentium/core").Skill | string>;
  /**
   * Custom tools that the BrowserAgent itself can invoke during a run.
   * The agent emits `{ "action": "tool", "name": "<tool>", "args": {...} }`
   * and we dispatch to the tool's `execute(args)`. Use this for 2FA codes,
   * API calls, file I/O, calling out to other agents — anything the
   * browser can't do alone.
   */
  tools?: ToolDef[];
  /** Applies to custom tools. Native browser operations are unavailable in plan mode. */
  executionPolicy?: import("@agentium/core").ExecutionPolicy;
  approval?: import("@agentium/core").ApprovalConfig;
  approvalManager?: import("@agentium/core").ApprovalManager;
  /** Cost tracker — track vision model token usage and enforce budgets across browser runs. */
  costTracker?: CostTracker;
  logLevel?: LogLevel;
  eventBus?: EventBus;
}

// ── Run options ──────────────────────────────────────────────────────────

export interface BrowserRunOpts {
  /** Inherit the calling Agent's identity, policy and cancellation. */
  context?: import("@agentium/core").RunContext;
  signal?: AbortSignal;
  tenantId?: string;
  runMode?: import("@agentium/core").RunMode;
  /** Override startUrl from config */
  startUrl?: string;
  /** Per-run model API key override */
  apiKey?: string;
  /** Session identifier for memory persistence and event tracking */
  sessionId?: string;
  /** User identifier for memory personalization */
  userId?: string;
  /** Path to save storageState (cookies/auth) after the run completes */
  saveStorageState?: string;
  /** Per-run override of `maxSteps`. */
  maxSteps?: number;
}

// ── Output ───────────────────────────────────────────────────────────────

export interface BrowserRunOutput {
  /** Final text result produced by the agent */
  result: string;
  /** Whether the task completed successfully (vs maxSteps exhausted or fail) */
  success: boolean;
  /** Full action history with screenshots */
  steps: BrowserStep[];
  /** URL at completion */
  finalUrl: string;
  /** Last screenshot captured */
  finalScreenshot: Buffer;
  /** Total time taken in milliseconds */
  durationMs: number;
  /** Video file path (if recordVideo was enabled) */
  videoPath?: string;
  /** Extracted content from every `extract` action, in chronological order. */
  extractedContent?: string[];
  /** Files the browser finished downloading during this run. */
  downloads?: BrowserDownload[];
  /** Value of the last `checkpoint` action. Present even when the run failed or ran out of steps. */
  checkpoint?: unknown;
  /** Verdict from `judge: true`. */
  judgement?: BrowserJudgement;
}

export interface BrowserStep {
  index: number;
  action: BrowserAction;
  /** Screenshot taken before this action was executed. May be empty if useVision=false. */
  screenshot: Buffer;
  pageUrl: string;
  pageTitle: string;
  timestamp: Date;
  /** Simplified DOM snapshot (if useDOM is enabled) */
  dom?: string;
  /** Free-form result string produced by the action (e.g. extract output). */
  output?: string;
  /** Whether this step succeeded (vs threw / failed locator). Default: true. */
  ok?: boolean;
  /** Model's chain-of-thought reasoning (if `useThinking` was on). */
  thinking?: string;
  /** Model's evaluation of whether the previous action met its goal. */
  evaluationPreviousGoal?: string;
  /** Model's running memory of important state. */
  memory?: string;
  /** Model's stated next goal for this step. */
  nextGoal?: string;
}

/**
 * Structured envelope the model returns when `useThinking: true`. Inspired
 * by browser-use's `AgentOutput`. Every field is optional from a runtime
 * standpoint — only `action` is required for execution.
 */
export interface AgentOutput {
  thinking?: string;
  evaluationPreviousGoal?: string;
  memory?: string;
  nextGoal?: string;
  action: BrowserAction | BrowserAction[];
}

// ── Stealth & Humanize ──────────────────────────────────────────────────

export interface StealthConfig {
  /**
   * @deprecated Ignored. Stealth no longer injects page scripts: detectors
   * recognise the patches themselves.
   */
  patchFingerprint?: boolean;
  /**
   * Custom User-Agent string. Default: the browser's own, with "Headless"
   * removed in headless mode. A custom value that names another browser or
   * version will disagree with the client hints the browser sends.
   */
  userAgent?: string;
  /** Browser locale, e.g. `"de-DE"`. Default: the machine's. Set it to match the proxy's country. */
  locale?: string;
  /** Timezone ID (IANA). Default: the machine's. Set it to match the proxy's location. */
  timezone?: string;
  /**
   * `window.screen` size. Default: a common desktop screen the viewport
   * fits on (1920×1080 for the default viewport).
   */
  screen?: { width: number; height: number };
  /** Fake geolocation */
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  /** Ignore HTTPS certificate errors. Default: false (secure). Only enable for local testing. */
  ignoreHTTPSErrors?: boolean;
  /**
   * `window.devicePixelRatio` to emulate. Default: `1`. Set to `2` to mimic
   * a Retina display (sharper screenshots at 2× cost). Setting to 2 on a
   * non-Retina host display can cause the headed window to look zoomed-out
   * or stretched because the OS compositor downsamples a 2× surface.
   */
  deviceScaleFactor?: number;
  /**
   * HTTP/SOCKS proxy. Format: "http://user:pass@host:port". With a proxy
   * set, WebRTC is kept from opening connections that go around it.
   */
  proxy?: { server: string; username?: string; password?: string };
}

export interface HumanizeConfig {
  /** Delay range after each key, in ms. Every key draws its own. Default: [40, 120] */
  typingDelay?: [number, number];
  /** Random pixel offset added to coordinate clicks. Default: 3 */
  clickJitter?: number;
  /** Extra random pause between actions in ms range. Default: [200, 800] */
  actionDelay?: [number, number];
  /**
   * Move the pointer along a curved path from where it last was to the
   * click target, instead of jumping there. Default: true
   */
  mouseMovement?: boolean;
}

// ── Internal types ───────────────────────────────────────────────────────

export interface PageInfo {
  url: string;
  title: string;
  viewportSize: { width: number; height: number };
}
