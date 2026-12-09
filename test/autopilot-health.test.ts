import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getProtocolSettings: vi.fn(),
  getPostLog: vi.fn(),
  getAutopilotHealth: vi.fn(),
  setAutopilotHealth: vi.fn(),
  updateProtocolSettings: vi.fn(),
  addPostLogEntry: vi.fn(),
  invalidateAgentConnection: vi.fn(),
  inspectAutopilotQueue: vi.fn(),
  selfHealAutopilotQueue: vi.fn(),
  decodeKeys: vi.fn(),
  getMe: vi.fn(),
  isInvalidTwitterCredentialError: vi.fn(),
  formatActionError: vi.fn(),
}));

vi.mock('@/lib/kv-storage', () => ({
  getProtocolSettings: mocks.getProtocolSettings,
  getPostLog: mocks.getPostLog,
  getAutopilotHealth: mocks.getAutopilotHealth,
  setAutopilotHealth: mocks.setAutopilotHealth,
  updateProtocolSettings: mocks.updateProtocolSettings,
  addPostLogEntry: mocks.addPostLogEntry,
  invalidateAgentConnection: mocks.invalidateAgentConnection,
}));

vi.mock('@/lib/autopilot', () => ({
  inspectAutopilotQueue: mocks.inspectAutopilotQueue,
  selfHealAutopilotQueue: mocks.selfHealAutopilotQueue,
}));

vi.mock('@/lib/twitter-client', () => ({
  decodeKeys: mocks.decodeKeys,
  getMe: mocks.getMe,
}));

vi.mock('@/lib/twitter-debug', () => ({
  isInvalidTwitterCredentialError: mocks.isInvalidTwitterCredentialError,
  formatActionError: mocks.formatActionError,
}));

import { evaluateAutopilotHealth, refreshAutopilotHealth, runAutopilotWatchdog } from '@/lib/autopilot-health';

const baseAgent = {
  id: 'agent-health-1',
  handle: 'debugbot',
  name: 'Debug Bot',
  soulMd: '# soul',
  isConnected: 1,
  apiKey: 'a',
  apiSecret: 'b',
  accessToken: 'c',
  accessSecret: 'd',
  xUserId: 'x-1',
  createdAt: '2026-04-01T00:00:00.000Z',
} as any;

const baseSettings = {
  enabled: true,
  postsPerDay: 6,
  minQueueSize: 10,
  lastPostedAt: '2026-04-01T00:00:00.000Z',
  totalAutoPosted: 1,
  lengthMix: { short: 30, medium: 30, long: 40 },
  autonomyMode: 'balanced',
  explorationRate: 35,
  trendMixTarget: 35,
  trendTolerance: 'moderate',
  enabledFormats: [],
  soulEvolutionMode: 'off',
  lastEvolvedAt: null,
  peakHours: [],
  contentCalendar: {},
} as any;

