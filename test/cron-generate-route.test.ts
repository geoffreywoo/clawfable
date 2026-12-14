import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/cron/generate/route';

vi.mock('@/lib/queue-regeneration', () => ({ queueRegenerationStatus: vi.fn(async () => null), advanceQueueRegeneration: vi.fn() }));
const mocks = vi.hoisted(() => ({
  inspectQueue: vi.fn(), refillQueue: vi.fn(), status: vi.fn(), reconcile: vi.fn(),
  getStoryClusters: vi.fn(async () => []), getSourceDocuments: vi.fn(async () => []), getTweets: vi.fn(async () => []),
}));
vi.mock('@/lib/account-access', () => ({ getPrimaryAgent: async () => ({ id: '13', isConnected: true }) }));
vi.mock('@/lib/ai', () => ({ reconcileAiProviderAttempts: mocks.reconcile }));
vi.mock('@/lib/autopilot', async () => ({
  forecastUpcomingPostingSlots: (await import('@/lib/original-post-cadence')).forecastUpcomingPostingSlots,
  inspectPublishableOriginalQueue: mocks.inspectQueue, refillQueue: mocks.refillQueue,
}));
vi.mock('@/lib/generation-job', () => ({ durableGenerationEnabled: () => true }));
vi.mock('@/lib/kv-storage', () => ({
  resetReadCache: vi.fn(), getPostLog: async () => [],
  getStoryClusters: mocks.getStoryClusters,
  getSourceDocuments: mocks.getSourceDocuments,
  getTweets: mocks.getTweets,
  getProtocolSettings: async () => ({ enabled: true, postsPerDay: 3, minQueueSize: 5 }),
}));
vi.mock('@/lib/reliable-generation-status', () => ({ getReliableGenerationStatus: mocks.status }));

const request = () => new Request('http://localhost/api/cron/generate', {
  headers: { Authorization: 'Bearer fixture-secret' },
}) as NextRequest;
const queue = ['a', 'b', 'c'].map(id => ({ id, expiresAt: '2026-12-09T08:00:00Z' }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getStoryClusters.mockResolvedValue([]);
  mocks.getSourceDocuments.mockResolvedValue([]);
  mocks.getTweets.mockResolvedValue([]);
  vi.stubEnv('CRON_SECRET', 'fixture-secret');
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-12-08T08:00:00Z');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('returns reserveFull on repeated ticks with all three fresh slots covered', async () => {
  mocks.inspectQueue.mockResolvedValue(queue);
  for (let tick = 0; tick < 2; tick++) {
    expect(await (await GET(request())).json()).toEqual({ results: [{
      agentId: '13', queued: 0, reserveFull: true, beyondFreshHorizonUncoveredSlots: 2,
    }] });
  }
  expect(mocks.reconcile).toHaveBeenCalledTimes(2);
  expect(mocks.refillQueue).not.toHaveBeenCalled();
  expect(mocks.status).not.toHaveBeenCalled();
});

it('requests the single missing near-term draft and recognizes a concurrent refill', async () => {
  mocks.inspectQueue.mockResolvedValue(queue.slice(1));
  mocks.refillQueue.mockResolvedValue(0);
  mocks.status.mockResolvedValue({ refillableSlots: 0 });
  expect((await (await GET(request())).json()).results[0]).toMatchObject({ queued: 0, reserveFull: true });
  expect(mocks.refillQueue).toHaveBeenCalledWith(expect.objectContaining({ id: '13' }), 1, {}, { generationWorker: true });
});

it('preemptively refills one slot when reserve is evergreen-full and a fresh breaking story arrives', async () => {
  mocks.inspectQueue.mockResolvedValue(queue);
  mocks.refillQueue.mockResolvedValue(1);
  mocks.status.mockResolvedValue({ refillableSlots: 0 });
  mocks.getStoryClusters.mockResolvedValue([{
    schemaVersion: 2,
    id: 'breaking-1',
    agentId: '13',
    semanticKey: 'openai:chip:launch',
    title: 'OpenAI launches custom silicon',
    summary: 'OpenAI ships custom silicon.',
    topic: 'AI compute',
    entities: ['OpenAI'],
    sourceDocumentIds: ['doc-breaking-1'],
    qualifiedClaimIds: ['claim-1'],
    primarySourceCount: 1,
    independentSourceCount: 1,
    evidenceQualified: true,
    scores: { identityFit: 0.9, evidenceStrength: 0.85, consequence: 0.72, freshness: 0.99, novelty: 0.9, networkMomentum: 0, total: 0.82 },
    firstSeenAt: '2026-12-08T07:00:00Z',
    lastSeenAt: '2026-12-08T07:00:00Z',
    blockedUntil: null,
    blockReason: null,
  }]);
  mocks.getSourceDocuments.mockResolvedValue([{
    schemaVersion: 2,
    id: 'doc-breaking-1',
    agentId: '13',
    sourceType: 'official',
    canonicalUrl: 'https://openai.com/news/silicon',
    title: 'OpenAI launches custom silicon',
    publisher: 'OpenAI',
    publishedAt: '2026-12-08T06:00:00Z',
    fetchedAt: '2026-12-08T06:30:00Z',
    trustTier: 'primary',
    isPrimary: true,
    excerpt: 'OpenAI launches custom silicon.',
    contentHash: 'hash-1',
    entities: ['OpenAI'],
    claims: [],
    topics: ['AI'],
    query: null,
    metadata: { observedAt: '2026-12-08T06:00:00Z' },
  }]);

  const payload = await (await GET(request())).json();
  expect(payload.results[0]).toMatchObject({ queued: 1, preemptiveBreakingRefill: true });
  expect(mocks.refillQueue).toHaveBeenCalledWith(expect.objectContaining({ id: '13' }), 1, {}, { generationWorker: true });
});

it('advances pending rewrites only once existing upcoming slots are covered', async () => {
  const { queueRegenerationStatus, advanceQueueRegeneration } = await import('@/lib/queue-regeneration');
  vi.mocked(queueRegenerationStatus).mockResolvedValue({ entries:[{state:'pending'}] } as any);
  vi.mocked(advanceQueueRegeneration).mockResolvedValue({ entries:[{state:'kept'}] } as any);
  mocks.inspectQueue.mockResolvedValue([]);
  mocks.refillQueue.mockResolvedValue(1);
  mocks.status.mockResolvedValue({});
  await GET(request());
  expect(advanceQueueRegeneration).not.toHaveBeenCalled();
  mocks.inspectQueue.mockResolvedValue(queue);
  expect(await (await GET(request())).json()).toEqual({results:[{agentId:'13',queued:0,reserveFull:true,regenerationPending:0}]});
  expect(advanceQueueRegeneration).toHaveBeenCalledTimes(1);
  expect(mocks.refillQueue).toHaveBeenCalledTimes(1);
});
