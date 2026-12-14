import { expect, it, vi } from 'vitest';
import { GET } from '@/app/api/agents/[id]/metrics/timeseries/route';

vi.mock('@/lib/auth', () => ({ requireAgentAccess: async () => ({ agent: { id: '13' } }) }));
vi.mock('@/lib/generation-context', () => ({ buildGenerationContext: async () => null }));
vi.mock('@/lib/kv-storage', () => ({
  getPostLog: async () => [],
  getBaseline: async () => null,
  getPerformanceHistory: async () => [
    { tweetId: 'a', content: 'A', postedAt: new Date().toISOString(), tone: 'casual', likes: 1 },
  ],
  getLearningSignals: async () => [
    { signalType: 'approved_without_edit' },
    { signalType: 'x_post_succeeded' },
    { signalType: 'deleted_from_queue' },
    { signalType: 'deleted_from_queue', metadata: { softArchive: true } },
    { signalType: 'deleted_from_x', inferred: true },
    { signalType: 'x_post_rejected' },
  ].map((row, i) => ({ ...row, tweetId: String(i), createdAt: new Date().toISOString(),
    metadata: { tone: 'casual', ...row.metadata } })),
}));

it('reports the same editorial evidence in weekly and voice metrics', async () => {
  const response = await GET(null as never, { params: Promise.resolve({ id: '13' }) });
  expect(response.status).toBe(200);
  const { compounding, voiceTuning } = await response.json();
  expect(compounding).toMatchObject({ approvalRate: { currentWeek: 50 }, deleteRate: { currentWeek: 50 } });
  expect(voiceTuning.toneBreakdown[0]).toMatchObject({ approvalRate: 50, deleteRate: 50 });
});
