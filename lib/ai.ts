import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { getAiOperationalState } from './kv-storage';
import { EDITORIAL_ASSESSMENT_SCHEMA, EDITORIAL_DIMENSIONS, parseEditorialAssessment } from './editorial-contract';
import { parseOriginalRepetitionAssessment } from './original-repetition';
import type { AiSpendLedger } from './ai-budget';
import Anthropic from '@anthropic-ai/sdk';
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';
import OpenAI from 'openai';
import type { GenerationModelStackId, GenerationResponseProgress } from './types';
import { estimateAiUsageCostUsd } from './ai-pricing';
import { AiBudgetError, reserveAiAttempt, updateAiAttempt, type AiSpendContext } from './ai-budget';

export { estimateAiUsageCostUsd } from './ai-pricing';

export type AiProvider = 'openai' | 'anthropic' | 'google';
export type OpenAiReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AiTask =
  | 'source_enrichment'
  | 'idea_generation'
  | 'idea_judgment'
  | 'tweet_writing'
  | 'copy_judgment'
  | 'tweet_generation'
  | 'creative_variant'
  | 'bulk_judgment'
  | 'final_judgment'
  | 'reply_generation'
  | 'reply_scoring'
  | 'learning'
  | 'classification'
  | 'soul_generation'
  | 'exceptional'
  | 'default_quality';
export type AiMessageRole = 'user' | 'assistant';

export interface AiModelTarget {
  provider: AiProvider;
  model: string;
}

export interface AiMessage {
  role: AiMessageRole;
  content: string;
}

export interface GenerateTextOptions {
  spendContext?: AiSpendContext;
  system: string;
  prompt?: string;
  messages?: AiMessage[];
  task?: AiTask;
  modelChain?: AiModelTarget[];
  excludeProviders?: AiProvider[];
  maxTokens: number;
  temperature?: number;
  jsonSchema?: Record<string, unknown>;
  openAiReasoningEffort?: OpenAiReasoningEffort;
  modelStack?: GenerationModelStackId;
  timeoutMs?: number;
  onResponseId?: (id: string) => Promise<void>;
}

export interface GenerateTextResult {
  spendAttemptId?: string;
  text: string;
  stopReason: string | null;
  provider: AiProvider;
  model: string;
  providerModel?: string | null;
  responseProgress?: GenerationResponseProgress;
  requestedProvider?: AiProvider;
  requestedModel?: string;
  reasoningEffort?: OpenAiReasoningEffort | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  fallbackAttempts?: AiFallbackAttempt[];
}

export interface AiFallbackAttempt {
  provider: AiProvider;
  model: string;
  reason: 'empty_text' | 'provider_error' | 'provider_unconfigured' | 'budget_exhausted' | 'timeout' | 'incomplete';
  stopReason: string | null;
  statusCode: number | null;
  errorType: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostUsd: number | null;
  durationMs: number;
  responseProgress?: GenerationResponseProgress;
}

class AiGenerationTimeoutError extends Error {
  readonly code = 'AI_GENERATION_TIMEOUT';

  constructor(readonly provider: AiProvider, readonly model: string, timeoutMs: number) {
    super(`${provider}:${model} exceeded the ${timeoutMs}ms generation deadline`);
    this.name = 'AiGenerationTimeoutError';
  }
}

/** Only a settled invalid judgment may be handed to an independent alternate.
 * A pending or unpriced response never grants that permission. */
export class SettledInvalidCopyAssessmentError extends Error {
  constructor(readonly provider: AiProvider,
    readonly usage: Pick<AiFallbackAttempt,'model'|'inputTokens'|'outputTokens'|'estimatedCostUsd'|'durationMs'>) {
    super('copy_judgment_invalid_assessment');
  }
}

/** Replaying this request cannot buy another eligible attempt or recover a result. */
export class ProviderAttemptsExhaustedError extends Error {
  readonly code = 'provider_attempts_exhausted';

  constructor() {
    super('provider_attempts_exhausted');
    this.name = 'ProviderAttemptsExhaustedError';
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  error: Error,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const IS_TEST_ENV = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
const OPENAI_COPY_MODEL = 'gpt-5.6';
export const OPENAI_ASTRA_MODEL = 'gpt-6-astra';
const OPENAI_GPT6_CAPABILITIES = new Map<string, { reasoningEfforts: readonly OpenAiReasoningEffort[]; minReasoningOutputTokens: number }>([
  ['gpt-6-astra', { reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], minReasoningOutputTokens: 8192 }],
  ['gpt-6.1-sol', { reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], minReasoningOutputTokens: 8192 }],
  ['gpt-6-luna', { reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], minReasoningOutputTokens: 8192 }],
]);
const OPENAI_QUALITY_MODEL = 'gpt-5.5';
const ANTHROPIC_FABLE_MODEL = 'claude-fable-5';
const ANTHROPIC_QUALITY_MODEL = 'claude-sonnet-4-6';
export const GEMINI_CARBON_MODEL = 'gemini-4-carbon';
// Carbon consumes reasoning tokens inside maxOutputTokens, so short copy
// budgets must leave room for thinking before writing visible output.
const GEMINI_CARBON_MIN_OUTPUT_TOKENS = 4096;
// Fable thinks before every answer and that thinking is billed against
// max_tokens without being returned, so the short copy budgets callers pass
// (600-1400) can be consumed entirely by reasoning and yield no text block.
const ANTHROPIC_FABLE_MIN_MAX_TOKENS = 4000;
const OPENAI_REASONING_EFFORTS = new Set<OpenAiReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const OAI_ASTRA: AiModelTarget = { provider: 'openai', model: OPENAI_ASTRA_MODEL };
const GOOGLE_CARBON: AiModelTarget = { provider: 'google', model: GEMINI_CARBON_MODEL };
const ASTRA_UTILITY_TASKS = new Set<AiTask>(['classification', 'source_enrichment', 'default_quality']);
const originalRouting = new AsyncLocalStorage<string>();
export function activeAiModelPolicy(): string {
  return originalRouting.getStore() ?? process.env.AI_MODEL_POLICY ?? '';
}
export function withOriginalModelPolicy<T>(policy: string, run: () => Promise<T>): Promise<T> {
  return originalRouting.run(policy, run);
}
export function usesAstraForAllTasks(): boolean { return activeAiModelPolicy() === 'astra_all'; }
const ASTRA_JUDGE_TASKS = new Set<AiTask>(['idea_judgment', 'copy_judgment', 'bulk_judgment', 'final_judgment', 'reply_scoring']);
// Byte-level tokenization uses no more tokens than UTF-8 bytes for literal
// request text. Reserve extra room for provider framing/schema representation;
// this is a conservative estimate, not a contractual billing maximum.
const OPENAI_RESERVATION_FRAMING_TOKENS = 16_384;

const OAI_COPY: AiModelTarget = { provider: 'openai', model: OPENAI_COPY_MODEL };
const OAI_QUALITY: AiModelTarget = { provider: 'openai', model: OPENAI_QUALITY_MODEL };
const CLAUDE_FABLE: AiModelTarget = { provider: 'anthropic', model: ANTHROPIC_FABLE_MODEL };
const CLAUDE_QUALITY: AiModelTarget = { provider: 'anthropic', model: ANTHROPIC_QUALITY_MODEL };
export const TOURNAMENT_ROUTING_POLICY = 'tournament_v1';
export function usesTournamentRouting(): boolean {
  return activeAiModelPolicy() === TOURNAMENT_ROUTING_POLICY;
}
const OAI_SOL: AiModelTarget = { provider: 'openai', model: 'gpt-6.1-sol' };
const OAI_LUNA: AiModelTarget = { provider: 'openai', model: 'gpt-6-luna' };
const TOURNAMENT_CHAINS: Partial<Record<AiTask, AiModelTarget[]>> = {
  idea_generation: [OAI_ASTRA, CLAUDE_FABLE],
  idea_judgment: [OAI_SOL, OAI_ASTRA, CLAUDE_FABLE],
  tweet_writing: [OAI_ASTRA, CLAUDE_FABLE],
  copy_judgment: [CLAUDE_FABLE, OAI_ASTRA],
  final_judgment: [CLAUDE_FABLE, OAI_ASTRA],
  classification: [OAI_LUNA, OAI_QUALITY, CLAUDE_QUALITY],
  source_enrichment: [OAI_LUNA, OAI_QUALITY, CLAUDE_QUALITY],
  default_quality: [OAI_LUNA, OAI_QUALITY, CLAUDE_QUALITY],
};

