import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTENT_STYLE } from '@/lib/content-style';
import { BRIEF_FIRST_FAILURE_COOLDOWN_MS } from '@/lib/generation-efficiency';
import { claimGenerationJob, GenerationJobSession, getGenerationJobRecord, type GenerationJob } from '@/lib/generation-job';
import { buildGenerationBriefsV2, rankOriginalSubjects } from '@/lib/generation-v2';
import { nextBriefFailures, quarantinedReturnIds, restingBrief, type BriefFailure } from '@/lib/original-subject-rotation';
import type { AccountAnalysis, Tweet } from '@/lib/types';
import { mutateAiOperationalState } from '@/lib/kv-storage';

const now = Date.parse('2026-12-30T13:30:00Z');
const profile = { accountHandle: 'geoffwoo', summary: 'Founder and investor.', antiGoals: [],
  topics: ['markets', 'energy', 'robotics', 'investing', 'health', 'space', 'engineering', 'startups'],
  tone: 'direct', communicationStyle: 'Be concrete.' };

function build(failures: BriefFailure[] = [], at = now, requestedTopic?: string) {
  return buildGenerationBriefsV2({ agentId: '13', count: 1, now: new Date(at), stories: [], documents: [], trending: null,
    analysis: { engagementPatterns: { topTopics: [] } } as AccountAnalysis, voiceProfile: profile, learnings: null,
    style: DEFAULT_CONTENT_STYLE, allTweets: [], durable: true, priorBriefFailures: failures, requestedTopic });
}

describe('scheduled subject rotation', () => {
  afterEach(() => vi.useRealTimers());

  it('carries only a failed batch into the next claim, before the planner fills its slots, and expires it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: null, result: null }));
    const input = { durableGeneration: true };
    const job = (await claimGenerationJob('13', input, 'policy'))!;
    const session = new GenerationJobSession('13', job);
    const initial = build();
    const subjects = initial.slice(0, 2);
    expect(subjects).toHaveLength(2);
    await session.checkpoint('subjects_ready', async () => subjects);
    await session.finish([], 'quality_empty');
    vi.setSystemTime(session.job.nextAttemptAt);
    const next = (await claimGenerationJob('13', input, 'policy'))!;
    expect(next.id).not.toBe(job.id);
    expect((await getGenerationJobRecord('13', job.id))?.checkpoints.subjects_ready).toEqual(subjects);
    const failures = next.checkpoints.priorBriefFailures as BriefFailure[];
    expect(failures).toEqual(subjects.map(brief => ({ briefId: brief.id, jobId: job.id, reason: 'quality_empty',
      until: Date.now() + BRIEF_FIRST_FAILURE_COOLDOWN_MS })));
    const alternatives = build(failures, Date.now());
    expect(alternatives.length).toBeGreaterThanOrEqual(2);
    expect(alternatives.some(brief => subjects.some(prior => prior.id === brief.id))).toBe(false);
    expect(alternatives.some(brief => !initial.some(prior => prior.id === brief.id))).toBe(true);
    expect(build(failures, failures[0].until).map(brief => brief.id)).toEqual(initial.map(brief => brief.id));
    const fresh = new GenerationJobSession('13', next);
    await fresh.checkpoint('subjects_ready', async () => alternatives.slice(0, 2));
    await fresh.finish([], 'quality_empty');
    vi.setSystemTime(fresh.job.nextAttemptAt);
    const third = (await claimGenerationJob('13', input, 'policy'))!;
    expect(third.checkpoints.priorBriefFailures).toHaveLength(4);
  });

  it('never spends a queued sibling or a live reserve as a failure', () => {
    const job: GenerationJob = { input: { durableGeneration: true }, status: 'failed', id: 'old', createdAt: now,
      version: 'durable-original-2', policy: 'policy', expiresAt: now + 86400000, owner: null,
      leaseUntil: 0, nextAttemptAt: now, stage: 'copy_judgment', failures: 1,
      blocker: 'copy_judgment_invalid_assessment', checkpoints: {
        subjects_ready: [{ id: 'spent' }, { id: 'failed' }],
        queuedIdeas: ['winner'], ideas_ready: [{ id: 'winner', briefId: 'spent' }],
      } };
    expect(nextBriefFailures(job, now).map(row => row.briefId)).toEqual(['failed']);
    expect(nextBriefFailures({ ...job, status: 'deferred' }, now)).toEqual([]);
    expect(nextBriefFailures({ ...job, status: 'queued' }, now)).toEqual([]);
  });

  it('lets an explicit subject through planning while preserving the owner topic restrictions', () => {
    const requested = build([], now, 'markets')[0];
    const failures = [{ jobId: 'prior', briefId: requested.id, reason: 'quality_empty', until: now + 60_000 }];
    const select = (topic: string) => rankOriginalSubjects(q => build(failures, now, q), {
      runId: 'rotation', durable: true, style: DEFAULT_CONTENT_STYLE, voiceProfile: profile,
      steering: [{ topic, id: 'owner', kind: 'topic', provenance: 'explicit_authenticated_owner', ownerUserId: 'u',
        instruction: 'Cover this subject', scope: 'standing' }],
    });
    expect(select('markets')[0]).toMatchObject({ ownerSteeringId: 'owner', topic: 'markets' });
    expect(select('basketball').some(brief => brief.ownerSteeringId)).toBe(false);
  });

  it('reopens the same sourced subject only when a new qualified claim is available', () => {
    const row = { jobId: 'prior', briefId: 'story', qualifiedClaimIds: ['fact'], reason: 'quality_empty', until: now + 60_000 };
    expect(restingBrief([row], { id: 'story', qualifiedClaimIds: ['fact'] })).toBe(true);
    expect(restingBrief([row], { id: 'story', qualifiedClaimIds: ['fact', 'new-fact'] })).toBe(false);
    expect(restingBrief([row], { id: 'other-story', qualifiedClaimIds: ['fact'] })).toBe(false);
  });

  it('normalizes numeric return references and only rests fresh quarantines', () => {
    const blocked = { status: 'quarantined', priorWinningPostId: 12583, quarantinedAt: new Date(now).toISOString() } as unknown as Tweet;
    expect(quarantinedReturnIds([blocked, blocked, { ...blocked, status: 'draft', priorWinningPostId: 'other' }], now)).toEqual(['12583']);
    expect(quarantinedReturnIds([blocked], now + 86_400_000)).toEqual([]);
  });
});
