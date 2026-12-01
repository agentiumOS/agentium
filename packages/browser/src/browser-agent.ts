import { mkdir, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, join, resolve } from "node:path";
import type { ChatMessage, CostTracker, ModelProvider, TokenUsage, ToolDef } from "@agentium/core";
import {
  ApprovalManager,
  choice,
  EventBus,
  getAccountingContext,
  jev,
  Logger,
  MemoryManager,
  meteredGenerate,
  RunContext,
  ToolExecutor,
  withAccountingContext,
} from "@agentium/core";
import { WebSearchToolkit } from "@agentium/core/toolkits/websearch";
import { z } from "zod/v3";
import {
  buildActionSpace,
  DEFAULT_MAX_ACTION_CHOICES,
  guessSearchQuery,
  isBlockedPageUrl,
  isResultTitle,
  isSearchResultsUrl,
  labelToAction,
  looksLikeResultList,
  SERP_TITLE_SELECTORS,
  searchResultLines,
  searchUrl,
  titlesFromElements,
} from "./action-space.js";
import { BrowserProvider } from "./browser-provider.js";
import { type CaptchaKind, classifyCaptcha, solveCaptchaInPage } from "./captcha.js";
import type { CredentialVault } from "./credential-vault.js";
import { buildJudgeMessages, parseJudgement } from "./judge.js";
import { fnvHash, type LoopAdvice, LoopDetector } from "./loop-detector.js";
import { buildSystemPrompt, buildUserMessage, summarizeAction } from "./prompts.js";
import type {
  AgentOutput,
  AxElement,
  BrowserAction,
  BrowserAgentConfig,
  BrowserDialog,
  BrowserJudgement,
  BrowserPlanner,
  BrowserRunOpts,
  BrowserRunOutput,
  BrowserStep,
  DomElement,
  DomScrollContext,
  SearchEngine,
} from "./types.js";

/** State one `run()` carries from the loop to its result. */
interface RunState {
  task: string;
  extractedContent: string[];
  ctx: RunContext;
  /** Value of the last `checkpoint` action. */
  checkpoint?: unknown;
  /** Page work a dialog interrupted. It finishes once the dialog is answered. */
  stalled: Promise<void> | null;
}

/** What the planner is shown at the start of a step. */
interface Observation {
  captcha: "continue" | "fail" | "wall";
  pageInfo: { url: string; title: string };
  domSnapshot?: string;
  scrollCtx?: DomScrollContext;
  elements: DomElement[];
  axSnapshot?: string;
  axElements: AxElement[];
  frames: string[];
  screenshot: Buffer;
}

/** Actions that do not touch the page, so they still work while a dialog freezes it. */
const WORKS_DURING_DIALOG = new Set<BrowserAction["action"]>(["dialog", "wait", "checkpoint", "tool"]);

/** Actions whose output is the point: the planner reads it on the next step. */
const OUTPUT_FOR_PLANNER = new Set<BrowserAction["action"]>([
  "extract",
  "search",
  "find_elements",
  "search_page",
  "evaluate",
  "cdp",
  "dropdown_options",
  "tool",
]);

export class BrowserAgent {
  readonly name: string;
  readonly eventBus: EventBus;

  private model: ModelProvider;
  private pageExtractionLLM: ModelProvider | null;
  private fallbackModel: ModelProvider | null;
  private useThinking: boolean;
  private historyWindow: number;
  private instructions?: string;
  private extendSystemMessage?: string;
  private overrideSystemMessage?: string;
  private maxSteps: number;
  private maxFailures: number;
  private maxActionsPerStep: number;
  private initialActions: BrowserAction[];
  private useVision: boolean | "auto";
  private directlyOpenUrl: boolean;
  private headless: boolean;
  private viewport: { width: number; height: number };
  private defaultStartUrl?: string;
  private waitAfterAction: number;
  private maxRepeats: number;
  private useDOM: boolean;
  private allowEvaluate: boolean;
  private allowCdp: boolean;
  private observation: "dom" | "ax" | "both";
  private dialogPolicy: "ask" | "accept" | "dismiss";
  private downloadDir?: string;
  private workspaceDir: string;
  private allowedDomains?: string[];
  private prohibitedDomains?: string[];
  private blockIpAddresses: boolean;
  private storageState?: string;
  private cdpUrl?: string;
  private browserChannel?: "chrome" | "chromium";
  private driver?: "playwright" | "patchright";
  private userDataDir?: string;
  private keepAlive: boolean;
  private webSearch?: BrowserAgentConfig["webSearch"];
  private judge: boolean;
  /** The browser `keepAlive` left open for the next run. */
  private session: BrowserProvider | null = null;
  private running = false;
  private recordVideo?: boolean | { dir: string };
  private credentials?: CredentialVault;
  private stealth?: import("./types.js").StealthConfig | boolean;
  private solveCaptchas: boolean;
  private captchaTimeoutMs: number;
  private captchaFallback: "fail" | "human";
  private humanize?: import("./types.js").HumanizeConfig | boolean;
  private tools: ToolDef[];
  readonly approvalManager: ApprovalManager | null;
  private executionPolicy?: BrowserAgentConfig["executionPolicy"];
  private planner: BrowserPlanner;
  private jevModel: string;
  private maxActionChoices: number;
  private searchEngine: SearchEngine;
  private jevProvider: ModelProvider | null = null;
  private costTracker: CostTracker | null;
  private memoryManager: MemoryManager | null = null;
  private logger: Logger;

  /** Access the MemoryManager (if memory is configured). */
  get memory(): MemoryManager | null {
    return this.memoryManager;
  }

  constructor(config: BrowserAgentConfig) {
    this.name = config.name;
    this.model = config.model;
    this.pageExtractionLLM = config.pageExtractionLLM ?? null;
    this.fallbackModel = config.fallbackModel ?? null;
    this.useThinking = config.useThinking ?? true;
    this.historyWindow = Math.max(0, config.historyWindow ?? 6);
    this.instructions = config.instructions;
    this.extendSystemMessage = config.extendSystemMessage;
    this.overrideSystemMessage = config.overrideSystemMessage;
    this.maxSteps = config.maxSteps ?? 30;
    this.maxFailures = config.maxFailures ?? 3;
    this.maxActionsPerStep = Math.max(1, config.maxActionsPerStep ?? 3);
    this.initialActions = config.initialActions ?? [];
    this.useVision = config.useVision ?? "auto";
    this.directlyOpenUrl = config.directlyOpenUrl ?? true;
    this.headless = config.headless ?? true;
    this.viewport = config.viewport ?? { width: 1280, height: 720 };
    this.defaultStartUrl = config.startUrl;
    this.waitAfterAction = config.waitAfterAction ?? 1500;
    this.maxRepeats = config.maxRepeats ?? 3;
    this.useDOM = config.useDOM ?? true;
    this.allowEvaluate = config.allowEvaluate ?? false;
    this.allowCdp = config.allowCdp ?? false;
    this.observation = config.observation ?? "dom";
    this.dialogPolicy = config.dialogPolicy ?? "ask";
    this.downloadDir = config.downloadDir;
    this.workspaceDir = resolve(config.workspaceDir ?? "browser-workspace");
    this.allowedDomains = config.allowedDomains;
    this.prohibitedDomains = config.prohibitedDomains;
    this.blockIpAddresses = config.blockIpAddresses ?? false;
    this.storageState = config.storageState;
    this.cdpUrl = config.cdpUrl;
    this.browserChannel = config.browserChannel;
    this.driver = config.driver;
    this.userDataDir = config.userDataDir;
    this.keepAlive = config.keepAlive ?? false;
    this.webSearch = config.webSearch;
    this.judge = config.judge ?? false;
    this.recordVideo = config.recordVideo;
    this.credentials = config.credentials;
    this.stealth = config.stealth;
    this.solveCaptchas = config.solveCaptchas ?? true;
    this.captchaTimeoutMs = config.captchaTimeoutMs ?? 120_000;
    this.captchaFallback = config.captchaFallback ?? "fail";
    this.humanize = config.humanize;
    this.eventBus = config.eventBus ?? new EventBus();
    this.tools = config.tools ?? [];
    this.executionPolicy = config.executionPolicy;
    this.approvalManager =
      config.approvalManager ??
      (config.approval ? new ApprovalManager({ ...config.approval, eventBus: this.eventBus }) : null);
    this.planner = config.planner ?? "vision";
    this.jevModel = config.jevModel ?? "jev-latest";
    this.maxActionChoices = config.maxActionChoices ?? DEFAULT_MAX_ACTION_CHOICES;
    this.searchEngine = config.searchEngine ?? "duckduckgo";
    this.costTracker = config.costTracker ?? null;
    this.logger = new Logger({
      prefix: `BrowserAgent:${config.name}`,
      level: config.logLevel ?? "silent",
    });

    if (config.memory) {
      this.memoryManager = new MemoryManager(config.memory);
    }
  }

