import { buildHumanBaseline, withEditorialProvenance } from '@/lib/human-spread';
import * as learningEvidence from '@/lib/learning-evidence';
import { normalizeSourceBrief } from '@/lib/source-brief';
import { normalizeCandidateDisposition } from '@/lib/candidate-disposition';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mutateRemoteValue } from '@/lib/kv-atomic';
import { isMaturePerformance } from '@/lib/performance-signals';
import { deriveMaturePerformanceRewards } from '@/lib/performance-rewards';
import { computeActionRewards, computeEarlyVelocityScore } from '@/lib/virality-signals';
import { normalizeHandle } from '@/lib/primary-account';
import { getGeneratedPublishIssue } from '@/lib/generation-origin';
import { hasCurrentProductionEditorialReceipt } from '@/lib/original-assessment-receipt';
import { editorialTweet } from './fixtures/original-editorial-receipt';

const storageCode = ts.transpileModule(readFileSync('lib/kv-storage.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function decode(value: unknown): any {
  if (typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); } catch { return value; }
}

// An atomic Redis server double shared by separate JS globals/module caches.
// Barriers force the stale pre-image which same-process Promise.all misses.
function redisServer() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const lists = new Map<string, any[]>();
  const sets = new Map<string, Set<string>>();
  const expiry = new Map<string, number>();
  let barrierKey = '';
  let barrierReads = 0;
  let releaseBarrier = () => {};
  let barrier = Promise.resolve();
  let loseResponseFor = '';
  let conflicts = 0;
  const purge = (key: string) => {
    if (expiry.has(key) && Date.now() >= expiry.get(key)!) { strings.delete(key); expiry.delete(key); }
  };
  const server = {
    strings, hashes, lists,
    conflicts: () => conflicts,
    race(key: string) { barrierKey = key; barrierReads = 0; barrier = new Promise((resolve) => { releaseBarrier = resolve; }); },
    loseNextResponse(marker: string) { loseResponseFor = marker; },
    async get(key: string) { purge(key); return decode(strings.get(key)); },
    async exists(key: string) { purge(key); return Number(strings.has(key) || hashes.has(key) || lists.has(key) || sets.has(key)); },
    async incr(key: string) { const value = Number(strings.get(key) || 0) + 1; strings.set(key, String(value)); return value; },
    async set(key: string, value: unknown) { strings.set(key, JSON.stringify(value)); return 'OK'; },
    async sadd(key: string, ...members: string[]) {
      const set = sets.get(key) || new Set<string>();
      members.forEach((member) => set.add(member));
      sets.set(key, set);
    },
    async smembers(key: string) { return Array.from(sets.get(key) || []); },
    async hset(key: string, value: Record<string, unknown>) {
      hashes.set(key, { ...hashes.get(key), ...Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, typeof entry === 'string' ? entry : JSON.stringify(entry ?? null)])) });
    },
    async hgetall(key: string) {
      const value = hashes.get(key);
      // Match Upstash HGETALL's guard against precision loss in numeric strings.
      return value ? Object.fromEntries(Object.entries(value).map(([field, entry]) => [field,
        !Number.isNaN(Number(entry)) && !Number.isSafeInteger(Number(entry)) ? entry : decode(entry),
      ])) : null;
    },
    async lpush(key: string, ...values: string[]) { lists.set(key, [...values, ...(lists.get(key) || [])]); },
    async ltrim(key: string, start: number, stop: number) { lists.set(key, (lists.get(key) || []).slice(start, stop === -1 ? undefined : stop + 1)); },
    async lrange(key: string, start: number, stop: number) { return (lists.get(key) || []).slice(start, stop === -1 ? undefined : stop + 1); },
    async eval(script: string, keys: string[], args: string[]) {
      keys.forEach(purge);
      if (script.includes('clawfable:cas-read:v1')) {
        const result = [args[0] === 'hash' ? Object.entries(hashes.get(keys[0]) || {}).flat() : strings.get(keys[0]) || false, strings.get(keys[1]) || '0'];
        if (keys[0] === barrierKey && barrierReads < 2) {
          barrierReads += 1;
          if (barrierReads === 2) releaseBarrier();
          await barrier;
        }
        return result;
      }
      let result: number;
      if (script.includes('clawfable:cas-commit:v1')) {
        if (strings.has(keys[2])) return 2;
        if ((strings.get(keys[1]) || '0') !== args[0]) { conflicts += 1; return 0; }
        if (args[1] === 'hash') hashes.set(keys[0], { ...hashes.get(keys[0]), ...JSON.parse(args[2]) });
        else strings.set(keys[0], args[2]);
        strings.set(keys[1], String(Number(strings.get(keys[1]) || 0) + 1));
        strings.set(keys[2], '1'); expiry.set(keys[2], Date.now() + 3_600_000);
        result = 1;
      } else if (script.includes('COMPARE') || script.includes('local ok, value = pcall')) {
        if (String(decode(strings.get(keys[0]))?.[args[0]] || '') !== args[1]) return 0;
        strings.delete(keys[0]); result = 1;
      } else throw new Error('Unexpected Redis script');
      if (loseResponseFor && script.includes(loseResponseFor)) {
        loseResponseFor = '';
        throw new Error('Connection lost after Redis committed');
      }
      return result;
    },
  };
  return server;
}

