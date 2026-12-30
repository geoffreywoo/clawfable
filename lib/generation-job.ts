import { createHash, randomUUID } from 'node:crypto';
import { getAiOperationalState, mutateAiOperationalState } from './kv-storage';
import { lastReturnLanePauseAt, nextBriefFailures } from './original-subject-rotation';
import { EFFICIENT_GENERATION_POLICY } from './generation-efficiency';
import { EXPIRED_ORIGINAL_RECEIPT_MESSAGE } from './source-validity';
import { captureOriginalPaidRecovery, ORIGINAL_PAID_RECOVERY_KEY } from './original-paid-recovery';
import { committedAiSpend, nextAiBudgetDayAt, type AiBudgetExhaustionScope, type AiSpendAttempt, type AiSpendLedger } from './ai-budget';
import { isPrimaryAgentId } from './primary-account';
import type { IdeaCandidate } from './types';

export const GENERATION_JOB_VERSION = 'durable-original-2';
export const GENERATION_JOB_NAMESPACE = 'generation-job';
// A deterministic rejection after the bounded recovery, or paid invalid
// assessment, cannot improve on replay. Preserve it in the job archive.
const terminalCopyErrors = new Set(['copy_judgment_schema_rejected', 'copy_judgment_invalid_assessment']);
const MALFORMED_COOLDOWN_MS = 10 * 60_000;
const QUALITY_COOLDOWN_MS = 30 * 60_000;
const EMPTY_RETRY_DELAY_MS = 5 * 60_000;
const EMPTY_RETRY_INTERVAL_MS = 60 * 60_000;
const PROVIDER_ATTEMPTS_EXHAUSTED = 'provider_attempts_exhausted';
export function isTerminalOriginalRequest(reason: string) {
  return reason === PROVIDER_ATTEMPTS_EXHAUSTED || reason === 'malformed_output' || terminalCopyErrors.has(reason);
}
export interface GenerationJob {
  experimentHoldout?: boolean;
  version: string;
  id: string;
  policy: string;
  input: unknown;
  createdAt: number;
  expiresAt: number;
  owner: string | null;
  leaseUntil: number;
  stage: string;
  status: 'running' | 'deferred' | 'assessed' | 'queued' | 'failed';
  blocker: string | null;
  nextAttemptAt: number;
  failures: number;
  checkpoints: Record<string, unknown>;
  revision?: number;
  result?: unknown[];
}
export function durableGenerationEnabled(agentId: string, settings: { durableGenerationEnabled?: boolean }): boolean {
  return isPrimaryAgentId(agentId) && settings.durableGenerationEnabled === true;
}
export const getGenerationJob = (agentId: string) => getAiOperationalState<GenerationJob>(agentId, GENERATION_JOB_NAMESPACE);
export const getGenerationJobRecord = (agentId:string, id:string) => getAiOperationalState<GenerationJob>(agentId, `generation-job:${id}`);
async function archiveGenerationJob(agentId:string, job:GenerationJob):Promise<void> {
  await mutateAiOperationalState<GenerationJob,void>(agentId,`generation-job:${job.id}`,stored=>
    stored && (stored.revision || 0) > (job.revision || 0)
      ? {value:stored,result:undefined,skip:true}
      : {value:job,result:undefined});
}
export function jobFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Older workers gave a spent review the same long backoff as an outage.
// Allow one scheduled recheck of an unambiguous frozen request. The normal
// model stage still resolves the exact request key, reconciliation and budget.
async function needsLegacyReviewRecheck(agentId: string, job: GenerationJob | null, policy: string, now: number) {
  if (!job || job.policy !== policy || job.status !== 'deferred' || job.owner || job.leaseUntil > now
    || job.expiresAt <= now || job.nextAttemptAt <= now || job.failures < 2
    || job.blocker !== 'AI generation failed' || job.stage !== 'copy_judgment'
    || job.checkpoints.legacyReviewRechecked || !(job.input as { durableGeneration?: boolean })?.durableGeneration) return false;
  const selected = job.checkpoints.selectedIdeas as string[] | undefined;
  if (!selected?.length || selected.some(id => !Array.isArray(job.checkpoints[`drafts_ready:${id}`])
    || job.checkpoints[`assessed:${id}`])) return false;
  const ledger = await getAiOperationalState<AiSpendLedger>(agentId, 'spend');
  const reviews = Object.values(ledger?.attempts || {}).filter(a => a.runId === job.id && a.task === 'copy_judgment'
    && a.state !== 'released');
  const key = reviews[0]?.requestKey;
  if (reviews.length !== 2 || !key?.startsWith('call:copy_judgment:') || job.checkpoints[key]
    || reviews.some(a => a.requestKey !== key || a.recoveredResult)) return false;
  const responses = job.checkpoints[`${key}:responses`];
  return reviews.some(a => a.state === 'settled' && a.reason === 'incomplete')
    && reviews.some(a => a.state === 'dispatched' && a.reconciliationState === 'unavailable'
      && a.reconciliationReason === 'response_not_found' && a.responseId
      && Array.isArray(responses) && responses.includes(a.responseId));
}
/** One early rotation per hour when a due slot has no draft. This can only
 * shorten the ordinary quality cooldown, never a provider, lease or budget wait. */