  async run(task: string, opts?: BrowserRunOpts): Promise<BrowserRunOutput> {
    const parent = getAccountingContext();
    const tracker = this.costTracker ?? parent?.tracker;
    if (!tracker) return this.runAccounted(task, opts);
    const ctx =
      opts?.context ??
      new RunContext({
        sessionId: opts?.sessionId ?? `browser_${Date.now()}`,
        userId: opts?.userId,
        tenantId: opts?.tenantId,
        signal: opts?.signal,
        runMode: opts?.runMode,
        executionPolicy: this.executionPolicy,
        eventBus: this.eventBus,
      });
    return withAccountingContext(
      {
        ...parent,
        tracker,
        runId: ctx.runId,
        rootRunId: parent?.rootRunId ?? parent?.runId ?? ctx.runId,
        parentRunId: parent?.runId,
        sessionId: ctx.sessionId,
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        agentName: this.name,
        eventBus: this.eventBus,
      },
      () => this.runAccounted(task, { ...opts, context: ctx }),
    );
  }

  private async runAccounted(task: string, opts?: BrowserRunOpts): Promise<BrowserRunOutput> {
    const startTime = Date.now();
    const maxSteps = opts?.maxSteps ?? this.maxSteps;
    const sessionId = opts?.context?.sessionId ?? opts?.sessionId ?? `browser_${startTime}`;
    const userId = opts?.context?.userId ?? opts?.userId;
    const ctx =
      opts?.context ??
      new RunContext({
        sessionId,
        userId,
        tenantId: opts?.tenantId,
        signal: opts?.signal,
        runMode: opts?.runMode,
        executionPolicy: this.executionPolicy,
        eventBus: this.eventBus,
      });
    const executor = new ToolExecutor(this.tools, {
      approvalManager: this.approvalManager ?? undefined,
      executionPolicy: this.executionPolicy,
      agentName: this.name,
    });
    const steps: BrowserStep[] = [];
    const run: RunState = { task, ctx, extractedContent: [], stalled: null };
    const actionHistory: string[] = [];
    let lastExtractResult: string | undefined;
    let consecutiveFailures = 0;
    let lastActionWasScreenshot = false;

    const loop = new LoopDetector();
    /**
     * Rolling conversation history. Each entry stores the structured
     * agent envelope so we can replay model_thoughts to the model on
     * subsequent steps — this is what `historyWindow > 0` buys us.
     */
    const historyTurns: Array<{
      userText: string;
      hasScreenshot: boolean;
      envelope: AgentOutput;
    }> = [];

    // ── Compose instructions (memory + user-provided) ────────────────
    const baseExtra = [this.instructions, this.extendSystemMessage].filter(Boolean).join("\n\n");
    let extraInstructions = baseExtra;
    if (this.memoryManager) {
      await this.memoryManager.ensureReady();
      const memoryContext = await this.memoryManager.buildContext(sessionId, userId, task, this.name);
      if (memoryContext) {
        extraInstructions = extraInstructions ? `${extraInstructions}\n\n${memoryContext}` : memoryContext;
      }
    }

    const credentialKeys = this.credentials?.keys();
    const systemPrompt = buildSystemPrompt(this.viewport, extraInstructions || undefined, credentialKeys, {
      overrideSystemMessage: this.overrideSystemMessage,
      maxActionsPerStep: this.maxActionsPerStep,
      allowEvaluate: this.allowEvaluate,
      allowCdp: this.allowCdp,
      observation: this.observation,
      webSearch: !!this.webSearch,
      tools: this.tools,
      useVision: this.useVision,
      useDOM: this.useDOM,
      useThinking: this.useThinking,
    });

    if (this.keepAlive && this.running) {
      // One kept-alive browser has one page: a second run would drive it at the same time.
      return {
        result: "Error: this keepAlive agent is already running a task. Wait for it to finish.",
        success: false,
        steps,
        finalUrl: "",
        finalScreenshot: Buffer.alloc(0),
        durationMs: Date.now() - startTime,
        extractedContent: run.extractedContent,
      };
    }
    const reused = this.keepAlive ? this.session : null;
    const browser = reused ?? new BrowserProvider();
    if (this.keepAlive) this.running = true;

    try {
      if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
      if (ctx.runMode === "plan") throw new Error("Native browser operations are not supported in plan mode");
      if (reused) {
        this.logger.info("Reusing the kept-alive browser");
      } else {
        this.logger.info("Launching browser", {
          headless: this.headless,
          viewport: this.viewport,
          useDOM: this.useDOM,
          useVision: this.useVision,
          useThinking: this.useThinking,
          cdpUrl: this.cdpUrl ?? undefined,
          recordVideo: !!this.recordVideo,
          stealth: !!this.stealth,
          humanize: !!this.humanize,
        });

        await browser.launch({
          headless: this.headless,
          viewport: this.viewport,
          storageState: this.storageState,
          recordVideo: this.recordVideo,
          stealth: this.stealth,
          humanize: this.humanize,
          cdpUrl: this.cdpUrl,
          dialogPolicy: this.dialogPolicy,
          downloadDir: this.downloadDir,
          browserChannel: this.browserChannel,
          userDataDir: this.userDataDir,
          driver: this.driver,
        });
        if (this.keepAlive) this.session = browser;
      }

      // ── Decide the starting URL ────────────────────────────────
      // A reused browser stays where the last run left it unless this run names a URL.
      const startUrl = opts?.startUrl ?? (reused ? undefined : this.defaultStartUrl) ?? this.detectUrlInTask(task);
      if (startUrl) {
        this.logger.info("Navigating to start URL", { url: startUrl });
        this.assertDomainAllowed(startUrl);
        const arrived = await this.untilDialog(browser, run, browser.navigate(startUrl));
        if (arrived) await this.untilDialog(browser, run, this.navigationHealthCheck(browser, startUrl));
      }

      // ── Run initialActions (no LLM cost) ───────────────────────
      for (const ia of reused ? [] : this.initialActions) {
        try {
          await this.untilDialog(browser, run, this.executeAction(browser, ia, actionHistory, run, ctx, executor));
        } catch (e: any) {
          this.logger.warn("initialAction failed", { action: ia, error: e?.message });
        }
        await this.sleep(this.waitAfterAction);
      }

      // ── Main loop ──────────────────────────────────────────────
      for (let step = 0; step < maxSteps; step++) {
        if (ctx.signal?.aborted) throw new Error("Browser run cancelled");

        // A redirect can land after the action that caused it was checked.
        const strayed = await this.enforceUrlGuard(browser);
        if (strayed) actionHistory.push(`(${strayed})`);
        for (const notice of browser.takeNotices()) actionHistory.push(`(${this.mask(notice)})`);

        // ── Observe the page, unless a dialog has frozen it ────
        const wantVision = this.shouldCaptureVision(step, lastActionWasScreenshot);
        let dialog = browser.pendingDialog();
        const seen = dialog ? null : await this.untilDialog(browser, run, this.observe(browser, ctx, opts, wantVision));
        if (!seen) dialog = browser.pendingDialog();
        const obs = seen?.value ?? this.frozenObservation(browser);
        if (obs.captcha === "fail") {
          return await this.finalize(browser, steps, startTime, opts, run, {
            result: "CAPTCHA was not cleared.",
            success: false,
          });
        }
        // The page moved to a blocked host while it was being read: drop what was read.
        if (this.pageBlockReason(obs.pageInfo.url)) {
          const moved = await this.enforceUrlGuard(browser);
          if (moved) actionHistory.push(`(${moved})`);
          continue;
        }
        const { captcha, pageInfo, domSnapshot, scrollCtx, elements, screenshot } = obs;
        const tabs = browser.listTabs();

        // ── Page-stagnation detection ──────────────────────────
        const pageAdvice: LoopAdvice = dialog
          ? { severity: "none" }
          : loop.recordPage({
              url: pageInfo.url,
              interactiveCount: scrollCtx?.totalInteractive ?? obs.axElements.length,
              textHash: fnvHash(`${domSnapshot ?? ""}${obs.axSnapshot ?? ""}`),
            });
        if (pageAdvice.severity === "abort") {
          return await this.finalize(browser, steps, startTime, opts, run, {
            result: pageAdvice.message ?? "Auto-stopped: page is stagnant.",
            success: false,
          });
        }

        if (wantVision && !dialog) this.eventBus.emit("browser.screenshot", { data: screenshot });

        const isLastStep = step === maxSteps - 1;
        const nudgeParts: string[] = [];
        if (captcha === "wall") {
          nudgeParts.push(
            "This looks like a bot wall (Cloudflare or similar), not a widget CAPTCHA. Wait, go back, or fail. Do not click challenge widgets.",
          );
        }
        if (pageAdvice.severity !== "none" && pageAdvice.message) nudgeParts.push(pageAdvice.message);
        if (isLastStep) {
          nudgeParts.push(
            "This is your FINAL step. Return a `done` action right now summarizing whatever you have, even if partial.",
          );
        }
        const nudge = nudgeParts.length > 0 ? nudgeParts.join(" ") : undefined;

        const userText = buildUserMessage(
          task,
          pageInfo.url,
          pageInfo.title,
          step,
          actionHistory,
          domSnapshot,
          lastExtractResult,
          scrollCtx,
          nudge,
          { current: step, max: maxSteps },
          tabs,
          { dialog, axSnapshot: obs.axSnapshot, frames: obs.frames },
        );

        this.logger.debug("Calling planner", { step, url: pageInfo.url, planner: this.planner, vision: wantVision });

        let envelope: AgentOutput | null = null;

        if (this.planner === "jev") {
          const planned = await this.planWithJev({
            task,
            url: pageInfo.url,
            title: pageInfo.title,
            elements,
            axElements: obs.axElements,
            dialog,
            tabs,
            actionHistory,
            lastExtract: lastExtractResult,
            pagesBelow: scrollCtx?.pagesBelow,
            pagesAbove: scrollCtx?.pagesAbove,
            apiKey: opts?.apiKey,
            signal: ctx.signal,
          });
          envelope = planned.envelope;
        } else {
          const messages = this.buildMessages(systemPrompt, historyTurns, userText, wantVision ? screenshot : null);
          const { response } = await this.callModelWithFallback(messages, opts?.apiKey, ctx.signal);
          if (!response) {
            consecutiveFailures++;
            actionHistory.push(`(model call failed — retrying, ${consecutiveFailures}/${this.maxFailures})`);
            if (consecutiveFailures > this.maxFailures) {
              return await this.forceDone(browser, steps, startTime, opts, run, actionHistory, "model");
            }
            continue;
          }

          const raw = typeof response.message.content === "string" ? response.message.content : "";
          envelope = this.parseEnvelope(raw);
        }

        if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
        if (!envelope) {
          consecutiveFailures++;
          this.logger.warn("Failed to parse planner response", { planner: this.planner, consecutiveFailures });
          if (consecutiveFailures > this.maxFailures) {
            return await this.forceDone(browser, steps, startTime, opts, run, actionHistory, "parse");
          }
          actionHistory.push("(invalid JSON response — retrying)");
          continue;
        }

        // The model produced a parseable envelope; reset the failure counter.
        consecutiveFailures = 0;

        // Push this turn into the rolling history (for next step's context).
        historyTurns.push({ userText, hasScreenshot: wantVision, envelope });
        // Trim to the configured window. Older turns are summarized inline
        // by `buildMessages` so they don't fall out of context entirely.
        if (this.historyWindow > 0 && historyTurns.length > this.historyWindow) {
          historyTurns.splice(0, historyTurns.length - this.historyWindow);
        }

        // Normalize action(s) to an array and cap to maxActionsPerStep.
        const actions: BrowserAction[] = (Array.isArray(envelope.action) ? envelope.action : [envelope.action]).slice(
          0,
          this.maxActionsPerStep,
        );

        let didTerminate: { result: string; success: boolean } | null = null;
        let didNavigate = false;
        lastActionWasScreenshot = false;

        for (let ai = 0; ai < actions.length; ai++) {
          if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
          const action = actions[ai];

          let summary = summarizeAction(action as unknown as Record<string, unknown>);
          if (this.credentials) summary = this.credentials.mask(summary);

          // ── Loop detection ────────────────────────────────────
          const advice: LoopAdvice = loop.recordAction(action);
          if (advice.severity === "abort" && action.action !== "done" && action.action !== "fail") {
            this.logger.warn("Loop detector aborting run", { advice });
            actionHistory.push(`⚠ ${advice.message ?? "loop detected — auto-stopping"}`);
            didTerminate = {
              result: advice.message ?? "Stuck in a loop — auto-stopped.",
              success: false,
            };
            break;
          }
          // Softer severities are surfaced via the `nudge` next step (see above).

          actionHistory.push(summary);
          this.logger.info(`Step ${step + 1}.${ai + 1}: ${summary}`);
          this.eventBus.emit("browser.action", { action });

          // Terminal actions.
          if (action.action === "done") {
            const result = this.credentials ? this.credentials.mask(action.result) : action.result;
            didTerminate = { result, success: true };
            break;
          }
          if (action.action === "fail") {
            const result = this.credentials ? this.credentials.mask(action.reason) : action.reason;
            didTerminate = { result, success: false };
            break;
          }

          // Execute and track.
          let stepOk = true;
          let stepOutput: string | undefined;
          try {
            // With a dialog already open the action either answers it or is refused: nothing to race.
            const frozen = action.action === "dialog" || browser.pendingDialog() !== null;
            const work = this.executeAction(browser, action, actionHistory, run, ctx, executor);
            const ran = frozen ? { value: await work } : await this.untilDialog(browser, run, work);
            const exec = ran?.value;
            const blocked = ran ? await this.enforceUrlGuard(browser) : undefined;
            if (!ran) {
              const opened = browser.pendingDialog();
              stepOutput = `A ${opened?.type ?? "JavaScript"} dialog opened: "${opened?.message ?? ""}". The page is frozen until it is answered.`;
              didNavigate = true;
            } else if (blocked) {
              stepOk = false;
              stepOutput = blocked;
              actionHistory.push(`(${blocked})`);
              didNavigate = true;
            } else {
              stepOutput = exec?.output;
              if (exec?.didNavigate) {
                didNavigate = true;
                await this.untilDialog(browser, run, this.navigationHealthCheck(browser, pageInfo.url));
              }
              if (exec?.output && OUTPUT_FOR_PLANNER.has(action.action)) lastExtractResult = exec.output;
            }
            if (action.action === "screenshot") lastActionWasScreenshot = true;
          } catch (e: any) {
            stepOk = false;
            consecutiveFailures++;
            this.logger.warn("Action failed", { action: action.action, error: e?.message, consecutiveFailures });
            actionHistory.push(`(error: ${e?.message ?? "unknown"})`);
            if (consecutiveFailures > this.maxFailures) {
              didTerminate = {
                result: `Action ${action.action} failed ${consecutiveFailures} times. Last error: ${e?.message}`,
                success: false,
              };
              break;
            }
          }

          steps.push({
            index: steps.length,
            action,
            screenshot,
            pageUrl: pageInfo.url,
            pageTitle: pageInfo.title,
            timestamp: new Date(),
            dom: domSnapshot,
            output: stepOutput,
            ok: stepOk,
            thinking: envelope.thinking,
            evaluationPreviousGoal: envelope.evaluationPreviousGoal,
            memory: envelope.memory,
            nextGoal: envelope.nextGoal,
          });

          this.eventBus.emit("browser.step", {
            index: steps.length - 1,
            action,
            pageUrl: pageInfo.url,
            screenshot,
          });

          await this.sleep(this.waitAfterAction);
          if (didNavigate) break;
        }

        if (didTerminate) {
          return await this.finalize(browser, steps, startTime, opts, run, didTerminate);
        }
      }

      // Max steps exhausted — force a salvage `done` rather than just bailing.
      this.logger.warn("Max steps reached without explicit done", { maxSteps });
      return await this.forceDone(browser, steps, startTime, opts, run, actionHistory, "max_steps");
    } catch (error: any) {
      this.logger.error("Browser agent error", { error: error.message });
      this.eventBus.emit("browser.error", { error });
      // The page is in an unknown state, so a kept-alive browser is not kept.
      await browser.close();
      if (this.session === browser) this.session = null;

      return {
        result: `Error: ${error.message}`,
        success: false,
        steps,
        finalUrl: "",
        finalScreenshot: Buffer.alloc(0),
        durationMs: Date.now() - startTime,
        extractedContent: run.extractedContent,
        checkpoint: run.checkpoint,
      };
    } finally {
      if (this.keepAlive) this.running = false;
      // An inherited run may still have parallel approvals owned by its caller.
      if (!opts?.context) this.approvalManager?.cancelRun(ctx.runId);
    }
  }