const healthyQueue = {
  coveredSlots: 4,
  uncoveredSlots: 0,
  refillableSlots: 0,
  beyondFreshHorizonUncoveredSlots: 0,
  expiringBeforeSlotIds: [],
  queueDepth: 8,
  activeQueueDepth: 8,
  postableQueueDepth: 4,
  lowConfidenceDepth: 4,
  staleLowConfidenceDepth: 0,
  threshold: 0.58,
  mode: 'balanced',
  maxConfidence: 0.84,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-04-03T00:00:00.000Z'));
  mocks.getProtocolSettings.mockResolvedValue({ ...baseSettings });
  mocks.getPostLog.mockResolvedValue([
    {
      id: 'log-1',
      agentId: baseAgent.id,
      tweetId: 'tweet-1',
      xTweetId: 'x-1',
      content: 'posted',
      format: 'observation',
      topic: 'AI',
      postedAt: '2026-04-01T00:00:00.000Z',
      source: 'autopilot',
      action: 'posted',
    },
  ]);
  mocks.getAutopilotHealth.mockResolvedValue(null);
  mocks.setAutopilotHealth.mockImplementation(async (snapshot) => snapshot);
  mocks.updateProtocolSettings.mockResolvedValue(undefined);
  mocks.addPostLogEntry.mockResolvedValue(undefined);
  mocks.invalidateAgentConnection.mockResolvedValue(undefined);
  mocks.inspectAutopilotQueue.mockResolvedValue(healthyQueue);
  mocks.selfHealAutopilotQueue.mockResolvedValue({
    archived: 0,
    generated: 0,
    before: healthyQueue,
    after: healthyQueue,
    action: 'queue already has postable drafts',
  });
  mocks.decodeKeys.mockReturnValue({ appKey: 'a', appSecret: 'b', accessToken: 'c', accessSecret: 'd' });
  mocks.getMe.mockResolvedValue({ id: 'x-1', username: 'debugbot', name: 'Debug Bot' });
  mocks.isInvalidTwitterCredentialError.mockReturnValue(false);
  mocks.formatActionError.mockReturnValue('x api failed');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('autopilot health watchdog', () => {
  it('reports slot coverage and refills a partial reserve while the next slot is still covered', async () => {
    mocks.getPostLog.mockResolvedValue([]);
    const settings = { ...baseSettings, lastPostedAt: new Date().toISOString(), minQueueSize: 3 };
    mocks.inspectAutopilotQueue.mockResolvedValue({ ...healthyQueue, coveredSlots: 1, uncoveredSlots: 2, refillableSlots: 2,
      expiringBeforeSlotIds: ['deadline'] });
    const health = await runAutopilotWatchdog(baseAgent, settings);
    expect(health).toMatchObject({ status: 'watch', coveredSlots: 1, uncoveredSlots: 2, expiringBeforeSlotIds: ['deadline'] });
    expect(mocks.selfHealAutopilotQueue).toHaveBeenCalledWith(baseAgent, settings);
    expect(mocks.getMe).not.toHaveBeenCalled();
  });

  it.each([3, 0])('reports later uncovered slots without triggering a refill with %i ready drafts', async depth => {
    mocks.getPostLog.mockResolvedValue([]);
    const settings = { ...baseSettings, lastPostedAt: new Date().toISOString(), minQueueSize: 5, postsPerDay: 3 };
    mocks.inspectAutopilotQueue.mockResolvedValue({ ...healthyQueue, coveredSlots: depth, queueDepth: depth,
      postableQueueDepth: depth, uncoveredSlots: 5 - depth, beyondFreshHorizonUncoveredSlots: 5 - depth });
    const health = await runAutopilotWatchdog(baseAgent, settings);
    expect(health).toMatchObject({ status: 'healthy', refillableSlots: 0, beyondFreshHorizonUncoveredSlots: 5 - depth });
    expect(mocks.selfHealAutopilotQueue).not.toHaveBeenCalled();
  });

  it('marks a full but unpostable queue as degraded', async () => {
    mocks.inspectAutopilotQueue.mockResolvedValue({
      ...healthyQueue,
      queueDepth: 12,
      postableQueueDepth: 0,
      coveredSlots: 0, refillableSlots: 3,
      lowConfidenceDepth: 12,
      staleLowConfidenceDepth: 12,
      maxConfidence: 0.52,
    });

    const health = await evaluateAutopilotHealth(baseAgent, baseSettings);

    expect(health.status).toBe('degraded');
    expect(health.externalBlocker).toBe('queue');
    expect(health.reason).toContain('No queued draft clears balanced mode');
    expect(health.postableQueueDepth).toBe(0);
  });

  it('surfaces active X post API backoff separately from successful post cadence', async () => {
    const health = await evaluateAutopilotHealth(baseAgent, {
      ...baseSettings,
      lastPostedAt: '2026-04-01T00:00:00.000Z',
      postCooldownUntil: '2026-04-03T00:20:00.000Z',
    });

    expect(health.status).toBe('watch');
    expect(health.externalBlocker).toBe('x_api');
    expect(health.reason).toBe('X post API backoff is active.');
    expect(health.details).toContain('X post API retry is paused until 2026-04-03T00:20:00.000Z.');
    expect(health.lastPostedAt).toBe('2026-04-01T00:00:00.000Z');
  });

  it('does not count auto-replies as the latest successful original autopost', async () => {
    const health = await evaluateAutopilotHealth(
      baseAgent,
      baseSettings,
      [
        {
          id: 'log-reply',
          agentId: baseAgent.id,
          tweetId: 'mention-1',
          xTweetId: 'reply-x-1',
          content: 'reply',
          format: 'auto_reply_high_value',
          topic: 'Reply to @friend',
          postedAt: '2026-04-02T23:30:00.000Z',
          source: 'autopilot',
          action: 'posted',
        },
        {
          id: 'log-post',
          agentId: baseAgent.id,
          tweetId: 'tweet-1',
          xTweetId: 'post-x-1',
          content: 'original post',
          format: 'observation',
          topic: 'AI',
          postedAt: '2026-04-01T00:00:00.000Z',
          source: 'autopilot',
          action: 'posted',
        },
      ] as any,
    );

    expect(health.lastPostedAt).toBe('2026-04-01T00:00:00.000Z');
    expect(health.details).toContain('Last successful autopost: 2026-04-01T00:00:00.000Z.');
  });

  it('does not trust lastPostedAt when recent logs contain no successful post', async () => {
    const health = await evaluateAutopilotHealth(
      baseAgent,
      {
        ...baseSettings,
        lastPostedAt: '2026-04-02T23:45:00.000Z',
      },
      [
        {
          id: 'log-error',
          agentId: baseAgent.id,
          tweetId: 'tweet-1',
          xTweetId: '',
          content: 'failed post',
          format: 'hot_take',
          topic: 'AI',
          postedAt: '2026-04-03T00:00:00.000Z',
          source: 'cron',
          action: 'error',
          reason: 'API error — pausing 15m.',
        },
      ] as any,
    );

    expect(health.status).toBe('degraded');
    expect(health.reason).toContain('No autopost has landed');
    expect(health.lastPostedAt).toBeNull();
  });

  it('resets impossible future cooldowns and runs queue self-heal', async () => {
    const futureSettings = {
      ...baseSettings,
      lastPostedAt: '2026-04-04T00:00:00.000Z',
    };
    mocks.getProtocolSettings.mockResolvedValue({
      ...baseSettings,
      lastPostedAt: '2026-04-01T00:00:00.000Z',
    });

    const health = await runAutopilotWatchdog(baseAgent, futureSettings);

    expect(mocks.updateProtocolSettings).toHaveBeenCalledWith(baseAgent.id, {
      lastPostedAt: '2026-04-01T00:00:00.000Z',
    });
    expect(mocks.selfHealAutopilotQueue).toHaveBeenCalledWith(baseAgent, futureSettings, {
      forceArchiveLowConfidence: true,
    });
    expect(health.selfHealAction).toContain('queue already has postable drafts');
    expect(mocks.setAutopilotHealth).toHaveBeenCalled();
  });

  it('blocks and invalidates connection when X credentials are rejected', async () => {
    const err = new Error('Unauthorized');
    mocks.inspectAutopilotQueue.mockResolvedValue({
      ...healthyQueue,
      queueDepth: 10,
      postableQueueDepth: 0,
      coveredSlots: 0, refillableSlots: 3,
      lowConfidenceDepth: 10,
    });
    mocks.getMe.mockRejectedValue(err);
    mocks.isInvalidTwitterCredentialError.mockReturnValue(true);

    const health = await runAutopilotWatchdog(baseAgent, baseSettings);

    expect(health.status).toBe('blocked');
    expect(health.externalBlocker).toBe('x_auth');
    expect(mocks.invalidateAgentConnection).toHaveBeenCalledWith(baseAgent.id);
    expect(mocks.selfHealAutopilotQueue).toHaveBeenCalledWith(baseAgent, baseSettings, {
      forceArchiveLowConfidence: true,
    });
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      baseAgent.id,
      expect.objectContaining({
        format: 'autopilot_health',
        action: 'error',
      }),
    );
  });

  it('preserves a recent external blocker during a non-posting refresh', async () => {
    mocks.getAutopilotHealth.mockResolvedValue({
      agentId: baseAgent.id,
      status: 'blocked',
      checkedAt: '2026-04-03T00:00:00.000Z',
      reason: 'X API check failed. Autopilot needs operator attention before it can safely recover.',
      details: ['x api failed'],
      lastPostedAt: '2026-04-01T00:00:00.000Z',
      expectedPostBy: '2026-04-01T06:00:00.000Z',
      minutesOverdue: 0,
      cadenceHours: 4,
      queueDepth: 10,
      postableQueueDepth: 0,
      staleLowConfidenceDepth: 10,
      maxConfidence: 0.52,
      externalBlocker: 'x_api',
      selfHealAttemptedAt: '2026-04-03T00:00:00.000Z',
      selfHealAction: 'archived 10, generated 0; validated X credentials',
    });

    const health = await refreshAutopilotHealth(baseAgent, baseSettings);

    expect(health.status).toBe('blocked');
    expect(health.externalBlocker).toBe('x_api');
    expect(health.selfHealAction).toContain('validated X credentials');
  });
});
