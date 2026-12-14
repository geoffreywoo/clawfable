import { randomUUID } from 'node:crypto';
import { resolvePublishingV2ModelStacks } from './ai';
import { recordAutopostReadyOutput } from './ai-budget';
import { assertAgentAutomationEntitlement } from './automation-entitlement';
import { buildGenerationContext } from './generation-context';
import { durableGenerationEnabled, getGenerationJobRecord, jobFingerprint, type GenerationJob } from './generation-job';
import { getGeneratedPublishIssue } from './generation-origin';
import {
  acquireAutopilotLock, acquireGenerationRequestLock, getAiOperationalState, getAnalysis, getProtocolSettings,
  getQueuedTweets, getQueueVersion, getTweet, getTweets, mutateAiOperationalState, releaseAutopilotLock,
  releaseGenerationRequestLock, resetReadCache,
} from './kv-storage';
import { checkManualOriginalDispatch } from './original-post-dispatch';
import { generatePublishingBatchV2 } from './publishing-v2';
import { commitWinningRegeneration, QueueMutationError } from './queue-mutations';
import { createTweetFromGeneratedCandidate } from './tweet-persistence';
import type { QueueChallenge, QueueVerdict } from './queue-challenge';
import type { Agent, IdeaCandidate, Tweet } from './types';
import type { GenerationBriefV2 } from './generation-v2';

const ledger = 'queue-regeneration-1';
type Entry = {
  tweetId: string; before: string; runId: string; fingerprint: string;
  state: 'pending' | 'kept' | 'replaced' | 'skipped';
  attempts?: number; topic?: string; reason?: string; after?: string; replacementId?: string; comparison?: QueueVerdict;
};
export interface RegenerationBatch { id: string; createdAt: string; entries: Entry[] }
const pending = (batch?: RegenerationBatch | null) => batch?.entries.find(row => row.state === 'pending');
export const queueRegenerationStatus = (agentId: string) => getAiOperationalState<RegenerationBatch>(agentId, ledger);
const fingerprint = (t: Tweet) => jobFingerprint([t.agentId, t.id, t.content, t.topic, t.ideaId, t.draftCandidateId,
  t.generationRunId, t.lastEditedAt, t.assessmentReceipt?.contentHash]);

function eligible(t: Tweet, agent: Agent) {
  return String(t.agentId) === String(agent.id) && t.type === 'original' && t.status === 'queued'
    && !t.quarantinedAt && !t.xTweetId && !t.postedAt && !t.scheduledAt && !t.lastEditedAt && !t.followupForTweetId
    && t.contentProvenance === 'generated_v2' && t.generationSurface === 'original' && !!t.assessmentReceipt
    && !!t.generationRunId && !!t.ideaId && !!t.draftCandidateId
    && !getGeneratedPublishIssue(t, { agentId: agent.id, accountHandle: agent.handle });
}

export async function requestQueueRegeneration(agent: Agent, tweetId?: string): Promise<RegenerationBatch> {
  const settings = await getProtocolSettings(agent.id);
  if (!durableGenerationEnabled(agent.id, settings)) throw new QueueMutationError('The durable original writer is required.', 409);
  await assertAgentAutomationEntitlement(agent.id, { agent });
  const queue = (await getQueuedTweets(agent.id)).filter(t => !tweetId || t.id === tweetId);
  if (!queue.length) throw new QueueMutationError('No matching queued tweet.', 404);
  const entries: Entry[] = queue.map(t => ({
    tweetId: t.id, before: t.content, fingerprint: fingerprint(t), runId: 'generation-job-regenerate-' + randomUUID(),
    ...(eligible(t, agent) ? { state: 'pending' as const }
      : { state: 'skipped' as const, reason: 'Only current, unedited and unscheduled generated originals compete.' }),
  }));
  const batch = { id: randomUUID(), createdAt: new Date().toISOString(), entries };
  return mutateAiOperationalState<RegenerationBatch, RegenerationBatch>(agent.id, ledger, prior => {
    if (prior && pending(prior)) {
      if (entries.every(e => prior.entries.some(p => p.fingerprint === e.fingerprint))) return { value: prior, result: prior, skip: true };
      throw new QueueMutationError('A different queue comparison is still running.', 409);
    }
    return { value: batch, result: batch };
  });
}

/** Use the winning idea's actual brief, never the first brief, a broad category
 * label, or an invented opinion. Old coaching and examples must be rebuilt. */