  /**
   * Close the browser a `keepAlive` agent left open. Safe to call when
   * nothing is open.
   */
  async close(): Promise<void> {
    const session = this.session;
    this.session = null;
    if (session) await session.close();
  }

  /**
   * Returns a ToolDef that lets a regular Agent delegate browser tasks
   * to this BrowserAgent.
   */
  asTool(config?: { name?: string; description?: string }): ToolDef {
    return {
      name: config?.name ?? "browse_web",
      description:
        config?.description ??
        "Open a browser and autonomously complete a task on a website. Provide a clear task description and optionally a starting URL.",
      parameters: z.object({
        task: z.string().describe("What to do in the browser (e.g., 'Search for X and return the top 3 results')"),
        startUrl: z.string().optional().describe("URL to start at (e.g., 'https://www.google.com')"),
      }),
      execute: async (args: Record<string, unknown>, ctx) => {
        const result = await this.run(args.task as string, {
          startUrl: args.startUrl as string | undefined,
          context: ctx,
        });
        return result.result;
      },
    };
  }

  // ── Private helpers ──────────────────────────────────────────────────

  private shouldCaptureVision(step: number, lastActionWasScreenshot: boolean): boolean {
    if (this.planner === "jev" && this.useVision !== true) return false;
    if (this.useVision === false) return false;
    if (this.useVision === true) return true;
    // "auto":
    // - always include vision on the first step (model needs to orient itself)
    // - always include if useDOM is false (no other signal)
    // - otherwise only when the model explicitly requested it last step
    if (step === 0) return true;
    if (!this.useDOM) return true;
    return lastActionWasScreenshot;
  }

