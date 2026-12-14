import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildHumanBaseline } from '@/lib/human-spread';
import { computeActionRewards } from '@/lib/virality-signals';

const mocks = vi.hoisted(() => ({
  createTweet: vi.fn(),
  getAgentOwnerId: vi.fn(),
  getTweets: vi.fn(),
  getPerformanceHistory: vi.fn(),
  getVoiceCorpusSnapshot: vi.fn(),
  addPerformanceEntry: vi.fn(),
  getLearnings: vi.fn(),
  saveLearnings: vi.fn(),
  getAnalysis: vi.fn(),
  getProtocolSettings: vi.fn(),
  updateProtocolSettings: vi.fn(),
  saveAnalysis: vi.fn(),
  addPostLogEntry: vi.fn(),
  getPostLog: vi.fn(),
  getRecentMentions: vi.fn(),
  updateTweet: vi.fn(),
  saveFeedback: vi.fn(),
  addLearningSignal: vi.fn(),
  getManualExampleCuration: vi.fn(),
  getLearningSignals: vi.fn(),
  invalidateAgentConnection: vi.fn(),
  saveViralityPostmortems: vi.fn(),
  backfillAudienceVoiceComplaints: vi.fn(),
  getFollowerSnapshots: vi.fn(),
  addFollowerSnapshot: vi.fn(),
  getUserTimeline: vi.fn(),
  getDeepTimeline: vi.fn(),
  decodeKeys: vi.fn(),
  getFollowing: vi.fn(),
  getAccountPublicMetrics: vi.fn(),
  lookupTweetAvailability: vi.fn(),
  analyzeAccount: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class AnthropicMock {
    messages = {
      create: vi.fn(async () => ({
        content: [{ type: 'text', text: 'ok' }],
      })),
    };
  },
}));

vi.mock('@/lib/kv-storage', () => ({
  createTweet: mocks.createTweet,
  getAgentOwnerId: mocks.getAgentOwnerId,
  getTweets: mocks.getTweets,
  getPerformanceHistory: mocks.getPerformanceHistory,
  getVoiceCorpusSnapshot: mocks.getVoiceCorpusSnapshot,
  addPerformanceEntry: mocks.addPerformanceEntry,
  getLearnings: mocks.getLearnings,
  saveLearnings: mocks.saveLearnings,
  getAnalysis: mocks.getAnalysis,
  getProtocolSettings: mocks.getProtocolSettings,
  updateProtocolSettings: mocks.updateProtocolSettings,
  saveAnalysis: mocks.saveAnalysis,
  addPostLogEntry: mocks.addPostLogEntry,
  getPostLog: mocks.getPostLog,
  getRecentMentions: mocks.getRecentMentions,
  updateTweet: mocks.updateTweet,
  saveFeedback: mocks.saveFeedback,
  addLearningSignal: mocks.addLearningSignal,
  getManualExampleCuration: mocks.getManualExampleCuration,
  getLearningSignals: mocks.getLearningSignals,
  invalidateAgentConnection: mocks.invalidateAgentConnection,
  saveViralityPostmortems: mocks.saveViralityPostmortems,
  backfillAudienceVoiceComplaints: mocks.backfillAudienceVoiceComplaints,
  getFollowerSnapshots: mocks.getFollowerSnapshots,
  addFollowerSnapshot: mocks.addFollowerSnapshot,
}));

vi.mock('@/lib/twitter-client', () => ({
  getUserTimeline: mocks.getUserTimeline,
  getDeepTimeline: mocks.getDeepTimeline,
  decodeKeys: mocks.decodeKeys,
  getFollowing: mocks.getFollowing,
  getAccountPublicMetrics: mocks.getAccountPublicMetrics,
  lookupTweetAvailability: mocks.lookupTweetAvailability,
}));

vi.mock('@/lib/analysis', () => ({
  analyzeAccount: mocks.analyzeAccount,
}));

import * as ai from '@/lib/ai';
import {
  captureFollowerSnapshotIfDue,
  checkPerformance,
  maybeReanalyze,
  shouldTrackPerformanceCheckpoint,
} from '@/lib/performance';
import { TwitterActionError } from '@/lib/twitter-debug';