export function originalChallengeBrief(tweet: Tweet, job: GenerationJob | null): GenerationBriefV2 | null {
  if (!job || tweet.generationRunId !== job.id) return null;
  const c = job.checkpoints;
  const idea = (c.ideas_ready as IdeaCandidate[] | undefined)?.find(i => i.id === tweet.ideaId);
  const saved = (c.briefs as (GenerationBriefV2 & { editorialContext?: unknown })[] | undefined)?.find(b => b.id === idea?.briefId);
  if (!saved?.subjectPacket || !(Date.parse(saved.subjectPacket.expiresAt) > Date.now())) return null;
  const { editorialContext, ownerSteeringId, ...brief } = saved;
  return brief;
}

async function processEntry(agent: Agent, row: Entry, fence: { owner?: string }): Promise<Partial<Entry>> {
  resetReadCache();
  const id = agent.id;
  const [before, job] = await Promise.all([getTweet(row.tweetId, { fresh: true }), getGenerationJobRecord(id, row.runId)]);
  const verdict = job?.checkpoints.queue_verdict as QueueVerdict | undefined;
  if (!before || fingerprint(before) !== row.fingerprint || !eligible(before, agent)) {
    // Reconcile an interrupted acknowledgement without publishing or buying a second draft.
    if (before?.quarantinedAt && verdict?.replace) {
      const after = (await getTweets(id)).find(t => t.parentTweetId === row.tweetId && t.generationRunId === row.runId
        && t.draftCandidateId === verdict.challengerId && t.content === verdict.after && (t.status === 'queued' || t.xTweetId));
      if (after) return { state: 'replaced', replacementId: after.id, after: after.content, comparison: verdict, reason: verdict.reason };
    }
    return { state: 'skipped', reason: 'The original changed, expired or left the queue.' };
  }
  const keep = (reason: string) => ({ state: 'kept' as const, after: before.content, reason });
  if ((row.attempts || 0) >= 8) return keep('Comparison retry limit reached');
  if (job && (job.status === 'failed' || job.expiresAt <= Date.now() || job.failures >= 3 || job.blocker === 'malformed_output'))
    return keep(job.blocker || 'Challenge expired');
  if (job && (job.nextAttemptAt > Date.now() || (job.owner && job.leaseUntil > Date.now()))) return { reason: 'Worker busy' };
  const original = await getGenerationJobRecord(id, before.generationRunId!);
  const brief = originalChallengeBrief(before, original);
  if (!brief) return keep('Original subject or current evidence unavailable');
  const [ctx, analysis, entitlement] = await Promise.all([buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 }),
    getAnalysis(id), assertAgentAutomationEntitlement(id, { agent })]);
  if (!analysis || !ctx.learnings?.voiceCorpus?.active) return keep('Voice context unavailable');
  const target: QueueChallenge = { runId: row.runId, tweetId: row.tweetId, content: before.content, provider: before.generationProvider, brief };
  const [candidate] = await generatePublishingBatchV2({
    agentId: id, count: 1, request: { surface: 'original', requestedTopic: brief.topic, triggerId: row.runId },
    durableGeneration: true, queueChallenge: target, entitlement, analysis, mode: 'live',
    voiceProfile: ctx.voiceProfile, learnings: ctx.learnings, style: ctx.style, recentPosts: ctx.recentPosts,
    memory: ctx.memory, trending: null, signals: ctx.signals, allTweets: ctx.allTweets.filter(t => t.id !== row.tweetId),
    modelStack: resolvePublishingV2ModelStacks(agent.handle).activeStack,
  });
  resetReadCache();
  const saved = await getGenerationJobRecord(id, row.runId);
  if (!candidate) {
    if (saved?.nextAttemptAt > Date.now() || (saved?.owner && saved.leaseUntil > Date.now()))
      return { topic: brief.topic, reason: saved.blocker || 'Worker busy' };
    if (saved?.status === 'deferred' && saved.revision !== job?.revision)
      return { topic: brief.topic, reason: saved.blocker || 'Resuming generation' };
    return keep(saved?.blocker || 'No qualifying challenger');
  }
  const comparison = saved?.checkpoints.queue_verdict as QueueVerdict | undefined;
  if (saved?.status !== 'assessed' || !comparison || comparison.before !== before.content
      || comparison.after !== candidate.content || candidate.generationRunId !== row.runId
      || comparison.challengerId !== candidate.draftCandidateId) return keep('Missing or mismatched judgment');
  fence.owner = saved.owner;
  const detail = { comparison, topic: brief.topic };
  if (!comparison.replace) return { ...detail, ...keep(comparison.reason) };
  const lock = await acquireAutopilotLock(id, 'replace:' + row.runId, 120, 'manual');
  if (!lock.acquired) return { ...detail, reason: 'Waiting for a queue write' };
  try {
    resetReadCache();
    const version = await getQueueVersion(id);
    const live = await getTweet(row.tweetId, { fresh: true });
    if (!live || !eligible(live, agent) || fingerprint(live) !== row.fingerprint
      || await checkManualOriginalDispatch(agent, before.id, before.content)) return { ...detail, state: 'skipped', reason: 'Original changed or dispatch pending' };
    const replacement = await createTweetFromGeneratedCandidate(id, {
      ...candidate, parentTweetId: before.id, parentDraftCandidateId: before.draftCandidateId, parentIdeaId: before.ideaId,
    }, { status: 'draft', topic: candidate.targetTopic });
    const { replacementClearsPostingGates } = await import('./autopilot');
    if (replacement.status !== 'draft' || replacement.content !== candidate.content
      || !await replacementClearsPostingGates(agent, live, replacement)) return { ...detail, ...keep('Replacement failed current publishing checks') };
    if (!await commitWinningRegeneration(live, replacement, lock.owner, version)) return { ...detail, state: 'skipped', reason: 'Queue changed during review' };
    await recordAutopostReadyOutput(id, replacement).catch(() => null);
    return { ...detail, state: 'replaced', after: replacement.content, replacementId: replacement.id, reason: comparison.reason };
  } finally {
    await releaseAutopilotLock(id, lock.owner);
  }
}