export function emptyQueueRetryAt(current: GenerationJob | null): number | null {
  if (!current || current.status !== 'failed' || current.blocker !== 'quality_empty'
    || current.owner || current.result?.length || current.stage !== 'copy_judgment'
    || !(current.input as { durableGeneration?: boolean })?.durableGeneration
    || !Array.isArray(current.checkpoints.subjects_ready) || !current.checkpoints.subjects_ready.length
    || (current.checkpoints.reserveIdeas as string[] | undefined)?.length) return null;
  const last = current.checkpoints.lastEmptyQueueRetryAt;
  const earliest = Math.max(current.createdAt, current.nextAttemptAt - QUALITY_COOLDOWN_MS) + EMPTY_RETRY_DELAY_MS;
  const at = typeof last === 'number' ? Math.max(last + EMPTY_RETRY_INTERVAL_MS, earliest) : earliest;
  return at < current.nextAttemptAt ? at : null;
}

export async function claimGenerationJob(agentId: string, input: unknown, policy: string, now = Date.now(), compatiblePolicy?: (job:GenerationJob)=>boolean,
  projectInput?: (input: unknown) => unknown): Promise<GenerationJob | null> {
  const owner = randomUUID();
  const previous = await getGenerationJob(agentId);
  // Archive before replacing the active pointer. A crash or newer worker
  // cannot erase paid artifacts merely because the old job became terminal.
  if (previous) await archiveGenerationJob(agentId,previous);
  const recheck = await needsLegacyReviewRecheck(agentId, previous, policy, now);
  return mutateAiOperationalState<GenerationJob, GenerationJob | null>(agentId, GENERATION_JOB_NAMESPACE, current => {
    if (current && current.leaseUntil > now && current.owner) return {value: current, result: null, skip: true};
    // A policy change or expired subject cannot reset today's account allowance.
    if (current?.blocker === 'budget_daily_exhausted' && current.nextAttemptAt > now) return {value: current, result: null, skip: true};
    // Older workers held deterministic parse failures until the 24h subject
    // expiry. Only release that exact idle state. Live leases and daily limits
    // have already been checked, and the old paid record stays archived.
    if (current?.status === 'deferred' && current.blocker === 'malformed_output' && !current.owner
      && current.nextAttemptAt === current.expiresAt && current.leaseUntil <= now) {
      current = { ...current, status: 'failed', nextAttemptAt: current.createdAt + MALFORMED_COOLDOWN_MS };
    }
    const batchCooldown = current?.status === 'failed' && (isTerminalOriginalRequest(current.blocker || '') || ['quality_empty','no_qualified_context','budget_job_exhausted','queue_rejected'].includes(current.blocker || ''));
    const expiredBatchCooldown = current?.status === 'failed' && (current.checkpoints.expiredIdeaIds as string[] | undefined)?.length
      && ['subject_expired', 'stale_evidence'].includes(current.blocker || '');
    const sameReview = recheck && current?.id === previous?.id && current?.revision === previous?.revision;
    const refill = input as { dueWithEmptyQueue?: boolean; durableGeneration?: boolean; surface?: string; mode?: string };
    const earlyAt = isPrimaryAgentId(agentId) && refill?.dueWithEmptyQueue === true && refill.durableGeneration
      && refill.mode === 'live' && refill.surface === 'original' ? emptyQueueRetryAt(current) : null;
    const earlyRetry = earlyAt !== null && now >= earlyAt && current!.nextAttemptAt > now && current!.policy === policy;
    if (current && !sameReview && !earlyRetry && current.nextAttemptAt > now && current.policy === policy && (current.expiresAt > now || batchCooldown || expiredBatchCooldown)) return {value: current, result: null, skip: true};
    const hasReserve = current?.status === 'queued' && (current.checkpoints.reserveIdeas as string[] || []).length > 0;
    const reparse = current?.blocker === 'malformed_output' && current.policy !== policy;
    const reusable = current && (current.policy === policy || compatiblePolicy?.(current)) && current.expiresAt > now
      && (hasReserve || reparse || !['queued','failed'].includes(current.status));
    if (!reusable && current && (current.id !== previous?.id || (current.revision || 0) !== (previous?.revision || 0))) return {value:current,result:null,skip:true};
    const value: GenerationJob = reusable ? {...current, policy, owner, leaseUntil: now + 300_000, status: current.status === 'assessed' ? 'assessed' : 'running',...(hasReserve ? {result:undefined,blocker:null,stage:'ideas_ready'} : {})} : {
      version: GENERATION_JOB_VERSION, id: `generation-job-${randomUUID()}`, policy, input,
      createdAt: now, expiresAt: now + 24*3600_000, owner, leaseUntil: now + 300_000,
      stage: 'subject_ready', status: 'running', blocker: null, nextAttemptAt: 0, failures: 0, checkpoints: {},
    };
    if (!reusable && isPrimaryAgentId(agentId)) {
      const lastRetry = current?.checkpoints.lastEmptyQueueRetryAt;
      if (earlyRetry) value.checkpoints.lastEmptyQueueRetryAt = now;
      else if (typeof lastRetry === 'number' && lastRetry + EMPTY_RETRY_INTERVAL_MS > now)
        value.checkpoints.lastEmptyQueueRetryAt = lastRetry;
      const failures = nextBriefFailures(current, now);
      if (failures.length) value.checkpoints.priorBriefFailures = failures;
      const pausedAt = lastReturnLanePauseAt(current, now);
      if (pausedAt) value.checkpoints.priorReturnLanePauseAt = pausedAt;
    }
    if (sameReview) value.checkpoints = { ...value.checkpoints, legacyReviewRechecked: true };
    if (reusable && current.policy !== policy) {
      // Re-run deterministic normalization and assessment under the current
      // policy. Preserve raw paid response checkpoints: identical stage
      // contracts replay, changed prompts buy only that affected stage.
      const paidRecovery = captureOriginalPaidRecovery(current);
      // Normalization drops the original winner. Freeze its brief exclusion
      // before that happens, retaining every paid draft as audit evidence.
      if (paidRecovery && (current.input as { durableGeneration?: boolean } | null)?.durableGeneration) {
        const queued = new Set(current.checkpoints.queuedIdeas as string[] || []);
        const siblings = queuedOriginalSiblingIds(paidRecovery.ideas, queued);
        paidRecovery.excludedIdeaIds = [...new Set([...paidRecovery.excludedIdeaIds, ...siblings])];
      }
      value.status='running';value.result=undefined;value.blocker=null;value.nextAttemptAt=0;
      value.checkpoints = Object.fromEntries(Object.entries(current.checkpoints).filter(([key]) =>
        !['ideaNormalizationVersion', 'ideas_ready', 'subjects_ready', 'briefs', 'tournamentWinnerIdea'].includes(key)
        && !key.startsWith('assessed:') && !key.startsWith('drafts_ready') && !key.startsWith('repair:')
        && !key.startsWith('tournament:') && !key.startsWith('tournament_skip:')
        && !key.startsWith('tournament_writer_assessed:') && !key.startsWith('tournament_writer_drafts:')));
      if (paidRecovery) value.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] = paidRecovery;
    }
    // Project only after the lease and reuse checks. A caller may omit data
    // that its runner always reloads, without changing frozen paid stages or
    // allowing a competing worker to rewrite another owner's input.
    if (projectInput) value.input = projectInput(value.input);
    value.revision = (reusable ? current.revision || 0 : 0) + 1;
    return {value, result: value};
  });
}
// An operator challenge has its own immutable job key. It cannot claim, replace
// or acknowledge the scheduler's active job, even when both are mid-generation.
export const isChallengeRun = (id: string) => /^generation-job-regenerate-[0-9a-f-]{36}$/.test(id);
export async function claimChallengeJob(agentId: string, id: string, input: unknown, policy: string, now = Date.now()) {
  if (!isChallengeRun(id)) throw new Error('invalid_challenge_job');
  return mutateAiOperationalState<GenerationJob, GenerationJob | null>(agentId, `generation-job:${id}`, current => {
    if (current && (current.id !== id || current.policy !== policy || current.expiresAt <= now
      || current.nextAttemptAt > now || current.status === 'failed' || current.status === 'queued'
      || (current.owner && current.leaseUntil > now))) return { value: current, result: null, skip: true };
    const value: GenerationJob = {
      ...(current || { id, version: GENERATION_JOB_VERSION, policy, input, createdAt: now, expiresAt: now + 24*3600_000,
        stage: 'subject_ready', blocker: null, nextAttemptAt: 0, failures: 0, checkpoints: {} }),
      status: current?.status === 'assessed' ? 'assessed' : 'running', revision: (current?.revision || 0) + 1,
      owner: randomUUID(), leaseUntil: now + 300_000,
    };
    return { value, result: value };
  });
}

