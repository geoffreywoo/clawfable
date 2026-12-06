import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getTrendingCache: vi.fn(),
  getTrendingCacheSnapshot: vi.fn(),
  setTrendingCache: vi.fn(),
  getTopicIntelligenceState: vi.fn(),
  saveTopicIntelligenceState: vi.fn(),
  acquireTopicIntelligenceLock: vi.fn(),
  releaseTopicIntelligenceLock: vi.fn(),
  discoverCurrentTrends: vi.fn(),
  decodeKeys: vi.fn(),
  addPostLogEntry: vi.fn(),
  getTweets: vi.fn(),
}));

vi.mock('next/cache', () => ({
  unstable_cache: (fn: unknown) => fn,
}));

vi.mock('@/lib/account-access', () => ({}));

vi.mock('@/lib/generation-context', () => ({
  buildGenerationContext: vi.fn(),
}));

vi.mock('@/lib/learning-snapshot', () => ({
  buildLearningSnapshot: vi.fn(),
}));

vi.mock('@/lib/autopilot-health', () => ({
  evaluateAutopilotHealth: vi.fn(),
}));

vi.mock('@/lib/source-planner', () => ({
  buildSourcePlannerPlan: vi.fn(),
  enrichTrendingTopics: vi.fn((topics: unknown[]) => topics),
}));

vi.mock('@/lib/kv-storage', () => ({
  getAgentByHandle: vi.fn(),
  getAutopilotHealth: vi.fn(),
  getAgents: vi.fn(),
  getAnalysis: vi.fn(),
  getBaseline: vi.fn(),
  getFeedback: vi.fn(),
  getLearnings: vi.fn(),
  getLearningSignals: vi.fn(),
  getManualExampleCuration: vi.fn(),
  getPerformanceHistory: vi.fn(),
  getPostLog: vi.fn(),
  getProtocolSettings: vi.fn(),
  getQueuedTweets: vi.fn(),
  getTrendingCache: mocks.getTrendingCache,
  getTrendingCacheSnapshot: mocks.getTrendingCacheSnapshot,
  getTopicIntelligenceState: mocks.getTopicIntelligenceState,
  acquireTopicIntelligenceLock: mocks.acquireTopicIntelligenceLock,
  getTweets: mocks.getTweets,
  getTweetCount: vi.fn(),
  setTrendingCache: mocks.setTrendingCache,
  saveTopicIntelligenceState: mocks.saveTopicIntelligenceState,
  releaseTopicIntelligenceLock: mocks.releaseTopicIntelligenceLock,
  addPostLogEntry: mocks.addPostLogEntry,
}));

vi.mock('@/lib/trending', () => ({
  discoverCurrentTrends: mocks.discoverCurrentTrends,
}));

vi.mock('@/lib/twitter-client', () => ({
  decodeKeys: mocks.decodeKeys,
}));

import { getAgentQueueFeed, getAgentTopics } from '@/lib/dashboard-data';

const agent = {
  id: 'agent-1',
  handle: 'geoffreywoo',
  name: 'Geoffrey Woo',
  soulMd: '# Geoffrey',
  soulSummary: null,
  isConnected: 1,
  apiKey: 'api-key',
  apiSecret: 'api-secret',
  accessToken: 'access-token',
  accessSecret: 'access-secret',
  xUserId: 'x-user-1',
  createdAt: '2026-05-24T00:00:00.000Z',
} satisfies Agent;

const cachedTopic = {
  id: 1,
  headline: 'AI agents need taste loops',
  source: '@builder',
  relevanceScore: 91,
  category: 'agents',
  timestamp: '2026-05-24T00:00:00.000Z',
  tweetCount: 3,
};

describe('dashboard data topic loading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTrendingCache.mockResolvedValue([cachedTopic]);
    mocks.getTrendingCacheSnapshot.mockResolvedValue({
      data: [cachedTopic],
      cachedAt: '2026-05-24T00:00:00.000Z',
      ageMs: 6 * 60 * 60 * 1000,
      isFresh: false,
    });
    mocks.decodeKeys.mockReturnValue({
      appKey: 'api-key',
      appSecret: 'api-secret',
      accessToken: 'access-token',
      accessSecret: 'access-secret',
    });
    mocks.getTopicIntelligenceState.mockResolvedValue(null);
    mocks.acquireTopicIntelligenceLock.mockResolvedValue({ acquired: true, owner: 'topic-refresh:test', lock: null });
    mocks.releaseTopicIntelligenceLock.mockResolvedValue(true);
    mocks.discoverCurrentTrends.mockResolvedValue({
      topics: [{ ...cachedTopic, id: 2 }],
      networkState: null,
      networkRefreshed: true,
      networkError: null,
      sampledNetworkAccounts: 12,
      networkCandidateTweets: 8,
      networkPartialFailures: 0,
    });
    mocks.setTrendingCache.mockResolvedValue(undefined);
    mocks.addPostLogEntry.mockResolvedValue(undefined);
  });

  it('serves dashboard topics from cache without crawling X', async () => {
    await expect(getAgentTopics(agent)).resolves.toEqual([cachedTopic]);

    expect(mocks.getTrendingCache).toHaveBeenCalledWith(agent.id);
    expect(mocks.decodeKeys).not.toHaveBeenCalled();
    expect(mocks.discoverCurrentTrends).not.toHaveBeenCalled();
    expect(mocks.setTrendingCache).not.toHaveBeenCalled();
  });

  it('builds the queue feed from a single getTweets KV read', async () => {
    mocks.getTweets.mockResolvedValue([
      {
        id: 'q1',
        agentId: agent.id,
        content: 'Queued take',
        type: 'original',
        status: 'queued',
        topic: 'ai',
        xTweetId: null,
        quoteTweetId: null,
        quoteTweetAuthor: null,
        scheduledAt: null,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'p1',
        agentId: agent.id,
        content: 'Posted take',
        type: 'original',
        status: 'posted',
        topic: 'ai',
        xTweetId: '999',
        quoteTweetId: null,
        quoteTweetAuthor: null,
        scheduledAt: null,
        createdAt: new Date().toISOString(),
      },
    ]);

    const feed = await getAgentQueueFeed(agent.id);

    expect(mocks.getTweets).toHaveBeenCalledTimes(1);
    expect(mocks.getTweets).toHaveBeenCalledWith(agent.id);
    expect(feed.map((tweet) => tweet.id)).toEqual(['q1']);
  });
});
