import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTENT_STYLE } from '@/lib/content-style';
import { BRIEF_FIRST_FAILURE_COOLDOWN_MS } from '@/lib/generation-efficiency';
import { claimGenerationJob, GenerationJobSession, getGenerationJobRecord, type GenerationJob } from '@/lib/generation-job';
import { buildGenerationBriefsV2, rankOriginalSubjects } from '@/lib/generation-v2';
import { nextBriefFailures, quarantinedReturnIds, repeatedQueueAlerts, restingBrief, returnLanePause, type BriefFailure } from '@/lib/original-subject-rotation';
import type { AccountAnalysis, Tweet } from '@/lib/types';
import { mutateAiOperationalState } from '@/lib/kv-storage';

const now = Date.parse('2026-12-30T13:30:00Z');
it('alerts once per repeated reference over 24 hours and excludes routine archives from rotation', () => {
  const t = { id: '1', status: 'quarantined', type: 'original', priorWinningPostId: '42',
    preQuarantineStatus: 'queued', quarantinedAt: new Date(now-1000).toISOString() } as Tweet;
  const rows = [t, t, { ...t, id: '2', priorWinningPostId: 42 as any },
    { ...t, id: '3', type: 'reply' }, { ...t, id: '4', quarantinedAt: new Date(now-86400000).toISOString() },
    { ...t, id: '5', preQuarantineStatus: 'draft' as const },
    { ...t, id: '6', quarantineReason: 'Superseded by operator-written child 17.' },
    { ...t, id: '7', quarantineReason: 'Replaced by #26 after a blind same-subject comparison.' },
    { ...t, id: '8', priorWinningPostId: '67', quarantineReason: 'Operator queue refresh: archived' }];
  expect(quarantinedReturnIds(rows, now)).toEqual(['42']);
  expect(repeatedQueueAlerts(rows, [], now)).toMatchObject([{ reference: 'winner:42', count: 2,
    attempts: [{tweetId:'1'}, {tweetId:'2'}] }]);
  const sameTopic = ['a','b'].map(id => ({ ...t, id, generationRunId:id, ideaId:id, priorWinningPostId:null, topic:'ai' }));
  expect(repeatedQueueAlerts(sameTopic, [], now)).toEqual([]);
  expect(repeatedQueueAlerts(sameTopic, sameTopic.map(row=>({ ...row, briefId:'shared' })) as any, now))
    .toMatchObject([{ reference:'brief:shared', count:2 }]);
});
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

  it('gives other sources exactly one round after a failed return and retains the individual cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: null, result: null }));
    const input = { durableGeneration: true };
    const claim = async () => new GenerationJobSession('13', (await claimGenerationJob('13', input, 'policy'))!);
    const first = await claim();
    await first.checkpoint('subjects_ready', async () => [{ id: 'old', sourceLane: 'banger_return' }]);
    await first.finish([], 'quality_empty');
    vi.setSystemTime(first.job.nextAttemptAt);
    const second = await claim();
    const failures = second.job.checkpoints.priorBriefFailures as BriefFailure[];
    expect(failures).toEqual([expect.objectContaining({ briefId: 'old', sourceLane: 'banger_return', jobId: first.job.id })]);
    const pause = returnLanePause([], failures, Date.now());
    expect(pause).toMatchObject({ failedJobId: first.job.id, at: Date.now() });
    await second.checkpoint('returnLanePause', async () => pause);
    await second.checkpoint('subjects_ready', async () => [{ id: 'fresh', sourceLane: 'manual_core_exploit' }]);
    await second.finish([], 'quality_empty');
    vi.setSystemTime(second.job.nextAttemptAt);
    const third = await claim();
    const retained = third.job.checkpoints.priorBriefFailures as BriefFailure[];
    expect(retained[0]).toMatchObject({ briefId: 'old', restedByJobId: second.job.id });
    expect(restingBrief(retained, { id: 'old', qualifiedClaimIds: [] })).toBe(true);
    expect(returnLanePause([], retained, Date.now())).toBeUndefined();
    expect(third.job.checkpoints.priorReturnLanePauseAt).toBe(pause!.at);
  });

  it('counts repeated quarantines on one winner once per distinct draft, including across successful rounds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: null, result: null }));
    const first = { id: '1', status: 'quarantined', priorWinningPostId: '12583', quarantinedAt: new Date(now - 5000).toISOString() } as Tweet;
    const second = { ...first, id: '2' };
    expect(returnLanePause([first, first], [], now)).toBeUndefined();
    expect(returnLanePause([first, { ...second, quarantinedAt: new Date(now - 86_400_000).toISOString() }], [], now)).toBeUndefined();
    const pause = returnLanePause([first, second], [], now);
    expect(pause).toEqual({ at: now, quarantinedTweetIds: ['1', '2'] });
    const input = { durableGeneration: true };
    const session = new GenerationJobSession('13', (await claimGenerationJob('13', input, 'policy'))!);
    await session.write(job => ({ ...job, status: 'queued', owner: null, leaseUntil: 0, checkpoints: { returnLanePause: pause } }));
    const next = (await claimGenerationJob('13', input, 'policy', now + 1000))!;
    expect(next.checkpoints.priorBriefFailures).toBeUndefined();
    const prior = next.checkpoints.priorReturnLanePauseAt as number;
    expect(prior).toBe(now);
    expect(returnLanePause([first, second], [], now + 1000, prior)).toBeUndefined();
    const third = { ...first, id: '3', priorWinningPostId: '12438', quarantinedAt: new Date(now + 1000).toISOString() };
    expect(returnLanePause([first, second, third], [], now + 1000, prior)?.quarantinedTweetIds).toEqual(['1', '2', '3']);
  });

  it('never spends a queued sibling or a live reserve as a failure', () => {
    const job: GenerationJob = { input: { durableGeneration: true }, status: 'failed', id: 'old', createdAt: now,
      version: 'durable-original-2', policy: 'policy', expiresAt: now + 86400000, owner: null,
      leaseUntil: 0, nextAttemptAt: now, stage: 'copy_judgment', failures: 1,
      blocker: 'copy_judgment_invalid_assessment', checkpoints: {
        subjects_ready: [{ id: 'spent', sourceLane: 'banger_return' }, { id: 'failed' },
          { id: 'directed', ownerSteeringId: 'owner', sourceLane: 'banger_return' }],
        queuedIdeas: ['winner'], ideas_ready: [{ id: 'winner', briefId: 'spent' }],
      } };
    expect(nextBriefFailures(job, now).map(row => row.briefId)).toEqual(['failed']);
    expect(returnLanePause([], nextBriefFailures(job, now), now)).toBeUndefined();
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
