import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPrimaryAgent: vi.fn(),
  getProtocolSettings: vi.fn(),
  addPostLogEntry: vi.fn(),
  addCronLogEntry: vi.fn(),
  getLearnings: vi.fn(),
  getPerformanceHistory: vi.fn(),
  getQueuedTweets: vi.fn(),
  quarantineAgentAutomation: vi.fn(),
  resetReadCache: vi.fn(),
  getAgentOwnerId: vi.fn(),
  getUser: vi.fn(),
  updateProtocolSettings: vi.fn(),
  acquireAutopilotLock: vi.fn(),
  releaseAutopilotLock: vi.fn(),
  addOutcomeEvent: vi.fn(),
  setAutopilotHealth: vi.fn(),
  runAutopilot: vi.fn(),
  maybeEvolveSoul: vi.fn(),
  checkPerformance: vi.fn(),
  buildLearnings: vi.fn(),
  autoAdjustSettings: vi.fn(),
  getLearningRefreshIntervalMs: vi.fn(),
  maybeReanalyze: vi.fn(),
  refreshAgentTopicIntelligence: vi.fn(),
  refreshAutopilotHealth: vi.fn(),
  runAutopilotWatchdog: vi.fn(),
}));

vi.mock('@/lib/account-access', () => ({
  getPrimaryAgent: mocks.getPrimaryAgent,
}));

vi.mock('@/lib/kv-storage', () => ({
  getProtocolSettings: mocks.getProtocolSettings,
  addPostLogEntry: mocks.addPostLogEntry,
  addCronLogEntry: mocks.addCronLogEntry,
  getLearnings: mocks.getLearnings,
  getPerformanceHistory: mocks.getPerformanceHistory,
  getQueuedTweets: mocks.getQueuedTweets,
  quarantineAgentAutomation: mocks.quarantineAgentAutomation,
  resetReadCache: mocks.resetReadCache,
  getAgentOwnerId: mocks.getAgentOwnerId,
  getUser: mocks.getUser,
  updateProtocolSettings: mocks.updateProtocolSettings,
  acquireAutopilotLock: mocks.acquireAutopilotLock,
  releaseAutopilotLock: mocks.releaseAutopilotLock,
  addOutcomeEvent: mocks.addOutcomeEvent,
  setAutopilotHealth: mocks.setAutopilotHealth,
}));

vi.mock('@/lib/autopilot', () => ({
  runAutopilot: mocks.runAutopilot,
}));

vi.mock('@/lib/soul-evolution', () => ({
  maybeEvolveSoul: mocks.maybeEvolveSoul,
}));

vi.mock('@/lib/performance', () => ({
  checkPerformance: mocks.checkPerformance,
  buildLearnings: mocks.buildLearnings,
  autoAdjustSettings: mocks.autoAdjustSettings,
  getLearningRefreshIntervalMs: mocks.getLearningRefreshIntervalMs,
  maybeReanalyze: mocks.maybeReanalyze,
}));

vi.mock('@/lib/topic-intelligence-refresh', () => ({
  refreshAgentTopicIntelligence: mocks.refreshAgentTopicIntelligence,
}));

vi.mock('@/lib/autopilot-health', () => ({
  refreshAutopilotHealth: mocks.refreshAutopilotHealth,
  runAutopilotWatchdog: mocks.runAutopilotWatchdog,
}));

import { GET, maxDuration } from '@/app/api/cron/post/route';
import { CRON_AUTOPILOT_LOCK_TTL_SECONDS } from '@/lib/cron-settings';
import { TwitterActionError } from '@/lib/twitter-debug';
import { LEARNING_DERIVATION_VERSION } from '@/lib/learning-evidence';
import { VOICE_CORPUS_SCHEMA_VERSION } from '@/lib/voice-corpus';