/** Run at most one original per tick. Lease and checkpoints are independent of the normal refill. */
export async function advanceQueueRegeneration(agent: Agent): Promise<RegenerationBatch | null> {
  const batch = await queueRegenerationStatus(agent.id);
  const row = pending(batch);
  if (!batch || !row) return batch;
  if (!durableGenerationEnabled(agent.id, await getProtocolSettings(agent.id))) return batch;
  const lock = await acquireGenerationRequestLock(agent.id, ledger);
  if (!lock.acquired) return batch;
  try {
    resetReadCache();
    if (pending(await queueRegenerationStatus(agent.id))?.runId !== row.runId) return queueRegenerationStatus(agent.id);
    const fence: { owner?: string } = {};
    let result: Partial<Entry>;
    try {
      result = await processEntry(agent, row, fence);
    } catch (error) {
      resetReadCache();
      const job = await getGenerationJobRecord(agent.id, row.runId);
      const failure = job?.blocker || (error instanceof Error && error.message === 'run_deadline' ? 'stage_deferred' : 'Worker unavailable');
      result = job?.status === 'failed' ? { state: 'kept', reason: failure, after: row.before } : { reason: failure };
    }
    if (fence.owner && result.state && result.state !== 'pending') {
      // The batch receipt is authoritative even if this diagnostic write fails.
      // Never clear another invocation's lease or acknowledge an ordinary refill.
      await mutateAiOperationalState<GenerationJob, void>(agent.id, `generation-job:${row.runId}`, job => {
        if (!job || job.id !== row.runId || job.owner !== fence.owner || job.status !== 'assessed') return { value: job!, result: undefined, skip: true };
        return { value: { ...job, leaseUntil: 0, owner: null,
          ...(result.state === 'replaced' ? { status: 'queued' as const, stage: 'queued' } : {}),
          revision: (job.revision || 0) + 1, checkpoints: { ...job.checkpoints, queueDisposition: result.state,
            replacementId: result.replacementId || null } }, result: undefined };
      }).catch(() => null);
    }
    if (!result.state && result.reason !== 'Worker busy') result.attempts = (row.attempts || 0) + 1;
    return mutateAiOperationalState<RegenerationBatch, RegenerationBatch | null>(agent.id, ledger, current => {
      if (!current || current.id !== batch.id || pending(current)?.runId !== row.runId) return { value: current!, result: current, skip: true };
      const value = { ...current, entries: current.entries.map(e => e.runId === row.runId ? { ...e, ...result } : e) };
      return { value, result: value };
    });
  } finally {
    await releaseGenerationRequestLock(agent.id, ledger, lock.owner);
  }
}