function independentStorage(server: ReturnType<typeof redisServer>): typeof import('@/lib/kv-storage') {
  const module = { exports: {} };
  const dependencies: Record<string, unknown> = {
    '@vercel/kv': { kv: server }, './kv-atomic': { mutateRemoteValue },
    'node:async_hooks': { AsyncLocalStorage },
    './performance-signals': { isMaturePerformance },
    './learning-evidence': learningEvidence,
    './performance-rewards': { deriveMaturePerformanceRewards },
    './human-spread': { withEditorialProvenance },
    './virality-signals': { computeActionRewards, computeEarlyVelocityScore },
    './primary-account': { normalizeHandle },
    './source-brief': { normalizeSourceBrief },
    './candidate-disposition': { normalizeCandidateDisposition },
  };
  vm.runInNewContext(storageCode, {
    module, exports: module.exports, require: (name: string) => dependencies[name] || {},
    process: { env: { KV_REST_API_URL: 'https://mock.invalid' } }, crypto: webcrypto, Date, console, structuredClone,
  });
  return module.exports as typeof import('@/lib/kv-storage');
}

async function seedExperiment(server: ReturnType<typeof redisServer>, storage: ReturnType<typeof independentStorage>) {
  await storage.createDraftExperiment('a1', { id: 'exp-1', tweetId: 'tweet-1' } as any);
  await server.hset('tweet:tweet-1', { id: 'tweet-1', agentId: 'a1', content: 'A measured observation.', status: 'draft',
    type: 'original', draftExperimentId: 'exp-1', createdAt: new Date().toISOString() });
}