  private detectUrlInTask(task: string): string | undefined {
    if (!this.directlyOpenUrl) return undefined;
    const match = task.match(/https?:\/\/[^\s)<>"']+/);
    return match ? match[0] : undefined;
  }

  private mask(text: string): string {
    return this.credentials ? this.credentials.mask(text) : text;
  }

  /**
   * Run page work, but stop waiting when a dialog opens and freezes the
   * page. Returns null in that case and parks the unfinished work on
   * `run.stalled`; it completes once the dialog is answered.
   */
  private async untilDialog<T>(
    browser: BrowserProvider,
    run: RunState,
    work: Promise<T>,
  ): Promise<{ value: T } | null> {
    const outcome = await browser.untilDialog(work);
    if ("value" in outcome) return outcome;
    const earlier = run.stalled;
    run.stalled = earlier ? earlier.then(() => outcome.settled) : outcome.settled;
    return null;
  }

  /** Gather what the planner sees this step: CAPTCHA state, page info, control lists, screenshot. */
  private async observe(
    browser: BrowserProvider,
    ctx: RunContext,
    opts: BrowserRunOpts | undefined,
    wantVision: boolean,
  ): Promise<Observation> {
    const obs: Observation = {
      captcha: await this.handleCaptcha(browser, ctx, opts),
      pageInfo: { url: "", title: "" },
      elements: [],
      axElements: [],
      frames: [],
      screenshot: Buffer.alloc(0),
    };
    if (obs.captcha === "fail") return obs;
    obs.pageInfo = await browser.getPageInfo();
    if (this.useDOM && this.observation !== "ax") {
      const dom = await browser.extractDOM();
      obs.domSnapshot = dom.text;
      obs.scrollCtx = dom.scroll;
      obs.elements = dom.elements;
    }
    if (this.observation !== "dom") {
      const ax = await browser.extractAx();
      obs.axSnapshot = ax.text;
      obs.axElements = ax.elements;
    }
    if (this.allowEvaluate) obs.frames = browser.listFrames();
    if (wantVision) obs.screenshot = await browser.screenshot();
    return obs;
  }

  /** What can be known without touching a page that a dialog has frozen. */
  private frozenObservation(browser: BrowserProvider): Observation {
    const url = browser.listTabs().find((tab) => tab.active)?.url ?? "";
    return {
      captcha: "continue",
      pageInfo: { url, title: "" },
      elements: [],
      axElements: [],
      frames: [],
      screenshot: Buffer.alloc(0),
    };
  }

  /** Why this host is off limits, or undefined when it is allowed. */
  private hostBlockReason(host: string): string | undefined {
    // URL hostnames wrap IPv6 in brackets; numeric forms like 0x7f.1 are already normalized.
    if (this.blockIpAddresses && isIP(host.replace(/^\[|\]$/g, "")) !== 0) {
      return `${host} is an IP address and blockIpAddresses is on`;
    }
    if (this.allowedDomains?.length && !this.allowedDomains.some((p) => matchDomain(host, p))) {
      return `${host} is not in allowedDomains`;
    }
    if (this.prohibitedDomains?.length && this.prohibitedDomains.some((p) => matchDomain(host, p))) {
      return `${host} is in prohibitedDomains`;
    }
    return undefined;
  }

  private get guardsUrls(): boolean {
    return !!(this.allowedDomains?.length || this.prohibitedDomains?.length || this.blockIpAddresses);
  }

  private assertDomainAllowed(url: string): void {
    if (!this.guardsUrls) return;
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      throw new Error(`Cannot parse URL for domain check: ${url}`);
    }
    const reason = this.hostBlockReason(host);
    if (reason) throw new Error(`Navigation blocked: ${reason}`);
  }

  /**
   * Check where the active tab actually is. `assertDomainAllowed` only sees
   * URLs the planner names; a click, script, or redirect can go anywhere.
   * On a blocked host this goes back (or to a blank page when there is
   * nothing to go back to) and returns the message for the planner.
   */
  private async enforceUrlGuard(browser: BrowserProvider): Promise<string | undefined> {
    if (!this.guardsUrls || browser.pendingDialog()) return undefined;
    const reason = this.pageBlockReason(browser.currentUrl());
    if (!reason) return undefined;
    this.logger.warn("Page left the allowed hosts", { reason });
    let landed = "Went back";
    try {
      await browser.back();
    } catch {
      // No history, or the previous page would not load: handled below.
    }
    if (this.pageBlockReason(browser.currentUrl())) {
      await browser.blank();
      landed = "Opened a blank page instead";
    }
    return `Blocked: ${reason}. ${landed}.`;
  }

  /** `hostBlockReason` for a page URL. Pages that are not on the web (about:blank, error pages) pass. */
  private pageBlockReason(url: string): string | undefined {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return this.hostBlockReason(parsed.hostname.toLowerCase());
  }