const TOURNAMENT_CHAINS_WITH_GOOGLE: Partial<Record<AiTask, AiModelTarget[]>> = {
  idea_generation: [OAI_ASTRA, CLAUDE_FABLE, GOOGLE_CARBON],
  idea_judgment: [OAI_SOL, GOOGLE_CARBON, OAI_ASTRA, CLAUDE_FABLE],
  tweet_writing: [OAI_ASTRA, CLAUDE_FABLE, GOOGLE_CARBON],
  copy_judgment: [CLAUDE_FABLE, GOOGLE_CARBON, OAI_ASTRA],
  final_judgment: [CLAUDE_FABLE, GOOGLE_CARBON, OAI_ASTRA],
};

function getGeminiApiKey(): string | null {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || null;
}

/** Rotate ideation across all configured frontier providers so premise supply is not single-provider bottlenecked. */
export function resolveTournamentIdeationTargets(seed?: string): AiModelTarget[] {
  if (!usesTournamentRouting()) return [];
  const configured = [OAI_ASTRA, CLAUDE_FABLE, GOOGLE_CARBON].filter(target => isProviderConfigured(target.provider));
  if (configured.length <= 1) return configured;
  const offset = seed ? createHash('sha256').update(`${seed}:ideation`).digest()[0] % configured.length : 0;
  return [...configured.slice(offset), ...configured.slice(0, offset)];
}

/** Capacity for distinct writer slots. Rotates ordered permutations deterministically across configured providers. */
export function resolveTournamentWriterTargets(seed?: string): AiModelTarget[] {
  if (!usesTournamentRouting()) return [];
  const configured = [OAI_ASTRA, CLAUDE_FABLE, GOOGLE_CARBON].filter(target => isProviderConfigured(target.provider));
  if (configured.length <= 1) return configured;
  if (configured.length === 2) {
    if (!seed) return configured;
    const pairs: AiModelTarget[][] = [
      [configured[0], configured[1]],
      [configured[1], configured[0]],
    ];
    return pairs[createHash('sha256').update(seed).digest()[0] % pairs.length];
  }
  const pairs: AiModelTarget[][] = [
    [OAI_ASTRA, GOOGLE_CARBON],
    [GOOGLE_CARBON, OAI_ASTRA],
    [CLAUDE_FABLE, GOOGLE_CARBON],
    [GOOGLE_CARBON, CLAUDE_FABLE],
    [OAI_ASTRA, CLAUDE_FABLE],
    [CLAUDE_FABLE, OAI_ASTRA],
  ];
  const index = seed ? createHash('sha256').update(seed).digest()[0] % pairs.length : 0;
  return pairs[index];
}

/** Pick the first configured copy-judgment target outside writerProviders, or null if none exists. */
export function resolveTournamentBlindCriticTarget(writerProviders: AiProvider[]): AiModelTarget | null {
  if (!usesTournamentRouting()) return null;
  const excluded = new Set(writerProviders);
  return getModelChainForTask('copy_judgment').find(
    target => !excluded.has(target.provider) && isProviderConfigured(target.provider),
  ) || null;
}

const DEFAULT_TASK_TIMEOUT_MS: Record<AiTask, number> = {
  source_enrichment: 90_000,
  idea_generation: 120_000,
  idea_judgment: 90_000,
  tweet_writing: 120_000,
  copy_judgment: 90_000,
  tweet_generation: 120_000,
  creative_variant: 120_000,
  bulk_judgment: 90_000,
  final_judgment: 90_000,
  reply_generation: 90_000,
  reply_scoring: 60_000,
  learning: 120_000,
  classification: 60_000,
  soul_generation: 180_000,
  exceptional: 180_000,
  default_quality: 120_000,
};

export const PUBLISHING_V2_MODEL_STACK: GenerationModelStackId = 'publishing_v2_quality';
export const PUBLISHING_V2_CONTROL_MODEL_STACK: GenerationModelStackId = 'publishing_v2_fable_control';
export const PUBLISHING_V2_GPT_CONTROL_MODEL_STACK: GenerationModelStackId = 'publishing_v2_gpt_control';
export const PUBLISHING_V2_ASTRA_MODEL_STACK: GenerationModelStackId = 'publishing_v2_astra';

export interface PublishingV2ModelStackAssignment {
  activeStack: GenerationModelStackId;
  /** Learning can improve independently of the public-copy rollout. */
  learningStack: GenerationModelStackId;
  shadowStack: GenerationModelStackId;
  reason: 'geoffrey_gpt_independent_native_variants_with_surgical_rescue' | 'default_gpt_primary' | 'astra_geoffrey_pilot' | 'astra_general_release';
}

export function resolvePublishingV2ModelStacks(handle?: string | null): PublishingV2ModelStackAssignment {
  if (usesAstraForAllTasks()) return { activeStack: PUBLISHING_V2_ASTRA_MODEL_STACK, learningStack: PUBLISHING_V2_ASTRA_MODEL_STACK, shadowStack: PUBLISHING_V2_ASTRA_MODEL_STACK, reason: 'astra_general_release' };
  const normalizedHandle = String(handle || '').trim().replace(/^@/, '').toLowerCase();
  // Promotion is explicit: deploy the compatibility and correctness work before
  // enabling the pilot, and never broaden it because a model happens to exist.
  const rollout = process.env.ASTRA_CREATIVE_ROLLOUT?.trim().toLowerCase();
  const isGeoffrey = normalizedHandle === 'geoffwoo' || normalizedHandle === 'geoffreywoo';
  const astraLearning = isGeoffrey && process.env.ASTRA_LEARNING_ROLLOUT?.trim().toLowerCase() !== 'off';
  if (rollout === 'all' || (rollout === 'geoffrey' && isGeoffrey)) {
    return {
      activeStack: PUBLISHING_V2_ASTRA_MODEL_STACK,
      learningStack: PUBLISHING_V2_ASTRA_MODEL_STACK,
      shadowStack: isGeoffrey ? PUBLISHING_V2_GPT_CONTROL_MODEL_STACK : PUBLISHING_V2_MODEL_STACK,
      reason: rollout === 'all' ? 'astra_general_release' : 'astra_geoffrey_pilot',
    };
  }
  if (normalizedHandle === 'geoffwoo' || normalizedHandle === 'geoffreywoo') {
    return {
      activeStack: PUBLISHING_V2_GPT_CONTROL_MODEL_STACK,
      learningStack: astraLearning ? PUBLISHING_V2_ASTRA_MODEL_STACK : PUBLISHING_V2_GPT_CONTROL_MODEL_STACK,
      shadowStack: PUBLISHING_V2_CONTROL_MODEL_STACK,
      reason: 'geoffrey_gpt_independent_native_variants_with_surgical_rescue',
    };
  }
  return {
    activeStack: PUBLISHING_V2_MODEL_STACK,
    learningStack: PUBLISHING_V2_MODEL_STACK,
    shadowStack: PUBLISHING_V2_CONTROL_MODEL_STACK,
    reason: 'default_gpt_primary',
  };
}

