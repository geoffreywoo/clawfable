import {
  activeAiModelPolicy, generateText, getModelChainForTask, estimateAiUsageCostUsd, SettledInvalidCopyAssessmentError,
  type GenerateTextOptions, type GenerateTextResult,
} from './ai';
import { GENERATION_RUN_LIMIT_USD, type AiSpendContext } from './ai-budget';
import { GenerationJobSession, jobFingerprint } from './generation-job';
import type { GenerationModelCallTrace } from './types';

type Stage = GenerationModelCallTrace['stage'];
export type OriginalModelOptions = Omit<GenerateTextOptions, 'spendContext' | 'onResponseId' | 'task' | 'timeoutMs'> & {
  timeoutMs: number;
};
interface StageArtifact {
  requestKey: string;
  result: GenerateTextResult;
  call: GenerationModelCallTrace & { requestKey: string };
}
export interface OriginalModelStageInput {
  session: GenerationJobSession;
  stage: Stage;
  alternateReview?: boolean;
  options: OriginalModelOptions;
  spendContext: AiSpendContext;
  /** One deadline for the entire worker, normally its start time plus 240 seconds. */
  deadlineAt: number;
}

type AlternateOutcome = 'pending' | 'qualified' | 'no_eligible' | 'invalid' | 'settled_invalid';
const alternates = (cp: Record<string, unknown>) => (cp.alternateReviews || {}) as Record<string, AlternateOutcome>;

/** One prospective diagnostic per distinct request. Never infer a retry from
 * historical calls, a reserve assessment, or the order of providers. */
export function alternateReviewCounts(cp: Record<string, unknown>) {
  const states = Object.values(alternates(cp));
  const count = (state: AlternateOutcome) => states.filter(value => value === state).length;
  return { retryUsed: states.length ? 1 : 0, alternateReviewSucceeded: count('qualified'),
    alternateReviewFailed: count('invalid') + count('settled_invalid') + count('no_eligible'),
    alternateReviewNoEligible: count('no_eligible'), alternateReviewSettledInvalid: count('settled_invalid'),
    alternateReviewPending: count('pending') };
}

export async function finishAlternateReview(session: GenerationJobSession | undefined, key: string | undefined,
  outcome: Exclude<AlternateOutcome, 'pending'>) {
  if (!session || !key || alternates(session.job.checkpoints)[key] !== 'pending') return;
  // A lost diagnostic leaves the attempt unconfirmed. It cannot invalidate
  // a paid assessment or turn a provider failure into an editorial rejection.
  await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints,
    alternateReviews: { ...alternates(job.checkpoints), [key]: outcome },
  } })).catch(() => undefined);
}

/** Worker timing is not part of content identity; changing it cannot repurchase a completed call. */
export function originalModelRequestKey(stage: Stage, options: OriginalModelOptions): string {
  const { timeoutMs: _timeout, ...request } = options;
  return `call:${stage}:${jobFingerprint({
    version: 'original-model-stage-1', stage, request,
    routing: {
      taskChain: options.modelChain?.length ? options.modelChain : getModelChainForTask(stage, options.modelStack),
      modelPolicy: activeAiModelPolicy(),
      globalReasoning: process.env.OPENAI_REASONING_EFFORT || '',
      taskReasoning: process.env[`OPENAI_REASONING_EFFORT_${stage.toUpperCase()}`] || '',
      geminiThinking: process.env.GEMINI_THINKING_LEVEL || '',
    },
  })}`;
}

/**
 * Explicit execution context replaces shared WeakMaps. The engine calls stages
 * sequentially; every call independently owns its checkpoint and budget key.
 * generateText remains the sole owner of reservations, recovery and unknown costs.
 */