  /**
   * Build the message array sent to the model: system prompt + a compact
   * summary of older turns (if any) + the most recent `historyWindow`
   * turns verbatim + the current step's user message.
   *
   * Inspired by browser-use's history compaction. Keeps tokens bounded
   * while giving the model meaningful context about what it already
   * tried.
   */
  private buildMessages(
    systemPrompt: string,
    historyTurns: Array<{ userText: string; hasScreenshot: boolean; envelope: AgentOutput }>,
    currentUserText: string,
    currentScreenshot: Buffer | null,
  ): ChatMessage[] {
    const msgs: ChatMessage[] = [{ role: "system", content: systemPrompt }];

    // If historyWindow is disabled, skip the entire conversation block.
    if (this.historyWindow > 0 && historyTurns.length > 0) {
      // Older turns get a single compacted summary message.
      // (In v2.2 we keep this lightweight — just memory + a few thinking
      //  lines. Later versions can compact via the pageExtractionLLM.)
      for (const turn of historyTurns) {
        // Replay just the model's structured response. We deliberately
        // drop the user text here to keep token usage tight; the agent
        // already saw it once.
        const env = turn.envelope;
        const replay: string[] = [];
        if (env.thinking) replay.push(`thinking: ${env.thinking}`);
        if (env.evaluationPreviousGoal) replay.push(`evaluation: ${env.evaluationPreviousGoal}`);
        if (env.memory) replay.push(`memory: ${env.memory}`);
        if (env.nextGoal) replay.push(`next_goal: ${env.nextGoal}`);
        replay.push(`action: ${JSON.stringify(env.action)}`);
        msgs.push({ role: "assistant", content: replay.join("\n") });
      }
    }

    // Current step.
    const content: any[] = [];
    if (currentScreenshot && currentScreenshot.length > 0) {
      content.push({
        type: "image",
        data: currentScreenshot.toString("base64"),
        mimeType: "image/png",
      });
    }
    content.push({ type: "text", text: currentUserText });
    msgs.push({ role: "user", content });

    return msgs;
  }

  /**
   * Call the primary model, retrying once with `fallbackModel` on
   * transient errors (5xx, 429, network). Returns the response or
   * `null` if both models failed.
   */
  private async callModelWithFallback(
    messages: ChatMessage[],
    apiKey?: string,
    signal?: AbortSignal,
  ): Promise<{ response: any | null; modelUsed: ModelProvider }> {
    const reqOpts = { temperature: 0.1, maxTokens: 1024, apiKey, signal, responseFormat: "json" as const };
    try {
      signal?.throwIfAborted();
      const r = await meteredGenerate(this.model, messages, reqOpts);
      signal?.throwIfAborted();
      return { response: r, modelUsed: this.model };
    } catch (e: any) {
      signal?.throwIfAborted();
      if (this.fallbackModel && this.isTransientError(e)) {
        this.logger.warn("Primary model failed; trying fallbackModel", {
          error: e?.message,
          primary: this.model.modelId,
          fallback: this.fallbackModel.modelId,
        });
        try {
          const r = await meteredGenerate(this.fallbackModel, messages, reqOpts);
          signal?.throwIfAborted();
          return { response: r, modelUsed: this.fallbackModel };
        } catch (e2: any) {
          signal?.throwIfAborted();
          this.logger.warn("Fallback model also failed", { error: e2?.message });
          return { response: null, modelUsed: this.model };
        }
      }
      this.logger.warn("Model call failed (no fallback configured)", { error: e?.message });
      return { response: null, modelUsed: this.model };
    }
  }

  private isTransientError(e: any): boolean {
    const msg = String(e?.message ?? e).toLowerCase();
    if (msg.includes("rate limit") || msg.includes("429")) return true;
    if (msg.includes("timeout") || msg.includes("etimedout")) return true;
    if (msg.includes("econnreset") || msg.includes("network")) return true;
    if (/\b5\d\d\b/.test(msg)) return true;
    if (msg.includes("401") || msg.includes("402") || msg.includes("auth")) return true;
    return false;
  }

  private getJev(): ModelProvider {
    if (!this.jevProvider) this.jevProvider = jev(this.jevModel);
    return this.jevProvider;
  }

  /**
   * Ask Jev to pick one label from this frame's action space, then map it
   * to a BrowserAction. Type/search strings come from a text model or the task.
   */
  private async planWithJev(args: {
    task: string;
    url: string;
    title: string;
    elements: DomElement[];
    axElements?: AxElement[];
    dialog?: BrowserDialog | null;
    tabs: Array<{ id: string; url: string; active: boolean }>;
    actionHistory: string[];
    lastExtract?: string;
    pagesBelow?: number;
    pagesAbove?: number;
    apiKey?: string;
    signal?: AbortSignal;
  }): Promise<{ envelope: AgentOutput | null; modelUsed: ModelProvider; usage?: TokenUsage }> {
    const alreadySearched = args.actionHistory.some((h) => /^Searched /.test(h));
    const alreadyWaited = args.actionHistory.some((h) => /^Waited /.test(h));
    // With `observation: "ax"` there is no DOM list, so result titles come from accessibility links.
    const titled =
      args.elements.length > 0
        ? args.elements
        : (args.axElements ?? []).map((e) => ({ tag: "", role: e.role, label: e.name }));
    const foundTitles = args.lastExtract ?? titlesFromElements(titled);
    const space = buildActionSpace(args.elements, args.tabs, {
      max: this.maxActionChoices,
      pagesBelow: args.pagesBelow,
      pagesAbove: args.pagesAbove,
      allowSearch: !alreadySearched && !isSearchResultsUrl(args.url) && !isBlockedPageUrl(args.url),
      allowDone: looksLikeResultList(foundTitles),
      allowWait: !alreadyWaited,
      ax: args.axElements,
      dialog: args.dialog,
    });
    const provider = this.getJev();
    args.signal?.throwIfAborted();
    try {
      const response = await meteredGenerate(
        provider,
        [
          {
            role: "user",
            content: JSON.stringify({
              task: args.task,
              url: args.url,
              title: args.title,
              lastActions: args.actionHistory.slice(-8),
              lastExtract: args.lastExtract,
              visibleTitles: titlesFromElements(titled, 8),
              tabs: args.tabs,
              hint: args.dialog
                ? "A dialog is open and the page is frozen. Accept or dismiss it."
                : looksLikeResultList(foundTitles)
                  ? "Result titles are in lastExtract. Pick done."
                  : alreadySearched
                    ? "A search already ran. Wait or click a result title. Do not search again."
                    : undefined,
            }),
          },
        ],
        {
          questions: {
            action: choice(
              "Which browser action next? Do not repeat lastActions. If search results are already visible, click a result or done.",
              space.criteria,
            ),
          },
          apiKey: args.apiKey,
          signal: args.signal,
        },
      );
      args.signal?.throwIfAborted();
      const raw = typeof response.message.content === "string" ? response.message.content : "";
      let pick: string | undefined;
      try {
        const answers = JSON.parse(raw) as Record<string, any>;
        pick = typeof answers.action === "string" ? answers.action : answers.action?.choice;
      } catch {
        pick = undefined;
      }
      if (!pick) return { envelope: null, modelUsed: provider, usage: response.usage };

      const extras = {
        searchQuery: pick === "search" ? guessSearchQuery(args.task) : undefined,
        typeText: pick.startsWith("type_") ? await this.inferTypeText(args.task, pick, args.signal) : undefined,
        doneResult:
          pick === "done"
            ? looksLikeResultList(args.lastExtract ?? "")
              ? args.lastExtract
              : titlesFromElements(titled) || args.lastExtract || "Done"
            : undefined,
      };
      const action = labelToAction(pick, extras);
      if (!action) return { envelope: null, modelUsed: provider, usage: response.usage };
      return { envelope: { action, nextGoal: pick }, modelUsed: provider, usage: response.usage };
    } catch (e: any) {
      args.signal?.throwIfAborted();
      this.logger.warn("Jev planner failed", { error: e?.message });
      return { envelope: null, modelUsed: provider };
    }
  }

  private async pageLooksBlocked(browser: BrowserProvider): Promise<boolean> {
    try {
      return classifyCaptcha(await browser.captchaSignals()) !== "none";
    } catch {
      return false;
    }
  }