describe('cron autopilot single-account execution', () => {
  it('has enough runtime and lock headroom for the quality generation pipeline', () => {
    expect(maxDuration).toBe(800);
    expect(CRON_AUTOPILOT_LOCK_TTL_SECONDS).toBeGreaterThan(maxDuration);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'test-cron-secret';
    mocks.getPrimaryAgent.mockResolvedValue({
      id: 'agent-1',
      handle: 'geoffreywoo',
      name: 'Geoffrey Woo',
      isConnected: 0,
      apiKey: null,
      apiSecret: null,
      accessToken: null,
      accessSecret: null,
      xUserId: null,
    });
    mocks.getProtocolSettings.mockResolvedValue({
      enabled: true,
      postsPerDay: 6,
      minQueueSize: 10,
      lastPostedAt: null,
      totalAutoPosted: 0,
      lengthMix: { short: 30, medium: 30, long: 40 },
      autonomyMode: 'balanced',
      explorationRate: 35,
      enabledFormats: [],
      soulEvolutionMode: 'off',
      lastEvolvedAt: null,
      peakHours: [],
      contentCalendar: {},
    });
    mocks.getAgentOwnerId.mockResolvedValue('owner-1');
    mocks.getUser.mockResolvedValue(null);
    mocks.getQueuedTweets.mockResolvedValue([]);
    mocks.quarantineAgentAutomation.mockResolvedValue({ generatedQuarantined: 0, operatorDraftsReturned: 0 });
    mocks.runAutopilot.mockRejectedValue(new Error('repair pipeline blew up'));
    mocks.addCronLogEntry.mockResolvedValue(undefined);
    mocks.getLearnings.mockResolvedValue(null);
    mocks.getPerformanceHistory.mockResolvedValue([]);
    mocks.checkPerformance.mockResolvedValue(0);
    mocks.getLearningRefreshIntervalMs.mockReturnValue(24 * 60 * 60 * 1000);
    mocks.maybeReanalyze.mockResolvedValue(undefined);
    mocks.maybeEvolveSoul.mockResolvedValue({ evolved: false, changeSummary: '' });
    mocks.acquireAutopilotLock.mockResolvedValue({
      acquired: true,
      owner: 'test-lock',
      lock: { owner: 'test-lock', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() },
    });
    mocks.releaseAutopilotLock.mockResolvedValue(true);
    mocks.addOutcomeEvent.mockResolvedValue({});
    mocks.setAutopilotHealth.mockResolvedValue({});
    mocks.refreshAutopilotHealth.mockResolvedValue(null);
    mocks.runAutopilotWatchdog.mockResolvedValue(null);
    mocks.refreshAgentTopicIntelligence.mockResolvedValue({
      topics: [],
      attempted: false,
      refreshed: false,
      busy: false,
      sampledNetworkAccounts: 0,
      networkCandidateTweets: 0,
      networkPartialFailures: 0,
      error: null,
    });
  });

  afterEach(() => {
    delete process.env.CRON_SECRET;
  });

  function cronRequest(): Request {
    return new Request('http://localhost/api/cron/post', {
      headers: { authorization: 'Bearer test-cron-secret' },
    });
  }

  it('fails closed when internal authentication is not configured', async () => {
    delete process.env.CRON_SECRET;

    const response = await GET(new Request('http://localhost/api/cron/post') as any);

    expect(response.status).toBe(503);
    expect(mocks.getPrimaryAgent).not.toHaveBeenCalled();
  });

  it('returns cleanly when no primary account exists', async () => {
    mocks.getPrimaryAgent.mockResolvedValue(null);

    const response = await GET(cronRequest() as any);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.autopilotProcessed).toBe(0);
    expect(mocks.runAutopilot).not.toHaveBeenCalled();
  });

  it('shuts down an ineligible non-primary account before any X, learning, or autopilot work', async () => {
    mocks.getPrimaryAgent.mockResolvedValue({
      id: 'non-primary-99',
      handle: 'otheraccount',
      name: 'Other Account',
      isConnected: 0,
      apiKey: null,
      apiSecret: null,
      accessToken: null,
      accessSecret: null,
      xUserId: null,
    });

    const response = await GET(cronRequest() as any);

    expect(response.status).toBe(200);
    expect(mocks.quarantineAgentAutomation).toHaveBeenCalledWith('non-primary-99', expect.any(String));
    expect(mocks.runAutopilot).not.toHaveBeenCalled();
    expect(mocks.checkPerformance).not.toHaveBeenCalled();
    expect(mocks.buildLearnings).not.toHaveBeenCalled();
    expect(mocks.refreshAgentTopicIntelligence).not.toHaveBeenCalled();
    expect(mocks.acquireAutopilotLock).not.toHaveBeenCalled();
  });

  it('logs the failure and keeps cron alive when runAutopilot throws', async () => {
    const response = await GET(cronRequest() as any);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.autopilotProcessed).toBe(1);
    expect(data.results[0]).toMatchObject({
      agentId: 'agent-1',
      action: 'error',
    });
    expect(mocks.acquireAutopilotLock).toHaveBeenCalledWith(
      'agent-1',
      expect.stringMatching(/^cron:/),
      CRON_AUTOPILOT_LOCK_TTL_SECONDS,
      'cron',
    );
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({
        format: 'cron_autopilot_error',
        action: 'error',
        source: 'cron',
      }),
    );
    expect(mocks.addCronLogEntry).toHaveBeenCalledWith(expect.objectContaining({
      performanceTracked: 0,
      autopilotProcessed: 1,
      results: [expect.objectContaining({ agentId: 'agent-1', action: 'error' })],
    }));
  });

  it('isolates an account error thrown before acquiring the autopilot lock', async () => {
    mocks.getProtocolSettings.mockRejectedValueOnce(new Error('settings hash corrupted'));

    const response = await GET(cronRequest() as any);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.runAutopilot).not.toHaveBeenCalled();
    expect(data.results).toEqual([
      expect.objectContaining({ agentId: 'agent-1', action: 'error', reason: expect.stringContaining('settings hash corrupted') }),
    ]);
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ format: 'cron_agent_error', action: 'error', source: 'cron' }),
    );
    expect(mocks.addCronLogEntry).toHaveBeenCalledWith(expect.objectContaining({ autopilotProcessed: 1 }));
  });

  it('logs performance tracking failures instead of swallowing them', async () => {
    const connectedAgent = {
      id: 'agent-1',
      handle: 'geoffreywoo',
      name: 'Geoffrey Woo',
      isConnected: 1,
      apiKey: Buffer.from('key').toString('base64'),
      apiSecret: Buffer.from('secret').toString('base64'),
      accessToken: Buffer.from('token').toString('base64'),
      accessSecret: Buffer.from('access-secret').toString('base64'),
      xUserId: 'user-1',
    };
    mocks.getPrimaryAgent.mockResolvedValue(connectedAgent);
    mocks.getProtocolSettings.mockResolvedValue({
      enabled: false,
      postsPerDay: 6,
      minQueueSize: 10,
      lastPostedAt: null,
      totalAutoPosted: 0,
      lengthMix: { short: 30, medium: 30, long: 40 },
      autonomyMode: 'balanced',
      explorationRate: 35,
      enabledFormats: [],
      soulEvolutionMode: 'off',
      lastEvolvedAt: null,
      peakHours: [],
      contentCalendar: {},
    });
    mocks.checkPerformance.mockRejectedValue(new Error('timeline lookup blocked'));

    const response = await GET(cronRequest() as any);

    expect(response.status).toBe(200);
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({
        format: 'cron_performance_error',
        action: 'error',
        source: 'cron',
      }),
    );
  });

  it.each([
    ['outdated derivation', 'learning-previous-version', true],
    ['current derivation', LEARNING_DERIVATION_VERSION, false],
  ] as const)('handles fresh learnings with %s without hiding learning errors', async (_label, version, shouldRebuild) => {
    const connectedAgent = {
      id: 'agent-1', handle: 'geoffreywoo', name: 'Geoffrey Woo', isConnected: 1,
      apiKey: 'key', apiSecret: 'secret', accessToken: 'token', accessSecret: 'access-secret', xUserId: 'user-1',
    };
    mocks.getPrimaryAgent.mockResolvedValue(connectedAgent);
    mocks.runAutopilot.mockResolvedValue({ agentId: 'agent-1', action: 'skipped', reason: 'nothing to post' });
    const freshLearnings = {
      updatedAt: new Date().toISOString(),
      voiceCorpus: { version: VOICE_CORPUS_SCHEMA_VERSION },
      learningDerivation: { version },
    };
    mocks.getLearnings.mockResolvedValue(freshLearnings);
    mocks.getPerformanceHistory.mockResolvedValue([{ tweetId: 'posted-1' }]);
    const rebuilt = { ...freshLearnings, learningDerivation: { version: LEARNING_DERIVATION_VERSION } };
    mocks.buildLearnings.mockResolvedValue(rebuilt);

    const response = await GET(cronRequest() as any);

    expect(response.status).toBe(200);
    expect(mocks.getLearningRefreshIntervalMs).toHaveBeenCalledWith(connectedAgent);
    expect(mocks.buildLearnings).toHaveBeenCalledTimes(shouldRebuild ? 1 : 0);
    if (shouldRebuild) {
      expect(mocks.buildLearnings).toHaveBeenCalledWith(connectedAgent);
      expect(mocks.autoAdjustSettings).toHaveBeenCalledWith('agent-1', rebuilt);
    } else {
      expect(mocks.autoAdjustSettings).not.toHaveBeenCalled();
    }
    expect(mocks.addPostLogEntry).not.toHaveBeenCalledWith('agent-1', expect.objectContaining({ format: 'cron_learning_error' }));
  });
});
