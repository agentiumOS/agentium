import { mkdir, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, join, resolve } from "node:path";
import type {
  AgentiumSchema,
  ChatMessage,
  CostTracker,
  ModelProvider,
  ProviderOptions,
  ReasoningConfig,
  SchemaOutput,
  TokenUsage,
  ToolDef,
} from "@agentium/core";
import {
  ApprovalManager,
  choice,
  convertJsonSchema,
  EventBus,
  getAccountingContext,
  getRunCostSnapshot,
  jev,
  Logger,
  MemoryManager,
  meteredGenerate,
  RunContext,
  safeParseSchema,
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
  BrowserActionBlock,
  BrowserActionContext,
  BrowserActionOutcome,
  BrowserAgentConfig,
  BrowserAgentHooks,
  BrowserCheckpoint,
  BrowserControls,
  BrowserDialog,
  BrowserJudgement,
  BrowserLogger,
  BrowserPlanner,
  BrowserRunOpts,
  BrowserRunOutput,
  BrowserStep,
  BrowserStructuredError,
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
  /** Every saved checkpoint, oldest first. */
  checkpoints: BrowserCheckpoint[];
  /** Index the action now running has, or would have, in `steps`. */
  step: number;
  /** How each of the `initialActions` ended. */
  initialActions?: NonNullable<BrowserRunOutput["initialActions"]>;
  /** Page work a dialog interrupted. It finishes once the dialog is answered. */
  stalled: Promise<void> | null;
}

/** What it takes to run one action. */
interface ActionEnv {
  browser: BrowserProvider;
  run: RunState;
  ctx: RunContext;
  executor: ToolExecutor;
  actionHistory: string[];
  steps: BrowserStep[];
}

/** How one action went through the checks, the hooks and the page. */
interface Performed {
  /** The action that ran: the planner's, or the one a hook put in its place. */
  action: BrowserAction;
  outcome: BrowserActionOutcome;
  /** `done` or `fail` passed the checks. The loop ends the run. */
  terminal?: boolean;
  /** A rule or a hook refused the action, so it did not run. */
  refused?: boolean;
  /** The action or a hook failed. Counts towards `maxFailures`. */
  failed?: boolean;
  dialogOpened?: boolean;
  guardBlocked?: boolean;
  /** Lines the planner must read on its next step. */
  notes: string[];
}

/** How a run ends. */
interface RunOutcome {
  result: string;
  success: boolean;
  structured?: unknown;
  structuredError?: BrowserStructuredError;
}

/** The `structured` type for a schema; `unknown` when the agent has none. */
type StructuredOf<S extends AgentiumSchema> = [S] extends [never] ? unknown : SchemaOutput<S>;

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

/** Actions that can make the site open a tab. */
const CAN_OPEN_TAB = new Set<BrowserAction["action"]>(["click", "type", "send_keys", "select_dropdown", "evaluate"]);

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

export class BrowserAgent<S extends AgentiumSchema = never> {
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
  private logger: BrowserLogger;
  private structuredOutput?: AgentiumSchema;
  private structuredOutputRetries: number;
  private temperature?: number;
  private maxTokens?: number;
  private reasoning?: ReasoningConfig;
  private providerOptions?: ProviderOptions;
  private hooks?: BrowserAgentHooks;
  private blockActions: BrowserActionBlock[];
  private allowFail: boolean;
  private checkpointSchema?: AgentiumSchema;
  private followNewTabs: boolean;
  private setup?: BrowserAgentConfig["setup"];
  private setupOnReuse: boolean;
  private initialActionsPolicy: "continue" | "stop";
  private logDoneResult?: boolean | number;
  /** Outputs of runs that ended in an error. `afterRun` skips them; `onError` already ran. */
  private errored = new WeakSet<BrowserRunOutput>();
  private warnedUnpriced = false;

  /** Access the MemoryManager (if memory is configured). */
  get memory(): MemoryManager | null {
    return this.memoryManager;
  }