  /**
   * Detect a widget CAPTCHA, freeze the task planner, and solve it in the page.
   * Walls are left to stealth / the planner.
   */
  private async handleCaptcha(
    browser: BrowserProvider,
    ctx: RunContext,
    opts?: BrowserRunOpts,
  ): Promise<"continue" | "fail" | "wall"> {
    if (!this.solveCaptchas) return "continue";
    let kind: CaptchaKind = "none";
    try {
      kind = classifyCaptcha(await browser.captchaSignals());
    } catch {
      return "continue";
    }
    if (kind === "none") return "continue";
    if (kind === "cloudflare_wall" || kind === "bot_wall") return "wall";

    this.eventBus.emit("browser.captcha", { kind });
    this.logger.info("CAPTCHA detected — solving in page", { kind });

    const status = await solveCaptchaInPage({
      page: browser,
      timeoutMs: this.captchaTimeoutMs,
      signal: ctx.signal,
      sleep: (ms) => this.sleep(ms),
      askGrid: (screenshot) => this.askCaptchaGrid(screenshot, opts?.apiKey, ctx.signal),
      onKind: (next) => {
        kind = next;
      },
    });

    if (status === "solved" || status === "none") {
      this.eventBus.emit("browser.captcha_solved", { kind });
      return "continue";
    }
    if (status === "wall") return "wall";

    this.eventBus.emit("browser.captcha_stuck", { kind });
    if (this.captchaFallback === "human") {
      const deadline = Date.now() + this.captchaTimeoutMs;
      while (Date.now() < deadline) {
        ctx.signal?.throwIfAborted();
        await this.sleep(2_000);
        const current = classifyCaptcha(await browser.captchaSignals());
        if (current === "none") {
          this.eventBus.emit("browser.captcha_solved", { kind: current });
          return "continue";
        }
        if (current === "cloudflare_wall" || current === "bot_wall") return "wall";
      }
    }
    return "fail";
  }