const TASK_MODEL_CHAINS: Record<AiTask, AiModelTarget[]> = {
  source_enrichment: [OAI_QUALITY, CLAUDE_QUALITY],
  idea_generation: [OAI_COPY, CLAUDE_QUALITY, OAI_QUALITY],
  idea_judgment: [OAI_QUALITY, CLAUDE_QUALITY],
  tweet_writing: [OAI_COPY, CLAUDE_QUALITY, OAI_QUALITY],
  copy_judgment: [OAI_QUALITY, CLAUDE_QUALITY],
  tweet_generation: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
  creative_variant: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
  bulk_judgment: [OAI_QUALITY, CLAUDE_QUALITY],
  final_judgment: [OAI_QUALITY, CLAUDE_QUALITY],
  reply_generation: [OAI_QUALITY, CLAUDE_QUALITY],
  reply_scoring: [OAI_QUALITY, CLAUDE_QUALITY],
  learning: [OAI_QUALITY, CLAUDE_QUALITY],
  classification: [OAI_QUALITY, CLAUDE_QUALITY],
  soul_generation: [OAI_QUALITY, CLAUDE_QUALITY],
  exceptional: [OAI_QUALITY, CLAUDE_QUALITY],
  default_quality: [OAI_QUALITY, CLAUDE_QUALITY],
};