export async function updateGenerationJob(agentId: string, job: Pick<GenerationJob,'id'|'owner'>, update: (current: GenerationJob) => GenerationJob, now = Date.now()): Promise<GenerationJob> {
  const isolated = isChallengeRun(job.id);
  const saved = await mutateAiOperationalState<GenerationJob, GenerationJob>(agentId, isolated ? `generation-job:${job.id}` : GENERATION_JOB_NAMESPACE, current => {
    if (!current || current.id !== job.id || current.owner !== job.owner || current.leaseUntil <= now) throw new Error('generation_lease_lost');
    const value = {...update(current),revision:(current.revision || 0)+1};
    return {value, result:value};
  });
  if (!isolated) await archiveGenerationJob(agentId,saved);
  return saved;
}
export class GenerationJobSession {
  deferred = false;
  // Only this lease can attribute an expiry to the idea it actually selected.
  selectedOriginalIdeaId?: string;
  // A joint assessment spends a single request on every participating idea.
  reviewingOriginalIdeaIds?: string[];
  constructor(readonly agentId: string, public job: GenerationJob) {}
  async checkpoint<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (Object.prototype.hasOwnProperty.call(this.job.checkpoints, key)) return structuredClone(this.job.checkpoints[key]) as T;
    await this.write(current => ({...current, stage:key.startsWith('call:') ? key.split(':')[1] : key}));
    const value = await compute();
    if ((key === "ideas_ready" || key.startsWith("drafts_ready") || key.startsWith('repair:')) && Array.isArray(value) && !value.length) throw new Error("stage_output_unavailable");
    await this.write(current => ({...current, checkpoints:{...current.checkpoints,[key]:value}}));
    return structuredClone(value);
  }
  async write(update: (job: GenerationJob) => GenerationJob) {
    this.job = await updateGenerationJob(this.agentId, this.job, update);
  }
  /** Retain completed sibling results from older batches while retiring only obsolete selections. */
  async finishExpiredOriginalIdeas(expiredIds: string[], outcome: string, retained: Array<{ ideaId?: string | null }> = []) {
    return this.finishUnavailableOriginalIdeas(expiredIds, outcome, retained, 'expiredIdeaIds');
  }
  private async finishUnavailableOriginalIdeas(unavailableIds: string[], outcome: string, retained: Array<{ ideaId?: string | null }>,
    reasonKey: 'exhaustedIdeaIds' | 'expiredIdeaIds') {
    const now = Date.now();
    await this.write(current => {
      const prior = current.checkpoints;
      const survivingIds = [...new Set(retained.flatMap(item => item.ideaId ? [item.ideaId] : []))];
      const consumed = unavailableIds.filter(id => !survivingIds.includes(id));
      const attemptedIdeas = [...new Set([...(prior.attemptedIdeas as string[] || []), ...consumed])];
      const retired = [...new Set([...(prior[reasonKey] as string[] || []), ...consumed])];
      const excluded = new Set([...retired, ...(prior.expiredIdeaIds as string[] || []), ...(prior.exhaustedIdeaIds as string[] || [])]);
      const recoverable = (prior.paidRecoveryIdeaIds as string[] || []).filter(id => !excluded.has(id));
      const queued = new Set(prior.queuedIdeas as string[] || []);
      // A funded tournament sibling can still use its own immutable writer and assessment.
      const selection = prior.selectedIdeas as string[] || [];
      const siblingIds = selection.some(id => Object.prototype.hasOwnProperty.call(prior, `tournament:${id}`)) ? selection : [];
      const remaining = reasonKey === 'exhaustedIdeaIds' && !consumed.length ? [] : [...(prior.reserveIdeas as string[] || []), ...siblingIds];
      const reserveIdeas = [...new Set(remaining)].filter(id => !excluded.has(id)
        && !survivingIds.includes(id) && !queued.has(id) && (!attemptedIdeas.includes(id) || recoverable.includes(id)));
      const checkpoints = { ...prior, attemptedIdeas, [reasonKey]: retired, reserveIdeas,
        ...(reasonKey === 'exhaustedIdeaIds' ? { selectedIdeas: [], tournamentWinnerIdea: null } : {}),
        ...(siblingIds.length ? { tournamentWinnerIdea: retained[0]?.ideaId ?? null } : {}),
        ...(prior.paidRecoveryIdeaIds ? { paidRecoveryIdeaIds: recoverable } : {}) };
      if (retained.length) return { ...current, status: 'assessed', result: retained, blocker: null, nextAttemptAt: 0,
        checkpoints: { ...checkpoints, selectedIdeas: survivingIds } };
      const fundedSibling = siblingIds.find(id => reserveIdeas.includes(id) && Array.isArray(prior[`drafts_ready:${id}`]));
      // Finish the surviving paid entry before opening another two-writer round.
      const resume = fundedSibling ? { ...checkpoints, selectedIdeas: [fundedSibling],
        [`tournament:${fundedSibling}`]: prior[`tournament:${fundedSibling}`] ?? null } : checkpoints;
      return { ...current, owner: null, leaseUntil: 0, result: undefined, checkpoints: resume,
        failures: reserveIdeas.length ? 0 : current.failures,
        status: reserveIdeas.length ? 'deferred' : 'failed', stage: reserveIdeas.length ? 'ideas_ready' : current.stage,
        blocker: reserveIdeas.length ? 'reserve_ready' : outcome,
        nextAttemptAt: now + (reserveIdeas.length ? 1000 : outcome === 'malformed_output' ? MALFORMED_COOLDOWN_MS : 30 * 60_000) };
    });
  }
  async finish(result: unknown[], outcome: string, options: { budgetScope?: AiBudgetExhaustionScope } = {}) {
    const now = Date.now();
    if (outcome === EXPIRED_ORIGINAL_RECEIPT_MESSAGE) outcome = 'subject_expired';
    const activeIdea = this.selectedOriginalIdeaId;
    if (!result.length && (outcome === PROVIDER_ATTEMPTS_EXHAUSTED
      || (outcome === 'malformed_output' && activeIdea)
      || (this.job.stage === 'copy_judgment' && terminalCopyErrors.has(outcome) && activeIdea))) {
      const selection = this.job.checkpoints.selectedIdeas as string[] || [];
      const failed = this.reviewingOriginalIdeaIds || (activeIdea ? [activeIdea] : []);
      await this.finishUnavailableOriginalIdeas(failed.filter(id => selection.includes(id)), outcome, [], 'exhaustedIdeaIds');
      return;
    }
    if (!result.length && activeIdea && ['subject_expired', 'stale_evidence'].includes(outcome)
      && (this.job.checkpoints.selectedIdeas as string[] | undefined)?.includes(activeIdea)) {
      await this.finishExpiredOriginalIdeas([activeIdea], outcome);
      return;
    }
    if (!result.length && outcome === 'malformed_output') {
      // Replaying a frozen malformed response cannot fix it. Keep the raw
      // checkpoint for a compatible parser upgrade and move on next tick.
      await this.write(current => ({ ...current, result: undefined, status: 'failed', blocker: outcome,
        nextAttemptAt: now + MALFORMED_COOLDOWN_MS, owner: null, leaseUntil: 0 }));
      return;
    }
    const jobBudgetExhausted = outcome === 'budget_exhausted' && options.budgetScope === 'job';
    const dailyBudgetExhausted = outcome === 'budget_exhausted' && options.budgetScope === 'daily';
    const reserve = outcome === 'quality_empty' && !this.deferred && (this.job.checkpoints.reserveIdeas as string[] || []).length > 0;
    if (reserve) await this.write(current=>({...current,checkpoints:{...current.checkpoints,attemptedIdeas:[...current.checkpoints.attemptedIdeas as string[] || [],...current.checkpoints.selectedIdeas as string[] || []]}}));
    // Unknown provider/storage errors remain resumable.
    const terminalCopyError = this.job.stage === 'copy_judgment' && terminalCopyErrors.has(outcome);
    const operational = !result.length && !jobBudgetExhausted && !terminalCopyError && (reserve || this.deferred || !['quality_empty','no_qualified_context','payment_required','voice_not_ready','subject_expired','stale_evidence'].includes(outcome));
    await this.write(current => ({...current, result:result.length ? result : undefined,
      // Repeated provider trouble must not discard paid stages and restart
      // ideation. Keep the job resumable while it is valid, with capped backoff.
      status:result.length ? 'assessed' : operational ? 'deferred' : 'failed',
      blocker:result.length ? null : jobBudgetExhausted ? 'budget_job_exhausted' : dailyBudgetExhausted ? 'budget_daily_exhausted' : this.deferred ? 'stage_deferred' : reserve ? 'reserve_ready' : outcome,
      failures:current.failures + (operational && !this.deferred && !reserve && !dailyBudgetExhausted ? 1 : 0),
      nextAttemptAt: result.length ? 0 : dailyBudgetExhausted ? nextAiBudgetDayAt(now) : now + (reserve || this.deferred ? 1000 : jobBudgetExhausted || terminalCopyError || ['quality_empty','no_qualified_context'].includes(outcome) ? QUALITY_COOLDOWN_MS : Math.min(120,10*2**current.failures)*60_000),
      owner:result.length ? current.owner : null,leaseUntil:result.length ? current.leaseUntil : 0}));
  }
}
/** The three pitches for one brief compete for one slot. Keep losing pitches
 * and their paid checkpoints for audit, but don't refill from the winner's brief. */