describe('storage across independent server instances', () => {
  it('persists a queued operator edit without a generated posture and keeps its exact parent ID', async () => {
    const server = redisServer(), storage = independentStorage(server);
    const write = vi.spyOn(server, 'hset');
    const child = await storage.createTweet({
      agentId: '13', type: 'original', status: 'queued', content: 'An operator revision.',
      topic: 'consumer', xTweetId: null, quoteTweetId: null, quoteTweetAuthor: null, scheduledAt: null,
      contentProvenance: 'operator_written', generationSurface: 'original', parentTweetId: '13102',
    });
    // The Redis double would otherwise silently serialize undefined as "null".
    const fields = write.mock.calls.find(([key]) => key === 'tweet:' + child.id)![1];
    expect(Object.keys(fields).filter(key => fields[key] === undefined)).toEqual([]);
    expect((await server.hgetall('tweet:' + child.id))?.parentTweetId).toBe(13102);
    const reader = independentStorage(server);
    expect(await reader.getQueuedTweets('13')).toMatchObject([{ id: child.id, parentTweetId: '13102' }]);
    expect(await reader.getTweet(child.id, { fresh: true })).toMatchObject({ parentTweetId: '13102' });
  });

  afterEach(() => vi.useRealTimers());

  it('preserves a full X user ID when normalizing legacy user hashes', async () => {
    const server = redisServer();
    const userId = '1777777777777777777';
    await server.hset(`user:${userId}`, { id: userId, username: 'exactidowner', name: 'Owner',
      createdAt: '2026-09-01T00:00:00.000Z', billingStatus: 'active', lastPaidAmountCents: 4900 });
    const storage = independentStorage(server);
    expect(await storage.getUser(userId)).toEqual({
      id: userId,
      username: 'exactidowner',
      name: 'Owner',
      createdAt: '2026-09-01T00:00:00.000Z',
    });
  });

  it.each(['12583', 'timeline:2137455036133163472', null])('retains the original winner reference %s on all Redis reads', async priorWinningPostId => {
    const server = redisServer(), storage = independentStorage(server);
    const queued = editorialTweet({ id: '13098', priorWinningPostId });
    await server.hset('tweet:13098', queued as any);
    await server.lpush('agent:13:queue', '13098');
    await server.lpush('agent:13:tweets', '13098');
    if (priorWinningPostId === '12583') expect((await server.hgetall('tweet:13098'))?.priorWinningPostId).toBe(12583);
    const reads = [await storage.getTweet('13098', { fresh: true }),
      ...(await storage.getQueuedTweets('13')), ...(await storage.getTweets('13'))];
    expect(reads).toHaveLength(3);
    for (const read of reads) {
      expect(read.priorWinningPostId).toBe(priorWinningPostId);
      expect(read.assessmentReceipt).toEqual(queued.assessmentReceipt);
    }
  });

  it('normalizes numeric account IDs from KV without invalidating the bound editorial receipt', async () => {
    const server = redisServer(), storage = independentStorage(server);
    const approved = editorialTweet({ id: '12409' });
    await server.hset('tweet:12409', approved as any);
    await server.lpush('agent:13:queue', '12409');
    await server.lpush('agent:13:tweets', '12409');
    expect((await server.hgetall('tweet:12409'))?.agentId).toBe(13);
    const reads = [await storage.getTweet('12409', { fresh: true }),
      ...(await storage.getQueuedTweets('13')), ...(await storage.getTweets('13'))];
    expect(reads).toHaveLength(3);
    for (const tweet of reads) {
      expect(tweet.agentId).toBe('13');
      expect(tweet.assessmentReceipt).toEqual(approved.assessmentReceipt);
      expect(hasCurrentProductionEditorialReceipt(tweet)).toBe(true);
      expect(getGeneratedPublishIssue(tweet, { agentId: '13', accountHandle: 'geoffwoo' })).toBeNull();
      expect(getGeneratedPublishIssue(tweet, { agentId: '14', accountHandle: 'geoffwoo' })).toContain('another account');
    }
    await server.hset('tweet:12409', { agentId: '14' });
    const differentAccount = await storage.getTweet('12409', { fresh: true });
    expect(differentAccount.agentId).toBe('14');
    expect(hasCurrentProductionEditorialReceipt(differentAccount)).toBe(false);
  });

  it('bypasses a warmed queue hash when a different server changes the draft before version capture', async () => {
    const server = redisServer(), reader = independentStorage(server);
    await server.hset('tweet:queued-1', { id: 'queued-1', agentId: 'a1', content: 'Old queued copy', status: 'queued' });
    await server.lpush('agent:a1:queue', 'queued-1');
    const [candidate] = await reader.getQueuedTweets('a1');
    await server.hset('tweet:queued-1', { content: 'New operator copy', status: 'draft' });
    await server.incr('agent:a1:queue:version');
    const before = await reader.getQueueVersion('a1');
    expect(await reader.getTweet(candidate.id)).toMatchObject({ content: 'Old queued copy', status: 'queued' });
    expect(await reader.getTweet(candidate.id, { fresh: true })).toMatchObject({ content: 'New operator copy', status: 'draft' });
    expect(await reader.getQueueVersion('a1')).toBe(before);
  });

  it('finds a durable candidate hash after interrupted index writes and distinguishes pointer-only reservations', async () => {
    const server = redisServer(), storage = independentStorage(server);
    const candidate = editorialTweet({ id: '123', generationRunId: 'generation-job-test' });
    const key = 'agent:13:ai:candidate-tweet:' + candidate.draftCandidateId;
    expect(await storage.getPersistedGenerationCandidate('13', candidate)).toBeNull();
    await server.set(key, { id: candidate.id });
    expect(await storage.getPersistedGenerationCandidate('13', candidate)).toBeNull();
    await server.hset('tweet:123', candidate as unknown as Record<string, unknown>);
    const found = await storage.getPersistedGenerationCandidate('13', candidate);
    expect(found).toMatchObject({ id: '123', content: candidate.content });
    await storage.repairTweetIndexes(found!);
    expect((await storage.getTweets('13')).map(t => t.id)).toEqual(['123']);
    expect((await storage.getQueuedTweets('13')).map(t => t.id)).toEqual(['123']);
    // Includes data created before the candidate-to-tweet key existed.
    server.strings.delete(key);
    expect(await storage.getPersistedGenerationCandidate('13', candidate)).toMatchObject({ id: '123' });
    await server.set(key, { id: 'other' });
    await expect(storage.getPersistedGenerationCandidate('13', candidate, found)).rejects.toThrow('candidate_persistence_mismatch');
  });

  it('fails closed on a foreign durable candidate or unreadable canonical record', async () => {
    const server = redisServer(), storage = independentStorage(server);
    const candidate = editorialTweet({ id: '123', generationRunId: 'generation-job-test' });
    await server.set('agent:13:ai:candidate-tweet:' + candidate.draftCandidateId, { id: candidate.id });
    await server.hset('tweet:123', { ...candidate, agentId: 'different' });
    await expect(storage.getPersistedGenerationCandidate('13', candidate)).rejects.toThrow('candidate_persistence_mismatch');
    await server.hset('tweet:123', { agentId: '13', content: 'different' });
    await expect(storage.getPersistedGenerationCandidate('13', candidate)).rejects.toThrow('candidate_persistence_mismatch');
    server.hgetall = async () => { throw new Error('read unavailable'); };
    await expect(storage.getPersistedGenerationCandidate('13', candidate)).rejects.toThrow('read unavailable');
  });

  it('preserves both outcome events when two servers read the same old array', async () => {
    const server = redisServer();
    const left = independentStorage(server), right = independentStorage(server);
    server.race('agent:a1:outcome_events');
    await Promise.all([
      left.addOutcomeEvent('a1', { eventType: 'approved_without_edit', source: 'manual', idempotencyKey: 'approval' }),
      right.addOutcomeEvent('a1', { eventType: 'deleted_from_queue', source: 'manual', idempotencyKey: 'deletion' }),
    ]);
    expect((await left.getOutcomeEvents('a1')).map((entry) => entry.idempotencyKey).sort()).toEqual(['approval', 'deletion']);
    expect(server.conflicts()).toBeGreaterThan(0);
  });

  it('does not duplicate an event when the successful CAS response is lost', async () => {
    const server = redisServer(), storage = independentStorage(server);
    server.loseNextResponse('clawfable:cas-commit:v1');
    await storage.addOutcomeEvent('a1', { eventType: 'approved_without_edit', source: 'manual', idempotencyKey: 'stable-op' });
    expect(await storage.getOutcomeEvents('a1')).toHaveLength(1);
  });

  it('does not replay an obsolete transition over another writer after losing its response', async () => {
    const server = redisServer();
    const originalEval = server.eval.bind(server);
    let interleaved = false;
    server.eval = async (script, keys, args) => {
      const result = await originalEval(script, keys, args);
      if (script.includes('clawfable:cas-commit:v1') && !interleaved) {
        interleaved = true;
        await mutateRemoteValue(server, 'candidate-state', 'json', () => ({ value: { status: 'posted' }, result: 'later' }));
        throw new Error('Lost earlier successful response');
      }
      return result;
    };
    expect(await mutateRemoteValue(server, 'candidate-state', 'json', () => ({ value: { status: 'queued' }, result: 'original' }))).toBe('original');
    expect(await server.get('candidate-state')).toEqual({ status: 'posted' });
  });

  it('retains distinct feedback and projects the aggregate reward once across servers', async () => {
    const server = redisServer();
    const left = independentStorage(server), right = independentStorage(server);
    await seedExperiment(server, left);
    server.race('agent:a1:signals');
    await Promise.all([
      left.addLearningSignal('a1', { tweetId: 'tweet-1', signalType: 'approved_without_edit', surface: 'queue', rewardDelta: 0.5 }),
      right.addLearningSignal('a1', { tweetId: 'tweet-1', signalType: 'taste_less_like_this', surface: 'queue', rewardDelta: -0.2 }),
    ]);
    expect(await left.getLearningSignals('a1')).toHaveLength(2);
    expect((await left.getDraftExperiment('exp-1'))?.immediateReward).toBe(0.3);
    expect(server.conflicts()).toBeGreaterThan(0);
    await right.addLearningSignal('a1', { tweetId: 'tweet-1', signalType: 'approved_without_edit', surface: 'queue', rewardDelta: 0.5 });
    left.resetReadCache();
    expect((await left.getDraftExperiment('exp-1'))?.immediateReward).toBe(0.3);
  });

  it('preserves concurrent status changes to different draft candidates', async () => {
    const server = redisServer(), left = independentStorage(server), right = independentStorage(server);
    const createdAt = new Date().toISOString();
    await left.upsertDraftCandidates('a1', ['draft-a', 'draft-b'].map((id) => ({ id, createdAt, status: 'generated' } as any)));
    server.race('agent:a1:draft_candidates:v2');
    await Promise.all([left.updateDraftCandidate('a1', 'draft-a', { status: 'quarantined' }), right.updateDraftCandidate('a1', 'draft-b', { status: 'rejected' })]);
    expect((await left.getDraftCandidates('a1')).map((entry) => entry.status).sort()).toEqual(['quarantined', 'rejected']);
  });

  it('keeps the canonical same-millisecond correction when reward effects race', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-04T00:00:00.000Z'));
    const server = redisServer(), left = independentStorage(server), right = independentStorage(server);
    await seedExperiment(server, left);
    server.race('agent:a1:signals');
    await Promise.all([
      left.addLearningSignal('a1', { tweetId: 'tweet-1', signalType: 'approved_without_edit', surface: 'queue', rewardDelta: 0.5 }),
      right.addLearningSignal('a1', { tweetId: 'tweet-1', signalType: 'approved_without_edit', surface: 'queue', rewardDelta: 0.2 }),
    ]);
    const canonical = await left.getLearningSignals('a1');
    expect(canonical).toHaveLength(1);
    expect(canonical[0].storageRevision).toBe(2);
    expect(canonical[0].rewardDelta).toBe(0.2);
    expect((await left.getDraftExperiment('exp-1'))?.immediateReward).toBe(0.2);
    left.resetReadCache();
    const outcome = (await left.getOutcomeEvents('a1')).find((entry) => entry.source === 'learning_signal');
    expect(outcome?.rewardDelta).toBe(0.2);
    expect(outcome?.metadata?.storageRevision).toBe(2);
  });

  it('keeps refresh receipts distinct, neutral and idempotent across writers and replay', async () => {
    const server = redisServer(), storage = independentStorage(server), other = independentStorage(server);
    await seedExperiment(server, storage);
    const archive = { tweetId: 'tweet-1', signalType: 'deleted_from_queue' as const, surface: 'queue' as const,
      rewardDelta: -0.2, metadata: { softArchive: true }, reason: 'Queue refresh' };
    const first = await storage.addLearningSignal('a1', archive);
    expect(await storage.getDraftExperiment('exp-1')).toMatchObject({
      status: 'generated', immediateReward: null, lastSignalType: null, completedAt: null,
    });
    const owner = await other.addLearningSignal('a1', { ...archive, rewardDelta: -0.75, reason: 'Too generic',
      metadata: { userProvidedReason: true } });
    const retry = await storage.addLearningSignal('a1', archive);
    expect(first.id).toBe(retry.id);
    expect(owner.id).not.toBe(first.id);
    storage.resetReadCache();
    expect(await storage.getLearningSignals('a1')).toHaveLength(2);
    expect((await storage.getOutcomeEvents('a1')).filter(r => r.source === 'learning_signal')).toHaveLength(2);
    for (let n = 0; n < 2; n++) {
      await storage.replayDerivedExperimentRewards('a1');
      expect(await storage.getDraftExperiment('exp-1')).toMatchObject({
        status: 'rejected', immediateReward: -0.75, lastSignalType: 'deleted_from_queue', outcomeNotes: ['Too generic'],
      });
    }
  });

  it('repairs an archived projection even when the legacy compact receipt lost its marker', async () => {
    const server = redisServer(), storage = independentStorage(server);
    await seedExperiment(server, storage);
    const createdAt = '2026-09-02T00:00:00.000Z';
    const reason = 'Archived in an operator-initiated full queue refresh; softer than a targeted per-draft deletion.';
    const receipt = { id: 'old-refresh', tweetId: 'tweet-1', signalType: 'deleted_from_queue', createdAt, rewardDelta: -0.2, reason };
    await storage.updateDraftExperiment('exp-1', { immediateReward: -0.2, status: 'rejected', completedAt: createdAt,
      lastSignalType: 'deleted_from_queue', outcomeNotes: [reason] });
    await server.hset('experiment:exp-1', { _rewardSignals: JSON.stringify([receipt]) });
    const expected = { status: 'generated', immediateReward: 0, totalReward: 0, lastSignalType: null, outcomeNotes: [], completedAt: null };
    expect(await storage.getDraftExperiment('exp-1')).toMatchObject(expected);
    await storage.replayDerivedExperimentRewards('a1');
    expect(await storage.getDraftExperiment('exp-1')).toMatchObject(expected);
    expect(await storage.getLearningSignals('a1')).toEqual([]);
  });

  it('replays genuine approval rather than a later system rejection and preserves raw evidence', async () => {
    const server = redisServer(), storage = independentStorage(server);
    await seedExperiment(server, storage);
    const createdAt = '2026-09-02T00:00:00.000Z';
    const old = { id: 'refresh', tweetId: 'tweet-1', signalType: 'deleted_from_queue', rewardDelta: -0.2,
      createdAt, reason: 'Maintenance', metadata: { softArchive: true } };
    await storage.updateDraftExperiment('exp-1', { immediateReward: -0.2, status: 'rejected', completedAt: createdAt,
      lastSignalType: 'deleted_from_queue', outcomeNotes: ['Maintenance'] });
    await server.hset('experiment:exp-1', { _rewardSignals: JSON.stringify([{ ...old, metadata: {} }]) });
    const key = 'agent:a1:signals';
    await server.set(key, [old, { id: 'owner', tweetId: 'tweet-1', signalType: 'approved_without_edit',
      createdAt: '2026-09-01T00:00:00.000Z', rewardDelta: 0.6 }]);
    const original = server.strings.get(key);
    await storage.replayDerivedExperimentRewards('a1');
    expect(await storage.getDraftExperiment('exp-1')).toMatchObject({ status: 'approved', immediateReward: 0.6,
      lastSignalType: 'approved_without_edit', completedAt: null, outcomeNotes: [] });
    expect(server.strings.get(key)).toBe(original);
  });

  it('replays only valid retained evidence and refuses immature or older final rewards', async () => {
    const server = redisServer(), storage = independentStorage(server);
    await seedExperiment(server, storage);
    await storage.updateDraftExperiment('exp-1', { immediateReward: -1, finalReward: 0.9,
      performanceLift: 0.9, status: 'deleted', completedAt: '2026-09-02T00:00:00.000Z' });
    const signalKey = 'agent:a1:signals';
    server.strings.set(signalKey, JSON.stringify([
      { id: 'uncertain', tweetId: 'tweet-1', signalType: 'deleted_from_x', inferred: true, rewardDelta: -1, createdAt: '2026-09-02T00:00:00.000Z' },
      { id: 'approved', tweetId: 'tweet-1', signalType: 'approved_without_edit', rewardDelta: 0.4, createdAt: '2026-09-01T00:00:00.000Z' },
    ]));
    const performance = { tweetId: 'tweet-1', xTweetId: 'x-1', draftExperimentId: 'exp-1',
      content: 'A measured observation.', postedAt: '2026-09-01T00:00:00.000Z', checkedAt: '2026-09-01T02:00:00.000Z',
      likes: 10, retweets: 2, replies: 3, impressions: 1000, engagementRate: 0.015,
      actionRewards: { total: 0.9, qualityAdjustedGrowthReward: 0.9 } } as any;
    await storage.addPerformanceEntry('a1', performance);
    const rawSignals = server.strings.get(signalKey);
    const rawHistory = [...server.lists.get('agent:a1:performance')!];
    expect(await storage.replayDerivedExperimentRewards('a1')).toEqual({ experimentsUpdated: 1 });
    expect(await storage.getDraftExperiment('exp-1')).toMatchObject({ immediateReward: 0.4,
      finalReward: null, performanceLift: null, completedAt: null, status: 'approved' });
    await storage.replayDerivedExperimentRewards('a1');
    expect((await storage.getDraftExperiment('exp-1'))?.immediateReward).toBe(0.4);
    expect(server.strings.get(signalKey)).toBe(rawSignals);
    expect(server.lists.get('agent:a1:performance')).toEqual(rawHistory);

    await storage.addPerformanceEntry('a1', { ...performance, checkedAt: '2026-09-03T00:00:00.000Z',
      actionRewards: { total: 0.6, qualityAdjustedGrowthReward: 0.6 } });
    await storage.addPerformanceEntry('a1', { ...performance, checkedAt: '2026-09-02T00:00:00.000Z' });
    await storage.addPerformanceEntry('a1', performance);
    expect(await storage.getDraftExperiment('exp-1')).toMatchObject({ finalReward: 0.6, totalReward: 1, status: 'measured' });
  });

  it('repairs cached mature rewards against the current measured baseline without changing raw history', async () => {
    const server = redisServer(), storage = independentStorage(server);
    await seedExperiment(server, storage);
    const target = { source: 'autopilot', tweetId: 'tweet-1', xTweetId: 'x-1', draftExperimentId: 'exp-1',
      content: 'A measured observation.', postedAt: '2026-09-01T00:00:00.000Z', checkedAt: '2026-09-02T00:00:00.000Z',
      likes: 10, retweets: 2, replies: 1, quotes: 0, bookmarks: 0, impressions: 1000, engagementRate: 1.3,
      actionRewards: { total: 0.95, qualityAdjustedGrowthReward: 0.95 }, qualityAdjustedGrowthScore: 99 } as any;
    const baselineRows = ['baseline-1', 'baseline-2', 'baseline-3'].map((id) => ({
      ...target, source: 'manual', tweetId: id, xTweetId: id, draftExperimentId: undefined,
      content: 'The factory closes at five on Fridays. ' + id, likes: 100, retweets: 20, quotes: 10, bookmarks: 5,
    }));
    await storage.saveVoiceCorpusSnapshot('a1', { agentId: 'a1', snapshotId: 'corpus', entries: baselineRows.map(row =>
      ({ ...row, provenance: 'operator_composed', dispositions: [] })) } as any);
    for (const entry of [target, ...baselineRows]) await storage.addPerformanceEntry('a1', entry);
    expect((await storage.getDraftExperiment('exp-1'))?.finalReward).toBe(0.95);
    const rawHistory = [...server.lists.get('agent:a1:performance')!];
    const reference = buildHumanBaseline(baselineRows.map(row => ({ ...row, authorshipProvenance: 'operator_composed' })));
    expect(reference.sampleCount).toBe(3);
    const expectedRewards = computeActionRewards(target, reference);
    const expectedReward = Number(expectedRewards.qualityAdjustedGrowthReward.toFixed(3));
    expect(expectedReward).not.toBe(0.95);

    await storage.replayDerivedExperimentRewards('a1');

    expect(await storage.getDraftExperiment('exp-1')).toMatchObject({
      finalReward: expectedReward, performanceLift: expectedReward, totalReward: expectedReward,
      actionRewards: expectedRewards, status: 'measured', completedAt: target.checkedAt,
    });
    expect(server.lists.get('agent:a1:performance')).toEqual(rawHistory);
    expect((await storage.getPerformanceHistory('a1')).find((entry) => entry.tweetId === 'tweet-1')).toMatchObject({
      actionRewards: { qualityAdjustedGrowthReward: 0.95 }, qualityAdjustedGrowthScore: 99,
    });
  });

  it('preserves a backdated signal committed after the replay input snapshot', async () => {
    const server = redisServer(), replay = independentStorage(server), writer = independentStorage(server);
    await seedExperiment(server, replay);
    const originalLrange = server.lrange.bind(server);
    let interleaved = false;
    server.lrange = async (key, start, stop) => {
      if (key === 'agent:a1:performance' && !interleaved) {
        interleaved = true;
        await writer.addLearningSignal('a1', { tweetId: 'tweet-1', signalType: 'approved_without_edit', surface: 'queue',
          rewardDelta: 0.4, createdAt: new Date(Date.now() - 86_400_000).toISOString() });
      }
      return originalLrange(key, start, stop);
    };
    await replay.replayDerivedExperimentRewards('a1');
    replay.resetReadCache();
    expect((await replay.getDraftExperiment('exp-1'))?.immediateReward).toBe(0.4);
  });

  it('preserves a mature checkpoint projected after the replay history snapshot', async () => {
    const server = redisServer(), replay = independentStorage(server), writer = independentStorage(server);
    await seedExperiment(server, replay);
    const originalLrange = server.lrange.bind(server);
    let interleaved = false;
    server.lrange = async (key, start, stop) => {
      const snapshot = await originalLrange(key, start, stop);
      if (key === 'agent:a1:performance' && !interleaved) {
        interleaved = true;
        await writer.addPerformanceEntry('a1', { tweetId: 'tweet-1', xTweetId: 'x-1', draftExperimentId: 'exp-1',
          postedAt: '2026-09-01T00:00:00.000Z', checkedAt: '2026-09-02T00:00:00.000Z',
          likes: 10, retweets: 2, replies: 1, impressions: 1000, engagementRate: 0.013,
          actionRewards: { total: 0.6, qualityAdjustedGrowthReward: 0.6 } } as any);
      }
      return snapshot;
    };
    await replay.replayDerivedExperimentRewards('a1');
    replay.resetReadCache();
    expect(await replay.getDraftExperiment('exp-1')).toMatchObject({ finalReward: 0.6, status: 'measured' });
  });

  it('archives pre-upgrade accepted edits before an operational write prunes the old event ring', async () => {
    const server = redisServer(), storage = independentStorage(server);
    const edit = { id: 'legacy-edit', agentId: 'a1', tweetId: '1', surface: 'queue', signalType: 'edited_before_queue',
      createdAt: '2025-01-01T00:00:00Z', rewardDelta: .4,
      metadata: { acceptedEdit: true, originalDraft: 'Old line.', editedDraft: 'An accepted operator revision.' } };
    await server.set('agent:a1:signals', [edit]);
    await storage.addLearningSignal('a1', { surface: 'cron', signalType: 'x_post_succeeded', rewardDelta: 0, tweetId: '2' });
    expect(await storage.getLearningSignals('a1')).toHaveLength(1);
    expect(await server.get('agent:a1:accepted-edits')).toEqual([edit]);
    expect(await independentStorage(server).getEditorialLearningSignals('a1')).toContainEqual(edit);
  });

  it('preserves an owner SOUL edit committed while another instance is applying a weekly update', async () => {
    const server = redisServer(), owner = independentStorage(server), weekly = independentStorage(server);
    const key = 'agent:13', core = '# Original owner voice\r\n', edited = '# New owner words\r\n  ';
    const proposed = core + '\r\n## LEARNED VOICE & VIRALITY EDGE (auto-updated weekly)\r\nUse short openings.';
    await server.hset(key, { id: '13', handle: 'geoffwoo', soulMd: core, soulSummary: 'Owner', createdAt: '2026-12-01' });
    await server.sadd('agents', '13');
    let release!: () => void, started!: () => void;
    const pendingWrite = new Promise<void>(resolve => { started = resolve; });
    const releaseWrite = new Promise<void>(resolve => { release = resolve; });
    const evaluate = server.eval.bind(server);
    server.eval = async (script, keys, args) => {
      if (keys[0] === key && script.includes('clawfable:cas-commit:v1') && JSON.parse(args[2]).soulMd === proposed) {
        started();
        await releaseWrite;
      }
      return evaluate(script, keys, args);
    };
    const evolution = weekly.updateSoulIfCurrent('13', core, proposed, 'Weekly update');
    await pendingWrite;
    try { await owner.updateAgent('13', { soulMd: edited, soulSummary: 'Owner revision' }); }
    finally { release(); }
    await expect(evolution).rejects.toThrow('owner_soul_changed_during_evolution');
    expect(server.conflicts()).toBe(1);
    expect(await owner.getAgent('13')).toMatchObject({ soulMd: edited, soulSummary: 'Owner revision' });
  });

  it('preserves concurrent protocol updates across independent instances without clobbering enabled or lastPostedAt', async () => {
    const server = redisServer(), pauser = independentStorage(server), cron = independentStorage(server);
    await pauser.updateProtocolSettings('13', { enabled: true, postsPerDay: 4, lastPostedAt: null });
    server.race('agent:13:protocol');
    const [paused, stamped] = await Promise.all([
      pauser.updateProtocolSettings('13', { enabled: false }),
      cron.updateProtocolSettings('13', { lastPostedAt: '2026-12-01T12:00:00.000Z' }),
    ]);
    const final = await pauser.getProtocolSettings('13');
    expect(final.enabled).toBe(false);
    expect(final.postsPerDay).toBe(4);
    expect(final.lastPostedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(paused.enabled).toBe(false);
    expect(stamped.lastPostedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(server.conflicts()).toBeGreaterThanOrEqual(1);
  });
});