describe('performance tracking X API failures', () => {
  const agent = {
    id: 'agent-performance',
    handle: 'debugbot',
    name: 'Debug Bot',
    soulMd: '# soul',
    soulSummary: null,
    apiKey: 'encoded-key',
    apiSecret: 'encoded-secret',
    accessToken: 'encoded-token',
    accessSecret: 'encoded-access-secret',
    isConnected: 1,
    xUserId: 'x-user-1',
    createdAt: '2026-04-07T12:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLAWFABLE_PRIMARY_AGENT_ID = agent.id;
    mocks.getAgentOwnerId.mockResolvedValue('owner-performance');
    mocks.decodeKeys.mockReturnValue({
      appKey: 'key',
      appSecret: 'secret',
      accessToken: 'token',
      accessSecret: 'access-secret',
    });
    mocks.getPerformanceHistory.mockResolvedValue([]);
    mocks.getVoiceCorpusSnapshot.mockResolvedValue(null);
    mocks.getFollowerSnapshots.mockResolvedValue([]);
    mocks.getTweets.mockResolvedValue([]);
    mocks.getPostLog.mockResolvedValue([]);
    mocks.getLearningSignals.mockResolvedValue([]);
    mocks.getProtocolSettings.mockResolvedValue({});
    mocks.getAnalysis.mockResolvedValue(null);
    mocks.addPostLogEntry.mockResolvedValue(undefined);
    mocks.invalidateAgentConnection.mockResolvedValue(undefined);
    mocks.saveAnalysis.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.CLAWFABLE_PRIMARY_AGENT_ID;
  });

  it('disconnects invalid credentials when timeline performance tracking is rejected', async () => {
    mocks.getUserTimeline.mockRejectedValue(new TwitterActionError({
      action: 'fetch_timeline_for_performance',
      statusCode: 401,
      title: 'Unauthorized',
      detail: 'Unauthorized',
    }));

    const tracked = await checkPerformance(agent as any);

    expect(tracked).toBe(0);
    expect(mocks.invalidateAgentConnection).toHaveBeenCalledWith(agent.id);
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      agent.id,
      expect.objectContaining({
        format: 'performance_timeline_error',
        topic: 'learning',
        source: 'cron',
        action: 'error',
        errorCode: 'x_invalid_credentials',
        reason: expect.stringContaining('X credentials rejected by X. Agent disconnected, reconnect in Settings.'),
      }),
    );
  });

  it('logs reset-aware rate limits without disconnecting the agent', async () => {
    mocks.getUserTimeline.mockRejectedValue(new TwitterActionError({
      action: 'fetch_timeline_for_performance',
      statusCode: 429,
      title: 'Too Many Requests',
      detail: 'Rate limit exceeded',
      rateLimit: { resetAt: '2026-04-07T12:20:00.000Z' },
    }));

    const tracked = await checkPerformance(agent as any);

    expect(tracked).toBe(0);
    expect(mocks.invalidateAgentConnection).not.toHaveBeenCalled();
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      agent.id,
      expect.objectContaining({
        format: 'performance_timeline_error',
        errorCode: 'x_rate_limit',
        reason: expect.stringContaining('X performance timeline read rate limited until 2026-04-07T12:20:00.000Z'),
      }),
    );
  });

  it('scores a new checkpoint against only matching owner measurements from the stored corpus', async () => {
    const postedAt = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const owner = { xTweetId: 'external-owner', tweetId: '', content: 'I bought the first three machines for my factory.',
      postedAt, checkedAt: new Date(Date.parse(postedAt) + 86400000).toISOString(),
      source: 'timeline', topic: 'manufacturing', format: 'observation',
      likes: 100, retweets: 4, replies: 0, impressions: 1000, quotes: 0, bookmarks: 0 };
    const target = { ...owner, xTweetId: 'new-1', content: 'A factory waits for its first paying customer.',
      checkedAt: postedAt, performanceCheckpoint: 'initial_15m' };
    mocks.getPerformanceHistory.mockResolvedValue([owner, target, { ...owner, xTweetId: 'unclassified', likes: 9999 }]);
    mocks.getVoiceCorpusSnapshot.mockResolvedValue({ agentId: agent.id, snapshotId: 'corpus',
      entries: [{ ...owner, provenance: 'attested_owner_external', dictionAuthorshipAttestationId: 'owner-statement', dispositions: [] }] });
    mocks.getUserTimeline.mockResolvedValue([{ id: target.xTweetId, text: target.content, createdAt: postedAt, likes: 30, retweets: 1, impressions: 350 }]);
    expect(await checkPerformance(agent as any)).toBe(1);
    const entry = mocks.addPerformanceEntry.mock.calls[0][1];
    const baseline = buildHumanBaseline([{ ...owner, source: 'timeline', authorshipProvenance: 'attested_owner_external',
      engagementRate: 10, wasViral: false }]);
    expect(entry.actionRewards).toEqual(computeActionRewards(entry, baseline));
    expect(entry.actionRewards).not.toEqual(computeActionRewards(entry, buildHumanBaseline([])));
  });

  it('retains historical classifications across later measurement checkpoints', async () => {
    const postedAt = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const text = 'A newly opened factory waits for its first paying customer.';
    const base = { xTweetId: 'external-1', content: text, postedAt, checkedAt: postedAt,
      performanceCheckpoint: 'initial_15m', source: 'timeline', topic: 'manufacturing', format: 'observation',
      likes: 1, retweets: 0, replies: 0, impressions: 100, quotes: 0, bookmarks: 0 };
    mocks.getPerformanceHistory.mockResolvedValue([{ ...base, topic: 'general', format: 'unknown',
      checkedAt: new Date(Date.parse(postedAt) + 1800_000).toISOString() }, base]);
    mocks.getUserTimeline.mockResolvedValue([{ id: base.xTweetId, text, createdAt: postedAt, likes: 2, retweets: 1, impressions: 150 }]);
    const classify = vi.spyOn(ai, 'generateText');
    try {
      expect(await checkPerformance(agent as any)).toBe(1);
      expect(classify).not.toHaveBeenCalled();
      expect(mocks.addPerformanceEntry).toHaveBeenCalledWith(agent.id,
        expect.objectContaining({ format: 'observation', topic: 'manufacturing' }));
    } finally { classify.mockRestore(); }
  });

  it('does not write another late metric checkpoint for a failed classification-only retry', async () => {
    const postedAt = new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString();
    const text = 'The production line sits idle until the customer signs off.';
    mocks.getPerformanceHistory.mockResolvedValue([{ xTweetId: 'external-1', content: text, postedAt,
      checkedAt: new Date().toISOString(), performanceCheckpoint: 'late', source: 'timeline',
      topic: 'general', format: 'unknown', likes: 1, retweets: 0, replies: 0, quotes: 0, bookmarks: 0, impressions: 100 }]);
    mocks.getUserTimeline.mockResolvedValue([{ id: 'external-1', text, createdAt: postedAt, likes: 1, retweets: 0 }]);
    const classify = vi.spyOn(ai, 'generateText').mockRejectedValue(new Error('classifier unavailable'));
    try {
      expect(await checkPerformance(agent as any)).toBe(0);
      expect(classify).toHaveBeenCalledOnce();
      expect(mocks.addPerformanceEntry).not.toHaveBeenCalled();
    } finally { classify.mockRestore(); }
  });

  it('records newly verified full text even when a classification-only retry fails', async () => {
    const postedAt = new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString();
    const text = 'A real customer can tell you exactly where the demo stops working.';
    mocks.getPerformanceHistory.mockResolvedValue([{ xTweetId: 'external-2', content: text, postedAt,
      checkedAt: new Date().toISOString(), performanceCheckpoint: 'late', source: 'timeline',
      topic: 'general', format: 'unknown', likes: 1, retweets: 0, replies: 0, quotes: 0, bookmarks: 0, impressions: 100 }]);
    mocks.getUserTimeline.mockResolvedValue([{ id: 'external-2', text, createdAt: postedAt, likes: 1, retweets: 0, isTextComplete: true }]);
    const classify = vi.spyOn(ai, 'generateText').mockRejectedValue(new Error('classifier unavailable'));
    try {
      expect(await checkPerformance(agent as any)).toBe(1);
      expect(mocks.addPerformanceEntry).toHaveBeenCalledWith(agent.id, expect.objectContaining({ isTextComplete: true }));
    } finally { classify.mockRestore(); }
  });

  it('uses the official deep timeline only for an explicit corpus refresh', async () => {
    mocks.getDeepTimeline.mockResolvedValue([]);

    const tracked = await checkPerformance(agent as any, {
      timelineLimit: 600,
      classificationBacklogLimit: 300,
    });

    expect(tracked).toBe(0);
    expect(mocks.getDeepTimeline).toHaveBeenCalledWith(
      expect.any(Object),
      agent.xUserId,
      600,
    );
    expect(mocks.getUserTimeline).not.toHaveBeenCalled();
  });

  it('verifies a missing post even when the timeline has no new metric checkpoints', async () => {
    mocks.getUserTimeline.mockResolvedValue([]);
    mocks.getTweets.mockResolvedValue([{ id: 'missing-post', agentId: agent.id, status: 'posted', xTweetId: 'x-missing',
      content: 'A post that may still exist.', type: 'original', createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() }]);
    mocks.lookupTweetAvailability.mockResolvedValue({ status: 'present', tweetId: 'x-missing' });
    expect(await checkPerformance(agent as any)).toBe(0);
    expect(mocks.lookupTweetAvailability).toHaveBeenCalledWith(expect.any(Object), 'x-missing');
    expect(mocks.addPerformanceEntry).not.toHaveBeenCalled();
    expect(mocks.addLearningSignal).not.toHaveBeenCalled();
    expect(mocks.saveFeedback).not.toHaveBeenCalled();
  });

  it('logs reset-aware rate limits when auto re-analysis cannot read X', async () => {
    mocks.analyzeAccount.mockRejectedValue(new TwitterActionError({
      action: 'get_user_timeline',
      statusCode: 429,
      title: 'Too Many Requests',
      detail: 'Rate limit exceeded',
      rateLimit: { resetAt: '2026-04-07T12:20:00.000Z' },
    }));

    const reanalyzed = await maybeReanalyze(agent as any);

    expect(reanalyzed).toBe(false);
    expect(mocks.saveAnalysis).not.toHaveBeenCalled();
    expect(mocks.invalidateAgentConnection).not.toHaveBeenCalled();
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      agent.id,
      expect.objectContaining({
        format: 'cron_reanalysis_error',
        topic: 'analysis',
        source: 'cron',
        action: 'error',
        errorCode: 'x_rate_limit',
        reason: expect.stringContaining('X auto re-analysis rate limited until 2026-04-07T12:20:00.000Z'),
      }),
    );
  });

  it('backs off auto re-analysis after a recent X re-analysis failure', async () => {
    mocks.getPostLog.mockResolvedValue([
      {
        format: 'cron_reanalysis_error',
        action: 'error',
        errorCode: 'x_rate_limit',
        reason: 'get_user_timeline: rate limited by X.',
        postedAt: new Date().toISOString(),
      },
    ]);

    const reanalyzed = await maybeReanalyze(agent as any);

    expect(reanalyzed).toBe(false);
    expect(mocks.decodeKeys).not.toHaveBeenCalled();
    expect(mocks.analyzeAccount).not.toHaveBeenCalled();
    expect(mocks.saveAnalysis).not.toHaveBeenCalled();
    expect(mocks.addPostLogEntry).not.toHaveBeenCalled();
  });

  it('disconnects invalid credentials when auto re-analysis is rejected by X', async () => {
    mocks.analyzeAccount.mockRejectedValue(new TwitterActionError({
      action: 'get_user_timeline',
      statusCode: 401,
      title: 'Unauthorized',
      detail: 'Unauthorized',
    }));

    const reanalyzed = await maybeReanalyze(agent as any);

    expect(reanalyzed).toBe(false);
    expect(mocks.saveAnalysis).not.toHaveBeenCalled();
    expect(mocks.invalidateAgentConnection).toHaveBeenCalledWith(agent.id);
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      agent.id,
      expect.objectContaining({
        format: 'cron_reanalysis_error',
        topic: 'analysis',
        source: 'cron',
        action: 'error',
        errorCode: 'x_invalid_credentials',
        reason: expect.stringContaining('X credentials rejected by X during auto re-analysis. Agent disconnected, reconnect in Settings.'),
      }),
    );
  });
});