export function queuedOriginalSiblingIds(ideas: IdeaCandidate[], queued: Set<string>): Set<string> {
  const winners = ideas.filter(idea => queued.has(idea.id));
  return new Set(ideas.filter(idea => winners.some(winner =>
    (winner.briefId && winner.briefId === idea.briefId)
    || (winner.storyClusterId && winner.storyClusterId === idea.storyClusterId)
  )).map(idea => idea.id));
}

export async function acknowledgeGenerationQueue(agentId: string, runId: string, queued: boolean): Promise<void> {
  await mutateAiOperationalState<GenerationJob,void>(agentId,GENERATION_JOB_NAMESPACE,current=>{
    if (!current || current.id !== runId) return {value:current!,result:undefined,skip:true};
    const attemptedIdeas=[...new Set([...current.checkpoints.attemptedIdeas as string[] || [],...current.checkpoints.selectedIdeas as string[] || []])];
    const continuous = isPrimaryAgentId(agentId) && (current.input as { durableGeneration?: boolean } | null)?.durableGeneration === true;
    const queuedIdeas = new Set(current.checkpoints.queuedIdeas as string[] || []);
    if (queued) {
      const winner = current.checkpoints.tournamentWinnerIdea;
      if (typeof winner === 'string') queuedIdeas.add(winner);
      else for (const id of current.checkpoints.selectedIdeas as string[] || []) queuedIdeas.add(id);
    }
    const siblings = continuous ? queuedOriginalSiblingIds(current.checkpoints.ideas_ready as IdeaCandidate[] || [], queuedIdeas) : [];
    const used = new Set([...attemptedIdeas, ...queuedIdeas, ...siblings]);
    const reserveIdeas = (current.checkpoints.reserveIdeas as string[] || []).filter(id=>!used.has(id));
    const retryReserve = !queued && continuous && reserveIdeas.length > 0;
    return {value:{...current,status:queued?'queued':retryReserve?'deferred':'failed',owner:null,leaseUntil:0,
      stage:queued?'queued':retryReserve?'ideas_ready':current.stage,blocker:queued?null:retryReserve?'reserve_ready':'queue_rejected',
      nextAttemptAt:queued?0:Date.now()+(retryReserve?1000:30*60_000),revision:(current.revision || 0)+1,
      ...(!queued && continuous ? {result:undefined} : {}),
      checkpoints:{...current.checkpoints,attemptedIdeas,...(continuous ? {
        reserveIdeas,
        // Recovered paid copy can override attemptedIdeas during selection.
        // Consume its eligibility, retaining every raw response and assessment.
        ...(current.checkpoints.paidRecoveryIdeaIds ? {paidRecoveryIdeaIds:(current.checkpoints.paidRecoveryIdeaIds as string[]).filter(id=>!used.has(id))} : {}),
      } : {}),...(queued ? { queuedIdeas:[...queuedIdeas] } : {})}},result:undefined};
  });
}

