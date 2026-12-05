import { existsSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { formatAxSnapshot, parseAxTree, type RawAxNode } from "./ax.js";
import { GRID_TILE_SELECTORS } from "./captcha.js";
import {
  type BrowserIdentity,
  buildStealthContextOpts,
  buildStealthLaunchArgs,
  headedIdentity,
  READ_IDENTITY,
} from "./stealth.js";
import type {
  AxElement,
  AxSnapshot,
  BrowserDialog,
  BrowserDownload,
  DomElement,
  DomScrollContext,
  DomSnapshot,
  HumanizeConfig,
  PageInfo,
  StealthConfig,
} from "./types.js";

/** Longest `cdp` result returned to the planner, in characters. */
export const CDP_RESULT_LIMIT = 8192;

/** How long the page must show no pending navigation or download before `takeDownloads` believes none is coming. */
const DOWNLOAD_SETTLE_MS = 500;

/** Never requested: the page that reads the browser's identity is answered locally. */
const IDENTITY_URL = "https://identity.invalid/";

/** Load the automation library. Patchright has Playwright's API and is installed separately. */
async function loadDriver(driver: "playwright" | "patchright"): Promise<any> {
  if (driver === "playwright") return import("playwright");
  // A variable, so the type checker and bundler do not require the optional package.
  const optional: string = driver;
  try {
    return await import(optional);
  } catch {
    throw new Error(`driver "${driver}" is not installed. Run: npm install ${driver}`);
  }
}

/**
 * Playwright wrapper with stealth anti-detection, human-like behavior,
 * indexed DOM element resolution, and a rich action vocabulary.
 *
 * The `BrowserProvider` is intentionally LLM-agnostic — it exposes the
 * primitives that `BrowserAgent` orchestrates via vision+DOM reasoning.
 */
export class BrowserProvider {
  private browser: any = null;
  private context: any = null;
  private page: any = null;
  private pages: Map<string, any> = new Map();
  private activeTabId = "tab-0";
  private tabCounter = 0;
  /** Tabs that were active before the current one, oldest first. */
  private tabHistory: string[] = [];
  /** Tabs the site opened that nobody has asked about yet. */
  private openedTabs: string[] = [];
  private _viewport: { width: number; height: number };
  private _videoDir?: string;
  private _humanize?: Required<HumanizeConfig>;
  /**
   * Most recent DOM snapshot (one per `extractDOM` call). Indexed actions
   * (`clickByIndex`, `inputByIndex`, …) resolve their `index` against this.
   */
  private _lastDom: DomElement[] = [];
  /** Most recent accessibility snapshot. `clickByAx` / `typeByAx` resolve ids against this. */
  private _lastAx: AxElement[] = [];
  /** True if we connected over CDP (don't tear down the browser on close). */
  private _attached = false;
  private _dialogPolicy: "ask" | "accept" | "dismiss" = "ask";
  /** Dialogs still open, oldest first. The page is frozen until each is answered. */
  private _dialogs: Array<BrowserDialog & { handle: any }> = [];
  private _dialogWaiters = new Set<() => void>();
  private _downloadDir = resolve("browser-downloads");
  private _downloads: BrowserDownload[] = [];
  private _downloadsInFlight = new Set<Promise<void>>();
  private _downloadPaths = new Set<string>();
  /** Navigation requests with no response yet. Any of them may turn out to be a download. */
  private _navigations = new Set<unknown>();
  /** The user agent and client hints pages are given in headless mode. Null: the browser's own are left alone. */
  private _identity: BrowserIdentity | null = null;
  /** Pages whose client hints have been set, so each is done once. */
  private _identified = new WeakMap<object, Promise<void>>();
  private _acceptLanguage?: string;
  /** True when the driver runs `evaluate` code where page variables are out of sight. */
  private _isolatesPageCode = false;
  /** Where the pointer was left, so the next move starts from there. */
  private _pointer: { x: number; y: number } | null = null;
  /** Things that happened on their own (auto-answered dialog, finished download), for the planner. */
  private _notices: string[] = [];

  constructor() {
    this._viewport = { width: 1280, height: 720 };
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  async launch(opts?: {
    headless?: boolean;
    viewport?: { width: number; height: number };
    storageState?: string;
    recordVideo?: boolean | { dir: string };
    stealth?: boolean | StealthConfig;
    humanize?: boolean | HumanizeConfig;
    cdpUrl?: string;
    dialogPolicy?: "ask" | "accept" | "dismiss";
    downloadDir?: string;
    browserChannel?: "chrome" | "chromium";
    userDataDir?: string;
    driver?: "playwright" | "patchright";
  }): Promise<void> {
    if (opts?.userDataDir && opts.storageState) {
      throw new Error(
        "userDataDir and storageState cannot be combined: the profile directory already holds the session.",
      );
    }
    const chromium = (await loadDriver(opts?.driver ?? "playwright")).chromium;
    // Patchright runs page code in a world of its own unless asked otherwise.
    this._isolatesPageCode = opts?.driver === "patchright";

    this._viewport = opts?.viewport ?? { width: 1280, height: 720 };
    this._dialogPolicy = opts?.dialogPolicy ?? "ask";
    this._downloadDir = resolve(opts?.downloadDir ?? "browser-downloads");

    // ── Humanize defaults ──────────────────────────────────────────
    if (opts?.humanize) {
      const h = typeof opts.humanize === "object" ? opts.humanize : {};
      this._humanize = {
        typingDelay: h.typingDelay ?? [40, 120],
        clickJitter: h.clickJitter ?? 3,
        actionDelay: h.actionDelay ?? [200, 800],
        mouseMovement: h.mouseMovement ?? true,
      };
    }

    // ── CDP attach mode ────────────────────────────────────────────
    if (opts?.cdpUrl) {
      this.browser = await chromium.connectOverCDP(opts.cdpUrl);
      this._attached = true;
      // Reuse the first existing context if any, else create one.
      const contexts = this.browser.contexts();
      this.context = contexts.length > 0 ? contexts[0] : await this.browser.newContext({ viewport: this._viewport });
      const existingPages = this.context.pages();
      this.page = existingPages.length > 0 ? existingPages[0] : await this.context.newPage();
      this.adoptFirstTab();
      this.watchContext();
      return;
    }

    const stealthEnabled = !!opts?.stealth;
    const stealthCfg: StealthConfig = typeof opts?.stealth === "object" ? opts.stealth : {};
    const headless = opts?.headless ?? true;

    // ── Launch options ─────────────────────────────────────────────
    // Window sizing is tricky:
    //   - Headless: there is no OS window. Viewport emulation alone
    //     governs the rendering surface. Don't pass --window-size.
    //   - Headed:  Chromium opens an OS window at its own default size
    //     (often 1920×1080+ on wide monitors). Our `viewport` emulates
    //     the page at a smaller size (1280×720 by default), so the page
    //     renders 1280px wide inside a 1920px window — leaving a blank
    //     strip on the right ("half-screen zoom-out").
    //
    // In headed mode we pass --window-size matching the viewport, but
    // pad the HEIGHT by ~140px to account for the title bar + tab strip
    // + URL bar so the inner content area lines up exactly with the
    // emulated viewport. (v2.0.6 forgot the padding and the page got
    // zoomed-out because the inner area was shorter than the viewport.)
    const launchOpts: Record<string, unknown> = { headless };

    const args: string[] = [];
    if (stealthEnabled) {
      const stealth = buildStealthLaunchArgs(stealthCfg);
      args.push(...stealth.args);
      if (stealth.proxy) launchOpts.proxy = stealth.proxy;
    }
    if (!headless) {
      const CHROME_VERTICAL_CHROME_PX = 140;
      args.push(`--window-size=${this._viewport.width},${this._viewport.height + CHROME_VERTICAL_CHROME_PX}`);
      args.push("--window-position=0,0");
    }
    if (args.length) launchOpts.args = args;
    if (opts?.browserChannel === "chrome") {
      launchOpts.channel = "chrome";
    } else if (stealthEnabled && headless) {
      // Headless by default runs the "headless shell", a different program
      // from the browser: no `window.chrome`, no plugins, no WebGL, and its
      // own brand in the client hints. Full Chromium without a window is the
      // real browser, and `channel: "chromium"` is how Playwright selects it.
      if (existsSync(chromium.executablePath())) {
        launchOpts.channel = "chromium";
      } else {
        console.warn(
          '[agentium/browser] stealth: full Chromium is not installed, so the headless shell is used and sites can tell. Run `npx playwright install chromium`, or set browserChannel: "chrome".',
        );
      }
    }

    // ── Context options ────────────────────────────────────────────
    const contextOpts: Record<string, unknown> = stealthEnabled
      ? buildStealthContextOpts(stealthCfg, this._viewport)
      : { viewport: this._viewport };

    if (opts?.storageState) {
      contextOpts.storageState = opts.storageState;
    }

    if (opts?.recordVideo) {
      const dir = typeof opts.recordVideo === "object" ? opts.recordVideo.dir : "./browser-videos";
      contextOpts.recordVideo = { dir, size: this._viewport };
      this._videoDir = dir;
    }

    // A headless browser puts "HeadlessChrome" in its user agent. Ask this
    // browser what it reports and use that with the word taken out, so the
    // user agent still agrees with everything else the browser says.
    const fixUserAgent = headless && !contextOpts.userAgent;
    this._acceptLanguage = typeof contextOpts.locale === "string" ? contextOpts.locale : undefined;

    if (opts?.userDataDir) {
      // A persistent context is browser and context in one, so its user
      // agent must be known before it starts. A throwaway launch finds out.
      if (fixUserAgent) {
        const scout = await chromium.launch(launchOpts);
        try {
          this._identity = await this.learnIdentity(scout);
        } finally {
          await scout.close().catch(() => {});
        }
      }
      if (this._identity) contextOpts.userAgent = this._identity.userAgent;
      // The profile directory keeps cookies and logins between launches.
      this.context = await chromium.launchPersistentContext(resolve(opts.userDataDir), {
        ...launchOpts,
        ...contextOpts,
      });
      this.browser = this.context.browser();
    } else {
      this.browser = await chromium.launch(launchOpts);
      if (fixUserAgent) this._identity = await this.learnIdentity(this.browser);
      if (this._identity) contextOpts.userAgent = this._identity.userAgent;
      this.context = await this.browser.newContext(contextOpts);
    }

    // A persistent context opens with one blank page already.
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    await this.identify(this.page);
    this.adoptFirstTab();
    this.watchContext();
  }

  // ── Identity ─────────────────────────────────────────────────────────

  /**
   * Ask a browser for its user agent and client hints, from a context
   * nothing has been overridden in. Returns null when the user agent needs
   * no fixing or could not be read.
   */
  private async learnIdentity(browser: any): Promise<BrowserIdentity | null> {
    let context: any;
    try {
      context = await browser.newContext();
      const page = await context.newPage();
      // Client hints exist only on secure pages, so answer an https URL from here. Nothing is sent.
      await page.route(IDENTITY_URL, (route: any) => route.fulfill({ contentType: "text/html", body: "" }));
      await page.goto(IDENTITY_URL);
      return headedIdentity(await page.evaluate(READ_IDENTITY));
    } catch (err) {
      console.warn(
        "[agentium/browser] Could not read the browser's user agent; it will say HeadlessChrome:",
        err instanceof Error ? err.message.split("\n")[0] : err,
      );
      return null;
    } finally {
      await context?.close().catch(() => {});
    }
  }

  /**
   * Give a page the browser's own client hints back. Setting a user agent
   * through Playwright makes it guess them from the string (always x86,
   * a platform version copied out of the user agent), and the guess is
   * wrong on most machines. Cross-site iframes keep Playwright's guess:
   * they are separate targets this override does not reach.
   */
  private identify(page: any): Promise<void> {
    let done = this._identified.get(page);
    if (!done) {
      done = this.overrideClientHints(page);
      this._identified.set(page, done);
    }
    return done;
  }

  private async overrideClientHints(page: any): Promise<void> {
    if (!this._identity?.metadata) return;
    try {
      // The session stays attached: Chrome drops the override when it detaches.
      const session = await this.context.newCDPSession(page);
      await session.send("Emulation.setUserAgentOverride", {
        userAgent: this._identity.userAgent,
        userAgentMetadata: this._identity.metadata,
        // This command also carries Accept-Language; leaving it out would undo the locale.
        ...(this._acceptLanguage ? { acceptLanguage: this._acceptLanguage } : {}),
      });
    } catch {
      // The page closed first, or the browser has no such command. Playwright's guess stands.
    }
  }

  // ── Dialogs & downloads ──────────────────────────────────────────────

  /**
   * Listen for JavaScript dialogs and downloads on every page of the
   * context. Without a dialog listener Playwright dismisses dialogs before
   * anyone sees them; with one, the page stays frozen until it is answered.
   */
  private watchContext(): void {
    this.context.on("dialog", (dialog: any) => this.onDialog(dialog));
    for (const page of this.context.pages()) this.watchDownloads(page);
    this.context.on("page", (page: any) => {
      this.watchDownloads(page);
      void this.identify(page);
      // A link, script or popup opened this tab. `newTab` takes its own tabs back out.
      const known = this.pages.size;
      const tabId = this.registerTab(page);
      if (this.pages.size > known) this.openedTabs.push(tabId);
    });
    // The browser decides "download or page?" when the response headers
    // arrive, so a navigation is tracked from the request until then.
    this.context.on("request", (request: any) => {
      if (request.isNavigationRequest()) this._navigations.add(request);
    });
    this.context.on("response", (response: any) => this._navigations.delete(response.request()));
    this.context.on("requestfailed", (request: any) => this._navigations.delete(request));
    this.context.on("requestfinished", (request: any) => this._navigations.delete(request));
  }

  private watchDownloads(page: any): void {
    page.on("download", (download: any) => this.onDownload(download));
  }

  private onDialog(dialog: any): void {
    const type = String(dialog.type());
    const message = String(dialog.message()).slice(0, 500);
    // "Leave site?" prompts would hang every navigation away from the page.
    if (type === "beforeunload") {
      void dialog.accept().catch(() => {});
      return;
    }
    if (this._dialogPolicy === "ask") {
      this._dialogs.push({ type, message, handle: dialog });
      for (const wake of this._dialogWaiters) wake();
      return;
    }
    const accept = this._dialogPolicy === "accept";
    void (accept ? dialog.accept() : dialog.dismiss()).catch(() => {});
    this._notices.push(`A ${type} dialog said "${message}" and was ${accept ? "accepted" : "dismissed"} automatically`);
  }

  /** The oldest dialog still waiting for an answer, if any. */
  pendingDialog(): BrowserDialog | null {
    const first = this._dialogs[0];
    return first ? { type: first.type, message: first.message } : null;
  }

  /** Answer the oldest open dialog. Returns it, or null when none is open. */
  async answerDialog(accept: boolean, promptText?: string): Promise<BrowserDialog | null> {
    const first = this._dialogs.shift();
    if (!first) return null;
    try {
      if (accept) await first.handle.accept(promptText);
      else await first.handle.dismiss();
    } catch {
      // The page closed or navigated; the dialog went with it.
    }
    return { type: first.type, message: first.message };
  }

  /** Dismiss every open dialog so the page can be read again. */
  async dismissDialogs(): Promise<void> {
    while (this._dialogs.length > 0) await this.answerDialog(false);
  }

  /**
   * Wait for `work`, but stop waiting the moment a dialog needs an answer.
   * A dialog freezes the page, so the click or navigation that opened it
   * cannot finish first. `settled` resolves once `work` does finish; await
   * it after answering the dialog.
   */
  async untilDialog<T>(work: Promise<T>): Promise<{ value: T } | { dialog: BrowserDialog; settled: Promise<void> }> {
    let wake: () => void = () => {};
    const opened = new Promise<void>((done) => {
      wake = done;
    });
    this._dialogWaiters.add(wake);
    if (this._dialogs.length > 0) wake();
    try {
      const winner = await Promise.race([work.then((value) => ({ value })), opened.then(() => null)]);
      if (winner) return winner;
      const dialog = this.pendingDialog();
      // Answered already, so nothing is frozen: wait for the work after all.
      if (!dialog) return { value: await work };
      const settled = work.then(
        () => {},
        () => {},
      );
      return { dialog, settled };
    } finally {
      this._dialogWaiters.delete(wake);
    }
  }

  private onDownload(download: any): void {
    const work: Promise<void> = this.saveDownload(download).finally(() => this._downloadsInFlight.delete(work));
    this._downloadsInFlight.add(work);
  }

  private async saveDownload(download: any): Promise<void> {
    try {
      // basename: the site picks this name, so it must not be able to climb out of the folder.
      const name = basename(String(download.suggestedFilename() || "download"));
      await mkdir(this._downloadDir, { recursive: true });
      const path = this.freeDownloadPath(name);
      await download.saveAs(path);
      const bytes = (await stat(path)).size;
      this._downloads.push({ name, path, bytes });
      this._notices.push(`Downloaded "${name}" (${bytes} bytes) to ${path}`);
    } catch (err) {
      this._notices.push(`A download failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  }

  /** `report.pdf`, or `report (1).pdf` when that name is taken. */
  private freeDownloadPath(name: string): string {
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let path = join(this._downloadDir, name);
    for (let n = 1; this._downloadPaths.has(path) || existsSync(path); n++) {
      path = join(this._downloadDir, `${stem} (${n})${ext}`);
    }
    this._downloadPaths.add(path);
    return path;
  }

  /**
   * Hand over the files downloaded since the last call. Waits up to
   * `waitMs` for downloads still in flight; slower ones are reported by the
   * next call.
   *
   * A click returns before the browser announces the download it started,
   * so "nothing in flight" right after an action proves nothing. This
   * returns once no navigation is waiting for its response and no download
   * is being saved, and that has held for `settleMs`.
   */
  async takeDownloads(waitMs = 30_000, settleMs = DOWNLOAD_SETTLE_MS): Promise<BrowserDownload[]> {
    const deadline = Date.now() + waitMs;
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      if (this._navigations.size > 0 || this._downloadsInFlight.size > 0) quietSince = Date.now();
      else if (Date.now() - quietSince >= settleMs) break;
      await this.sleep(20);
    }
    return this._downloads.splice(0);
  }

  /** Hand over the notices queued since the last call. */
  takeNotices(): string[] {
    return this._notices.splice(0);
  }

  // ── Cookie / Auth Persistence ────────────────────────────────────────

  async saveStorageState(path: string): Promise<void> {
    this.ensureContext();
    await this.context.storageState({ path });
  }

  // ── Navigation ───────────────────────────────────────────────────────

  async navigate(url: string): Promise<void> {
    this.ensurePage();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error(`Invalid URL scheme: only http:// and https:// are allowed`);
    }
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await this.waitForStable(500);
  }

  async back(): Promise<void> {
    this.ensurePage();
    await this.page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
  }

  /** URL of the active tab. Never touches the page, so it works while a dialog is open. */
  currentUrl(): string {
    return this.page ? String(this.page.url()) : "";
  }

  /** Leave the current page for an empty one. */
  async blank(): Promise<void> {
    this.ensurePage();
    await this.page.goto("about:blank");
  }

  /** URLs of the active tab's child frames, for `evaluate` with `frameUrl`. */
  listFrames(max = 10): string[] {
    if (!this.page) return [];
    const urls = new Set<string>();
    for (const frame of (this.page.frames() as any[]).slice(1)) {
      const url = String(frame.url());
      if (url && url !== "about:blank") urls.add(url);
    }
    return [...urls].slice(0, max);
  }

  // ── Screenshot ───────────────────────────────────────────────────────

  async screenshot(): Promise<Buffer> {
    this.ensurePage();
    // `scale: "css"` forces the screenshot to viewport (CSS pixel) dimensions
    // regardless of the context's `deviceScaleFactor`. Keeps the image the
    // vision model sees aligned 1:1 with the coordinate space used for
    // mouse clicks.
    return await this.page.screenshot({
      type: "png",
      fullPage: false,
      scale: "css",
    });
  }

  async captchaSignals(): Promise<{ url: string; text: string; frameUrls: string[] }> {
    this.ensurePage();
    const url: string = this.page.url();
    let text = "";
    try {
      text = await this.visibleText(2000);
    } catch {
      text = "";
    }
    const frameUrls: string[] = [];
    try {
      for (const frame of this.page.frames() as Array<{ url?: () => string }>) {
        const frameUrl = typeof frame.url === "function" ? frame.url() : "";
        if (frameUrl) frameUrls.push(frameUrl);
      }
    } catch {
      /* ignore */
    }
    return { url, text, frameUrls };
  }

  async clickInFrame(urlMatch: RegExp, selector: string): Promise<boolean> {
    this.ensurePage();
    for (const frame of this.matchingFrames(urlMatch)) {
      try {
        const loc = frame.locator(selector).first();
        if ((await loc.count()) === 0) continue;
        await this.clickLocator(loc, 3_000);
        return true;
      } catch {
        /* frame not ready */
      }
    }
    return false;
  }

  async clickFrameGridCell(urlMatch: RegExp, index: number): Promise<boolean> {
    this.ensurePage();
    for (const frame of this.matchingFrames(urlMatch)) {
      for (const selector of GRID_TILE_SELECTORS) {
        try {
          const loc = frame.locator(selector);
          const count = await loc.count();
          if (index >= 0 && index < count) {
            await this.clickLocator(loc.nth(index), 3_000);
            return true;
          }
        } catch {
          /* tile not ready */
        }
      }
    }
    return false;
  }

  async screenshotFrame(urlMatch: RegExp): Promise<Buffer | null> {
    this.ensurePage();
    for (const frame of this.matchingFrames(urlMatch)) {
      try {
        const buf = await frame.locator("body").screenshot({ type: "png", timeout: 5_000 });
        if (buf && Buffer.isBuffer(buf) ? buf.length > 0 : Buffer.from(buf).length > 0) {
          return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        }
      } catch {
        /* frame not screenshotable */
      }
    }
    return null;
  }

  private matchingFrames(urlMatch: RegExp): any[] {
    const frames = (this.page.frames() as any[]).filter((frame) => {
      try {
        return urlMatch.test(frame.url());
      } catch {
        return false;
      }
    });
    return frames.sort((a, b) => scoreCaptchaFrame(b.url()) - scoreCaptchaFrame(a.url()));
  }

  /** Viewport size in CSS pixels (matches screenshot dimensions). */
  get viewport(): { width: number; height: number } {
    return this._viewport;
  }

  /** Most recent DOM snapshot. Each entry has a stable `index`. */
  get lastDom(): DomElement[] {
    return this._lastDom;
  }

  // ── Coordinate-based Interaction ─────────────────────────────────────

  async click(x: number, y: number): Promise<void> {
    this.ensurePage();

    const [cx, cy] = this.clampToViewport(x, y);
    const [fx, fy] = this.jitter(cx, cy);

    if (this._humanize?.mouseMovement) {
      await this.humanMouseMove(fx, fy);
    }

    if (this._humanize) await this.page.mouse.click(fx, fy, { delay: this.pressTime() });
    else await this.page.mouse.click(fx, fy);
    this._pointer = { x: fx, y: fy };
    await this.humanPause();
  }

  async type(text: string): Promise<void> {
    this.ensurePage();
    await this.typeText(text);
    await this.humanPause();
  }

  /**
   * Type into whatever has focus. With humanize on, every key waits its
   * own time: one delay for the whole string is a rhythm no person has.
   */
  private async typeText(text: string): Promise<void> {
    if (!this._humanize) {
      await this.page.keyboard.type(text, { delay: 30 });
      return;
    }
    const [min, max] = this._humanize.typingDelay;
    for (const char of text) {
      await this.page.keyboard.type(char);
      // Now and then a longer gap, as between words or while finding a key.
      await this.sleep(Math.random() < 0.08 ? this.randInt(max, max * 3) : this.randInt(min, max));
    }
  }

  /**
   * Click a locator. With humanize on, the pointer travels to a point
   * inside the element and the button is held for a moment; Playwright on
   * its own jumps to the exact centre and releases in the same instant.
   */
  private async clickLocator(loc: any, timeout: number): Promise<void> {
    if (!this._humanize) {
      await loc.click({ timeout });
      return;
    }
    await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    const box = await loc.boundingBox({ timeout }).catch(() => null);
    if (!box) {
      await loc.click({ timeout, delay: this.pressTime() });
      return;
    }
    // Somewhere in the middle of the element, not dead centre.
    const position = { x: box.width * (0.3 + Math.random() * 0.4), y: box.height * (0.3 + Math.random() * 0.4) };
    const target = { x: box.x + position.x, y: box.y + position.y };
    if (this._humanize.mouseMovement) await this.humanMouseMove(target.x, target.y);
    await loc.click({ timeout, position, delay: this.pressTime() });
    this._pointer = target;
  }

  /** How long a mouse button stays down, in ms. */
  private pressTime(): number {
    return this.randInt(40, 110);
  }

  async clickAndType(x: number, y: number, text: string): Promise<void> {
    const [cx, cy] = this.clampToViewport(x, y);
    await this.click(cx, cy);
    await this.sleep(this._humanize ? this.randInt(150, 350) : 200);
    const [fx, fy] = this.jitter(cx, cy);
    await this.page.mouse.click(fx, fy, { clickCount: 3 });
    await this.sleep(this._humanize ? this.randInt(80, 200) : 100);
    await this.type(text);
  }

  async pressKey(key: string): Promise<void> {
    this.ensurePage();
    await this.page.keyboard.press(key);
  }

  /**
   * Send arbitrary keyboard keys / shortcuts. Accepts a single
   * Playwright key spec (`"Enter"`, `"Control+l"`, `"Shift+ArrowDown"`)
   * or a space-separated sequence (`"Tab Tab Enter"`).
   */
  async sendKeys(keys: string): Promise<void> {
    this.ensurePage();
    const tokens = keys.trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      await this.page.keyboard.press(token);
      await this.sleep(this._humanize ? this.randInt(40, 120) : 30);
    }
    await this.humanPause();
  }

  async scroll(direction: "up" | "down", amount?: number): Promise<void> {
    this.ensurePage();
    const base = amount ?? 400;
    const jittered = this._humanize ? base + this.randInt(-40, 40) : base;
    const scrollY = direction === "down" ? jittered : -jittered;

    if (this._humanize) {
      const steps = this.randInt(2, 4);
      const perStep = scrollY / steps;
      for (let i = 0; i < steps; i++) {
        await this.page.mouse.wheel(0, perStep);
        await this.sleep(this.randInt(30, 80));
      }
    } else {
      await this.page.mouse.wheel(0, scrollY);
    }

    await this.humanPause();
  }

  // ── Indexed Interaction (preferred path) ─────────────────────────────

  /**
   * Build a Playwright locator for a DOM-snapshot index. Each `extractDOM`
   * call tags surviving elements with `data-bua-idx="<n>"`; we resolve by
   * that attribute. Returns null if the index is unknown.
   */
  private locatorForIndex(index: number): any | null {
    if (!this.page) return null;
    if (!this._lastDom.find((e) => e.index === index)) return null;
    return this.page.locator(`[data-bua-idx="${index}"]`).first();
  }

  /**
   * Click an element by its DOM-snapshot index. The most reliable click
   * path on dynamic pages — survives layout shifts and DPR oddities.
   */
  async clickByIndex(index: number, opts?: { timeout?: number }): Promise<boolean> {
    this.ensurePage();
    const loc = this.locatorForIndex(index);
    if (!loc) return false;
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      await this.clickLocator(loc, opts?.timeout ?? 5000);
      await this.humanPause();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Focus an indexed input, optionally clear it, and type. Returns false
   * if the index couldn't be resolved or the input couldn't be focused.
   */
  async inputByIndex(
    index: number,
    text: string,
    opts?: { clear?: boolean; submit?: boolean; timeout?: number },
  ): Promise<boolean> {
    this.ensurePage();
    const loc = this.locatorForIndex(index);
    if (!loc) return false;
    try {
      const timeout = opts?.timeout ?? 5000;
      await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      if (opts?.clear !== false) {
        await loc.fill("", { timeout });
      }
      // Type key by key rather than `fill` so input event listeners that
      // depend on keystrokes (autocomplete, validation) still trigger.
      await this.clickLocator(loc, timeout);
      if (this._humanize) {
        await loc.focus({ timeout });
        await this.typeText(text);
      } else {
        await loc.pressSequentially(text, { delay: 30 });
      }
      if (opts?.submit) {
        await this.page.keyboard.press("Enter");
      }
      await this.humanPause();
      return true;
    } catch {
      return false;
    }
  }

  async uploadFileByIndex(index: number, path: string): Promise<boolean> {
    this.ensurePage();
    const loc = this.locatorForIndex(index);
    if (!loc) return false;
    try {
      await loc.setInputFiles(path, { timeout: 5000 });
      await this.humanPause();
      return true;
    } catch {
      return false;
    }
  }

  /** Scroll the indexed element into view (no click). */
  async scrollIntoViewByIndex(index: number): Promise<boolean> {
    this.ensurePage();
    const loc = this.locatorForIndex(index);
    if (!loc) return false;
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }

  // ── Text-based Interaction ───────────────────────────────────────────

  /**
   * Deterministic, DOM-based click using Playwright's text locator.
   *
   * Returns `true` if a matching, visible, clickable element was found and
   * clicked within `timeout` ms; `false` otherwise (so the caller can fall
   * back to coordinate clicking). Substring-matches by default — e.g.
   * `clickByText("Cheapest")` matches "Cheapest · 23-28 days · $2,550".
   */
  async clickByText(keyword: string, opts?: { timeout?: number }): Promise<boolean> {
    this.ensurePage();
    const timeout = opts?.timeout ?? 3000;
    try {
      const locator = this.page.locator(`text=${keyword}`).first();
      await this.clickLocator(locator, timeout);
      await this.humanPause();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Scroll the first occurrence of `text` into view. Returns false if no
   * match was found within the timeout.
   */
  async findText(text: string, opts?: { timeout?: number }): Promise<boolean> {
    this.ensurePage();
    const timeout = opts?.timeout ?? 3000;
    try {
      const locator = this.page.getByText(text).first();
      await locator.scrollIntoViewIfNeeded({ timeout });
      return true;
    } catch {
      return false;
    }
  }

  // ── Dropdowns ────────────────────────────────────────────────────────

  /**
   * Read the options of a native `<select>` at the given DOM-snapshot
   * index. Returns `[]` if the element is not a `<select>`.
   */
  async dropdownOptions(index: number): Promise<{ value: string; label: string; selected: boolean }[]> {
    this.ensurePage();
    const loc = this.locatorForIndex(index);
    if (!loc) return [];
    try {
      return (await loc.evaluate((el: any) => {
        if (el?.tagName !== "SELECT") return [];
        return Array.from(el.options).map((opt: any) => ({
          value: opt.value,
          label: (opt.label || opt.textContent || "").trim(),
          selected: !!opt.selected,
        }));
      })) as { value: string; label: string; selected: boolean }[];
    } catch {
      return [];
    }
  }

  /**
   * Select an option in a native `<select>` by its visible text or value.
   * Returns false if the element isn't a `<select>` or no option matched.
   */
  async selectDropdown(index: number, text: string): Promise<boolean> {
    this.ensurePage();
    const loc = this.locatorForIndex(index);
    if (!loc) return false;
    try {
      await loc.selectOption({ label: text }, { timeout: 3000 });
      await this.humanPause();
      return true;
    } catch {
      try {
        await loc.selectOption({ value: text }, { timeout: 3000 });
        await this.humanPause();
        return true;
      } catch {
        return false;
      }
    }
  }

  // ── JS Evaluation ────────────────────────────────────────────────────

  /**
   * Run arbitrary JS in the page context. The caller is responsible for
   * gating this behind a config flag — the BrowserAgent only routes the
   * `evaluate` action here when `allowEvaluate: true`.
   *
   * The code is wrapped in `(async () => { ... })()` and the return value
   * is coerced to a string for the model.
   *
   * With `frameUrl`, the code runs in the first frame whose URL contains
   * that string. Playwright reaches cross-origin frames, which page script
   * in the main frame cannot.
   */
  async evaluate(code: string, frameUrl?: string): Promise<string> {
    this.ensurePage();
    let target = this.page;
    if (frameUrl) {
      target = (this.page.frames() as any[]).find((frame) => String(frame.url()).includes(frameUrl));
      if (!target) {
        const known = this.listFrames().join(", ") || "none";
        throw new Error(`evaluate failed: no frame URL contains "${frameUrl}". Frames on this page: ${known}`);
      }
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const fn = new Function(`return (async () => { ${code} })()`) as any;
      // This code is written against the page, so it must run where the
      // page's own variables are. Patchright does that only when its fourth
      // argument, `isolatedContext`, is false.
      const result = this._isolatesPageCode
        ? await target.evaluate(fn, undefined, undefined, false)
        : await target.evaluate(fn);
      if (result === undefined) return "undefined";
      if (result === null) return "null";
      if (typeof result === "string") return result;
      try {
        return JSON.stringify(result);
      } catch {
        return String(result);
      }
    } catch (e: any) {
      throw new Error(`evaluate failed: ${e?.message ?? e}`);
    }
  }

  // ── Chrome DevTools Protocol ─────────────────────────────────────────

  /** Open a CDP session on the active tab for one piece of work, then detach. */
  private async withCdp<T>(work: (session: any) => Promise<T>): Promise<T> {
    this.ensurePage();
    const session = await this.context.newCDPSession(this.page);
    try {
      return await work(session);
    } finally {
      await session.detach().catch(() => {});
    }
  }

  /**
   * Send one CDP command to the active tab and return the result as JSON,
   * cut at `CDP_RESULT_LIMIT`. The caller gates this behind `allowCdp`.
   */
  async cdp(method: string, params?: Record<string, unknown>): Promise<string> {
    if (!/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) {
      throw new Error(`cdp failed: "${method}" is not a Domain.method name`);
    }
    let result: unknown;
    try {
      result = await this.withCdp((session) => session.send(method, params ?? {}));
    } catch (e: any) {
      throw new Error(`cdp ${method} failed: ${String(e?.message ?? e).split("\n")[0]}`);
    }
    const json = JSON.stringify(result ?? {});
    if (json.length <= CDP_RESULT_LIMIT) return json;
    return `${json.slice(0, CDP_RESULT_LIMIT)}…[cut: ${json.length} characters in full. Ask for less.]`;
  }

  // ── Accessibility snapshot ───────────────────────────────────────────

  /**
   * Snapshot the interactive controls of the active tab from Chrome's
   * accessibility tree. Covers the whole main document, not only the
   * viewport, and uses the names a screen reader would announce. Child
   * frames are not included.
   */
  async extractAx(opts?: { maxElements?: number }): Promise<AxSnapshot> {
    const { nodes } = await this.withCdp<{ nodes?: RawAxNode[] }>((session) =>
      session.send("Accessibility.getFullAXTree"),
    );
    const { elements, omitted } = parseAxTree(nodes ?? [], opts?.maxElements ?? 200);
    this._lastAx = elements;
    return { text: formatAxSnapshot(elements, omitted), elements };
  }

  /** Most recent accessibility snapshot. */
  get lastAx(): AxElement[] {
    return this._lastAx;
  }

  /** Scroll an accessibility control into view and return its centre in viewport pixels. */
  private async axCenter(session: any, backendNodeId: number): Promise<{ x: number; y: number } | null> {
    await session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    const { quads } = await session.send("DOM.getContentQuads", { backendNodeId });
    const quad: number[] | undefined = quads?.[0];
    if (!quad || quad.length < 8) return null;
    return {
      x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
      y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
    };
  }

  /**
   * Click a control by its accessibility-snapshot id. Returns false when
   * the id is unknown or the control is gone or has no box on screen.
   */
  async clickByAx(id: number): Promise<boolean> {
    this.ensurePage();
    const target = this._lastAx.find((e) => e.id === id);
    if (!target) return false;
    let point: { x: number; y: number } | null;
    try {
      point = await this.withCdp((session) => this.axCenter(session, target.backendNodeId));
    } catch {
      return false;
    }
    if (!point) return false;
    await this.click(point.x, point.y);
    return true;
  }

  /**
   * Click a text control by its accessibility-snapshot id, optionally
   * clear it, and type. Returns false under the same conditions as
   * `clickByAx`.
   */
  async typeByAx(id: number, text: string, opts?: { clear?: boolean; submit?: boolean }): Promise<boolean> {
    this.ensurePage();
    const target = this._lastAx.find((e) => e.id === id);
    if (!target) return false;
    const { backendNodeId } = target;
    let point: { x: number; y: number } | null;
    try {
      point = await this.withCdp((session) => this.axCenter(session, backendNodeId));
    } catch {
      return false;
    }
    if (!point) return false;
    await this.click(point.x, point.y);
    if (opts?.clear !== false) {
      // Select what is there, then delete it with a real key press so
      // framework-controlled inputs see the change.
      await this.withCdp(async (session) => {
        const { object } = await session.send("DOM.resolveNode", { backendNodeId });
        await session.send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: `function () {
            if (typeof this.select === "function") this.select();
            else if (this.isContentEditable) getSelection().selectAllChildren(this);
          }`,
        });
      });
      await this.page.keyboard.press("Backspace");
    }
    await this.type(text);
    if (opts?.submit) await this.page.keyboard.press("Enter");
    return true;
  }

  // ── Page text (for `extract`) ────────────────────────────────────────

  /**
   * Returns a clean text representation of the visible page body, with
   * optional link extraction. Used by the BrowserAgent's `extract` action
   * — the text is passed to a (usually cheap) LLM with the user's query.
   */
  async pageText(opts?: { extractLinks?: boolean; maxChars?: number }): Promise<string> {
    this.ensurePage();
    const maxChars = opts?.maxChars ?? 20_000;
    const extractLinks = !!opts?.extractLinks;
    const raw: string = await this.page.evaluate((withLinks: boolean) => {
      const doc = (globalThis as any).document;
      // Walk the body, skipping invisible nodes, scripts, styles.
      const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);
      const win = (globalThis as any).window;
      const lines: string[] = [];

      function visit(node: any) {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = (node.nodeValue || "").trim();
          if (t) lines.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = (node.tagName as string).toUpperCase();
        if (SKIP.has(tag)) return;
        const style = win.getComputedStyle(node);
        if (style && (style.visibility === "hidden" || style.display === "none")) return;
        if (tag === "A" && withLinks) {
          const href = node.getAttribute("href") || "";
          const txt = (node.innerText || node.textContent || "").trim();
          if (txt && href) {
            lines.push(`[${txt}](${href})`);
            return;
          }
        }
        for (const child of node.childNodes) visit(child);
      }
      visit(doc.body);
      return lines.join("\n");
    }, extractLinks);
    const collapsed = raw.replace(/\n{3,}/g, "\n\n").trim();
    return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}\n…[truncated]` : collapsed;
  }

  // ── DOM Extraction (with index tagging) ──────────────────────────────

  /**
   * Snapshot the interactive elements visible in the viewport, tag each
   * with a `data-bua-idx="<n>"` attribute (used by indexed actions), and
   * return:
   *   - `text`: a human-readable string fed to the model
   *   - `elements`: the structured list with stable indices
   *   - `scroll`: spatial context (pages above/below, hidden interactive count)
   *
   * Five properties matter for accuracy:
   *  - **Hit-tested**: each listed coordinate / index actually reaches the
   *    labeled element (overlays / occlusion skip the entry).
   *  - **Visibility filtered (with parent chain)**: an element is dropped
   *    if itself OR any ancestor is `display:none`, `visibility:hidden`,
   *    `pointer-events:none`, or near-zero opacity.
   *  - **Shadow DOM piercing**: traverses open shadow roots so custom
   *    elements / web components are visible to the agent.
   *  - **Same-origin iframes**: walks into each accessible iframe and
   *    includes its interactive elements (offset by the iframe's screen
   *    position so the coordinates the model sees are still viewport-
   *    relative).
   *  - **`cursor: pointer` fallback pass**: catches custom React widgets
   *    that have no semantic role/href/onclick but are clickable.
   */
  async extractDOM(opts?: { maxElements?: number }): Promise<DomSnapshot> {
    this.ensurePage();
    const max = opts?.maxElements ?? 200;

    // ── Main document pass (with shadow DOM piercing) ─────────────
    const mainResult = await this.page
      .evaluate((limit: number) => {
        return (globalThis as any).__buaExtract(limit, 0, 0, "main");
      }, max)
      .catch(async () => {
        // First-time call: install the extractor as a per-page global and retry.
        await this.installExtractorScript();
        return await this.page.evaluate((limit: number) => {
          return (globalThis as any).__buaExtract(limit, 0, 0, "main");
        }, max);
      });

    const collected: DomElement[] = mainResult.elements;
    const scroll: DomScrollContext = mainResult.scroll;

    // ── Same-origin iframe pass (best-effort) ─────────────────────
    try {
      const frames = this.page.frames();
      for (const frame of frames) {
        if (frame === this.page.mainFrame()) continue;
        if (collected.length >= max) break;
        let bbox: { x: number; y: number } | null = null;
        try {
          const owner = await frame.frameElement();
          if (owner) {
            const rect = await owner.boundingBox();
            if (rect) bbox = { x: rect.x, y: rect.y };
          }
        } catch {
          /* cross-origin or detached — skip */
          continue;
        }
        if (!bbox) continue;
        let iframeRes: { elements: DomElement[] } | null = null;
        try {
          iframeRes = await frame.evaluate(
            (args: { limit: number; ox: number; oy: number; frame: string }) => {
              return (globalThis as any).__buaExtract(args.limit, args.ox, args.oy, args.frame);
            },
            { limit: max - collected.length, ox: bbox.x, oy: bbox.y, frame: frame.url() || "(iframe)" },
          );
        } catch {
          // Either cross-origin (we'd get a SecurityError) or the
          // extractor isn't installed in that frame. Try to install &
          // retry once.
          try {
            await frame.evaluate(this.extractorScriptSource());
            iframeRes = await frame.evaluate(
              (args: { limit: number; ox: number; oy: number; frame: string }) => {
                return (globalThis as any).__buaExtract(args.limit, args.ox, args.oy, args.frame);
              },
              { limit: max - collected.length, ox: bbox.x, oy: bbox.y, frame: frame.url() || "(iframe)" },
            );
          } catch {
            /* cross-origin — silently skip */
          }
        }
        if (iframeRes?.elements?.length) {
          // Reindex iframe entries to continue after the main doc's last index.
          const offset = collected.length;
          for (let i = 0; i < iframeRes.elements.length; i++) {
            const e = iframeRes.elements[i];
            e.index = offset + i + 1;
            collected.push(e);
            if (collected.length >= max) break;
          }
        }
      }
    } catch {
      /* iframe traversal best-effort */
    }

    this._lastDom = collected;

    const lines = collected.map((e) => {
      const typeSuffix = e.type ? `(${e.type})` : "";
      const frameSuffix = e.frame && e.frame !== "main" ? ` [frame]` : "";
      return `[${e.index}] [${e.cx},${e.cy}] ${e.role}${typeSuffix}${frameSuffix}: "${e.label}"`;
    });

    // Preserve the legacy DomElement[] shape; old callers see what they always saw.
    return { text: lines.join("\n"), elements: collected, scroll };
  }

  /**
   * Install the `__buaExtract` global on the main page. Idempotent —
   * subsequent calls are no-ops.
   */
  private async installExtractorScript(): Promise<void> {
    if (!this.page) return;
    await this.page.evaluate(this.extractorScriptSource());
  }

  /**
   * The extractor source. Lives in its own method so we can also inject
   * it into iframes that haven't yet had it loaded.
   *
   * This function intentionally runs entirely in the page context. It:
   *   - traverses the regular DOM + open shadow roots (deep)
   *   - applies a parent-chain visibility filter
   *   - applies a `cursor:pointer` second pass for custom widgets
   *   - hit-tests each candidate at its center to avoid overlay collisions
   *   - returns scroll context (pages above/below, hidden counts)
   *   - tags survivors with `data-bua-idx` for indexed actions
   */
  private extractorScriptSource(): string {
    return /* js */ `
      (function () {
        if (typeof window.__buaExtract === "function") return;

        function isAncestorVisible(el) {
          let cur = el;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            const s = window.getComputedStyle(cur);
            if (!s) return false;
            if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return false;
            if (parseFloat(s.opacity || "1") < 0.05) return false;
            cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
          }
          return true;
        }

        function collectSemantic(root, out) {
          if (!root || !root.querySelectorAll) return;
          var sel = [
            "a[href]", "button", "input", "textarea", "select",
            "[role='button']", "[role='link']", "[role='tab']",
            "[role='menuitem']", "[role='checkbox']", "[role='radio']",
            "[role='switch']", "[role='combobox']", "[role='option']",
            "[onclick]", "[contenteditable='true']", "[tabindex]:not([tabindex='-1'])"
          ].join(",");
          var found = root.querySelectorAll(sel);
          for (var i = 0; i < found.length; i++) out.push(found[i]);
          // shadow DOM piercing
          var all = root.querySelectorAll("*");
          for (var j = 0; j < all.length; j++) {
            var n = all[j];
            if (n.shadowRoot) collectSemantic(n.shadowRoot, out);
          }
        }

        function collectPointer(root, out, cap) {
          if (!root || !root.querySelectorAll) return;
          var all = root.querySelectorAll("*");
          var vh = window.innerHeight, vw = window.innerWidth;
          for (var i = 0; i < all.length && out.length < cap; i++) {
            var el = all[i];
            var tag = (el.tagName || "").toLowerCase();
            if (!tag || tag === "html" || tag === "body" || tag === "head" || tag === "script" || tag === "style") continue;
            var rect = el.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 4) continue;
            if (rect.bottom < 0 || rect.top > vh) continue;
            if (rect.right < 0 || rect.left > vw) continue;
            var s = window.getComputedStyle(el);
            if (s.cursor !== "pointer") continue;
            out.push(el);
            if (el.shadowRoot) collectPointer(el.shadowRoot, out, cap);
          }
        }

        function countHiddenInteractive(root, vh, vw) {
          if (!root || !root.querySelectorAll) return 0;
          var sel = ["a[href]","button","input","textarea","select","[role='button']","[role='link']","[role='tab']","[role='menuitem']"].join(",");
          var n = 0;
          var found = root.querySelectorAll(sel);
          for (var i = 0; i < found.length; i++) {
            var r = found[i].getBoundingClientRect();
            if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) n++;
          }
          return n;
        }

        window.__buaExtract = function (limit, offsetX, offsetY, frameName) {
          // Clear stale markers each call.
          var stale = document.querySelectorAll("[data-bua-idx]");
          for (var s = 0; s < stale.length; s++) stale[s].removeAttribute("data-bua-idx");

          var vh = window.innerHeight, vw = window.innerWidth;
          var semantic = []; collectSemantic(document, semantic);
          var pointer = []; collectPointer(document, pointer, 2000);
          var all = semantic.concat(pointer);

          var entries = [];
          var seen = new Set();

          for (var i = 0; i < all.length; i++) {
            var el = all[i];
            if (seen.has(el)) continue;
            var rect = el.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 4) continue;
            if (rect.bottom < 0 || rect.top > vh) continue;
            if (rect.right < 0 || rect.left > vw) continue;

            var style = window.getComputedStyle(el);
            if (style.visibility === "hidden" || style.display === "none" ||
                style.pointerEvents === "none" || parseFloat(style.opacity || "1") < 0.1) continue;
            if (!isAncestorVisible(el)) continue;

            var cx = Math.round(Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2)));
            var cy = Math.round(Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2)));

            try {
              var hit = document.elementFromPoint(cx, cy);
              if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) continue;
              if (hit && el.contains(hit)) seen.add(hit);
            } catch (_) {}
            seen.add(el);
            entries.push({ el: el, cx: cx, cy: cy });
          }

          entries.sort(function (a, b) { return a.cy === b.cy ? a.cx - b.cx : a.cy - b.cy; });

          var out = [];
          var idx = 1;
          for (var k = 0; k < entries.length && out.length < limit; k++) {
            var ent = entries[k];
            var el = ent.el;
            var tag = (el.tagName || "").toLowerCase();
            var role = el.getAttribute("role") || tag;
            var type = el.getAttribute("type") || "";
            var innerText = (el.innerText || el.textContent || "");
            var text = innerText.trim().replace(/\\s+/g, " ").slice(0, 80);
            var placeholder = el.getAttribute("placeholder") || "";
            var ariaLabel = el.getAttribute("aria-label") || "";
            var title = el.getAttribute("title") || "";
            var name = el.getAttribute("name") || "";
            var href = el.getAttribute("href") || "";
            // Field contents are never labels. Password, OTP and payment values
            // must not enter model observations or recorded DOM snapshots.
            var isField = tag === "input" || tag === "textarea" || el.isContentEditable === true;
            var label = ariaLabel || (isField ? "" : text) || placeholder || title || name;
            if (!label && href) label = href.slice(0, 60);
            if (!label) label = "(" + tag + (type ? (" type=" + type) : "") + ")";

            el.setAttribute("data-bua-idx", String(idx));
            out.push({
              index: idx,
              cx: ent.cx + offsetX,
              cy: ent.cy + offsetY,
              role: role,
              type: type || undefined,
              label: label,
              tag: tag,
              isInput: tag === "input" || tag === "textarea" || el.isContentEditable === true,
              isSelect: tag === "select",
              isFile: tag === "input" && type === "file",
              frame: frameName,
            });
            idx++;
          }

          // Scroll context (only meaningful for the main frame; iframes pass through).
          var doc = document.scrollingElement || document.documentElement || document.body;
          var pagesAbove = 0, pagesBelow = 0;
          if (doc && vh > 0) {
            pagesAbove = Math.max(0, Math.round(doc.scrollTop / vh));
            var below = Math.max(0, doc.scrollHeight - doc.scrollTop - vh);
            pagesBelow = Math.round(below / vh);
          }

          // Hidden interactive count over the WHOLE document tree.
          var hidden = countHiddenInteractive(document, vh, vw);

          return {
            elements: out,
            scroll: {
              pagesAbove: pagesAbove,
              pagesBelow: pagesBelow,
              totalInteractive: out.length + hidden,
              hiddenInteractive: hidden,
            },
          };
        };
      })();
    `;
  }

  // ── Page Info ────────────────────────────────────────────────────────

  async getPageInfo(): Promise<PageInfo> {
    this.ensurePage();
    const url: string = this.page.url();
    let title = "";
    try {
      title = await this.page.title();
    } catch (err) {
      console.warn("[agentium/browser] Error getting page title:", err instanceof Error ? err.message : err);
    }
    return { url, title, viewportSize: this._viewport };
  }

  async waitForStable(minWait = 300): Promise<void> {
    this.ensurePage();
    await this.sleep(minWait);
    try {
      await this.page.waitForLoadState("networkidle", { timeout: 5_000 });
    } catch (err) {
      console.warn("[agentium/browser] Error waiting for stable:", err instanceof Error ? err.message : err);
    }
  }

  // ── Multi-Tab / Parallel Browsing ────────────────────────────────────

  private adoptFirstTab(): void {
    this.tabCounter = 0;
    this.activeTabId = "tab-0";
    this.tabHistory = [];
    this.openedTabs = [];
    this.pages.set("tab-0", this.page);
    const first = this.page;
    first.on?.("close", () => this.forgetTab("tab-0", first));
  }

  /** Give a page a tab ID, or return the one it has. */
  private registerTab(page: any): string {
    for (const [id, known] of this.pages) if (known === page) return id;
    this.tabCounter++;
    const tabId = `tab-${this.tabCounter}`;
    this.pages.set(tabId, page);
    page.on?.("close", () => this.forgetTab(tabId, page));
    return tabId;
  }

  /** Drop a closed tab. When it was the active one, the tab used before it becomes active. */
  private forgetTab(tabId: string, page: unknown): void {
    // A late close event from an earlier launch must not drop a tab that reuses its ID.
    if (this.pages.get(tabId) !== page) return;
    this.pages.delete(tabId);
    this.tabHistory = this.tabHistory.filter((id) => id !== tabId);
    this.openedTabs = this.openedTabs.filter((id) => id !== tabId);
    if (this.activeTabId !== tabId) return;
    const next = this.tabHistory.pop() ?? this.pages.keys().next().value;
    if (next === undefined) return;
    this.activeTabId = next;
    this.page = this.pages.get(next);
  }

  /** IDs of the tabs the site opened since the last call. Tabs made with `newTab` are not included. */
  takeOpenedTabs(): string[] {
    return this.openedTabs.splice(0);
  }

  /** Wait for a tab to finish its first load. Resolves quietly when it takes longer than `timeoutMs`. */
  async waitForTab(tabId: string, timeoutMs = 15_000): Promise<void> {
    const page = this.pages.get(tabId);
    if (!page) throw new Error(`Tab "${tabId}" not found`);
    await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
  }

  /** The active tab, as a Playwright `Page`. */
  get activePage(): any {
    this.ensurePage();
    return this.page;
  }

  /** The Playwright `BrowserContext` every tab belongs to. */
  get browserContext(): any {
    this.ensureContext();
    return this.context;
  }

  async newTab(url?: string): Promise<string> {
    this.ensureContext();
    const newPage = await this.context.newPage();
    await this.identify(newPage);
    const tabId = this.registerTab(newPage);
    this.openedTabs = this.openedTabs.filter((id) => id !== tabId);

    if (url) {
      await newPage.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    return tabId;
  }

  async switchTab(tabId: string): Promise<void> {
    const targetPage = this.pages.get(tabId);
    if (!targetPage) throw new Error(`Tab "${tabId}" not found`);
    if (tabId !== this.activeTabId) {
      this.tabHistory = this.tabHistory.filter((id) => id !== tabId);
      this.tabHistory.push(this.activeTabId);
    }
    this.page = targetPage;
    this.activeTabId = tabId;
    await this.page.bringToFront();
  }

  async closeTab(tabId: string): Promise<void> {
    if (this.pages.size <= 1) throw new Error("Cannot close the last tab");
    const targetPage = this.pages.get(tabId);
    if (!targetPage) throw new Error(`Tab "${tabId}" not found`);

    await targetPage.close();
    this.forgetTab(tabId, targetPage);
  }

  async visibleText(maxChars = 2000): Promise<string> {
    this.ensurePage();
    return this.page.evaluate(
      (n: number) => ((globalThis as any).document?.body?.innerText ?? "").slice(0, n),
      maxChars,
    );
  }

  /**
   * Grep visible page text. No LLM. Used by `search_page`.
   */
  async searchPage(opts: {
    pattern: string;
    regex?: boolean;
    caseSensitive?: boolean;
    maxResults?: number;
    contextChars?: number;
  }): Promise<Array<{ match: string; context: string; index: number }>> {
    this.ensurePage();
    const pattern = opts.pattern;
    const useRegex = !!opts.regex;
    const caseSensitive = !!opts.caseSensitive;
    const maxResults = Math.min(Math.max(opts.maxResults ?? 20, 1), 50);
    const contextChars = opts.contextChars ?? 100;
    return this.page.evaluate(
      ({ pattern, useRegex, caseSensitive, maxResults, contextChars }: Record<string, unknown>) => {
        const doc = (globalThis as any).document;
        const text = doc?.body?.innerText ?? "";
        const src = String(pattern);
        const flags = caseSensitive ? "g" : "gi";
        let re: RegExp;
        try {
          re = useRegex ? new RegExp(src, flags) : new RegExp(src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
        } catch {
          return [];
        }
        const matches: Array<{ match: string; context: string; index: number }> = [];
        let m: RegExpExecArray | null = re.exec(text);
        while (m && matches.length < Number(maxResults)) {
          const start = Math.max(0, m.index - Number(contextChars));
          const end = Math.min(text.length, m.index + m[0].length + Number(contextChars));
          matches.push({ match: m[0], context: text.slice(start, end), index: m.index });
          if (!re.global) break;
          m = re.exec(text);
        }
        return matches;
      },
      { pattern, useRegex, caseSensitive, maxResults, contextChars },
    );
  }

  /**
   * querySelectorAll over the page. No LLM. Used by `find_elements`.
   */
  async findElements(
    selector: string,
    opts?: { maxResults?: number },
  ): Promise<Array<{ tag: string; text: string; href?: string }>> {
    this.ensurePage();
    const maxResults = Math.min(Math.max(opts?.maxResults ?? 50, 1), 80);
    return this.page.evaluate(
      ({ selector, maxResults }: { selector: string; maxResults: number }) => {
        const doc = (globalThis as any).document;
        let nodes: any[];
        try {
          nodes = Array.from(doc.querySelectorAll(selector)).slice(0, maxResults);
        } catch {
          return [];
        }
        return nodes.map((el: any) => ({
          tag: String(el.tagName ?? "").toLowerCase(),
          text: String(el.textContent ?? "")
            .trim()
            .slice(0, 200),
          href: el.href ? String(el.href) : undefined,
        }));
      },
      { selector, maxResults },
    );
  }

  listTabs(): { id: string; url: string; active: boolean }[] {
    const tabs: { id: string; url: string; active: boolean }[] = [];
    for (const [id, pg] of this.pages) {
      tabs.push({ id, url: pg.url(), active: id === this.activeTabId });
    }
    return tabs;
  }

  get currentTabId(): string {
    return this.activeTabId;
  }

  // ── Video Recording ──────────────────────────────────────────────────

  async getVideoPath(tabId?: string): Promise<string | null> {
    const targetPage = tabId ? this.pages.get(tabId) : this.page;
    if (!targetPage) return null;
    try {
      const video = targetPage.video();
      if (!video) return null;
      return await video.path();
    } catch (err) {
      console.warn("[agentium/browser] Error getting video path:", err instanceof Error ? err.message : err);
      return null;
    }
  }

  get videoDir(): string | undefined {
    return this._videoDir;
  }

  // ── Cleanup ──────────────────────────────────────────────────────────

  async close(): Promise<void> {
    await this.dismissDialogs();
    try {
      if (this.context && !this._attached) await this.context.close();
    } catch (err) {
      console.warn("[agentium/browser] Error closing context:", err instanceof Error ? err.message : err);
    }
    try {
      if (this.browser && !this._attached) await this.browser.close();
      else if (this.browser && this._attached) {
        // CDP-attached: don't kill the remote browser, just detach.
        try {
          await this.browser.close();
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      console.warn("[agentium/browser] Error closing browser:", err instanceof Error ? err.message : err);
    }
    this.page = null;
    this.context = null;
    this.browser = null;
    this.pages.clear();
    this._lastDom = [];
    this._lastAx = [];
    this._attached = false;
    this._downloads = [];
    this._downloadPaths.clear();
    this._navigations.clear();
    this._notices = [];
    this._identity = null;
    this._identified = new WeakMap();
    this._pointer = null;
  }

  // ── Private: Humanize helpers ────────────────────────────────────────

  /** Add small random offset to coordinates to avoid pixel-perfect bot patterns. */
  private jitter(x: number, y: number): [number, number] {
    if (!this._humanize) return [x, y];
    const j = this._humanize.clickJitter;
    return [x + this.randInt(-j, j), y + this.randInt(-j, j)];
  }

  /**
   * Safety net: clamp coordinates returned by the vision model to the actual
   * viewport. If a model occasionally returns image-space coordinates from a
   * 2x screenshot (despite our `scale: "css"` fix), this prevents Playwright
   * from clicking at e.g. (2200, 1300) and either erroring or landing on a
   * random off-screen element.
   */
  private clampToViewport(x: number, y: number): [number, number] {
    const cx = Math.max(0, Math.min(this._viewport.width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(this._viewport.height - 1, Math.round(y)));
    return [cx, cy];
  }

  /**
   * Move the pointer to the target the way a hand does: from where it was
   * left, along a slight arc, slow at both ends and fast in the middle.
   */
  private async humanMouseMove(targetX: number, targetY: number): Promise<void> {
    // The first move of a session has to come from somewhere; any point will do.
    const from = this._pointer ?? {
      x: this.randInt(0, this._viewport.width - 1),
      y: this.randInt(0, this._viewport.height - 1),
    };
    const dx = targetX - from.x;
    const dy = targetY - from.y;
    const distance = Math.hypot(dx, dy);
    // Longer moves take more steps, within limits.
    const steps = Math.max(4, Math.min(30, Math.round(distance / 25))) + this.randInt(0, 3);
    // Bend the path sideways by up to 15% of its length (a quadratic Bézier curve).
    const bend = (Math.random() * 0.3 - 0.15) * distance;
    const controlX = from.x + dx / 2 + (distance ? (-dy / distance) * bend : 0);
    const controlY = from.y + dy / 2 + (distance ? (dx / distance) * bend : 0);

    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const ease = t * t * (3 - 2 * t); // smoothstep
      const rest = 1 - ease;
      const x = rest * rest * from.x + 2 * rest * ease * controlX + ease * ease * targetX;
      const y = rest * rest * from.y + 2 * rest * ease * controlY + ease * ease * targetY;
      await this.page.mouse.move(x + this.randInt(-1, 1), y + this.randInt(-1, 1));
      await this.sleep(this.randInt(4, 14));
    }

    await this.page.mouse.move(targetX, targetY);
    this._pointer = { x: targetX, y: targetY };
  }

  /** Small random pause after an interaction. */
  private async humanPause(): Promise<void> {
    if (!this._humanize) return;
    const [min, max] = this._humanize.actionDelay;
    await this.sleep(this.randInt(min, max));
  }

  private randInt(min: number, max: number): number {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  private ensurePage(): void {
    if (!this.page) throw new Error("Browser not launched. Call launch() first.");
    this.ensureNoDialog();
  }

  private ensureContext(): void {
    if (!this.context) throw new Error("Browser not launched. Call launch() first.");
    this.ensureNoDialog();
  }

  /** An open dialog freezes the page: fail now, not after a stalled timeout. */
  private ensureNoDialog(): void {
    const open = this._dialogs[0];
    if (open) {
      throw new Error(`A ${open.type} dialog is open ("${open.message}"). Answer it with the dialog action first.`);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function scoreCaptchaFrame(url: string): number {
  if (/bframe|challenge|hcaptcha\.com\/captcha/i.test(url)) return 2;
  if (/recaptcha|hcaptcha|turnstile/i.test(url)) return 1;
  return 0;
}
