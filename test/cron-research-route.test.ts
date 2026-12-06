import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getPrimaryAgent: vi.fn(),
  getProtocolSettings: vi.fn(),
  resetReadCache: vi.fn(),
  refreshAgentResearch: vi.fn(),
  refreshDynamicIdeaSeeds: vi.fn(),
  getAgentAutomationEntitlement: vi.fn(),
  refreshAgentTopicIntelligence: vi.fn(),
  checkPerformance: vi.fn(),
  buildLearnings: vi.fn(),
  durableGenerationEnabled: vi.fn(),
}));

vi.mock('@/lib/account-access', () => ({
  getPrimaryAgent: mocks.getPrimaryAgent,
}));

vi.mock('@/lib/kv-storage', () => ({
  getProtocolSettings: mocks.getProtocolSettings,
  resetReadCache: mocks.resetReadCache,
}));

vi.mock('@/lib/research-pipeline', () => ({
  refreshAgentResearch: mocks.refreshAgentResearch,
}));

vi.mock('@/lib/seed-synthesis', () => ({
  refreshDynamicIdeaSeeds: mocks.refreshDynamicIdeaSeeds,
}));

vi.mock('@/lib/automation-entitlement', () => ({
  getAgentAutomationEntitlement: mocks.getAgentAutomationEntitlement,
}));

vi.mock('@/lib/topic-intelligence-refresh', () => ({
  refreshAgentTopicIntelligence: mocks.refreshAgentTopicIntelligence,
}));

vi.mock('@/lib/performance', () => ({
  checkPerformance: mocks.checkPerformance,
  buildLearnings: mocks.buildLearnings,
}));

vi.mock('@/lib/generation-job', () => ({
  durableGenerationEnabled: mocks.durableGenerationEnabled,
}));

import { GET } from '@/app/api/cron/research/route';

describe('cron research single-account runner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'test-cron-secret';
    mocks.getPrimaryAgent.mockResolvedValue({ id: '13', handle: 'geoffwoo', name: 'Geoffrey Woo' });
    mocks.getProtocolSettings.mockResolvedValue({ enabled: true });
    mocks.getAgentAutomationEntitlement.mockResolvedValue({ eligible: true, reason: 'ok' });
    mocks.durableGenerationEnabled.mockReturnValue(false);
    mocks.refreshAgentTopicIntelligence.mockResolvedValue({ refreshed: false });
    mocks.checkPerformance.mockResolvedValue(0);
    mocks.buildLearnings.mockResolvedValue({});
    mocks.refreshDynamicIdeaSeeds.mockResolvedValue(null);
  });

  afterEach(() => {
    delete process.env.CRON_SECRET;
  });

  it('returns empty results when no primary agent exists', async () => {
    mocks.getPrimaryAgent.mockResolvedValue(null);

    const response = await GET(new Request('http://localhost/api/cron/research', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }) as any);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.agentsAttempted).toBe(0);
    expect(mocks.refreshAgentResearch).not.toHaveBeenCalled();
  });

  it('records a research failure in partialFailures', async () => {
    mocks.refreshAgentResearch.mockRejectedValueOnce(new Error('research lock write failed'));

    const response = await GET(new Request('http://localhost/api/cron/research', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }) as any);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.agentsAttempted).toBe(1);
    expect(data.partialFailures).toEqual([{ agentId: '13', error: 'research lock write failed' }]);
    expect(data.results[0]).toMatchObject({ agentId: '13', attempted: true, refreshed: false });
  });

  it('surfaces performance and learning errors on durable-generation runs instead of swallowing them', async () => {
    mocks.durableGenerationEnabled.mockReturnValue(true);
    mocks.checkPerformance.mockRejectedValueOnce(new Error('x timeline 429'));
    mocks.buildLearnings.mockRejectedValueOnce(new Error('learning snapshot invalid'));
    mocks.refreshAgentResearch.mockResolvedValueOnce({
      agentId: '13',
      attempted: true,
      refreshed: true,
      busy: false,
      documentsFetched: 2,
      documentsStored: 2,
      storiesStored: 1,
      storiesQualified: 1,
      errors: [],
    });

    const response = await GET(new Request('http://localhost/api/cron/research', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }) as any);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.results[0]).toMatchObject({
      agentId: '13',
      performanceError: 'x timeline 429',
      learningsError: 'learning snapshot invalid',
    });
    expect(data.partialFailures).toEqual([
      { agentId: '13', error: 'performance: x timeline 429' },
      { agentId: '13', error: 'learnings: learning snapshot invalid' },
    ]);
    expect(mocks.refreshDynamicIdeaSeeds).toHaveBeenCalledTimes(1);
  });
});