export interface CanaryRecoveryEvidence {
  id: string;
  policy: string;
  evidenceRef: string;
  evidenceHash: string;
}
export interface GenerationCanary { id:string; limitUsd:number; emptyRuns:number; emptyAttemptIds?:string[]; queuedIds:string[]; status:'active'|'passed'|'blocked'; blockedPolicy?:string; blockedReason?:string; resumedFromPolicy?:string;
  recoveries?: Array<CanaryRecoveryEvidence & { resumedAt:string; previousEmptyRuns:number; previousEmptyAttemptIds:string[]; previousPolicy:string }>;
}
/** Identifies code; a version change alone is not evidence that a blocker is fixed. */
export const canaryPolicyKey = () => `${GENERATION_JOB_VERSION}:${EFFICIENT_GENERATION_POLICY}`;
export function generationCanaryAttemptId(canary:GenerationCanary | null, jobId:string, ideaIds:string[]):string {
  const attempt=`${jobId}:${ideaIds.join(',') || 'ideas'}`;
  const recovery=canary?.recoveries?.at(-1);
  return recovery ? `${recovery.id}:${attempt}` : attempt;
}
/**
 * Called explicitly after reviewing the referenced offline evaluation. Worker
 * ticks never authorize recovery merely because a deployment changed policy.
 * Keep campaign spending and all attempt identities across recovery windows.
 */