  constructor(config: BrowserAgentConfig<S>) {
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
    this.logger = config.logger
      ? prefixedLogger(config.logger, `[BrowserAgent:${config.name}] `)
      : new Logger({ prefix: `BrowserAgent:${config.name}`, level: config.logLevel ?? "silent" });
    this.structuredOutput = config.structuredOutput;
    this.structuredOutputRetries = Math.max(0, config.structuredOutputRetries ?? 2);
    this.temperature = config.temperature;
    this.maxTokens = config.maxTokens;
    this.reasoning = config.reasoning;
    this.providerOptions = config.providerOptions;
    this.hooks = config.hooks;
    this.blockActions = config.blockActions ?? [];
    this.allowFail = config.allowFail ?? true;
    this.checkpointSchema = config.checkpointSchema;
    this.followNewTabs = config.followNewTabs ?? false;
    this.setup = config.setup;
    this.setupOnReuse = config.setupOnReuse ?? false;
    this.initialActionsPolicy = config.initialActionsPolicy ?? "continue";
    this.logDoneResult = config.logDoneResult;
    if (this.structuredOutput && this.planner === "jev") {
      throw new Error(
        'structuredOutput needs the "vision" planner: Jev picks actions and cannot write a structured answer.',
      );
    }

    if (config.memory) {
      this.memoryManager = new MemoryManager(config.memory);
    }
  }