const MODEL_STACK_TASK_OVERRIDES: Partial<Record<GenerationModelStackId, Partial<Record<AiTask, AiModelTarget[]>>>> = {
  [PUBLISHING_V2_MODEL_STACK]: {
    idea_generation: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    tweet_writing: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    idea_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    copy_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    tweet_generation: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    creative_variant: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    bulk_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    final_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    reply_generation: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    reply_scoring: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
  },
  [PUBLISHING_V2_GPT_CONTROL_MODEL_STACK]: {
    idea_generation: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    tweet_writing: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    idea_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    copy_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    tweet_generation: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    creative_variant: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    bulk_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    final_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    reply_generation: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    reply_scoring: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
  },
  [PUBLISHING_V2_CONTROL_MODEL_STACK]: {
    idea_generation: [OAI_COPY, CLAUDE_FABLE, OAI_QUALITY, CLAUDE_QUALITY],
    tweet_writing: [CLAUDE_FABLE, OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    idea_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    copy_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    tweet_generation: [CLAUDE_FABLE, OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    creative_variant: [CLAUDE_FABLE, OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    bulk_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    final_judgment: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    reply_generation: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
    reply_scoring: [OAI_COPY, OAI_QUALITY, CLAUDE_QUALITY],
  },
};

function getInputMessages({ prompt, messages }: Pick<GenerateTextOptions, 'prompt' | 'messages'>): AiMessage[] {
  if (messages && messages.length > 0) return messages;
  if (prompt && prompt.trim()) return [{ role: 'user', content: prompt }];
  throw new Error('AI generation requires either a prompt or chat messages.');
}

function extractOpenAiText(response: any): string {
  if (typeof response.output_text === 'string' && response.output_text.trim()) {
    return response.output_text.trim();
  }

  const output = Array.isArray(response.output) ? response.output : [];
  return output
    .flatMap((item: any) => Array.isArray(item.content) ? item.content : [])
    .filter((item: any) => item?.type === 'output_text' && typeof item.text === 'string')
    .map((item: any) => item.text)
    .join('')
    .trim();
}

function getOpenAiStopReason(response: any): string | null {
  if (response?.incomplete_details?.reason === 'max_output_tokens') return 'max_tokens';
  if (typeof response?.incomplete_details?.reason === 'string') return response.incomplete_details.reason;
  if (response?.status === 'completed') return 'end_turn';
  return typeof response?.status === 'string' ? response.status : null;
}

function normalizeOpenAiModelName(model: string): string {
  return model.trim().toLowerCase();
}

function getGpt5MinorVersion(model: string): number | null {
  const match = normalizeOpenAiModelName(model).match(/^gpt-5\.(\d+)/);
  return match ? Number(match[1]) : null;
}

function getOpenAiReasoningEnvKey(task: AiTask): string {
  return `OPENAI_REASONING_EFFORT_${task.toUpperCase()}`;
}

function readOpenAiReasoningEffort(value: string | undefined): OpenAiReasoningEffort | null {
  const effort = value?.trim().toLowerCase();
  if (!effort) return null;
  return OPENAI_REASONING_EFFORTS.has(effort as OpenAiReasoningEffort)
    ? effort as OpenAiReasoningEffort
    : null;
}

function getAllowedOpenAiReasoningEfforts(model: string): Set<OpenAiReasoningEffort> {
  const normalized = normalizeOpenAiModelName(model);
  const capabilities = OPENAI_GPT6_CAPABILITIES.get(normalized);
  if (capabilities) return new Set(capabilities.reasoningEfforts);
  if (/^gpt-5-pro(?:[.-]|$)/.test(normalized)) return new Set(['high']);
  if (/^o[1-9]/.test(normalized)) return new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
  if (!/^gpt-5(?:[.-]|$)/.test(normalized)) return new Set();

  const minor = getGpt5MinorVersion(normalized);
  const base = new Set<OpenAiReasoningEffort>(['minimal', 'low', 'medium', 'high']);
  if (minor !== null && minor >= 1) base.add('none');
  if (
    (minor !== null && minor >= 2)
    || /^gpt-5\.1-codex-max(?:[.-]|$)/.test(normalized)
  ) {
    base.add('xhigh');
  }
  return base;
}

function getDefaultOpenAiReasoningEffort(model: string): OpenAiReasoningEffort | null {
  const allowed = getAllowedOpenAiReasoningEfforts(model);
  if (allowed.has('none')) return 'none';
  return null;
}

function getConfiguredOpenAiReasoningEffort(options: GenerateTextOptions): OpenAiReasoningEffort | null {
  return options.openAiReasoningEffort
    || (options.task ? readOpenAiReasoningEffort(process.env[getOpenAiReasoningEnvKey(options.task)]) : null)
    || readOpenAiReasoningEffort(process.env.OPENAI_REASONING_EFFORT);
}

function getOpenAiReasoning(options: GenerateTextOptions, model: string): { effort: OpenAiReasoningEffort } | undefined {
  const allowed = getAllowedOpenAiReasoningEfforts(model);
  if (allowed.size === 0) return undefined;

  const configured = getConfiguredOpenAiReasoningEffort(options);
  if (OPENAI_GPT6_CAPABILITIES.has(normalizeOpenAiModelName(model))) {
    const tournamentEffort = usesTournamentRouting() && options.task
      ? model === OAI_LUNA.model && ASTRA_UTILITY_TASKS.has(options.task) ? 'none'
        : model === OAI_SOL.model && options.task === 'idea_judgment' ? 'low' : undefined
      : undefined;
    const effort = configured === 'minimal' || (configured === 'none' && !allowed.has('none'))
      ? 'low'
      : configured || tournamentEffort || (options.task && ASTRA_UTILITY_TASKS.has(options.task) ? 'low' : options.task && ASTRA_JUDGE_TASKS.has(options.task) ? 'medium' : 'high');
    return { effort };
  }
  const effort = configured || getDefaultOpenAiReasoningEffort(model);
  if (!effort || !allowed.has(effort)) return undefined;
  return { effort };
}

function getOpenAiOutputTokenLimit(options: GenerateTextOptions, model: string): number {
  const capabilities = OPENAI_GPT6_CAPABILITIES.get(normalizeOpenAiModelName(model));
  // Preserve the existing Astra allowance for reasoning-enabled candidates until
  // measured evaluations justify tighter limits. Luna without reasoning needs no floor.
  return capabilities && getOpenAiReasoning(options, model)?.effort !== 'none'
    ? Math.max(options.maxTokens, capabilities.minReasoningOutputTokens)
    : options.maxTokens;
}

function isProviderConfigured(provider: AiProvider): boolean {
  if (provider === 'openai') return Boolean(process.env.OPENAI_API_KEY);
  if (provider === 'google') return Boolean(getGeminiApiKey());
  return Boolean(process.env.ANTHROPIC_API_KEY || (IS_TEST_ENV && !usesTournamentRouting()));
}

function dedupeTargets(targets: AiModelTarget[]): AiModelTarget[] {
  const seen = new Set<string>();
  const unique: AiModelTarget[] = [];
  for (const target of targets) {
    const key = `${target.provider}:${target.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(target);
  }
  return unique;
}

export function getModelChainForTask(
  task: AiTask,
  modelStack: GenerationModelStackId = 'standard',
): AiModelTarget[] {
  if (usesAstraForAllTasks()) return [OAI_ASTRA];
  if (usesTournamentRouting() && TOURNAMENT_CHAINS[task]) {
    const chain = isProviderConfigured('google') && TOURNAMENT_CHAINS_WITH_GOOGLE[task]
      ? TOURNAMENT_CHAINS_WITH_GOOGLE[task]!
      : TOURNAMENT_CHAINS[task]!;
    return [...chain];
  }
  if (modelStack === PUBLISHING_V2_ASTRA_MODEL_STACK) {
    const utilityTask = task === 'classification' || task === 'source_enrichment' || task === 'default_quality';
    if (!utilityTask) {
      return dedupeTargets([OAI_ASTRA, ...(MODEL_STACK_TASK_OVERRIDES[PUBLISHING_V2_GPT_CONTROL_MODEL_STACK]?.[task] || TASK_MODEL_CHAINS[task])]);
    }
  }
  return dedupeTargets(MODEL_STACK_TASK_OVERRIDES[modelStack]?.[task] || TASK_MODEL_CHAINS[task]);
}

function resolveModelChain(options: GenerateTextOptions): AiModelTarget[] {
  // Preserve paid jobs' request identities. The live override applies to every new dispatch,
  // including explicit writer targets and fallbacks from an already-frozen tournament.
  if (process.env.AI_MODEL_POLICY === 'astra_all' || usesAstraForAllTasks()) return [OAI_ASTRA];
  const excluded = new Set(options.excludeProviders || []);
  const allow = (targets: AiModelTarget[]) => excluded.size > 0
    ? targets.filter(target => !excluded.has(target.provider))
    : targets;
  if (options.modelChain?.length) {
    const taskFallbacks = options.task
      ? getModelChainForTask(options.task, options.modelStack)
      : [];
    // An explicit primary must actually be attempted first. Task routing still
    // supplies the ordinary fallbacks, under the same deadline and quality gates.
    return allow(dedupeTargets([...options.modelChain, ...taskFallbacks]));
  }
  if (options.task) return allow(getModelChainForTask(options.task, options.modelStack));
  return allow(getModelChainForTask('default_quality'));
}

async function generateWithOpenAi(
  options: GenerateTextOptions,
  model: string,
  signal?: AbortSignal,
  progress?: GenerationResponseProgress,
  startedAt = Date.now(),
): Promise<GenerateTextResult> {
  const openai = process.env.OPENAI_API_KEY
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;
  if (!openai) throw new Error('OPENAI_API_KEY is not configured');
  const reasoning = getOpenAiReasoning(options, model);

  const request = {
    model,
    instructions: options.system,
    input: getInputMessages(options),
    // Reasoning consumes the output budget too. Short visible tweet budgets
    // must leave room for thinking, while request deadlines remain bounded.
    max_output_tokens: getOpenAiOutputTokenLimit(options, model),
    ...(options.jsonSchema ? {
      text: {
        format: {
          type: 'json_schema' as const,
          name: `${options.task || 'structured'}_response`,
          schema: options.jsonSchema,
          strict: true,
        },
      },
    } : {}),
    // The installed SDK predates Astra's documented `max` effort. This narrow
    // type bridge preserves the validated wire value; no unsupported value can
    // enter through getOpenAiReasoning's model capability table.
    ...(reasoning ? { reasoning: reasoning as OpenAI.Reasoning } : {}),
    // GPT-5 reasoning models reject temperature unless reasoning is off, so an
    // operator raising OPENAI_REASONING_EFFORT must not turn every copy call
    // into a 400. Dropping the sampling knob is the documented tradeoff.
    ...(typeof options.temperature === 'number' && (!reasoning || reasoning.effort === 'none')
      ? { temperature: options.temperature }
      : {}),
  };
  const streamRequest = OPENAI_GPT6_CAPABILITIES.has(normalizeOpenAiModelName(model)) ? { ...request, stream: true as const } : null;
  if (streamRequest && progress) {
    progress.requestBytes = Buffer.byteLength(JSON.stringify(streamRequest), 'utf8');
    progress.framingTokenAllowance = OPENAI_RESERVATION_FRAMING_TOKENS;
    progress.inputTokenUpperEstimate = progress.requestBytes + OPENAI_RESERVATION_FRAMING_TOKENS;
    progress.outputTokenLimit = streamRequest.max_output_tokens;
    progress.estimatedMaxCostUsd = estimateAiUsageCostUsd(model, progress.inputTokenUpperEstimate, progress.outputTokenLimit);
  }
  // The explicit model chain owns retries and provenance for every provider.
  const response = streamRequest
    ? await consumeOpenAiResponseStream(
        await openai.responses.create(streamRequest, { ...(signal ? { signal } : {}), maxRetries: 0 }),
        progress!, startedAt, signal, options.onResponseId,
      )
    : signal
      ? await openai.responses.create(request, { signal, maxRetries: 0 })
      : await openai.responses.create(request, { maxRetries: 0 });

  return {
    text: extractOpenAiText(response),
    stopReason: getOpenAiStopReason(response),
    provider: 'openai',
    model,
    providerModel: typeof response.model === 'string' ? response.model : null,
    ...(progress ? { responseProgress: { ...progress } } : {}),
    reasoningEffort: reasoning?.effort ?? null,
    cachedInputTokens: response.usage?.input_tokens_details?.cached_tokens ?? null,
    reasoningTokens: response.usage?.output_tokens_details?.reasoning_tokens ?? null,
    inputTokens: response.usage?.input_tokens ?? null,
    outputTokens: response.usage?.output_tokens ?? null,
  };
}

async function consumeOpenAiResponseStream(
  stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
  progress: GenerationResponseProgress,
  startedAt: number,
  signal?: AbortSignal,
  onResponseId?: (id: string) => Promise<void>,
): Promise<OpenAI.Responses.Response> {
  // Responses events are documented full-response snapshots at terminal states.
  // Deltas measure progress only: never assemble or return partial copy.
  for await (const event of stream) {
    const elapsed = Math.max(0, Date.now() - startedAt);
    progress.firstEventMs ??= elapsed;
    progress.lastEventMs = elapsed;
    progress.eventCount += 1;
    if (event.type === 'response.output_text.delta') progress.firstOutputMs ??= elapsed;
    if ('response' in event && event.response) {
      const firstResponse = !progress.responseId;
      progress.responseId = event.response.id || progress.responseId;
      if (firstResponse && progress.responseId && onResponseId) await onResponseId(progress.responseId);
      progress.providerModel = typeof event.response.model === 'string' ? event.response.model : progress.providerModel;
      progress.status = event.response.status || progress.status;
    }
    if (event.type === 'error') {
      throw Object.assign(new Error('OpenAI response stream returned an error.'), { code: event.code || 'OPENAI_STREAM_ERROR' });
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      const expectedStatus = event.type.slice('response.'.length);
      if (event.response.status !== expectedStatus) {
        throw Object.assign(new Error('OpenAI terminal response status mismatch.'), { code: 'OPENAI_STREAM_STATUS_MISMATCH' });
      }
      return event.response;
    }
  }
  throw Object.assign(new Error(signal?.aborted ? 'OpenAI response stream aborted.' : 'OpenAI response stream ended without a terminal response.'), {
    code: signal?.aborted ? 'OPENAI_STREAM_ABORTED' : 'OPENAI_STREAM_INCOMPLETE',
  });
}

async function generateWithAnthropic(
  options: GenerateTextOptions,
  model: string,
  signal?: AbortSignal,
): Promise<GenerateTextResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY || (IS_TEST_ENV ? 'test-key' : null);
  const anthropic = apiKey ? new Anthropic({ apiKey }) : null;
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY is not configured');

  const useFableEffort = model === ANTHROPIC_FABLE_MODEL && (
    options.task === 'tweet_generation'
    || options.task === 'creative_variant'
    || options.task === 'idea_generation'
    || options.task === 'idea_judgment'
    || options.task === 'tweet_writing'
    || options.task === 'copy_judgment'
  );
  const fableEffort = options.task === 'idea_generation' || options.task === 'idea_judgment'
    ? 'low' as const
    : 'medium' as const;
  // The SDK helper deep-clones the schema and rewrites keywords the Anthropic
  // structured-output grammar does not accept (maxLength and friends become
  // description hints), so the same schemas that work on OpenAI do not 400 here.
  const anthropicFormat = options.jsonSchema
    ? jsonSchemaOutputFormat(options.jsonSchema as Parameters<typeof jsonSchemaOutputFormat>[0])
    : null;
  const outputConfig = {
    ...(useFableEffort ? { effort: fableEffort } : {}),
    ...(anthropicFormat ? {
      format: {
        type: 'json_schema' as const,
        schema: anthropicFormat.schema,
      },
    } : {}),
  };

  const request = {
    model,
    max_tokens: model === ANTHROPIC_FABLE_MODEL
      ? Math.max(options.maxTokens, ANTHROPIC_FABLE_MIN_MAX_TOKENS)
      : options.maxTokens,
    system: options.system,
    messages: getInputMessages(options).map((message) => ({
      role: message.role,
      content: message.content,
    })),
    ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
    // Fable uses output_config effort and rejects the deprecated temperature field.
    ...(typeof options.temperature === 'number' && model !== ANTHROPIC_FABLE_MODEL
      ? { temperature: options.temperature }
      : {}),
  };
  const response = signal
    ? await anthropic.messages.create(request, { signal, maxRetries: 0 })
    : await anthropic.messages.create(request, { maxRetries: 0 });

  return {
    text: response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim(),
    stopReason: response.stop_reason || null,
    provider: 'anthropic',
    model,
    providerModel: typeof response.model === 'string' ? response.model : null,
    inputTokens: response.usage?.input_tokens ?? null,
    outputTokens: response.usage?.output_tokens ?? null,
  };
}

type GeminiThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH';
const GOOGLE_LOW_THINKING_TASKS = new Set<AiTask>([
  'idea_generation', 'idea_judgment', 'classification', 'source_enrichment', 'default_quality',
]);

function getGeminiThinkingLevel(options: GenerateTextOptions): GeminiThinkingLevel {
  const configured = process.env.GEMINI_THINKING_LEVEL?.trim().toUpperCase();
  if (configured === 'LOW' || configured === 'MEDIUM' || configured === 'HIGH') return configured;
  return options.task && GOOGLE_LOW_THINKING_TASKS.has(options.task) ? 'LOW' : 'MEDIUM';
}

// Only adapt the original copy critic. Other tasks and evaluation schemas
// retain their usual provider contracts. The durable key binds the full schema.
function googleCopyContract(options: GenerateTextOptions) {
  if (options.task !== 'copy_judgment' || !Array.isArray(options.jsonSchema?.required)
    || !options.jsonSchema.required.includes('assessments')) return null;
  const list = (options.jsonSchema.properties as { assessments?: {
    minItems?: number; maxItems?: number; items?: { properties?: {
      id?: { enum?: string[] }; assessment?: unknown;
      repetition?: { properties?: { matchedTweetIds?: { items?: { enum?: string[] } } } };
    } };
  } } | undefined)?.assessments;
  const fields = list?.items?.properties;
  const ids = fields?.id?.enum;
  if (!Array.isArray(ids) || !ids.length || list.minItems !== ids.length || list.maxItems !== ids.length || !fields.assessment) return null;
  return { ids, matches: fields.repetition ? fields.repetition.properties?.matchedTweetIds?.items?.enum ?? [] : null };
}

// Check both compact and JSON-mode results against the original server contract.
// The later semantic checks still decide evidence, repetition and publication.
function validGoogleCopyAssessment(text: string, contract: NonNullable<ReturnType<typeof googleCopyContract>>) {
  let data;
  try { data = JSON.parse(text); } catch { return false; }
  const rows = data?.assessments;
  if (!Array.isArray(rows) || Object.keys(data).length !== 1 || rows.length !== contract.ids.length) return false;
  const ids = new Set(contract.ids);
  return rows.every(row => {
    if (!ids.delete(row?.id) || Object.keys(row).length !== (contract.matches ? 3 : 2)) return false;
    const assessment = parseEditorialAssessment(row.assessment);
    if (!assessment || Object.keys(assessment).length !== EDITORIAL_ASSESSMENT_SCHEMA.required.length
      || Object.keys(assessment.dimensions).length !== EDITORIAL_DIMENSIONS.length
      || !EDITORIAL_DIMENSIONS.every(key => Object.keys(assessment.dimensions[key]).length === 2)) return false;
    if (!contract.matches) return true;
    const repeated = parseOriginalRepetitionAssessment(row.repetition);
    return !!repeated && repeated.matchedTweetIds.every(id => contract.matches!.includes(id));
  });
}

// Reduce the size of Google's constrained decoding grammar without changing
// the canonical request, preserving every candidate, blocker and verdict enum.
function googleAssessmentOptions(options: GenerateTextOptions, jsonOnly: boolean): GenerateTextOptions {
  if (jsonOnly) {
    return {
      ...options,
      system: `${options.system}\nReturn one JSON object matching this schema exactly: ${JSON.stringify(options.jsonSchema)}`,
      jsonSchema: undefined,
    };
  }
  const schema = JSON.parse(JSON.stringify(options.jsonSchema, (key, value) => {
    if (['minItems', 'maxItems', 'minimum', 'maximum'].includes(key)) return undefined;
    if (key === 'matchedTweetIds') return { type: 'array', items: { type: 'string' } };
    return value;
  }));
  return {
    ...options,
    system: `${options.system}\nReturn each candidate ID exactly once. All scores must be between 0 and 1. Use only supplied comparator IDs for matches.`,
    jsonSchema: schema,
  };
}

async function generateWithGoogle(
  options: GenerateTextOptions,
  model: string,
  signal?: AbortSignal,
  jsonOnly = false,
): Promise<GenerateTextResult> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');

  const thinkingLevel = getGeminiThinkingLevel(options);
  const maxOutputTokens = model === GEMINI_CARBON_MODEL
    ? Math.max(options.maxTokens, GEMINI_CARBON_MIN_OUTPUT_TOKENS)
    : options.maxTokens;
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens,
    thinkingConfig: { thinkingLevel },
  };
  if (jsonOnly || options.jsonSchema) generationConfig.responseMimeType = 'application/json';
  if (options.jsonSchema) generationConfig.responseJsonSchema = options.jsonSchema;

  const request = {
    ...(options.system?.trim() ? { systemInstruction: { parts: [{ text: options.system }] } } : {}),
    contents: getInputMessages(options).map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    })),
    generationConfig,
  };

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(request),
      ...(signal ? { signal } : {}),
    },
  );
  const rawBody = await response.text();
  let data: any = null;
  try {
    data = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = typeof data?.error?.message === 'string' && data.error.message.trim()
      ? data.error.message
      : `Google Gemini API request failed with status ${response.status}`;
    throw Object.assign(new Error(message), {
      status: response.status,
      error: { type: typeof data?.error?.status === 'string' ? data.error.status : `http_${response.status}` },
    });
  }

  const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter((part) => typeof part?.text === 'string' && !part.thought)
    .map((part) => part.text)
    .join('')
    .trim();
  const rawFinish = typeof candidate?.finishReason === 'string' ? candidate.finishReason.toUpperCase() : null;
  const stopReason = rawFinish === 'STOP'
    ? 'stop'
    : rawFinish === 'MAX_TOKENS'
      ? 'max_tokens'
      : rawFinish && ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(rawFinish)
        ? 'content_filter'
        : rawFinish
          ? rawFinish.toLowerCase()
          : 'incomplete';
  const usage = data?.usageMetadata;
  const inputTokens = typeof usage?.promptTokenCount === 'number' ? usage.promptTokenCount : null;
  const candidatesTokens = typeof usage?.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : null;
  const thoughtsTokens = typeof usage?.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : null;
  const cachedInputTokens = typeof usage?.cachedContentTokenCount === 'number' ? usage.cachedContentTokenCount : null;
  // Verified live: Gemini usageMetadata.candidatesTokenCount excludes thoughtsTokenCount,
  // while both candidate and thinking tokens are billed at the output rate.
  const outputTokens = candidatesTokens !== null
    ? candidatesTokens + (thoughtsTokens ?? 0)
    : null;

  return {
    text,
    stopReason,
    provider: 'google',
    model,
    providerModel: typeof data?.modelVersion === 'string' ? data.modelVersion : null,
    reasoningEffort: thinkingLevel.toLowerCase() as OpenAiReasoningEffort,
    cachedInputTokens,
    reasoningTokens: thoughtsTokens,
    inputTokens,
    outputTokens,
  };
}

export function hasTextGenerationProvider(): boolean {
  return Boolean(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || getGeminiApiKey() || IS_TEST_ENV);
}

export function getPrimaryAiProvider(): AiProvider | null {
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.ANTHROPIC_API_KEY || IS_TEST_ENV) return 'anthropic';
  if (getGeminiApiKey()) return 'google';
  return null;
}

function readProviderError(error: unknown): Pick<AiFallbackAttempt, 'statusCode' | 'errorType'> {
  if (!error || typeof error !== 'object') return { statusCode: null, errorType: null };
  const value = error as {
    status?: unknown;
    code?: unknown;
    error?: { type?: unknown; error?: { type?: unknown } };
    cause?: { code?: unknown; constructor?: { name?: unknown } };
    constructor?: { name?: unknown };
  };
  // Connection/SDK errors often have neither an HTTP status nor a provider
  // body. Record class/cause codes without logging error messages or inputs.
  const safeCode = (code: unknown): string | null => typeof code === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(code) ? code : null;
  const causeCodes: string[] = [];
  const seen = new Set<object>();
  let cause: any = value;
  while (cause && typeof cause === 'object' && !seen.has(cause) && seen.size < 4) {
    seen.add(cause);
    const code = safeCode(cause.code) || safeCode(cause.constructor?.name);
    if (code) causeCodes.push(code);
    cause = cause.cause;
  }
  const localError = causeCodes.join(':') || null;
  return {
    statusCode: typeof value.status === 'number' ? value.status : null,
    errorType: typeof value.error?.error?.type === 'string'
      ? value.error.error.type
      : typeof value.error?.type === 'string'
        ? value.error.type
        : typeof value.code === 'string'
          ? value.code
          : localError,
  };
}

function annotateGenerationFailure(
  failure: Error,
  options: GenerateTextOptions,
  requestedChain: AiModelTarget[],
  fallbackAttempts: AiFallbackAttempt[],
): Error {
  const attempted = [...fallbackAttempts].reverse().find((attempt) => !['provider_unconfigured', 'budget_exhausted'].includes(attempt.reason));
  return Object.assign(failure, {
    requestedProvider: requestedChain[0]?.provider,
    requestedModel: requestedChain[0]?.model,
    reasoningEffort: attempted?.provider === 'openai'
      ? getOpenAiReasoning(options, attempted.model)?.effort ?? null : null,
    ...(attempted?.responseProgress ? { responseProgress: { ...attempted.responseProgress } } : {}),
    fallbackAttempts,
  });
}

export async function generateText(options: GenerateTextOptions): Promise<GenerateTextResult> {
  if ((!options.spendContext?.agentId || !options.spendContext?.runId || !options.spendContext?.operation) && (!IS_TEST_ENV || process.env.AI_BUDGET_TEST_ENFORCE === 'true')) throw new AiBudgetError('attribution_missing');
  let priorTriedModels = new Set<string>();
  let priorPaidCount = 0;
  const copyContract = googleCopyContract(options);
  const retryJson = new Set<string>();
  const exhausted = new Set<string>();
  if (options.spendContext?.requestKey) {
    const ledger = await getAiOperationalState<AiSpendLedger>(options.spendContext.agentId,'spend');
    const attempts = Object.values(ledger?.attempts || {}).filter(a=>a.runId===options.spendContext!.runId && a.requestKey===options.spendContext!.requestKey);
    const recovered = attempts.find(a=>a.recoveredResult);
    const invalidRecovery = recovered?.reason === 'copy_judgment_invalid_assessment'
      || (copyContract && recovered?.provider === 'google' && !validGoogleCopyAssessment(recovered.recoveredResult!.text, copyContract));
    if (recovered?.recoveredResult && !invalidRecovery) return recovered.recoveredResult;
    if (attempts.some(a => a.state === 'reserved'
      || (a.state === 'dispatched' && (a.reconciliationState !== 'unavailable' || !a.reconciliationReason)))) {
      throw new Error('provider_pending');
    }
    const committedPrior = attempts.filter(a => a.state !== 'released');
    const invalid = invalidRecovery ? recovered : copyContract && committedPrior.find(a =>
      a.provider === 'google' && a.reason === 'copy_judgment_invalid_assessment');
    if (invalid) {
      if (invalid.state === 'settled' && Number.isFinite(invalid.observedUsd) && committedPrior.length === 1 && invalid.provider === 'google') {
        throw new SettledInvalidCopyAssessmentError(invalid.provider, { model:invalid.model, estimatedCostUsd:invalid.observedUsd,
          inputTokens:invalid.inputTokens ?? null, outputTokens:invalid.outputTokens ?? null, durationMs:invalid.latencyMs ?? 0 });
      }
      throw new Error('copy_judgment_invalid_assessment');
    }
    if (copyContract) {
      for (const attempt of attempts) {
        if (attempt.provider !== 'google') continue;
        if (attempt.state !== 'released') continue;
        if (attempt.reason === 'google_copy_schema_complexity') retryJson.add(attempt.model);
        if (attempt.reason === 'copy_judgment_schema_rejected') exhausted.add(attempt.model);
      }
    }
    priorTriedModels = new Set(committedPrior.map(a => `${a.provider}:${a.model}`));
    priorPaidCount = committedPrior.length;
  }
  const callStartedAt = Date.now();
  const requestedChain = resolveModelChain(options);
  const modelChain = requestedChain
    .filter(target => target.provider !== 'google' || !exhausted.has(target.model))
    .map(target => ({ target, googleJsonOnly: target.provider === 'google' && retryJson.has(target.model) }));

  if (!requestedChain.some((target) => isProviderConfigured(target.provider))) {
    recordAiCallAudit(options, null, requestedChain, [], callStartedAt);
    throw annotateGenerationFailure(new Error('No AI provider is configured. Set OPENAI_API_KEY or ANTHROPIC_API_KEY.'), options, requestedChain, []);
  }

  let lastError: unknown = exhausted.size ? new Error('copy_judgment_schema_rejected') : null;
  const fallbackAttempts: AiFallbackAttempt[] = [];
  const timeoutMs = typeof options.timeoutMs === 'number'
    ? options.timeoutMs
    : DEFAULT_TASK_TIMEOUT_MS[options.task || 'default_quality'];
  const deadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : null;
  let paidAttempts = priorPaidCount;
  const configuredTargets = requestedChain.filter(target => isProviderConfigured(target.provider)).length;
  const maxPaidAttempts = usesTournamentRouting() ? Math.max(2, Math.min(3, configuredTargets)) : 2;
  let boundedAccount = false;
  for (let index = 0; index < modelChain.length; index++) {
    const { target, googleJsonOnly } = modelChain[index];
    if (priorTriedModels.has(`${target.provider}:${target.model}`)) continue;
    if ((boundedAccount || priorPaidCount > 0) && paidAttempts >= maxPaidAttempts) break;
    if (!isProviderConfigured(target.provider)) {
      fallbackAttempts.push({ provider: target.provider, model: target.model, reason: 'provider_unconfigured',
        stopReason: null, statusCode: null, errorType: null, inputTokens: null, outputTokens: null,
        estimatedCostUsd: 0, durationMs: 0 });
      continue;
    }
    const googleAssessment = target.provider === 'google' ? copyContract : null;
    const attemptOptions = googleAssessment ? googleAssessmentOptions(options, googleJsonOnly) : options;
    const attemptStartedAt = Date.now();
    const remainingMs = deadlineAt === null ? null : deadlineAt - Date.now();
    if (remainingMs !== null && remainingMs <= 0) break;
    const abortController = deadlineAt === null ? null : new AbortController();
    const responseProgress: GenerationResponseProgress | undefined = target.provider === 'openai' && OPENAI_GPT6_CAPABILITIES.has(normalizeOpenAiModelName(target.model))
      ? { responseId: null, providerModel: null, status: null, firstEventMs: null, firstOutputMs: null, lastEventMs: null, eventCount: 0 }
      : undefined;
    let reservation: Awaited<ReturnType<typeof reserveAiAttempt>> = null;
    if (options.spendContext && (!IS_TEST_ENV || process.env.AI_BUDGET_TEST_ENFORCE === 'true')) {
      try {
        reservation = await reserveAiAttempt({ ...options.spendContext, task: options.task }, target,
          Buffer.byteLength(JSON.stringify({ system: attemptOptions.system, messages: getInputMessages(attemptOptions), schema: attemptOptions.jsonSchema }), 'utf8'),
          target.provider === 'openai' ? getOpenAiOutputTokenLimit(options, target.model)
            : target.provider === 'google'
              ? (target.model === GEMINI_CARBON_MODEL ? Math.max(options.maxTokens, GEMINI_CARBON_MIN_OUTPUT_TOKENS) : options.maxTokens)
              : target.model === ANTHROPIC_FABLE_MODEL ? Math.max(options.maxTokens, ANTHROPIC_FABLE_MIN_MAX_TOKENS) : options.maxTokens);
      } catch (error) {
        // Admission failed before dispatch. A cheaper configured fallback may still fit.
        if (!usesTournamentRouting() || !(error instanceof AiBudgetError) || error.code !== 'budget_exhausted'
          || !modelChain.slice(index + 1).some(next => isProviderConfigured(next.target.provider))) throw error;
        fallbackAttempts.push({ provider: target.provider, model: target.model, reason: 'budget_exhausted',
          stopReason: null, statusCode: null, errorType: error.scope ?? null, inputTokens: null, outputTokens: null,
          estimatedCostUsd: 0, durationMs: Date.now() - attemptStartedAt });
        lastError = error;
        continue;
      }
    }
    boundedAccount ||= reservation !== null;
    await updateAiAttempt(reservation, { state: 'dispatched' });
    // No SDK call has been made yet. Storage latency consumes the same deadline.
    const attemptTimeoutMs = deadlineAt === null ? null : deadlineAt - Date.now();
    if (attemptTimeoutMs !== null && attemptTimeoutMs <= 0) {
      await updateAiAttempt(reservation, { state: 'released', reason: 'not_dispatched_deadline' });
      break;
    }
    paidAttempts++;
    try {
      const generation = target.provider === 'openai'
        ? generateWithOpenAi({...options,onResponseId: async id=>{ await updateAiAttempt(reservation,{responseId:id}); await options.onResponseId?.(id); }}, target.model, abortController?.signal, responseProgress, attemptStartedAt)
        : target.provider === 'google'
          ? generateWithGoogle(attemptOptions, target.model, abortController?.signal, googleJsonOnly)
          : generateWithAnthropic(options, target.model, abortController?.signal);
      const result = attemptTimeoutMs === null
        ? await generation
        : await withTimeout(
            generation,
            attemptTimeoutMs,
            new AiGenerationTimeoutError(target.provider, target.model, attemptTimeoutMs),
            () => abortController?.abort(),
          );
      const incomplete = ['max_tokens', 'content_filter', 'failed', 'incomplete', 'cancelled', 'queued', 'in_progress', 'pause_turn', 'tool_use', 'refusal'].includes(result.stopReason || '')
        || (target.provider === 'google' && result.stopReason !== 'stop');
      const invalidAssessment = googleAssessment && (incomplete || !validGoogleCopyAssessment(result.text, googleAssessment));
      const observedUsd = estimateAiUsageCostUsd(target.model, result.inputTokens, result.outputTokens);
      await updateAiAttempt(reservation, { state: observedUsd === null ? 'dispatched' : 'settled', observedUsd,
        inputTokens: result.inputTokens, outputTokens: result.outputTokens, reasoningEffort: result.reasoningEffort, cachedInputTokens: result.cachedInputTokens, reasoningTokens: result.reasoningTokens, actualModel: result.providerModel || result.model,
        latencyMs: Date.now() - attemptStartedAt, reason: invalidAssessment ? 'copy_judgment_invalid_assessment'
          : incomplete ? 'incomplete' : index || googleJsonOnly ? 'fallback' : null,
        ...(options.spendContext?.requestKey && !incomplete && result.text.trim() ? {recoveredResult:{...result,spendAttemptId:reservation?.id, requestedProvider: requestedChain[0]?.provider, requestedModel: requestedChain[0]?.model, fallbackAttempts}} : {}) });
      if (invalidAssessment) {
        // This was a paid response. Preserve its raw receipt, never re-buy it or
        // turn malformed output into a negative editorial signal.
        const usage = { model: target.model, inputTokens: result.inputTokens ?? null, outputTokens: result.outputTokens ?? null,
          estimatedCostUsd: observedUsd, durationMs: Date.now() - attemptStartedAt };
        lastError = observedUsd === null ? new Error('provider_pending')
          : reservation && paidAttempts === 1 ? new SettledInvalidCopyAssessmentError(target.provider, usage)
          : new Error('copy_judgment_invalid_assessment');
        fallbackAttempts.push({ ...usage, provider: target.provider, reason: 'incomplete',
          stopReason: result.stopReason, statusCode: null, errorType: 'invalid_assessment' });
        break;
      }
      if (!result.text.trim() || incomplete) {
        lastError = new Error(`${target.provider}:${target.model} returned ${incomplete ? 'incomplete' : 'empty'} text`);
        fallbackAttempts.push({
          provider: target.provider,
          model: target.model,
          reason: result.text.trim() && incomplete ? 'incomplete' : 'empty_text',
          stopReason: result.stopReason,
          statusCode: null,
          errorType: null,
          inputTokens: result.inputTokens ?? null,
          outputTokens: result.outputTokens ?? null,
          estimatedCostUsd: estimateAiUsageCostUsd(target.model, result.inputTokens, result.outputTokens),
          durationMs: Date.now() - attemptStartedAt,
          ...(responseProgress ? { responseProgress: { ...responseProgress } } : {}),
        });
        continue;
      }
      const completed = { ...result, spendAttemptId: reservation?.id, requestedProvider: requestedChain[0]?.provider, requestedModel: requestedChain[0]?.model, fallbackAttempts };
      recordAiCallAudit(options, completed, requestedChain, fallbackAttempts, callStartedAt);
      return completed;
    } catch (error) {
      if (error instanceof AiBudgetError) throw error;
      const providerError = readProviderError(error);
      const definiteUnbilledRejection = providerError.statusCode !== null && [400, 401, 402, 403].includes(providerError.statusCode);
      const grammarRejected = googleAssessment && !googleJsonOnly && providerError.statusCode === 400
        && providerError.errorType === 'INVALID_ARGUMENT' && error instanceof Error
        && /schema produces a constraint that has too many states/i.test(error.message);
      const recoveryRejected = googleJsonOnly && definiteUnbilledRejection;
      await updateAiAttempt(reservation, {
        ...(definiteUnbilledRejection ? { state: 'released', observedUsd: 0 } : {}),
        reason: grammarRejected ? 'google_copy_schema_complexity' : recoveryRejected ? 'copy_judgment_schema_rejected'
          : error instanceof AiGenerationTimeoutError ? 'timeout' : 'provider_error',
        latencyMs: Date.now() - attemptStartedAt,
      });
      if (definiteUnbilledRejection) paidAttempts = Math.max(0, paidAttempts - 1);
      lastError = recoveryRejected && options.spendContext?.requestKey ? new Error('copy_judgment_schema_rejected') : error;
      fallbackAttempts.push({
        provider: target.provider,
        model: target.model,
        reason: error instanceof AiGenerationTimeoutError ? 'timeout' : 'provider_error',
        stopReason: null,
        ...providerError,
        inputTokens: null,
        outputTokens: null,
        estimatedCostUsd: definiteUnbilledRejection ? 0 : null,
        durationMs: Date.now() - attemptStartedAt,
        ...(responseProgress ? { responseProgress: { ...responseProgress } } : {}),
      });
      // A durable request must reconcile an unknown dispatched attempt before
      // purchasing replacement output, unless the provider explicitly rejected
      // the request unbilled (400-403).
      if (reservation && options.spendContext?.requestKey && !definiteUnbilledRejection) break;
      // With two writers there may be only one independent judge. An explicit
      // unbilled grammar rejection permits one JSON-mode attempt on that judge,
      // under the same request key, deadline, spend ledger and exclusions.
      if (grammarRejected) {
        modelChain.splice(index + 1, 0, { target, googleJsonOnly: true });
      }
      if (!IS_TEST_ENV) {
        const detail = providerError.statusCode || providerError.errorType
          ? ` (${[providerError.statusCode, providerError.errorType].filter(Boolean).join('/')})`
          : '';
        console.warn(`[ai] ${target.provider}:${target.model} failed${detail}; trying the next configured model.`);
      }
    }
  }

  if (deadlineAt !== null && Date.now() >= deadlineAt && !(lastError instanceof AiGenerationTimeoutError)) {
    lastError = new Error(`AI generation exceeded the ${timeoutMs}ms stage deadline`);
  }

  // Only a replay blocked by prior commitments is terminal. A fresh failure,
  // budget refusal, pending receipt or copy-schema error keeps its own outcome.
  if (lastError === null && priorPaidCount > 0 && (priorPaidCount >= maxPaidAttempts
    || modelChain.every(({ target }) => priorTriedModels.has(`${target.provider}:${target.model}`) || !isProviderConfigured(target.provider)))) {
    lastError = new ProviderAttemptsExhaustedError();
  }

  const failure = lastError instanceof Error ? lastError : new Error('AI generation failed');
  recordAiCallAudit(options, null, requestedChain, fallbackAttempts, callStartedAt);
  throw annotateGenerationFailure(failure, options, requestedChain, fallbackAttempts);
}

/** Operational metadata only: never log prompts, source text, generated copy or credentials. */
function recordAiCallAudit(options: GenerateTextOptions, result: GenerateTextResult | null,
  requested: AiModelTarget[], attempts: AiFallbackAttempt[], startedAt: number): void {
  const costs = [...attempts.map(attempt => attempt.estimatedCostUsd),
    ...(result ? [estimateAiUsageCostUsd(result.model, result.inputTokens, result.outputTokens)] : [])];
  console.info('[ai:call]', JSON.stringify({
    agentId: options.spendContext?.agentId, operation: options.spendContext?.operation, runId: options.spendContext?.runId,
    spendAttemptId: result?.spendAttemptId, task: options.task || 'default_quality', modelStack: options.modelStack || 'standard',
    succeeded: result !== null, requestedProvider: requested[0]?.provider, requestedModel: requested[0]?.model,
    provider: result?.provider ?? null, model: result?.model ?? null, providerModel: result?.providerModel ?? null,
    reasoningEffort: result?.reasoningEffort ?? null, inputTokens: result?.inputTokens ?? null,
    outputTokens: result?.outputTokens ?? null, cachedInputTokens: result?.cachedInputTokens ?? null,
    reasoningTokens: result?.reasoningTokens ?? null, durationMs: Math.max(0, Date.now() - startedAt),
    knownEstimatedCostUsd: costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0),
    unknownCostAttempts: costs.filter(cost => cost === null).length,
    attempts: attempts.map(({provider, model, reason, statusCode, errorType, durationMs}) => ({provider, model, reason, statusCode, errorType, durationMs})),
  }));
}

/** Read-only provider recovery plus atomic receipt settlement; unknown charges stay committed. */
export async function reconcileAiProviderAttempts(agentId: string): Promise<{settled:number;unavailable:number}> {
  const ledger = await getAiOperationalState<AiSpendLedger>(agentId,'spend');
  for (const a of Object.values(ledger?.attempts || {}).filter(a=>a.state==='reserved' && Date.now()-Date.parse(a.createdAt)>600_000)) {
    await updateAiAttempt({context:{agentId,operation:a.operation,runId:a.runId},id:a.id,day:a.day},{state:'released',reason:'expired_undispatched',observedUsd:0});
  }
  const client = process.env.OPENAI_API_KEY ? new OpenAI({apiKey:process.env.OPENAI_API_KEY,maxRetries:0,timeout:15_000}) : null;
  let settled=0,unavailable=0;
  // Leave the generation worker its complete 240-second window. Pending
  // recoveries are revisited by later ticks without buying replacement work.
  const deadline = Date.now() + 30_000;
  let providerReads = 0;
  for (const a of Object.values(ledger?.attempts || {}).filter(a=>a.state==='dispatched' && Date.now()-Date.parse(a.createdAt)>300_000 && (a.reconciliationState!=='unavailable' || !a.reconciliationReason)).slice(-8)) {
    if (Date.now() >= deadline || providerReads >= 2) break;
    const reservation={context:{agentId,operation:a.operation,runId:a.runId},id:a.id,day:a.day};
    // Local configuration says nothing about whether the provider can recover
    // this response. Keep it pending (and committed) until a configured worker retries.
    if (a.provider==='openai' && !client) continue;
    // Only this attempt's durable response ID establishes ownership. A matching
    // stage/model in a run trace may belong to a later, separately billed call.
    if (a.provider!=='openai' || !a.responseId) {
      await updateAiAttempt(reservation,{reconciliationState:'unavailable',reconciliationReason:a.provider!=='openai' ? 'provider_unsupported' : 'response_id_missing'}); unavailable++; continue;
    }
    // Older unavailable receipts do not distinguish absent local credentials
    // from a provider 404. Probe the saved response ID once; a transient error
    // must leave it pending so it cannot authorize replacement generation.
    if (a.reconciliationState==='unavailable' && !a.reconciliationReason) {
      await updateAiAttempt(reservation,{reconciliationState:'pending'});
    }
    try {
      providerReads++;
      const response=await client.responses.retrieve(a.responseId);
      if (['queued','in_progress'].includes(response.status || '')) continue;
      const observedUsd=estimateAiUsageCostUsd(a.model,response.usage?.input_tokens,response.usage?.output_tokens);
      if (observedUsd===null) { await updateAiAttempt(reservation,{reconciliationState:'unavailable',reconciliationReason:'usage_unavailable'}); unavailable++; continue; }
      const result:GenerateTextResult={text:extractOpenAiText(response),stopReason:getOpenAiStopReason(response),provider:'openai',model:a.model,providerModel:response.model,
        inputTokens:response.usage?.input_tokens,outputTokens:response.usage?.output_tokens,spendAttemptId:a.id};
      await updateAiAttempt(reservation,{state:'settled',observedUsd,inputTokens:result.inputTokens,outputTokens:result.outputTokens,reconciliationState:'settled',
        ...(response.status==='completed' && result.text.trim() ? {recoveredResult:result}:{})}); settled++;
    } catch(error) {
      if ((error as {status?:number}).status===404) { await updateAiAttempt(reservation,{reconciliationState:'unavailable',reconciliationReason:'response_not_found'}); unavailable++; }
    }
  }
  return {settled,unavailable};
}