export async function resumeGenerationCanaryWithEvidence(agentId:string, evidence:CanaryRecoveryEvidence): Promise<GenerationCanary | null> {
  if (!evidence?.id?.trim() || evidence.policy !== canaryPolicyKey() || !evidence.evidenceRef?.trim() || !/^[a-f0-9]{64}$/i.test(evidence.evidenceHash || '')) {
    throw new Error('canary_recovery_evidence_required');
  }
  const retired = await getRetiredGenerationCanary(agentId);
  if (retired) return retired.canary;
  return mutateAiOperationalState<GenerationCanary,GenerationCanary | null>(agentId,'generation-canary',state=>{
    if (!state || state.status!=='blocked' || state.recoveries?.some(r=>r.id===evidence.id || r.evidenceHash===evidence.evidenceHash)) return {value:state!,result:state || null,skip:true};
    const previousPolicy=state.blockedPolicy || 'unrecorded';
    const recovery={...evidence,resumedAt:new Date().toISOString(),previousEmptyRuns:state.emptyRuns,previousEmptyAttemptIds:[...state.emptyAttemptIds || []],previousPolicy};
    const value:GenerationCanary={...state,status:'active',emptyRuns:0,blockedPolicy:undefined,blockedReason:undefined,resumedFromPolicy:previousPolicy,recoveries:[...state.recoveries || [],recovery]};
    return {value,result:value};
  });
}
export const getGenerationCanary = (agentId:string) => getAiOperationalState<GenerationCanary>(agentId,'generation-canary');
export interface RetiredGenerationCanary {
  retiredAt: string;
  reason: 'continuous_generation';
  canary: GenerationCanary;
  /** Immutable campaign receipts. The complete live account ledger stays authoritative. */
  campaignAttempts: Record<string, AiSpendAttempt>;
  campaignCommittedUsd: number;
}
export const getRetiredGenerationCanary = (agentId: string) => getAiOperationalState<RetiredGenerationCanary>(agentId, 'generation-canary-retired');

