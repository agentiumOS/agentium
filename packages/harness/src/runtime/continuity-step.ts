import type { ChatMessage, InputReply, ModelProvider, RunContext, ToolDefinition } from "@agentium/core";
import { z } from "zod/v3";
import type { HarnessBudgetLedger, InputTokenEstimator } from "./budget.js";
import type { ContextProjection } from "./context-policy.js";
import type { HistoryArchiveReference } from "./history.js";
import {
  boundRecallQuery,
  createRecallUsage,
  type EvidenceExcerpt,
  type EvidenceReference,
  openRecallCycle,
  type RecallBudget,
  type RecallCycle,
  type RecallDiagnostic,
  type RecallPolicy,
  type RecallResult,
  type RecallScope,
  type RecallStore,
  recallDiagnostic,
} from "./recall.js";
import {
  readTaskSummaryAdditions,
  type TaskSummaryConfig,
  type TaskSummaryRecord,
  updateTaskSummary,
} from "./task-summary.js";

/** Continuity stopped the run; reported as a `stopped` result with this code. */
export class HarnessContinuityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HarnessContinuityError";
  }
}

const recallDecisionSchema = z.union([
  z.object({ action: z.literal("continue") }).strict(),
  z.object({ action: z.literal("stop"), reason: z.string().trim().min(1).max(4096) }).strict(),
  z.object({ action: z.literal("await_input"), question: z.string().trim().min(1).max(32768) }).strict(),
]);

/** Per-run continuity state and host bindings, shared by every model call in the run. */
export interface ContinuityRun {
  recall: { store: RecallStore; budget: RecallBudget; policy: RecallPolicy; maxClarifications?: number };
  taskSummary?: TaskSummaryConfig;
  scope: RecallScope;
  /** Mutated in place: invalid summaries are removed, accepted ones are added by the caller. */
  taskSummaries: Record<string, TaskSummaryRecord>;
  pendingSummaryConversations: Set<string>;
  archives(): HistoryArchiveReference[];
  budget: HarnessBudgetLedger;
  estimate: InputTokenEstimator;
  ensureActive(): void;
  requestInput(request: { question: string }): Promise<InputReply>;
  /** Append a clarification answer to the conversation's canonical history and retain it. */
  recordClarification(
    callCtx: RunContext,
    conversationId: string,
    message: ChatMessage,
    provider: ModelProvider,
  ): Promise<void>;
  /** Context for the summary model, with control calls bound to this model call's signal and deadline. */
  summaryContext(callCtx: RunContext, signal?: AbortSignal, deadline?: number): RunContext;
}

/** One model call's inputs to continuity. */
export interface ContinuityCall {
  provider: ModelProvider;
  callCtx: RunContext;
  conversationId: string;
  /** Resident history for this request; clarification answers are appended in place. */
  resident: ChatMessage[];
  /** Host prompts and source context that precede the resident history. */
  preamble: readonly ChatMessage[];
  options: { signal?: AbortSignal; deadline?: number; maxTokens?: number; tools?: readonly ToolDefinition[] };
}

/** Resources opened while gathering. The caller releases them whether or not gathering succeeds. */
export interface ContinuityStep {
  cycle?: RecallCycle;
  summarySlot?: string;
}

export interface GatheredContinuity {
  recall?: RecallResult;
  summary?: TaskSummaryRecord;
  /** True when `summary` is a new record the caller should keep once the request is admitted. */
  summaryUpdated: boolean;
}

/** Recall evidence and refresh the task summary for one model call, asking the user to
 * clarify when the recall policy requests it. All source I/O completes before model latency. */
