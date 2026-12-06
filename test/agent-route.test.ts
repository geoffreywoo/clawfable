import { describe, expect, it, vi } from 'vitest';
import { createAgent, createTweet, getAgent, getFeedback } from '@/lib/kv-storage';

vi.mock('@/lib/auth', async () => {
  const kv = await vi.importActual<typeof import('@/lib/kv-storage')>('@/lib/kv-storage');
  return {
    requireAgentAccess: vi.fn(async (id: string) => ({
      user: { id: 'user-1' },
      agent: await kv.getAgent(id),
    })),
    handleAuthError: vi.fn((err: unknown) => {
      throw err;
    }),
  };
});

import { PATCH } from '@/app/api/agents/[id]/route';

function patchRequest(body: string): Request {
  return new Request('http://localhost/api/agents/x', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

async function makeAgent(handle: string, extra: Record<string, unknown> = {}) {
  return createAgent({
    handle,
    name: `Agent ${handle}`,
    soulMd: '# soul',
    isConnected: 0,
    ...extra,
  } as any);
}

describe('agent PATCH route', () => {
  it('rejects feedback entries without a rating target instead of persisting them', async () => {
    const agent = await makeAgent('feedback-invalid-agent');

    const response = await PATCH(
      patchRequest(JSON.stringify({
        action: 'feedback',
        feedback: { rating: 'down', generatedAt: '2026-09-01T00:00:00Z' },
      })) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data.error).toMatch(/tweetText or tweetId/);
    expect(await getFeedback(agent.id)).toEqual([]);
  });

  it('resolves preview feedback text from tweetId and stamps generatedAt server-side', async () => {
    const agent = await makeAgent('feedback-tweet-id-agent');
    const preview = await createTweet({
      agentId: agent.id,
      content: 'Preview draft the operator rated.',
      type: 'original',
      status: 'preview',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      patchRequest(JSON.stringify({
        action: 'feedback',
        feedback: { tweetId: preview.id, rating: 'up', source: 'preview_feedback', generatedAt: 'not-a-date' },
      })) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );

    expect(response.status).toBe(200);
    const stored = await getFeedback(agent.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      tweetId: preview.id,
      tweetText: 'Preview draft the operator rated.',
      rating: 'up',
      source: 'preview_feedback',
    });
    expect(Number.isFinite(Date.parse(stored[0].generatedAt))).toBe(true);
  });

  it('refuses feedback pointing at another agent\'s tweet', async () => {
    const owner = await makeAgent('feedback-owner-agent');
    const other = await makeAgent('feedback-other-agent');
    const foreign = await createTweet({
      agentId: owner.id,
      content: 'Belongs to a different agent.',
      type: 'original',
      status: 'preview',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      patchRequest(JSON.stringify({ action: 'feedback', feedback: { tweetId: foreign.id, rating: 'down' } })) as any,
      { params: Promise.resolve({ id: other.id }) },
    );

    expect(response.status).toBe(400);
    expect(await getFeedback(other.id)).toEqual([]);
  });

  it('updates name and soulMd while ignoring handle mutations', async () => {
    const agent = await makeAgent('verifiedhandle', {
      isConnected: 1,
      xIdentityVerifiedHandle: 'verifiedhandle',
    });

    const response = await PATCH(
      patchRequest(JSON.stringify({ handle: 'somebodyelse', name: 'Renamed display', soulMd: '# updated soul' })) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );

    expect(response.status).toBe(200);
    const stored = await getAgent(agent.id);
    expect(stored?.handle).toBe('verifiedhandle');
    expect(stored?.name).toBe('Renamed display');
    expect(stored?.soulMd).toBe('# updated soul');
  });

  it('answers 400 for malformed JSON and non-string name/soulMd fields', async () => {
    const agent = await makeAgent('malformed-json-agent');

    const malformed = await PATCH(
      patchRequest('{') as any,
      { params: Promise.resolve({ id: agent.id }) },
    );
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toBe('Invalid JSON body');

    const badName = await PATCH(
      patchRequest(JSON.stringify({ name: 42 })) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );
    expect(badName.status).toBe(400);
  });
});