export async function runOriginalModelStage(
  { session, stage, options, spendContext, deadlineAt, alternateReview }: OriginalModelStageInput,
  dependencies: { generate?: typeof generateText; now?: () => number } = {},
): Promise<GenerateTextResult> {
  const key = originalModelRequestKey(stage, options);
  const saved = session.job.checkpoints[key] as StageArtifact | undefined;
  if (saved?.result) return structuredClone(saved.result);
  const now = dependencies.now || Date.now;
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || !Number.isFinite(deadlineAt)) {
    throw new Error('invalid_stage_deadline');
  }
  const requireTime = () => {
    if (deadlineAt - now() < options.timeoutMs + 5_000) {
      session.deferred = true;
      throw new Error('run_deadline');
    }
  };
  requireTime();
  const limit = spendContext.runLimitUsd ?? GENERATION_RUN_LIMIT_USD;
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('budget_unavailable');
  const context: AiSpendContext = {
    ...spendContext,
    agentId: session.agentId,
    runId: session.job.id,
    operation: spendContext.evaluation ? 'evaluation' : 'generation',
    allocationPolicy: true,
    runLimitUsd: Math.min(limit, GENERATION_RUN_LIMIT_USD),
    requestKey: key,
  };
  // Fence the worker before dispatch. Persistence latency consumes the same deadline.
  const isAlternate = alternateReview && stage === 'copy_judgment';
  const modelCallRole = isAlternate ? 'alternate_review' : 'primary';
  await session.write(job => {
    const prior = alternates(job.checkpoints);
    if (!isAlternate || prior[key]) return { ...job, stage };
    return { ...job, stage, checkpoints: { ...job.checkpoints, alternateReviews: { ...prior, [key]: 'pending' } } };
  });
  requireTime();
  const startedAt = now();
  const responseKey = `${key}:responses`;
  let result: GenerateTextResult;
  try {
    result = await (dependencies.generate || generateText)({
      ...options, task: stage, spendContext: context,
      onResponseId: async responseId => {
        await session.write(job => ({ ...job, checkpoints: {
          ...job.checkpoints,
          [responseKey]: [...new Set([...(job.checkpoints[responseKey] as string[] || []), responseId])],
        } }));
      },
    });
  } catch (error) {
    // Never release, replace or reinterpret a provider's uncertain charge here.
    // Reusing context.requestKey lets centralized reconciliation block or recover it.
    const blocker = error instanceof Error ? error.message : 'provider_failure';
    // A settled invalid response still contributes to the cost of the run.
    // Record it once, without making it a successful stage checkpoint.
    const failed: StageArtifact['call'] | null = blocker === 'copy_judgment_invalid_assessment'
      && error instanceof SettledInvalidCopyAssessmentError
      ? { ...error.usage, requestKey: key, stage, plannedModelStack: options.modelStack, modelCallRole,
          provider: error.provider, succeeded: false, error: blocker }
      : null;
    await session.write(job => {
      const history = job.checkpoints.callHistory as StageArtifact['call'][] || [];
      if (!failed || history.some(row => row.requestKey === key)) return { ...job, blocker };
      return { ...job, blocker, checkpoints: { ...job.checkpoints, callHistory: [...history, failed] } };
    });
    throw error;
  }
  const call: StageArtifact['call'] = {
    requestKey: key, stage, plannedModelStack: options.modelStack, modelCallRole,
    provider: result.provider, model: result.model, providerModel: result.providerModel,
    requestedProvider: result.requestedProvider, requestedModel: result.requestedModel,
    reasoningEffort: result.reasoningEffort, cachedInputTokens: result.cachedInputTokens,
    reasoningTokens: result.reasoningTokens, inputTokens: result.inputTokens ?? null,
    outputTokens: result.outputTokens ?? null,
    estimatedCostUsd: estimateAiUsageCostUsd(result.model, result.inputTokens, result.outputTokens),
    durationMs: Math.max(0, now() - startedAt), succeeded: true, error: null,
    stopReason: result.stopReason, fallbackAttempts: result.fallbackAttempts,
    responseProgress: result.responseProgress,
  };
  // Raw paid output and its trace commit together, before any parser or derived stage runs.
  await session.write(job => ({ ...job, blocker: null, checkpoints: {
    ...job.checkpoints,
    [key]: { requestKey: key, result, call } satisfies StageArtifact,
    callHistory: [...(job.checkpoints.callHistory as StageArtifact['call'][] || []).filter(entry => entry.requestKey !== key), call],
  } }));
  return structuredClone(result);
}