export async function gatherContinuity(
  run: ContinuityRun,
  call: ContinuityCall,
  step: ContinuityStep,
): Promise<GatheredContinuity> {
  const { recall: recallConfig, taskSummary: summaryConfig, taskSummaries } = run;
  const { provider, callCtx, conversationId, resident, options } = call;
  let summary: TaskSummaryRecord | undefined = taskSummaries[conversationId];
  let summaryUpdated = false;
  let archiveAdditions: EvidenceExcerpt[] = [];
  const diagnostics: RecallDiagnostic[] = [];
  const usage = createRecallUsage();
  const estimateEvidenceTokens = (text: string) =>
    run.estimate({ provider, messages: [{ role: "user", content: text }], tools: [] });
  const openCycle = async () => {
    step.cycle = await openRecallCycle({
      store: recallConfig.store,
      scope: run.scope,
      budget: recallConfig.budget,
      signal: options.signal!,
      runDeadline: options.deadline,
      usage,
      estimateTokens: estimateEvidenceTokens,
    });
    return step.cycle;
  };
  const query = async (cycle: RecallCycle) => {
    const text = recallConfig.policy.query({ history: resident }, callCtx);
    await cycle.query(text === undefined ? undefined : boundRecallQuery(text, recallConfig.budget.maxQueryBytes));
  };

  let cycle = await openCycle();
  if (summary) {
    const validity = await cycle.validate(
      summary.evidence.map((item) => item.reference),
      summary.sourceViewRevision,
    );
    if (!validity.valid) {
      delete taskSummaries[conversationId];
      summary = undefined;
    }
  }
  const batch = summaryConfig
    ? await readTaskSummaryAdditions(cycle, {
        previous: summary,
        archives: run.archives(),
        conversationId,
        maxInputBytes: summaryConfig.maxInputBytes,
      })
    : undefined;
  archiveAdditions = batch?.additions ?? [];
  diagnostics.push(...(batch?.diagnostics ?? []));
  await query(cycle);

  if (batch?.coverage && summaryConfig) {
    const taskTokenFloor =
      run.estimate({ provider, messages: [...call.preamble, ...resident], tools: options.tools ?? [] }) +
      (options.maxTokens ?? 0) +
      128;
    const pending = run.pendingSummaryConversations;
    const recordCount = Object.keys(taskSummaries).length + [...pending].filter((id) => !taskSummaries[id]).length;
    if (
      (run.budget.snapshot().modelCalls.ordinaryRemaining ?? Infinity) < 1 ||
      pending.has(conversationId) ||
      (!summary && recordCount >= summaryConfig.maxSummaryRecords)
    )
      diagnostics.push(recallDiagnostic("pending_summary", "summary"));
    else {
      pending.add(conversationId);
      step.summarySlot = conversationId;
      const update = await updateTaskSummary({
        previous: summary,
        additions: batch.additions,
        coverage: batch.coverage,
        archives: run.archives(),
        scope: run.scope,
        config: summaryConfig,
        ctx: run.summaryContext(callCtx, options.signal, options.deadline),
        cycle,
        taskTokenFloor,
        remainingTokens: run.budget.snapshot().tokens.ordinaryRemaining ?? Infinity,
        recordCount,
        estimateTokens: estimateEvidenceTokens,
      });
      summary = update.record;
      summaryUpdated = update.updated;
      diagnostics.push(...update.diagnostics);
    }
  }

  const observed = () => {
    const result = cycle.result(archiveAdditions);
    result.diagnostics = [...result.diagnostics, ...diagnostics];
    if (diagnostics.length && result.status !== "failed") result.status = "partial";
    return result;
  };
  let recall = observed();
  let clarifications = 0;
  while (true) {
    const raw = await recallConfig.policy.decide(structuredClone(recall), callCtx);
    run.ensureActive();
    options.signal?.throwIfAborted();
    const decision = recallDecisionSchema.parse(raw);
    if (decision.action === "continue") break;
    if (decision.action === "stop") throw new HarnessContinuityError("recall_stopped", decision.reason);
    if (clarifications >= (recallConfig.maxClarifications ?? 1))
      throw new HarnessContinuityError("clarification_limit", "Recall clarification limit reached");
    clarifications++;
    await cycle.close();
    const reply = await run.requestInput({ question: decision.question });
    run.ensureActive();
    options.signal?.throwIfAborted();
    if (options.deadline !== undefined && Date.now() >= options.deadline)
      throw new HarnessContinuityError(
        "recall_deadline",
        "Recall call deadline exhausted while awaiting clarification",
      );
    const evidence: ChatMessage = { role: "user", content: reply.input };
    resident.push(structuredClone(evidence));
    await run.recordClarification(callCtx, conversationId, evidence, provider);
    cycle = await openCycle();
    await query(cycle);
    const references = [
      ...archiveAdditions.map((item) => item.reference),
      ...(summary?.evidence.map((item) => item.reference) ?? []),
    ];
    if (
      references.length &&
      !(await cycle.validate(references, summary?.sourceViewRevision ?? recall?.viewRevision ?? "")).valid
    ) {
      delete taskSummaries[conversationId];
      summary = undefined;
      archiveAdditions = [];
    }
    recall = observed();
  }
  return { recall, summary, summaryUpdated };
}

/** Required evidence must reach the request as user source data. If prompt allocation dropped
 * some of it, the recall policy decides whether the call may proceed with partial evidence. */
export async function checkContinuityAssembly(
  run: Pick<ContinuityRun, "recall" | "ensureActive">,
  recall: RecallResult,
  summary: TaskSummaryRecord | undefined,
  projection: ContextProjection,
  callCtx: RunContext,
): Promise<void> {
  const requiredIds = new Set([...recall.excerpts.map((item) => item.id), ...(summary ? [summary.id] : [])]);
  const markers = projection.messages
    .filter((message) => message.providerExtras?.harnessContext)
    .map((message) => ({
      role: message.role,
      metadata: z
        .object({ entryId: z.string(), trust: z.literal("source") })
        .passthrough()
        .safeParse(message.providerExtras?.harnessContext),
    }));
  if (markers.some((message) => message.role !== "user" || !message.metadata.success))
    throw new HarnessContinuityError("source_trust_violation", "Continuity evidence must remain user source data");
  const omitted = [...requiredIds].some(
    (id) =>
      !markers.some((message) => message.metadata.success && message.metadata.data.entryId === id) ||
      projection.provenance.some((item) => item.sourceId === id && !item.included),
  );
  if (!omitted) return;
  const partial: RecallResult = {
    ...recall,
    status: "partial",
    diagnostics: [...recall.diagnostics, recallDiagnostic("partial_evidence", "assembly")],
  };
  const decision = recallDecisionSchema.parse(await run.recall.policy.decide(structuredClone(partial), callCtx));
  run.ensureActive();
  if (decision.action !== "continue")
    throw new HarnessContinuityError(
      "recall_assembly_omitted",
      "Required continuity evidence was omitted by prompt allocation",
    );
}

/** Revalidate cited evidence immediately before submission. `invalidate` drops the stale summary. */
export async function validateContinuityBeforeSubmission(
  cycle: RecallCycle,
  recall: RecallResult,
  summary: TaskSummaryRecord | undefined,
  invalidate: () => void,
): Promise<void> {
  const references: EvidenceReference[] = [
    ...recall.excerpts.map((item) => item.reference),
    ...(summary?.evidence.map((item) => item.reference) ?? []),
  ];
  if (!references.length && recall.status === "failed") return;
  const validity = await cycle.validate(references, summary?.sourceViewRevision ?? recall.viewRevision ?? "");
  if (validity.valid) return;
  invalidate();
  throw new HarnessContinuityError(
    "recall_validation_failed",
    "Continuity evidence changed or could not be validated before submission",
  );
}