/** Archive once; never reset a canary, paid attempt, completion hold, or allowance. */
export async function retireGenerationCanary(agentId: string): Promise<GenerationCanary | null> {
  const retired = await getRetiredGenerationCanary(agentId);
  if (retired) return retired.canary;
  const canary = await getGenerationCanary(agentId);
  if (!canary) return null;
  const spend = await getAiOperationalState<AiSpendLedger>(agentId, 'spend');
  const campaignAttempts = Object.fromEntries(Object.entries(spend?.attempts || {}).filter(([,attempt]) => attempt.campaignId === canary.id));
  const archived = await mutateAiOperationalState<RetiredGenerationCanary, RetiredGenerationCanary>(agentId, 'generation-canary-retired', existing => {
    if (existing) return { value: existing, result: existing, skip: true };
    const value: RetiredGenerationCanary = { retiredAt: new Date().toISOString(), reason: 'continuous_generation',
      canary, campaignAttempts, campaignCommittedUsd: Object.values(campaignAttempts)
        .reduce((total, attempt) => total + committedAiSpend(attempt), 0) };
    return { value, result: value };
  });
  return archived.canary;
}
/** Reconcile completed decisions before another paid stage, including crashes before finish. */
export async function reconcileGenerationCanaryAssessments(agentId: string, job: GenerationJob): Promise<GenerationCanary | null> {
  const canary = await getGenerationCanary(agentId);
  if (await getRetiredGenerationCanary(agentId)) return canary;
  if (canary?.status !== 'active') return canary;
  for (const [key, value] of Object.entries(job.checkpoints)) {
    if (!key.startsWith('assessed:')) continue;
    const assessment = value as { canaryAttemptId?: string; selected?: unknown[]; drafts?: Array<{ draft?: { status?: string } }> };
    const attemptId = generationCanaryAttemptId(canary, job.id, [key.slice('assessed:'.length)]);
    if (!Array.isArray(assessment?.selected) || assessment.selected.length || !assessment.drafts?.length
      || assessment.canaryAttemptId !== attemptId
      || !assessment.drafts.every(row => row.draft?.status === 'rejected')) continue;
    await recordGenerationCanary(agentId, { empty: true, attemptId });
  }
  return getGenerationCanary(agentId);
}
export async function recordGenerationCanary(agentId:string, event:{queuedId?:string;empty?:boolean;attemptId?:string}) {
  if (await getRetiredGenerationCanary(agentId)) return;
  return mutateAiOperationalState<GenerationCanary,void>(agentId,'generation-canary',state=>{
    if (!state || state.status!=='active') return {value:state!,result:undefined,skip:true};
    if(event.empty && event.attemptId && state.emptyAttemptIds?.includes(event.attemptId)) return {value:state,result:undefined,skip:true};
    const queuedIds=[...new Set([...state.queuedIds,...event.queuedId?[event.queuedId]:[]])];
    const emptyRuns=event.queuedId ? 0 : state.emptyRuns+(event.empty?1:0);
    const emptyAttemptIds=event.empty && event.attemptId ? [...state.emptyAttemptIds || [],event.attemptId] : state.emptyAttemptIds;
    const status:GenerationCanary['status']=queuedIds.length>=2?'passed':emptyRuns>=3?'blocked':'active';
    return {value:{...state,queuedIds,emptyRuns,emptyAttemptIds,status,...(status==='blocked'?{blockedPolicy:canaryPolicyKey(),blockedReason:'canary_empty_limit'}:{})},result:undefined};
  });
}