  /** With a `structuredOutput` schema for this run, `structured` has that schema's type. */
  run<R extends AgentiumSchema>(
    task: string,
    opts: BrowserRunOpts & { structuredOutput: R },
  ): Promise<BrowserRunOutput<SchemaOutput<R>>>;
  run(task: string, opts?: BrowserRunOpts): Promise<BrowserRunOutput<StructuredOf<S>>>;
  async run(task: string, opts?: BrowserRunOpts): Promise<BrowserRunOutput<any>> {
    const parent = getAccountingContext();
    const tracker = this.costTracker ?? parent?.tracker;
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
    const finish = async (): Promise<BrowserRunOutput> => {
      const output = await this.runAccounted(task, opts, ctx);
      const scope = tracker ? getAccountingContext() : undefined;
      if (scope) {
        output.costs = await getRunCostSnapshot(scope);
        if (output.costs.status === "available" && output.costs.unpricedCount > 0 && !this.warnedUnpriced) {
          this.warnedUnpriced = true;
          this.logger.warn(
            `${output.costs.unpricedCount} model call(s) in this run could not be priced, so costs.total leaves them out. Either the model is not in the cost catalog or the catalog's validUntil date has passed. Pass a current catalog to your CostTracker.`,
            { model: this.model.modelId },
          );
        }
      }
      if (this.hooks?.afterRun && !this.errored.has(output)) {
        try {
          await this.hooks.afterRun(ctx, output);
        } catch (e: any) {
          this.logger.warn("afterRun hook failed", { error: e?.message });
        }
      }
      return output;
    };
    if (!tracker) return finish();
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
      finish,
    );
  }

  private async runAccounted(
    task: string,
    opts: BrowserRunOpts | undefined,
    ctx: RunContext,
  ): Promise<BrowserRunOutput> {
    const startTime = Date.now();
    const maxSteps = opts?.maxSteps ?? this.maxSteps;
    const sessionId = ctx.sessionId;
    const userId = ctx.userId;
    const schema = opts?.structuredOutput ?? this.structuredOutput;
    const executor = new ToolExecutor(this.tools, {
      approvalManager: this.approvalManager ?? undefined,
      executionPolicy: this.executionPolicy,
      agentName: this.name,
    });
    const steps: BrowserStep[] = [];
    const run: RunState = { task, ctx, extractedContent: [], checkpoints: [], step: 0, stalled: null };
    const actionHistory: string[] = [];
    let lastExtractResult: string | undefined;
    let consecutiveFailures = 0;
    /** `done` answers that did not match the schema so far. */
    let structuredMisses = 0;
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
      structuredOutput: schema && convertJsonSchema(schema).schema,
      checkpointSchema: this.checkpointSchema && convertJsonSchema(this.checkpointSchema).schema,
      allowFail: this.allowFail,
    });

    if (this.keepAlive && this.running) {
      // One kept-alive browser has one page: a second run would drive it at the same time.
      const busy: BrowserRunOutput = {
        result: "Error: this keepAlive agent is already running a task. Wait for it to finish.",
        success: false,
        steps,
        finalUrl: "",
        finalScreenshot: Buffer.alloc(0),
        durationMs: Date.now() - startTime,
        extractedContent: run.extractedContent,
        checkpoints: run.checkpoints,
      };
      this.errored.add(busy);
      return busy;
    }
    const reused = this.keepAlive ? this.session : null;
    const browser = reused ?? new BrowserProvider();
    if (this.keepAlive) this.running = true;
    const env: ActionEnv = { browser, run, ctx, executor, actionHistory, steps };

    try {
      if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
      if (ctx.runMode === "plan") throw new Error("Native browser operations are not supported in plan mode");
      if (schema && this.planner === "jev") throw new Error('structuredOutput needs the "vision" planner');
      if (this.hooks?.beforeRun) {
        await this.hooks.beforeRun(ctx);
        if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
      }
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

      // ── Run the caller's own setup code ────────────────────────
      if (this.setup && (!reused || this.setupOnReuse)) {
        const failure = await this.runSetup(env);
        if (failure !== undefined) {
          this.logger.warn("setup failed", { error: failure });
          return await this.finalize(browser, steps, startTime, opts, run, {
            result: `setup failed: ${failure}`,
            success: false,
          });
        }
      }

      // ── Run initialActions (no LLM cost) ───────────────────────
      const initialActions = reused ? [] : this.initialActions;
      if (initialActions.length > 0) run.initialActions = [];
      for (const ia of initialActions) {
        const { action: ran, outcome, notes } = await this.performAction(env, ia, "initialAction");
        const summary = this.mask(summarizeAction(ran as unknown as Record<string, unknown>));
        const error = outcome.ok ? undefined : this.mask(outcome.error ?? outcome.output ?? "unknown");
        run.initialActions?.push({
          action: ran,
          ok: outcome.ok,
          ...(outcome.ok && outcome.output !== undefined && { output: this.mask(outcome.output) }),
          ...(error !== undefined && { error }),
        });
        // The planner never saw this action, so a note about it names it.
        for (const note of notes) actionHistory.push(`(initial action "${summary}": ${this.mask(note)})`);
        if (!outcome.ok) {
          this.logger.warn("initialAction failed", { action: ia, error });
          if (this.initialActionsPolicy === "stop") {
            return await this.finalize(browser, steps, startTime, opts, run, {
              result: `Initial action ${run.initialActions?.length} (${summary}) failed: ${error}`,
              success: false,
            });
          }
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
        // A tab the site opened after the last action was recorded.
        const lateTab = await this.followOpenedTab(browser);
        if (lateTab) actionHistory.push(`(${lateTab})`);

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
          const { response } = await this.callModelWithFallback(messages, opts?.apiKey, ctx.signal, !!schema);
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
          if (!envelope && response.finishReason === "length") {
            actionHistory.push("(your last response was cut off at the output-token limit — answer more briefly)");
            this.logger.warn("Planner response was cut off at maxTokens. Raise maxTokens if this repeats.");
          }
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

        // A `done` result that arrived as JSON, not text, is kept as its JSON text.
        for (const planned of actions) {
          if (planned?.action === "done" && typeof planned.result !== "string") {
            planned.result = JSON.stringify(planned.result ?? null);
          }
        }

        let didTerminate: RunOutcome | null = null;
        let didNavigate = false;
        lastActionWasScreenshot = false;

        for (let ai = 0; ai < actions.length; ai++) {
          if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
          const planned = actions[ai];
          let summary =
            this.doneSummary(planned, !!schema) ?? summarizeAction(planned as unknown as Record<string, unknown>);
          if (this.credentials) summary = this.credentials.mask(summary);

          // ── Loop detection ────────────────────────────────────
          const advice: LoopAdvice = loop.recordAction(planned);
          if (advice.severity === "abort" && planned.action !== "done" && planned.action !== "fail") {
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
          this.eventBus.emit("browser.action", { action: planned });

          // Checks, hooks, then the page.
          const performed = await this.performAction(env, planned, "model");
          const { action, outcome } = performed;
          for (const note of performed.notes) actionHistory.push(`(${this.mask(note)})`);

          let stepOk = outcome.ok;
          // A hook's words may quote the page, vault values included.
          let stepOutput = outcome.output === undefined ? undefined : this.mask(outcome.output);
          /** The planner must think again before any action left in this step. */
          let replan = false;

          if (performed.terminal && action.action === "fail") {
            didTerminate = { result: this.mask(action.reason), success: false };
            break;
          }
          if (performed.terminal && action.action === "done") {
            const answer = schema ? this.checkStructured(schema, action.result) : null;
            if (!answer) {
              didTerminate = { result: this.mask(action.result), success: true };
              break;
            }
            if (answer.ok) {
              didTerminate = { result: JSON.stringify(answer.value), success: true, structured: answer.value };
              break;
            }
            structuredMisses++;
            this.logger.warn("done refused: the result does not match structuredOutput", {
              attempt: structuredMisses,
              issues: answer.error.issues.length,
            });
            if (structuredMisses > this.structuredOutputRetries) {
              didTerminate = { result: this.mask(action.result), success: false, structuredError: answer.error };
              break;
            }
            stepOk = false;
            stepOutput = `${answer.error.message} Return done again with a corrected result.`;
            actionHistory.push(`(${stepOutput})`);
            replan = true;
          } else if (performed.refused) {
            actionHistory.push(`(refused: ${this.mask(outcome.output ?? "")})`);
            replan = true;
          } else if (performed.failed) {
            consecutiveFailures++;
            this.logger.warn("Action failed", { action: action.action, error: outcome.error, consecutiveFailures });
            actionHistory.push(`(error: ${this.mask(outcome.error ?? "unknown")})`);
            if (consecutiveFailures > this.maxFailures) {
              didTerminate = {
                result: `Action ${action.action} failed ${consecutiveFailures} times. Last error: ${outcome.error}`,
                success: false,
              };
              break;
            }
          } else {
            if (outcome.didNavigate) {
              didNavigate = true;
              if (!performed.dialogOpened && !performed.guardBlocked) {
                await this.untilDialog(browser, run, this.navigationHealthCheck(browser, pageInfo.url));
              }
            }
            if (outcome.ok && stepOutput && OUTPUT_FOR_PLANNER.has(action.action)) lastExtractResult = stepOutput;
            if (action.action === "screenshot") lastActionWasScreenshot = true;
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
          if (didNavigate || replan) break;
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
      if (this.hooks?.onError) {
        try {
          await this.hooks.onError(ctx, error instanceof Error ? error : new Error(String(error)));
        } catch (e: any) {
          this.logger.warn("onError hook failed", { error: e?.message });
        }
      }

      const failed: BrowserRunOutput = {
        result: `Error: ${error.message}`,
        success: false,
        steps,
        finalUrl: "",
        finalScreenshot: Buffer.alloc(0),
        durationMs: Date.now() - startTime,
        extractedContent: run.extractedContent,
        checkpoint: run.checkpoint,
        checkpoints: run.checkpoints,
      };
      if (run.initialActions) failed.initialActions = run.initialActions;
      this.errored.add(failed);
      return failed;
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
    structured = false,
  ): Promise<{ response: any | null; modelUsed: ModelProvider }> {
    const reqOpts = {
      temperature: this.temperature ?? 0.1,
      // A structured answer is far longer than an action, and a cut-off one cannot be parsed.
      maxTokens: this.maxTokens ?? (structured ? 4096 : 1024),
      apiKey,
      signal,
      responseFormat: "json" as const,
      ...(this.reasoning && { reasoning: this.reasoning }),
      ...(this.providerOptions && { providerOptions: this.providerOptions }),
    };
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
    outcome: RunOutcome,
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
      checkpoints: run.checkpoints,
    };
    if (downloads.length > 0) output.downloads = downloads;
    if (run.checkpoint !== undefined) output.checkpoint = run.checkpoint;
    if (outcome.structured !== undefined) output.structured = outcome.structured;
    if (outcome.structuredError) output.structuredError = outcome.structuredError;
    if (run.initialActions) output.initialActions = run.initialActions;
    if (judgement) output.judgement = judgement;

    if (this.memoryManager) {
      const { sessionId, userId } = run.ctx;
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

  // ── Action pipeline ──────────────────────────────────────────────────

  /**
   * Take one action through the block rules, `hooks.beforeAction`, the
   * page, `hooks.afterAction` and the domain guard. Never throws for a
   * failed action or hook: the outcome says what happened.
   */
  private async performAction(
    env: ActionEnv,
    planned: BrowserAction,
    source: "model" | "initialAction",
  ): Promise<Performed> {
    const { browser, run, ctx } = env;
    const notes: string[] = [];
    run.step = env.steps.length;

    let action = planned;
    try {
      const gate = await this.gateAction(env, planned, source);
      if ("refuse" in gate) return { action, outcome: { ok: false, output: gate.refuse }, refused: true, notes };
      if (gate.action !== planned) {
        action = gate.action;
        const summary = this.mask(summarizeAction(action as unknown as Record<string, unknown>));
        notes.push(`a hook replaced this action with: ${summary}`);
      }
    } catch (e: any) {
      if (ctx.signal?.aborted) throw e;
      return {
        action,
        outcome: { ok: false, error: `beforeAction hook failed: ${e?.message ?? "unknown"}` },
        failed: true,
        notes,
      };
    }
    // The loop ends the run; among `initialActions` these two do nothing.
    if (action.action === "done" || action.action === "fail") {
      return { action, outcome: { ok: true }, terminal: true, notes };
    }

    let outcome: BrowserActionOutcome;
    let failed = false;
    try {
      // With a dialog already open the action either answers it or is refused: nothing to race.
      const frozen = action.action === "dialog" || browser.pendingDialog() !== null;
      const work = this.executeAction(browser, action, env.actionHistory, run, ctx, env.executor);
      const ran = frozen ? { value: await work } : await this.untilDialog(browser, run, work);
      if (!ran) return { action, outcome: this.dialogOutcome(browser), dialogOpened: true, notes };
      outcome = { ok: ran.value.ok ?? true, output: ran.value.output, didNavigate: ran.value.didNavigate };
      // A refusal from the action itself is not in the action summary, so say it.
      if (!outcome.ok && outcome.output) notes.push(outcome.output);

      const tabNote = await this.followOpenedTab(browser, action);
      if (tabNote) {
        outcome.output = outcome.output ? `${outcome.output}\n${tabNote}` : tabNote;
        outcome.didNavigate = true;
        notes.push(tabNote);
      }
    } catch (e: any) {
      failed = true;
      outcome = { ok: false, error: e?.message ?? "unknown" };
    }

    const hook = this.hooks?.afterAction;
    if (hook && !browser.pendingDialog()) {
      try {
        const call = Promise.resolve(hook(this.actionContext(env, source), action, { ...outcome }));
        const hooked = await this.untilDialog(browser, run, call);
        if (!hooked) return { action, outcome: this.dialogOutcome(browser), dialogOpened: true, notes };
        const changed = hooked.value;
        if (changed) {
          // The planner reads action outputs only for a few actions, so a hook's words go in as a note.
          if (changed.output !== undefined && changed.output !== outcome.output) notes.push(changed.output);
          failed = !changed.ok && (failed || outcome.ok);
          outcome = changed.ok || changed.error !== undefined ? changed : { ...changed, error: changed.output };
        }
      } catch (e: any) {
        if (ctx.signal?.aborted) throw e;
        failed = true;
        outcome = { ok: false, error: `afterAction hook failed: ${e?.message ?? "unknown"}` };
      }
    }
    if (failed) return { action, outcome, failed, notes };

    const blocked = await this.enforceUrlGuard(browser);
    if (blocked) {
      notes.push(blocked);
      return { action, outcome: { ok: false, output: blocked, didNavigate: true }, guardBlocked: true, notes };
    }
    return { action, outcome, notes };
  }

  /** `blockActions`, `allowFail`, then `hooks.beforeAction`. A replacement is checked against the rules again. */
  private async gateAction(
    env: ActionEnv,
    action: BrowserAction,
    source: "model" | "initialAction",
  ): Promise<{ action: BrowserAction } | { refuse: string }> {
    const blocked = this.blockReason(action);
    if (blocked) return { refuse: blocked };
    const hook = this.hooks?.beforeAction;
    if (!hook) return { action };

    const call = Promise.resolve(hook(this.actionContext(env, source), action));
    // With a dialog already open the hook is told so (`ctx.dialog`); there is nothing to race.
    const decided = env.browser.pendingDialog()
      ? { value: await call }
      : await this.untilDialog(env.browser, env.run, call);
    if (!decided) {
      return { refuse: "A dialog opened while the beforeAction hook ran. Answer it with the dialog action first." };
    }
    const decision = decided.value;
    if (!decision) return { action };
    if ("refuse" in decision) return { refuse: String(decision.refuse) };
    if ("replace" in decision && decision.replace) {
      const again = this.blockReason(decision.replace);
      return again ? { refuse: again } : { action: decision.replace };
    }
    return { action };
  }

  /** The message of the first `blockActions` rule this action matches, or of `allowFail: false`. */
  private blockReason(action: BrowserAction): string | undefined {
    if (action.action === "fail" && !this.allowFail) {
      return "fail is turned off for this agent. Keep working on the task, or return done with what you have.";
    }
    for (const rule of this.blockActions) {
      if (rule.action !== action.action) continue;
      if (!rule.match) return rule.message;
      if (typeof rule.match === "function") {
        if (rule.match(action)) return rule.message;
        continue;
      }
      // A /g or /y pattern remembers where it stopped.
      rule.match.lastIndex = 0;
      if (rule.match.test(summarizeAction(action as unknown as Record<string, unknown>))) return rule.message;
    }
    return undefined;
  }

  private actionContext(env: ActionEnv, source: "model" | "initialAction"): BrowserActionContext {
    return {
      run: env.ctx,
      step: env.steps.length,
      source,
      page: env.browser.activePage,
      browser: this.controls(env.browser),
      history: env.actionHistory,
      dialog: env.browser.pendingDialog() ?? undefined,
      signal: env.ctx.signal,
    };
  }

  /** The page controls a hook or `setup` may use. The credential vault is not among them. */
  private controls(browser: BrowserProvider): BrowserControls {
    return {
      url: () => browser.currentUrl(),
      sendKeys: (keys) => browser.sendKeys(keys),
      pressKey: (key) => browser.pressKey(key),
      evaluate: (code, frameUrl) => browser.evaluate(code, frameUrl),
      listTabs: () => browser.listTabs(),
      switchTab: (tabId) => browser.switchTab(tabId),
      closeTab: (tabId) => browser.closeTab(tabId),
    };
  }

  private dialogOutcome(browser: BrowserProvider): BrowserActionOutcome {
    const opened = browser.pendingDialog();
    return {
      ok: true,
      didNavigate: true,
      output: `A ${opened?.type ?? "JavaScript"} dialog opened: "${opened?.message ?? ""}". The page is frozen until it is answered.`,
    };
  }

  /**
   * With `followNewTabs`, make a tab the site just opened the active one
   * and return the line that tells the planner. A tab on a host the run
   * may not visit is closed. Pass the action to wait briefly for a tab it
   * may still be opening.
   */
  private async followOpenedTab(browser: BrowserProvider, action?: BrowserAction): Promise<string | undefined> {
    if (!this.followNewTabs || browser.pendingDialog()) return undefined;
    let opened = browser.takeOpenedTabs();
    if (action && CAN_OPEN_TAB.has(action.action)) {
      for (let waited = 0; opened.length === 0 && waited < 500; waited += 50) {
        await this.sleep(50);
        opened = browser.takeOpenedTabs();
      }
    }
    const tabId = opened.at(-1);
    if (!tabId) return undefined;
    const how = action ? "This action opened" : "The site opened";
    try {
      const previous = browser.currentTabId;
      await browser.waitForTab(tabId);
      const url = browser.listTabs().find((tab) => tab.id === tabId)?.url ?? "";
      const reason = this.pageBlockReason(url);
      if (reason) {
        await browser.closeTab(tabId);
        return `${how} a new tab, which was closed. Blocked: ${reason}.`;
      }
      await browser.switchTab(tabId);
      this.logger.info("Followed a new tab", { tabId, url, previous });
      return `${how} ${tabId} at ${url}. It is now the active tab; the previous tab is ${previous}.`;
    } catch (e: any) {
      // The tab closed again before it could be followed.
      this.logger.debug("Could not follow a new tab", { tabId, error: e?.message });
      return undefined;
    }
  }

  /** Run the caller's `setup`. Returns why it failed, or undefined when it finished. */
  private async runSetup(env: ActionEnv): Promise<string | undefined> {
    const { browser, run, ctx } = env;
    if (!this.setup) return undefined;
    try {
      const work = Promise.resolve(
        this.setup({
          page: browser.activePage,
          context: browser.browserContext,
          browser: this.controls(browser),
          typeCredential: async (locator, placeholder) => {
            const key = placeholder.replace(/^\{\{\s*|\s*\}\}$/g, "");
            const value = this.credentials?.get(key);
            if (value === undefined) throw new Error(`No credential named "${key}" in the vault`);
            await locator.fill(value);
          },
          signal: ctx.signal,
        }),
      );
      const done = await this.untilDialog(browser, run, work);
      if (ctx.signal?.aborted) throw new Error("Browser run cancelled");
      if (!done) {
        const dialog = browser.pendingDialog();
        return `a ${dialog?.type ?? "JavaScript"} dialog opened ("${this.mask(dialog?.message ?? "")}") and froze the page. Set dialogPolicy to "accept" or "dismiss" for pages that open dialogs during setup.`;
      }
      const note = done.value?.note;
      if (note) env.actionHistory.push(`(setup: ${this.mask(note)})`);
      const strayed = await this.enforceUrlGuard(browser);
      if (strayed) env.actionHistory.push(`(${strayed})`);
      this.logger.info("setup finished", { url: browser.currentUrl() });
      return undefined;
    } catch (e: any) {
      if (ctx.signal?.aborted) throw e;
      return this.mask(e?.message ?? String(e));
    }
  }

  // ── Structured output ────────────────────────────────────────────────

  /**
   * Check a `done` result against the schema. The result may be the JSON
   * text of the value, or that text encoded as a string once more.
   */
  private checkStructured(
    schema: AgentiumSchema,
    result: string,
  ): { ok: true; value: unknown } | { ok: false; error: BrowserStructuredError } {
    let value: unknown = result;
    for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
      try {
        value = JSON.parse(value.replace(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/, "$1"));
      } catch {
        break;
      }
    }
    let parsed = safeParseSchema(schema, value);
    // A schema that wants text gets the result as it was written.
    if (!parsed.success && value !== result) {
      const asText = safeParseSchema(schema, result);
      if (asText.success) parsed = asText;
    }
    if (parsed.success) {
      return { ok: true, value: this.credentials ? maskDeep(parsed.data, (text) => this.mask(text)) : parsed.data };
    }
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map((key) => (typeof key === "symbol" ? String(key) : key)),
      message: this.mask(issue.message),
    }));
    return {
      ok: false,
      error: {
        message: `done refused: the result does not match the required schema. ${describeIssues(issues)}.`,
        issues,
      },
    };
  }

  /**
   * The one-line summary of a `done` action when the answer should not be
   * logged in full, or undefined to use the usual `Done: <result>`.
   */
  private doneSummary(action: BrowserAction, structured: boolean): string | undefined {
    if (action?.action !== "done") return undefined;
    const limit = this.logDoneResult ?? !structured;
    if (limit === true) return undefined;
    if (limit === false) return structured ? "Done (structured answer)" : "Done";
    const text = String(action.result);
    return text.length > limit ? `Done: ${text.slice(0, Math.max(0, limit))}…` : undefined;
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
  ): Promise<{ output?: string; didNavigate?: boolean; ok?: boolean }> {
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
        let checked: unknown = action.value;
        if (this.checkpointSchema) {
          const parsed = safeParseSchema(this.checkpointSchema, action.value);
          if (!parsed.success) {
            // Refused, not thrown: a wrong shape is the planner's to correct and does not use up `maxFailures`.
            return {
              ok: false,
              output: `checkpoint refused: the value does not match the required schema. ${describeIssues(parsed.error.issues)}. Nothing was saved.`,
            };
          }
          checked = parsed.data;
        }
        const value = this.credentials ? maskDeep(checked, (text) => this.mask(text)) : checked;
        const path = join(this.workspaceDir, `${stem}.json`);
        await mkdir(this.workspaceDir, { recursive: true });
        await writeFile(path, JSON.stringify(value ?? null, null, 2), "utf8");
        run.checkpoint = value;
        const name = this.mask(String(action.name));
        run.checkpoints.push({ name, value, step: run.step, at: new Date() });
        this.eventBus.emit("browser.checkpoint", { name, value, step: run.step });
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

/** Send every line to the caller's logger, marked with the agent it came from. */
function prefixedLogger(logger: BrowserLogger, tag: string): BrowserLogger {
  return {
    debug: (message, data) => logger.debug(tag + message, data),
    info: (message, data) => logger.info(tag + message, data),
    warn: (message, data) => logger.warn(tag + message, data),
    error: (message, data) => logger.error(tag + message, data),
  };
}

/** The first ten schema issues as `path: message; path: message`. */
function describeIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  const lines = issues
    .slice(0, 10)
    .map((issue) => `${issue.path.map(String).join(".") || "(value)"}: ${issue.message}`);
  if (issues.length > 10) lines.push(`and ${issues.length - 10} more`);
  return lines.join("; ");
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
