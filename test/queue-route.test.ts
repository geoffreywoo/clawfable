import { describe, expect, it, vi } from 'vitest';
import { addAgentToUser, createAgent, createTweet } from '@/lib/kv-storage';

vi.mock('@/lib/auth', () => ({
  requireAgentAccess: vi.fn(async (id: string) => ({
    user: { id: 'user-1', username: 'geoffwoo', name: 'Geoffrey Woo' },
    agent: { id, handle: 'geoffwoo', name: `Agent ${id}`, soulMd: '# soul' },
  })),
  handleAuthError: vi.fn((err: unknown) => {
    throw err;
  }),
}));

import { GET, POST } from '@/app/api/agents/[id]/queue/route';

describe('queue route', () => {
  it('returns queued items plus unresolved deleted-from-X feedback cards, but not posted tweets', async () => {
    const agent = await createAgent({
      handle: 'queue-route-agent',
      name: 'Queue Route Agent',
      soulMd: '# soul',
    } as any);

    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'still queued',
      type: 'original',
      status: 'queued',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
      scoreProvenance: {
        localPrior: 0.12,
        globalPrior: 0.08,
        predictedReward: 0.21,
        judge: 0.34,
        noveltyCoverage: 0.05,
        riskPenalty: 0.1,
        operatorAnchorOutcome: 0.031,
      },
    });

    const deletedTweet = await createTweet({
      agentId: agent.id,
      content: 'needs deletion feedback',
      type: 'original',
      status: 'deleted_from_x',
      topic: 'AI',
      xTweetId: 'x-123',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const postedTweet = await createTweet({
      agentId: agent.id,
      content: 'already posted',
      type: 'original',
      status: 'posted',
      topic: 'AI',
      xTweetId: 'x-456',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await GET(
      new Request('http://localhost/api/queue') as any,
      { params: Promise.resolve({ id: agent.id }) }
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.map((tweet: { id: string }) => tweet.id)).toEqual(
      expect.arrayContaining([queuedTweet.id, deletedTweet.id])
    );
    expect(data.map((tweet: { id: string }) => tweet.id)).not.toContain(postedTweet.id);
    expect(data.every((tweet: { status: string }) => tweet.status === 'queued' || tweet.status === 'deleted_from_x')).toBe(true);
    expect(data.find((tweet: { id: string }) => tweet.id === queuedTweet.id)).toMatchObject({
      decisionSummary: 'Local prior 12 · shared prior 8 · judge 34 · predicted reward 21. Learning adjustments: operator-anchor fallback memory +3.',
      learningAdjustmentSummary: 'operator-anchor fallback memory +3',
    });
  });

  it('rejects malformed or non-object JSON bodies on POST with 400', async () => {
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# soul',
    } as any);
    await addAgentToUser('user-1', agent.id);

    for (const raw of ['{', '[1,2,3]', '"just a string"']) {
      const response = await POST(
        new Request('http://localhost/api/queue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: raw,
        }) as any,
        { params: Promise.resolve({ id: agent.id }) },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('Invalid JSON body');
    }
  });
});