describe('follower snapshot capture', () => {
  const keys = { appKey: 'key', appSecret: 'secret', accessToken: 'token', accessSecret: 'access-secret' };
  const now = Date.parse('2026-08-30T12:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getFollowerSnapshots.mockResolvedValue([]);
    mocks.addFollowerSnapshot.mockResolvedValue(undefined);
  });

  it('stores a snapshot when X returns public metrics', async () => {
    mocks.getAccountPublicMetrics.mockResolvedValue({ followersCount: 1234, followingCount: 88, tweetCount: 910 });

    await expect(captureFollowerSnapshotIfDue('agent-followers', keys, now)).resolves.toBe(true);

    expect(mocks.addFollowerSnapshot).toHaveBeenCalledWith('agent-followers', {
      capturedAt: '2026-08-30T12:00:00.000Z',
      followersCount: 1234,
      followingCount: 88,
      tweetCount: 910,
    });
  });

  it('skips the write instead of storing fabricated zeros when metrics are missing', async () => {
    mocks.getAccountPublicMetrics.mockResolvedValue(null);

    await expect(captureFollowerSnapshotIfDue('agent-followers', keys, now)).resolves.toBe(false);

    expect(mocks.addFollowerSnapshot).not.toHaveBeenCalled();
  });

  it('holds the 6h cadence between snapshots', async () => {
    mocks.getFollowerSnapshots.mockResolvedValue([{
      capturedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
      followersCount: 1200,
      followingCount: 88,
      tweetCount: 900,
    }]);

    await expect(captureFollowerSnapshotIfDue('agent-followers', keys, now)).resolves.toBe(false);

    expect(mocks.getAccountPublicMetrics).not.toHaveBeenCalled();
  });
});