  private async askCaptchaGrid(screenshot: Buffer, apiKey?: string, signal?: AbortSignal): Promise<string> {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: [
          { type: "image", data: screenshot.toString("base64"), mimeType: "image/png" },
          {
            type: "text",
            text: 'This is a CAPTCHA image grid in the page. Reply JSON only: {"cells":[0,2],"submit":true} — 0-indexed left-to-right, top-to-bottom. If the challenge is already gone or only a checked box, {"cells":[],"done":true}.',
          },
        ],
      },
    ];
    const { response } = await this.callModelWithFallback(messages, apiKey, signal);
    const content = response?.message?.content;
    return typeof content === "string" ? content : "";
  }

  private async scrapeSerpTitles(browser: BrowserProvider): Promise<string> {
    for (const selector of SERP_TITLE_SELECTORS) {
      const found = await browser.findElements(selector, { maxResults: 8 });
      const labels: string[] = [];
      const seen = new Set<string>();
      for (const f of found) {
        const text = f.text.replace(/\s+/g, " ").trim();
        if (!isResultTitle(text) || seen.has(text.toLowerCase())) continue;
        seen.add(text.toLowerCase());
        labels.push(text);
      }
      if (labels.length >= 2) {
        return labels
          .slice(0, 5)
          .map((t, i) => `${i + 1}. ${t}`)
          .join("\n");
      }
    }
    return "";
  }

  private async inferTypeText(task: string, pick: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const model = this.pageExtractionLLM ?? (this.model.providerId === "jev" ? null : this.model);
    if (!model) return guessSearchQuery(task);
    try {
      const response = await meteredGenerate(
        model,
        [
          {
            role: "user",
            content: `Task: ${task}\nThe next browser action is ${pick}. Reply with ONLY the text to type into that field. No quotes.`,
          },
        ],
        { signal },
      );
      signal?.throwIfAborted();
      const text = typeof response.message.content === "string" ? response.message.content.trim() : "";
      return text.replace(/^["']|["']$/g, "").slice(0, 500);
    } catch {
      signal?.throwIfAborted();
      return guessSearchQuery(task);
    }
  }

  /**
   * Parse the model's raw response into an `AgentOutput`. Tolerant to
   * three shapes:
   *  - Full envelope: { thinking, evaluation_previous_goal, action, ... }
   *  - Raw action object (legacy / `useThinking: false`)
   *  - Raw action array
   *
   * Also strips ```json fences the model occasionally adds.
   */
  private parseEnvelope(raw: string): AgentOutput | null {
    if (!raw) return null;
    let s = raw.trim();
    // Strip fenced code blocks.
    const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
    if (fence) s = fence[1].trim();
    let json: any;
    try {
      json = JSON.parse(s);
    } catch {
      // Tolerant pass — try to find the first { ... } or [ ... ] block.
      const m = s.match(/[[{][\s\S]*[\]}]/);
      if (!m) return null;
      try {
        json = JSON.parse(m[0]);
      } catch {
        return null;
      }
    }
    if (Array.isArray(json)) return { action: json as BrowserAction[] };
    if (json && typeof json === "object" && typeof (json as any).action === "string") {
      return { action: json as BrowserAction };
    }
    if (json && typeof json === "object" && "action" in json) {
      // Full envelope. Accept both camelCase and snake_case field names.
      const out: AgentOutput = { action: (json as any).action };
      out.thinking = (json as any).thinking ?? (json as any).reasoning ?? undefined;
      out.evaluationPreviousGoal =
        (json as any).evaluationPreviousGoal ?? (json as any).evaluation_previous_goal ?? undefined;
      out.memory = (json as any).memory ?? undefined;
      out.nextGoal = (json as any).nextGoal ?? (json as any).next_goal ?? undefined;
      return out;
    }
    return null;
  }

  /**
   * Quick post-navigation health check. If the page came back blank
   * (no body text and no interactive elements), reload once and wait
   * for stable. This catches the "FreightOS half-loaded font test" class
   * of failure before the LLM ever sees it.
   */
  private async navigationHealthCheck(browser: BrowserProvider, url: string): Promise<void> {
    try {
      const ok = await browser.pageText({ maxChars: 200 }).catch(() => "");
      if (ok && ok.trim().length > 5) return;
      // Empty body — try reload once.
      this.logger.warn("Navigation produced an empty page; reloading once", { url });
      await this.sleep(800);
      try {
        await browser.navigate(url);
      } catch {
        /* ignore */
      }
    } catch {
      /* health check is best-effort */
    }
  }

  /**
   * Force-finalize the run with whatever partial data the agent has.
   * Called when:
   *   - `maxSteps` is exhausted without an explicit `done`,
   *   - `maxFailures` is exceeded,
   *   - the model can't produce parseable JSON enough times to make
   *     forward progress.
   * The result is composed from `extractedContent` + the last few
   * action summaries so the caller gets something useful instead of
   * just a one-line error.
   */
  private async forceDone(
    browser: BrowserProvider,
    steps: BrowserStep[],
    startTime: number,
    opts: BrowserRunOpts | undefined,
    run: RunState,
    actionHistory: string[],
    reason: "model" | "parse" | "max_steps",
  ): Promise<BrowserRunOutput> {
    const { extractedContent } = run;
    const reasonLine =
      reason === "model"
        ? "Model call failed too many consecutive times."
        : reason === "parse"
          ? "Model produced invalid JSON too many times."
          : "Max step budget exhausted before an explicit `done`.";
    const tail = actionHistory.slice(-5).join(" → ");
    const extracts = extractedContent.length > 0 ? `\n\nExtracts so far:\n${extractedContent.join("\n---\n")}` : "";
    const result = `${reasonLine}\nLast actions: ${tail || "(none)"}${extracts}`;
    return await this.finalize(browser, steps, startTime, opts, run, {
      result,
      success: false,
    });
  }

  private async finalize(
    browser: BrowserProvider,
    steps: BrowserStep[],
    startTime: number,
    opts: BrowserRunOpts | undefined,
    run: RunState,
    outcome: { result: string; success: boolean },
  ): Promise<BrowserRunOutput> {
    // A dialog nobody answered would freeze the screenshot below. Cancel is the safe answer.
    await browser.dismissDialogs();
    if (run.stalled) await run.stalled;

    let finalScreenshot: Buffer;
    let finalInfo: { url: string; title: string };
    try {
      // The final screenshot must not be of a host the run was barred from.
      await this.enforceUrlGuard(browser);
      finalScreenshot = await browser.screenshot();
      finalInfo = await browser.getPageInfo();
    } catch {
      finalScreenshot = Buffer.alloc(0);
      finalInfo = { url: "", title: "" };
    }

    if (opts?.saveStorageState) {
      try {
        await browser.saveStorageState(opts.saveStorageState);
        this.logger.info("Storage state saved", { path: opts.saveStorageState });
      } catch (e: any) {
        this.logger.warn("Failed to save storage state", { error: e.message });
      }
    }

    let videoPath: string | undefined;
    if (this.recordVideo) {
      videoPath = (await browser.getVideoPath()) ?? undefined;
    }

    const downloads = await browser.takeDownloads();

    // `keepAlive` leaves the browser on `this.session` for the next run.
    if (!this.keepAlive) await browser.close();

    const judgement = this.judge
      ? await this.judgeRun(run, steps, outcome, finalInfo.url, finalScreenshot, opts?.apiKey)
      : undefined;

    const output: BrowserRunOutput = {
      result: outcome.result,
      success: outcome.success,
      steps,
      finalUrl: finalInfo.url,
      finalScreenshot,
      durationMs: Date.now() - startTime,
      videoPath,
      extractedContent: run.extractedContent,
    };
    if (downloads.length > 0) output.downloads = downloads;
    if (run.checkpoint !== undefined) output.checkpoint = run.checkpoint;
    if (judgement) output.judgement = judgement;

    if (this.memoryManager) {
      const sessionId = opts?.context?.sessionId ?? opts?.sessionId ?? `browser_${startTime}`;
      const userId = opts?.context?.userId ?? opts?.userId;
      const actionSummary = steps
        .map((s) => summarizeAction(s.action as unknown as Record<string, unknown>))
        .join("; ");

      const messages: ChatMessage[] = [
        { role: "user", content: `Task: ${outcome.result}` },
        { role: "assistant", content: `Actions: ${actionSummary}. Result: ${outcome.result}` },
      ];

      this.memoryManager
        .appendMessages(sessionId, messages, this.model)
        .catch((e) => this.logger.warn("Memory persist failed", { error: String(e) }));

      try {
        this.memoryManager.afterRun(sessionId, userId, messages, this.model, this.name);
      } catch (e) {
        this.logger.warn("Memory afterRun failed", { error: String(e) });
      }
    }

    this.eventBus.emit("browser.done", {
      result: output.result,
      success: outcome.success,
      steps,
    });

    return output;
  }

  /**
   * Ask the model whether the finished run did what the task asked.
   * Advisory: the verdict is reported next to `success`, never in place of
   * it. Returns undefined when the model call fails or the reply is not a verdict.
   */
  private async judgeRun(
    run: RunState,
    steps: BrowserStep[],
    outcome: { result: string; success: boolean },
    finalUrl: string,
    screenshot: Buffer,
    apiKey?: string,
  ): Promise<BrowserJudgement | undefined> {
    // Jev answers closed questions only; a verdict needs a text model.
    const model = this.model.providerId === "jev" ? this.pageExtractionLLM : this.model;
    if (!model) {
      this.logger.warn("judge skipped: no text model. Set pageExtractionLLM.");
      return undefined;
    }
    try {
      const messages = buildJudgeMessages({
        task: run.task,
        result: outcome.result,
        success: outcome.success,
        steps,
        finalUrl,
        screenshot,
        mask: (text) => this.mask(text),
      });
      const response = await meteredGenerate(model, messages, {
        temperature: 0,
        maxTokens: 800,
        apiKey,
        signal: run.ctx.signal,
        responseFormat: "json",
      });
      const raw = typeof response.message.content === "string" ? response.message.content : "";
      const verdict = parseJudgement(raw);
      if (!verdict) this.logger.warn("judge reply was not a verdict", { raw: raw.slice(0, 200) });
      return verdict ?? undefined;
    } catch (e: any) {
      this.logger.warn("judge call failed", { error: e?.message });
      return undefined;
    }
  }

  /**
   * Execute a single action. Returns `{ output?, didNavigate? }` for the
   * caller's state tracking. May throw — the loop handles failure-budget
   * accounting in that case.
   */
  private async executeAction(
    browser: BrowserProvider,
    action: BrowserAction,
    _actionHistory: string[],
    run: RunState,
    ctx: RunContext,
    executor: ToolExecutor,
  ): Promise<{ output?: string; didNavigate?: boolean }> {
    if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
    const open = browser.pendingDialog();
    if (open && !WORKS_DURING_DIALOG.has(action.action)) {
      throw new Error(`A ${open.type} dialog is open ("${open.message}"). Answer it with the dialog action first.`);
    }
    switch (action.action) {
      case "click": {
        // Indexed click is the most reliable path.
        if (typeof action.index === "number") {
          const ok = await browser.clickByIndex(action.index);
          if (ok) return {};
        }
        if (typeof action.axId === "number") {
          const ok = await browser.clickByAx(action.axId);
          if (ok) return {};
        }
        // Text-locator fallback from action.description.
        const keyword = this.extractClickKeyword(action.description);
        if (keyword && (await browser.clickByText(keyword))) {
          this.logger.debug("Clicked by text", { keyword });
          return {};
        }
        // Coordinate fallback.
        if (typeof action.x === "number" && typeof action.y === "number") {
          await browser.click(action.x, action.y);
          return {};
        }
        throw new Error(`click action has no resolvable target (index/axId/text/coordinates)`);
      }

      case "type": {
        const resolvedText = this.credentials ? this.credentials.resolve(action.text) : action.text;
        const submit = action.submit ?? resolvedText.includes("\n");
        const cleanText = submit ? resolvedText.replace(/\n+$/, "") : resolvedText;

        if (typeof action.index === "number") {
          const ok = await browser.inputByIndex(action.index, cleanText, {
            clear: action.clear,
            submit,
          });
          if (ok) return {};
        }
        if (typeof action.axId === "number") {
          const ok = await browser.typeByAx(action.axId, cleanText, { clear: action.clear, submit });
          if (ok) return {};
          // Never fall through to "type into whatever has focus": the text may be a credential.
          if (typeof action.x !== "number" || typeof action.y !== "number") {
            throw new Error(
              `type: [ax${action.axId}] is not in the current accessibility snapshot or is not on screen`,
            );
          }
        }
        if (typeof action.x === "number" && typeof action.y === "number") {
          await browser.clickAndType(action.x, action.y, cleanText);
          if (submit) await browser.pressKey("Enter");
          return {};
        }
        // No target: type into the currently focused element.
        await browser.type(cleanText);
        if (submit) await browser.pressKey("Enter");
        return {};
      }

      case "scroll": {
        if (typeof action.index === "number") {
          await browser.scrollIntoViewByIndex(action.index);
          return {};
        }
        await browser.scroll(action.direction, action.amount);
        return {};
      }

      case "navigate": {
        this.assertDomainAllowed(action.url);
        if (action.newTab) {
          const tabId = await browser.newTab(action.url);
          await browser.switchTab(tabId);
          return { didNavigate: true, output: `Opened ${action.url} in ${tabId}` };
        }
        await browser.navigate(action.url);
        return { didNavigate: true };
      }

      case "search": {
        if (this.webSearch) {
          // A search API answers without loading a results page, so there is nothing to bot-block.
          const [tool] = new WebSearchToolkit(this.webSearch).getTools();
          const found = await tool.execute({ query: action.query }, ctx);
          const lines = searchResultLines(typeof found === "string" ? found : found.content);
          return { output: lines || `No results for "${action.query}"` };
        }
        const engine = action.engine ?? this.searchEngine;
        const url = searchUrl(action.query, engine);
        this.assertDomainAllowed(url);
        await browser.navigate(url);
        let used = engine;
        if (await this.pageLooksBlocked(browser)) {
          if (engine === "duckduckgo") {
            const fallback = searchUrl(action.query, "bing");
            this.assertDomainAllowed(fallback);
            await browser.navigate(fallback);
            used = "bing";
          } else {
            return {
              didNavigate: true,
              output: `Search blocked on ${engine}. Pick fail or navigate elsewhere.`,
            };
          }
        }
        await browser.waitForStable(400);
        const titles = await this.scrapeSerpTitles(browser);
        return {
          didNavigate: true,
          output: titles || `Searched ${used} for "${action.query}"`,
        };
      }

      case "new_tab": {
        if (action.url) this.assertDomainAllowed(action.url);
        const tabId = await browser.newTab(action.url);
        await browser.switchTab(tabId);
        return { didNavigate: !!action.url, output: `Opened ${tabId}` };
      }

      case "switch_tab":
        await browser.switchTab(action.tabId);
        return { didNavigate: true, output: `Switched to ${action.tabId}` };

      case "close_tab":
        await browser.closeTab(action.tabId);
        return { output: `Closed ${action.tabId}` };

      case "search_page": {
        const hits = await browser.searchPage({
          pattern: action.pattern,
          regex: action.regex,
          caseSensitive: action.caseSensitive,
          maxResults: action.maxResults,
        });
        const lines = hits.map((h, i) => `${i + 1}. "${h.match}" — …${h.context}…`);
        return { output: hits.length ? `search_page:\n${lines.join("\n")}` : "search_page: no matches" };
      }

      case "find_elements": {
        const found = await browser.findElements(action.selector, { maxResults: action.maxResults });
        const lines = found.map((el, i) => `${i + 1}. <${el.tag}> ${el.text}${el.href ? ` ${el.href}` : ""}`);
        return { output: found.length ? `find_elements:\n${lines.join("\n")}` : "find_elements: none" };
      }

      case "back":
        await browser.back();
        return { didNavigate: true };

      case "wait":
        await this.sleep(Math.min(action.ms, 10_000));
        return {};

      case "screenshot":
        // Handled by the main loop's vision logic — no-op here.
        return {};

      case "send_keys":
        await browser.sendKeys(action.keys);
        return {};

      case "find_text":
        await browser.findText(action.text);
        return {};

      case "evaluate": {
        if (!this.allowEvaluate) {
          throw new Error("evaluate is disabled. Set allowEvaluate: true on BrowserAgent to enable.");
        }
        const out = await browser.evaluate(action.code, action.frameUrl);
        return { output: `evaluate → ${this.mask(out)}` };
      }

      case "cdp": {
        if (!this.allowCdp) {
          throw new Error("cdp is disabled. Set allowCdp: true on BrowserAgent to enable.");
        }
        const out = await browser.cdp(action.method, action.params);
        return { output: `cdp ${action.method} → ${this.mask(out)}` };
      }

      case "dialog": {
        const answered = await browser.answerDialog(action.accept, action.promptText);
        if (!answered) throw new Error("No dialog is open.");
        // Let the click or navigation the dialog froze finish before the next step reads the page.
        const stalled = run.stalled;
        run.stalled = null;
        if (stalled) await this.untilDialog(browser, run, stalled);
        return {
          output: `${action.accept ? "Accepted" : "Dismissed"} the ${answered.type} dialog "${answered.message}"`,
        };
      }

      case "checkpoint": {
        const stem =
          basename(action.name)
            .replace(/\.json$/i, "")
            .replace(/[^A-Za-z0-9._-]+/g, "_") || "checkpoint";
        const value = this.credentials ? maskDeep(action.value, (text) => this.mask(text)) : action.value;
        const path = join(this.workspaceDir, `${stem}.json`);
        await mkdir(this.workspaceDir, { recursive: true });
        await writeFile(path, JSON.stringify(value ?? null, null, 2), "utf8");
        run.checkpoint = value;
        return { output: `Saved checkpoint to ${path}` };
      }

      case "dropdown_options": {
        const options = await browser.dropdownOptions(action.index);
        const formatted = options
          .map((o, i) => `${i + 1}. "${o.label}" (value="${o.value}")${o.selected ? " [selected]" : ""}`)
          .join("\n");
        return { output: `Dropdown [${action.index}] options:\n${formatted || "(no options found)"}` };
      }

      case "select_dropdown": {
        const ok = await browser.selectDropdown(action.index, action.text);
        if (!ok) throw new Error(`Could not select "${action.text}" on dropdown [${action.index}]`);
        return {};
      }

      case "upload_file": {
        const ok = await browser.uploadFileByIndex(action.index, action.path);
        if (!ok) throw new Error(`Could not upload "${action.path}" to [${action.index}]`);
        return {};
      }

      case "extract": {
        const pageText = await browser.pageText({ extractLinks: action.extractLinks });
        const model = this.pageExtractionLLM ?? this.model;
        const messages: ChatMessage[] = [
          {
            role: "system",
            content:
              "You extract information from web pages. Use ONLY the page content provided. If the requested information is not present, say so explicitly. Be concise and structured (lists/tables) when appropriate.",
          },
          {
            role: "user",
            content: `Query: ${action.query}\n\nPage content:\n${pageText}`,
          },
        ];
        const response = await meteredGenerate(model, messages, {
          temperature: 0.0,
          maxTokens: 2048,
          signal: ctx.signal,
        });
        ctx.signal?.throwIfAborted();
        const out = typeof response.message.content === "string" ? response.message.content : "";
        const masked = this.mask(out);
        run.extractedContent.push(masked);
        return { output: masked };
      }

      case "tool": {
        const tool = this.tools.find((t) => t.name === action.name);
        if (!tool) throw new Error(`Tool "${action.name}" is not registered on this BrowserAgent`);
        const [result] = await executor.executeAll(
          [
            {
              id: `browser-tool-${ctx.runId}-${Date.now()}`,
              name: tool.name,
              arguments: (action.args ?? {}) as Record<string, unknown>,
            },
          ],
          ctx,
        );
        if (result.error) throw new Error(result.error);
        const out = typeof result.result === "string" ? result.result : result.result.content;
        return { output: `${action.name} → ${out}` };
      }

      // `done` and `fail` are intercepted by the run loop before we get
      // here. Listing them keeps the discriminated union exhaustive.
      case "done":
      case "fail":
        return {};
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Parse a quoted target keyword from a click action's `description`.
   * Returns `undefined` for generic / ambiguous labels (login buttons,
   * close, OK, etc.) where a substring text match could fire on the
   * wrong element.
   */
  private extractClickKeyword(description: string | undefined): string | undefined {
    if (!description) return undefined;
    const match = description.match(
      /['"\u2018\u2019\u201C\u201D]([^'"\u2018\u2019\u201C\u201D]{1,80})['"\u2018\u2019\u201C\u201D]/,
    );
    if (!match) return undefined;
    const keyword = match[1].trim();
    if (!keyword || keyword.length < 2) return undefined;
    const skip = new Set([
      "log in",
      "login",
      "sign in",
      "sign up",
      "submit",
      "close",
      "ok",
      "okay",
      "cancel",
      "yes",
      "no",
      "x",
      "continue",
      "next",
      "back",
      "accept",
      "dismiss",
      "got it",
      "agree",
      "i agree",
      "allow",
      "deny",
    ]);
    if (skip.has(keyword.toLowerCase())) return undefined;
    return keyword;
  }
}

/** Apply `mask` to every string inside a JSON value. */
function maskDeep(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((item) => maskDeep(item, mask));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskDeep(item, mask)]));
  }
  return value;
}

/**
 * Domain wildcard matcher. Supports:
 *   "example.com"       — exact match
 *   "*.example.com"     — example.com and any subdomain
 *   "*"                 — anything
 * Case-insensitive.
 */
function matchDomain(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  // Strip protocol prefix from patterns like "http*://example.com" → "example.com"
  let p = pattern
    .toLowerCase()
    .replace(/^https?\*?:\/\//, "")
    .replace(/^\/+/, "");
  if (p.includes("/")) p = p.split("/")[0];
  if (p === "*") return true;
  if (p === h) return true;
  if (p.startsWith("*.")) {
    const base = p.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return false;
}