describe('performance ledger window and checkpoint rank', () => {
  it('loads the full 5000-entry performance ledger when checking for new checkpoints', async () => {
    mocks.getUserTimeline.mockResolvedValue([]);
    mocks.getPerformanceHistory.mockResolvedValue([]);
    mocks.getTweets.mockResolvedValue([]);
    mocks.getPostLog.mockResolvedValue([]);
    mocks.getLearningSignals.mockResolvedValue([]);
    mocks.getProtocolSettings.mockResolvedValue({});
    mocks.getAnalysis.mockResolvedValue(null);
    mocks.getFollowerSnapshots.mockResolvedValue([{
      capturedAt: new Date().toISOString(),
      followersCount: 100,
      followingCount: 10,
      tweetCount: 20,
    }]);

    await checkPerformance({
      id: 'agent-performance',
      handle: 'geoffwoo',
      apiKey: 'k',
      apiSecret: 's',
      accessToken: 't',
      accessSecret: 'as',
      xUserId: 'x-1',
    } as any);

    expect(mocks.getPerformanceHistory).toHaveBeenCalledWith('agent-performance', 5000);
  });

  it('infers existing checkpoint age for legacy rows missing performanceCheckpoint', () => {
    const postedAt = '2026-08-01T00:00:00.000Z';
    const legacyLateCheckedAt = '2026-08-05T00:00:00.000Z';
    const nextCheckAt = '2026-08-06T00:00:00.000Z';

    expect(
      shouldTrackPerformanceCheckpoint(
        {
          tweetId: '',
          xTweetId: 'legacy-1',
          postedAt,
          checkedAt: legacyLateCheckedAt,
        } as any,
        postedAt,
        nextCheckAt,
      ),
    ).toBe(false);
  });
});
