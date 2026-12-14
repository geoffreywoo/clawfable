import { editorialTweet } from './fixtures/original-editorial-receipt';
import { mutateAgentQueuedTweet } from '@/lib/queue-mutations';
import { useCurrentPortfolioFixtureDate } from './fixtures/portfolio-registry-clock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addLearningSignal, createAgent, createTweet, getLearningSignals, getTweet, getTweets, mutateAiOperationalState, updateTweet } from '@/lib/kv-storage';
import * as storage from '@/lib/kv-storage';
import { getOriginalPostDispatch, type OriginalPostDispatch } from '@/lib/original-post-dispatch';

const mocks = vi.hoisted(() => ({
  requireAgentAccess: vi.fn(),
  handleAuthError: vi.fn((err: unknown) => {
    throw err;
  }),
  postTweet: vi.fn(),
  replyToTweet: vi.fn(),
  decodeKeys: vi.fn(() => ({
    appKey: 'app-key',
    appSecret: 'app-secret',
    accessToken: 'access-token',
    accessSecret: 'access-secret',
  })),
  getSanitizedTweetTextIssue: vi.fn(() => null),
  resolveQueuedTweetFailure: vi.fn(),
  acquireAutopilotLock: vi.fn(),
  releaseAutopilotLock: vi.fn(),
  addPostLogEntry: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  requireAgentAccess: mocks.requireAgentAccess,
  handleAuthError: mocks.handleAuthError,
}));

vi.mock('@/lib/kv-storage', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kv-storage')>('@/lib/kv-storage');
  return {
    ...actual,
    acquireAutopilotLock: mocks.acquireAutopilotLock,
    releaseAutopilotLock: mocks.releaseAutopilotLock,
    addPostLogEntry: mocks.addPostLogEntry,
  };
});

vi.mock('@/lib/twitter-client', async importOriginal => ({
  sanitizeTweetText: (await importOriginal<typeof import('@/lib/twitter-client')>()).sanitizeTweetText,
  postTweet: mocks.postTweet,
  replyToTweet: mocks.replyToTweet,
  decodeKeys: mocks.decodeKeys,
  getSanitizedTweetTextIssue: mocks.getSanitizedTweetTextIssue,
}));

vi.mock('@/lib/queue-healing', () => ({
  resolveQueuedTweetFailure: mocks.resolveQueuedTweetFailure,
}));

vi.mock('@/lib/automation-entitlement', async () => {
  const actual = await vi.importActual<typeof import('@/lib/automation-entitlement')>('@/lib/automation-entitlement');
  return {
    ...actual,
    assertAgentAutomationEntitlement: vi.fn(async () => ({
      source: 'primary_account',
      eligible: true,
      reason: 'primary account',
      verifiedAt: new Date().toISOString(),
    })),
  };
});

import { POST } from '@/app/api/agents/[id]/twitter/post/route';
import { TwitterActionError } from '@/lib/twitter-debug';
import { ANTIFUND_PORTFOLIO_COMPANIES, buildAntiFundPortfolioContext } from '@/lib/antifund-portfolio';

describe('twitter post route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSanitizedTweetTextIssue.mockReturnValue(null);
    mocks.acquireAutopilotLock.mockResolvedValue({
      acquired: true,
      owner: 'manual-post-lock',
      lock: {
        agentId: 'agent',
        owner: 'manual-post-lock',
        purpose: 'manual',
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    });
    mocks.releaseAutopilotLock.mockResolvedValue(true);
    mocks.addPostLogEntry.mockResolvedValue(undefined);
    mocks.postTweet.mockResolvedValue({
      tweetId: 'x-post-1',
      tweetUrl: 'https://x.com/manual-post-guard/status/x-post-1',
      username: 'manual-post-guard',
    });
    mocks.replyToTweet.mockResolvedValue({
      tweetId: 'x-reply-1',
      tweetUrl: 'https://x.com/manual-post-guard/status/x-reply-1',
      username: 'manual-post-guard',
    });
    mocks.resolveQueuedTweetFailure.mockImplementation(async (_agent: unknown, tweet: any) => {
      const updated = await updateTweet(tweet.id, {
        status: 'quarantined',
        scheduledAt: null,
        quarantinedAt: new Date().toISOString(),
        quarantineReason: 'Draft failed queue validation: mid-word or mid-thought',
        preQuarantineStatus: tweet.status,
      });
      return {
        action: 'quarantined',
        tweet: updated,
        detail: 'Quarantined the immutable draft.',
      };
    });
  });

  it.each(['posted', 'deleted', 'edited', 'quarantined', 'quarantine_marker', 'eligibility_revoked', 'unknown_lifecycle'] as const)(
    'rechecks uncached persisted state when another server %s the draft before lock acquisition', async (change) => {
      const agent = await createAgent({ handle: `manual-stale-${change}`, name: 'Guard', soulMd: '# soul',
        apiKey: 'key', apiSecret: 'secret', accessToken: 'token', accessSecret: 'secret', isConnected: 1,
        xUserId: `x-stale-${change}` } as any);
      const tweet = await createTweet({ agentId: agent.id, content: 'We shipped the first cache invalidation test today.',
        type: 'original', status: change === 'unknown_lifecycle' ? 'archived_legacy' : 'draft', contentProvenance: 'operator_written' } as any);
      mocks.requireAgentAccess.mockResolvedValue({ agent, user: { id: 'owner' } });
      mocks.acquireAutopilotLock.mockImplementationOnce(async () => {
        // Simulate another server: write storage without this module's cache invalidation.
        const store = (globalThis as any)[Symbol.for('clawfable.localKvFallback')].memStore as Map<string, unknown>;
        const key = `tweet:${tweet.id}`;
        const existing = store.get(key) as Record<string, unknown>;
        if (change === 'unknown_lifecycle') { /* Both snapshots contain the same invalid legacy status. */ }
        else if (change === 'deleted') store.delete(key);
        else store.set(key, { ...existing,
          ...(change === 'posted' ? { status: 'posted', xTweetId: 'already-on-x' }
            : change === 'edited' ? { content: 'A different saved draft.' }
              : change === 'quarantine_marker' ? { quarantinedAt: new Date().toISOString() }
                : change === 'eligibility_revoked' ? { contentProvenance: 'historical_v1' } : { status: 'quarantined' }),
        });
        return { acquired: true, owner: 'manual-post-lock' };
      });
      const response = await POST(new Request('http://localhost/api/post', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tweetId: tweet.id, content: tweet.content }),
      }) as any, { params: Promise.resolve({ id: agent.id }) });
      expect(response.status).toBe(change === 'posted' ? 200 : change === 'deleted' ? 404 : 409);
      if (change === 'posted') expect(await response.json()).toMatchObject({ alreadyPosted: true, tweetId: 'already-on-x' });
      expect(mocks.postTweet).not.toHaveBeenCalled();
      expect(mocks.replyToTweet).not.toHaveBeenCalled();
      expect(mocks.releaseAutopilotLock).toHaveBeenCalledWith(agent.id, 'manual-post-lock');
    },
  );

  it.each(['unchanged', 'campaign_edited', 'asset_added'] as const)(
    'handles KV-deserialized source briefs while retaining the edit guard: %s', async (change) => {
      const agent = await createAgent({ handle: `manual-brief-${change}`, name: 'Guard', soulMd: '# soul',
        apiKey: 'key', apiSecret: 'secret', accessToken: 'token', accessSecret: 'secret', isConnected: 1,
        xUserId: `x-brief-${change}` } as any);
      const brief = { operator: 'codex', sources: ['https://antihunter.com/machine'], thesis: 'A useful calculator.',
        campaign: { campaignId: 'machine', episodeId: 'supervisor' } };
      const tweet = await createTweet({ agentId: agent.id, content: 'We shipped a calculator for human review costs today.',
        type: 'original', status: 'draft', contentProvenance: 'operator_written', sourceBrief: JSON.stringify(brief) } as any);
      mocks.requireAgentAccess.mockResolvedValue({ agent, user: { id: 'owner' } });
      const store = (globalThis as any)[Symbol.for('clawfable.localKvFallback')].memStore as Map<string, unknown>;
      const key = `tweet:${tweet.id}`;
      // Production KV decodes JSON hash values into fresh objects on every read.
      store.set(key, { ...(store.get(key) as object), sourceBrief: structuredClone(brief) });
      const cached = await getTweet(tweet.id, { fresh: true });
      expect(typeof cached?.sourceBrief).toBe('string');
      mocks.acquireAutopilotLock.mockImplementationOnce(async () => {
        const sourceBrief = { campaign: { episodeId: change === 'campaign_edited' ? 'changed' : 'supervisor', campaignId: 'machine' },
          thesis: brief.thesis, sources: brief.sources, operator: brief.operator,
          ...(change === 'asset_added' ? { asset: { sha256: 'different-asset' } } : {}) };
        store.set(key, { ...(store.get(key) as object), sourceBrief });
        return { acquired: true, owner: 'manual-post-lock' };
      });
      const response = await POST(new Request('http://localhost/api/post', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tweetId: tweet.id, content: tweet.content }),
      }) as any, { params: Promise.resolve({ id: agent.id }) });
      expect(response.status).toBe(change === 'unchanged' ? 200 : 409);
      if (change === 'unchanged') expect(mocks.postTweet).toHaveBeenCalledOnce();
      else {
        expect(await response.json()).toMatchObject({ code: 'draft_changed_before_post' });
        expect(mocks.postTweet).not.toHaveBeenCalled();
      }
    },
  );

  it('answers 400 for a malformed JSON body before touching X', async () => {
    const agent = await createAgent({
      handle: 'manual-post-json-guard',
      name: 'Guard Agent',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-manual-post-json-guard',
    } as any);
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      }) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Invalid JSON body');
    expect(mocks.postTweet).not.toHaveBeenCalled();
    expect(mocks.acquireAutopilotLock).not.toHaveBeenCalled();
  });

  it('blocks random sports at the final X write while allowing qualified portfolio business context', async () => {
    useCurrentPortfolioFixtureDate();
    const agent = await createAgent({
      handle: 'geoffreywoo',
      name: 'Geoff Woo',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-geoffwoo-policy',
    } as any);
    const randomSports = await createTweet({
      agentId: agent.id,
      content: 'The Lakers should sign this NBA player tonight.',
      type: 'original',
      status: 'draft',
      topic: 'sports',
      contentProvenance: 'operator_written',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const blocked = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: randomSports.content, tweetId: randomSports.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );

    expect(blocked.status).toBe(422);
    expect(await blocked.json()).toMatchObject({ code: 'account_publish_policy' });
    expect(mocks.postTweet).not.toHaveBeenCalled();

    const betrContext = buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'betr')!,
      'constructive_conviction',
    );
    const portfolioBusiness = await createTweet({
      agentId: agent.id,
      content: 'Betr can build the consumer media and distribution layer for sports betting.',
      type: 'original',
      status: 'draft',
      topic: 'Betr startup conviction',
      contentProvenance: 'operator_written',
      portfolioCompanyContext: betrContext,
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    const allowed = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: portfolioBusiness.content, tweetId: portfolioBusiness.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );

    expect(allowed.status).toBe(200);
    expect(mocks.postTweet).toHaveBeenCalledWith(expect.any(Object), portfolioBusiness.content, {
      username: 'geoffreywoo',
    });
  });

  it('quarantines incomplete queued drafts without rewriting them', async () => {
    const agent = await createAgent({
      handle: 'manual-post-lock',
      name: 'Manual Post Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);

    const tweet = await createTweet({
      agentId: agent.id,
      content: 'psa to every vc partner still doing "pattern matching":\n\n' +
        'your entire investment thesis just became obsolete\n\n' +
        "while you're scheduling 47 coffee meetings to evaluate one deal, mythos agents are processing 10k startups per day with better accuracy than y",
      type: 'original',
      status: 'queued',
      topic: 'vc',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    mocks.requireAgentAccess.mockResolvedValue({
      user: { id: 'user-1' },
      agent,
    });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: tweet.content, tweetId: tweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );

    const data = await response.json();
    const updatedTweet = await getTweet(tweet.id);

    expect(response.status).toBe(422);
    expect(String(data.error)).toContain('mid-word or mid-thought');
    expect(data.autoFixed).toBe(false);
    expect(mocks.postTweet).not.toHaveBeenCalled();
    expect(updatedTweet?.status).toBe('quarantined');
    expect(updatedTweet?.quarantinedAt).toEqual(expect.any(String));
    expect(updatedTweet?.quarantineReason).toContain('mid-word or mid-thought');
    expect(updatedTweet?.content).toBe(tweet.content);
  });

  it('posts through the agent lock and passes the known handle to X writes', async () => {
    const agent = await createAgent({
      handle: 'manual-post-already',
      name: 'Manual Post Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);
    const tweet = await createTweet({
      agentId: agent.id,
      content: 'the infra audit only matters if retries cannot duplicate writes',
      type: 'original',
      status: 'queued',
      topic: 'infra',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: tweet.content, tweetId: tweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );

    expect(response.status).toBe(200);
    expect(mocks.acquireAutopilotLock).toHaveBeenCalledWith(
      agent.id,
      expect.stringContaining(`manual-post:`),
      8 * 60,
      'manual',
    );
    expect(mocks.postTweet).toHaveBeenCalledWith(
      expect.anything(),
      tweet.content,
      { username: agent.handle },
    );
    expect(mocks.releaseAutopilotLock).toHaveBeenCalledWith(agent.id, 'manual-post-lock');
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      agent.id,
      expect.objectContaining({
        tweetId: tweet.id,
        xTweetId: 'x-post-1',
        source: 'manual',
        action: 'posted',
      }),
    );
  });

  it('blocks a legacy generated Geoffrey draft before acquiring the post lock', async () => {
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-geoffwoo',
    } as any);
    const tweet = await createTweet({
      agentId: agent.id,
      content: 'a retired V1 generated draft',
      type: 'original',
      status: 'queued',
      pipelineVersion: 'v1',
      generationProvider: 'openai',
      generationModel: 'gpt-5.6',
      topic: 'startups',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: tweet.content, tweetId: tweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) },
    );
    const data = await response.json();

    expect(response.status).toBe(409);
    expect(data.code).toBe('generation_origin_retired');
    expect(mocks.acquireAutopilotLock).not.toHaveBeenCalled();
    expect(mocks.postTweet).not.toHaveBeenCalled();
  });

  it('does not train or mutate the queue when X posting is rate limited', async () => {
    const agent = await createAgent({
      handle: 'manual-rate-limit-guard',
      name: 'Manual Rate Limit Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-rate-limit-1',
    } as any);

    const tweet = await createTweet({
      agentId: agent.id,
      content: 'The winning accounts turn audience questions into weekly proof, not random hot takes.',
      type: 'original',
      status: 'queued',
      topic: 'audience',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    mocks.requireAgentAccess.mockResolvedValue({
      user: { id: 'user-1' },
      agent,
    });
    mocks.postTweet.mockRejectedValue(new TwitterActionError({
      action: 'post_tweet',
      statusCode: 429,
      title: 'Too Many Requests',
      detail: 'Rate limit exceeded',
      rateLimit: { resetAt: '2026-04-07T12:20:00.000Z' },
    }));

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: tweet.content, tweetId: tweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );

    const data = await response.json();
    const unchangedTweet = await getTweet(tweet.id);
    const signals = await getLearningSignals(agent.id, 10);

    expect(response.status).toBe(429);
    expect(data.retryable).toBe(true);
    expect(data.queueResolved).toBe(false);
    expect(data.error).toContain('X posting is rate limited until 2026-04-07T12:20:00.000Z');
    expect(mocks.resolveQueuedTweetFailure).not.toHaveBeenCalled();
    expect(unchangedTweet?.status).toBe('queued');
    expect(unchangedTweet?.content).toBe(tweet.content);
    expect(signals).toEqual([]);
  });

  it('rechecks an unchanged generated draft at manual queue promotion and under the post lock', async () => {
    const agent = { id: '13', handle: 'geoffwoo', isConnected: 1, apiKey: 'key', apiSecret: 'secret',
      accessToken: 'token', accessSecret: 'secret', xUserId: 'official-owner' };
    const context = { agent, user: { id: 'owner' } };
    mocks.requireAgentAccess.mockResolvedValue(context);
    const row = { topic: 'AI', storyClusterId: 'manual-coverage' };
    const draft = await createTweet(editorialTweet({ ...row, status: 'draft',
      content: 'The retired generator has better access to the grid than a new data center.' }));
    const prior = await createTweet({ agentId: agent.id, type: 'original', status: 'posted', ...row,
      quoteTweetId: null, quoteTweetAuthor: null, scheduledAt: null,
      content: 'I would buy the power contract before buying the plant.', xTweetId: 'x-existing' });
    await expect(mutateAgentQueuedTweet(context as any, draft.id, { status: 'queued' }))
      .rejects.toMatchObject({ status: 409, code: 'original_repetition' });
    const response = await POST(new Request('http://localhost/api/post', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: draft.content, tweetId: draft.id }),
    }) as any, { params: Promise.resolve({ id: agent.id }) });
    expect(await response.json()).toMatchObject({ code: 'original_repetition', error: expect.stringContaining(prior.id) });
    expect(response.status).toBe(409);
    expect(mocks.postTweet).not.toHaveBeenCalled();
    expect((await getTweet(draft.id))?.status).toBe('draft');
  });

  it('records a failed reply dispatch as an operational event rather than an owner rejection', async () => {
    const agent = { id: 'reply-failure', handle: 'writer', isConnected: 1, apiKey: 'key', apiSecret: 'secret',
      accessToken: 'token', accessSecret: 'secret', xUserId: 'official-owner' };
    mocks.requireAgentAccess.mockResolvedValue({ agent, user: { id: 'owner' } });
    const content = 'I want the box of spare parts included in the warranty.';
    const draft = await createTweet({ agentId: agent.id, content, type: 'reply', status: 'draft', topic: 'repair',
      contentProvenance: 'operator_written', quoteTweetId: null, quoteTweetAuthor: null,
      followupForTweetId: 'reply-root', scheduledAt: null, xTweetId: null });
    mocks.replyToTweet.mockRejectedValueOnce(new Error('Reply target is unavailable'));
    const response = await POST(new Request('http://localhost/api/post', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, tweetId: draft.id }),
    }) as any, { params: Promise.resolve({ id: agent.id }) });
    expect(response.status).toBe(500);
    expect((await getLearningSignals(agent.id))[0]).toMatchObject({
      signalType: 'reply_rejected', metadata: { evidenceCategory: 'operational' },
    });
  });

  it.each([
    ['dispatched', 'same', 409, 'original_dispatch_pending'],
    ['dispatched', 'ad-hoc', 409, 'original_dispatch_pending'],
    ['confirmed', 'same', 200, 'already'],
    ['confirmed', 'numeric-ids', 200, 'already'],
    ['confirmed', 'ad-hoc', 200, 'already'],
    ['confirmed', 'different-id', 409, 'original_dispatch_conflict'],
    ['confirmed', 'changed', 409, 'original_dispatch_conflict'],
    ['confirmed', 'new-original', 200, 'write'],
    ['rejected', 'same', 200, 'write'],
    ['dispatched', 'reply', 200, 'reply'],
  ] as const)('honors an under-lock %s original dispatch for a %s request', async (state, requestKind, status, outcome) => {
    const agent = { id: '13', handle: 'geoffwoo', isConnected: 1, apiKey: 'key', apiSecret: 'secret',
      accessToken: 'token', accessSecret: 'secret', xUserId: 'official-owner' };
    const original = 'I want the box of spare parts included in the warranty.';
    const content = requestKind === 'changed' || requestKind === 'new-original' ? 'I would put the repair manual on the outside of the box.' : original;
    const draft = await createTweet({ agentId: agent.id, content, type: requestKind === 'reply' ? 'reply' : 'original',
      status: 'draft', topic: 'repair', contentProvenance: 'operator_written', quoteTweetId: null, quoteTweetAuthor: null,
      followupForTweetId: requestKind === 'reply' ? 'specific-root' : null, scheduledAt: null, xTweetId: null });
    const priorDraftId = ['different-id', 'new-original'].includes(requestKind) ? 'previous-draft' : draft.id;
    const receipt = { tweetId: 'x-confirmed', tweetUrl: 'https://x.com/geoffwoo/status/x-confirmed', username: 'geoffwoo' };
    const journal: OriginalPostDispatch = { id: 'previous-attempt',
      tweetId: requestKind === 'numeric-ids' ? Number(priorDraftId) as unknown as string : priorDraftId, authorId: agent.xUserId,
      content: original, contentHash: 'unused', state, nextReconcileAt: Date.now() + 60000,
      startedAt: new Date().toISOString(), ...(state === 'confirmed' ? { receipt } : {}) };
    await mutateAiOperationalState(agent.id, 'original-post-dispatch', () => ({ value: null, result: undefined }));
    // This worker has already cached a miss. A different worker writes its
    // record just before we receive the lease, without flushing our read cache.
    expect(await getOriginalPostDispatch(agent.id)).toBeNull();
    const tweetsBefore = await getTweets(agent.id);
    const signalsBefore = await getLearningSignals(agent.id);
    mocks.requireAgentAccess.mockResolvedValue({ agent: requestKind === 'numeric-ids' ? { ...agent, id: 13 } : agent, user: { id: 'owner' } });
    mocks.acquireAutopilotLock.mockImplementationOnce(async () => {
      const store = (globalThis as any)[Symbol.for('clawfable.localKvFallback')].memStore as Map<string, unknown>;
      store.set('agent:13:ai:original-post-dispatch', journal);
      return { acquired: true, owner: 'manual-post-lock' };
    });
    try {
      const response = await POST(new Request('http://localhost/api/post', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          content, ...(requestKind === 'ad-hoc' ? {} : { tweetId: draft.id }),
        }),
      }) as any, { params: Promise.resolve({ id: agent.id }) });
      expect(response.status).toBe(status);
      const payload = await response.json();
      expect(mocks.postTweet).toHaveBeenCalledTimes(outcome === 'write' ? 1 : 0);
      expect(mocks.replyToTweet).toHaveBeenCalledTimes(outcome === 'reply' ? 1 : 0);
      expect(mocks.releaseAutopilotLock).toHaveBeenCalledWith(agent.id, 'manual-post-lock');
      if (outcome === 'already') expect(payload).toMatchObject({ success: true, alreadyPosted: true,
        localTweetId: priorDraftId, tweetId: receipt.tweetId, tweetUrl: receipt.tweetUrl });
      if (status === 409) expect(payload.code).toBe(outcome);
      if (outcome === 'write' || outcome === 'reply') {
        expect((await getTweet(draft.id))?.contentProvenance).toBe('operator_written');
        expect(mocks.addPostLogEntry).toHaveBeenCalledWith(agent.id, expect.objectContaining({ source: 'manual', action: 'posted' }));
      } else {
        expect(await getTweets(agent.id)).toEqual(tweetsBefore);
        expect(await getLearningSignals(agent.id)).toEqual(signalsBefore);
        expect(mocks.addPostLogEntry).not.toHaveBeenCalled();
        expect(mocks.resolveQueuedTweetFailure).not.toHaveBeenCalled();
      }
      const store = (globalThis as any)[Symbol.for('clawfable.localKvFallback')].memStore as Map<string, unknown>;
      if (outcome === 'write') {
        expect(store.get('agent:13:ai:original-post-dispatch')).toMatchObject({
          tweetId: draft.id,
          source: 'manual',
          state: 'confirmed',
        });
      } else {
        expect(store.get('agent:13:ai:original-post-dispatch')).toEqual(journal);
      }
    } finally {
      await mutateAiOperationalState(agent.id, 'original-post-dispatch', () => ({ value: null, result: undefined }));
    }
  });

  it('returns a retryable service error when the under-lock dispatch read fails', async () => {
    const agent = { id: '13', handle: 'geoffwoo', isConnected: 1, apiKey: 'key', apiSecret: 'secret',
      accessToken: 'token', accessSecret: 'secret', xUserId: 'official-owner' };
    const draft = await createTweet({ agentId: agent.id, content: 'I would put the repair manual on the outside of the box.',
      type: 'original', status: 'queued', topic: 'repair', contentProvenance: 'operator_written', quoteTweetId: null,
      quoteTweetAuthor: null, scheduledAt: null, xTweetId: null });
    mocks.requireAgentAccess.mockResolvedValue({ agent, user: { id: 'owner' } });
    const signalsBefore = await getLearningSignals(agent.id);
    const read = vi.spyOn(storage, 'mutateAiOperationalState').mockRejectedValueOnce(new Error('unavailable'));
    try {
      const response = await POST(new Request('http://localhost/api/post', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: draft.content, tweetId: draft.id }),
      }) as any, { params: Promise.resolve({ id: agent.id }) });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'original_dispatch_unavailable' });
      expect(mocks.postTweet).not.toHaveBeenCalled();
      expect(mocks.resolveQueuedTweetFailure).not.toHaveBeenCalled();
      expect(await getLearningSignals(agent.id)).toEqual(signalsBefore);
      expect(mocks.releaseAutopilotLock).toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('returns an already-posted result without posting a duplicate', async () => {
    const agent = await createAgent({
      handle: 'manual-post-ownership',
      name: 'Manual Post Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);
    const tweet = await createTweet({
      agentId: agent.id,
      content: 'already shipped',
      type: 'original',
      status: 'posted',
      topic: 'infra',
      xTweetId: 'x-existing',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: tweet.content, tweetId: tweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.alreadyPosted).toBe(true);
    expect(mocks.acquireAutopilotLock).not.toHaveBeenCalled();
    expect(mocks.postTweet).not.toHaveBeenCalled();
  });

  it('blocks a second manual reply to the same root conversation before calling X', async () => {
    const agent = await createAgent({
      handle: 'manual-reply-root-guard',
      name: 'Manual Reply Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);
    await createTweet({
      agentId: agent.id,
      content: 'already answered this root',
      type: 'reply',
      status: 'posted',
      topic: 'reply',
      xTweetId: 'x-existing-reply',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      followupForTweetId: 'target-reply-a',
      replyConversationId: 'root-tweet-1',
      scheduledAt: null,
    });
    const draft = await createTweet({
      agentId: agent.id,
      content: 'second answer to same root',
      type: 'reply',
      status: 'draft',
      topic: 'reply',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      followupForTweetId: 'target-reply-b',
      replyConversationId: 'root-tweet-1',
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: draft.content,
          tweetId: draft.id,
          replyToId: 'target-reply-b',
          conversationId: 'root-tweet-1',
        }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );
    const data = await response.json();
    const unchangedDraft = await getTweet(draft.id);

    expect(response.status).toBe(409);
    expect(data.code).toBe('duplicate_reply_conversation');
    expect(mocks.replyToTweet).not.toHaveBeenCalled();
    expect(unchangedDraft?.status).toBe('draft');
    expect(unchangedDraft?.xTweetId).toBeNull();
    expect(mocks.addPostLogEntry).toHaveBeenCalledWith(
      agent.id,
      expect.objectContaining({
        tweetId: draft.id,
        format: 'manual_reply_duplicate_gate',
        action: 'skipped',
      }),
    );
  });

  it('uses legacy reply_posted signals to block repeated root replies', async () => {
    const agent = await createAgent({
      handle: 'manual-reply-legacy-guard',
      name: 'Manual Reply Legacy Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);
    await addLearningSignal(agent.id, {
      xTweetId: 'legacy-posted-reply',
      signalType: 'reply_posted',
      surface: 'engage',
      rewardDelta: 0.34,
      metadata: {
        targetTweetId: 'legacy-root-tweet',
      },
    });
    const draft = await createTweet({
      agentId: agent.id,
      content: 'new answer to old root',
      type: 'reply',
      status: 'draft',
      topic: 'reply',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      followupForTweetId: 'legacy-root-tweet',
      replyConversationId: 'legacy-root-tweet',
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: draft.content,
          tweetId: draft.id,
          replyToId: 'legacy-root-tweet',
          conversationId: 'legacy-root-tweet',
        }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );
    const data = await response.json();

    expect(response.status).toBe(409);
    expect(data.code).toBe('duplicate_reply_conversation');
    expect(data.duplicateSource).toBe('learning_signal');
    expect(data.existingXTweetId).toBe('legacy-posted-reply');
    expect(mocks.replyToTweet).not.toHaveBeenCalled();
  });

  it('rejects tweet ids that do not belong to the agent', async () => {
    const agent = await createAgent({
      handle: 'manual-post-guard',
      name: 'Manual Post Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);
    const otherAgent = await createAgent({
      handle: 'manual-post-other',
      name: 'Other Agent',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-api-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-other',
    } as any);
    const otherTweet = await createTweet({
      agentId: otherAgent.id,
      content: 'this belongs somewhere else',
      type: 'original',
      status: 'queued',
      topic: 'infra',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: otherTweet.content, tweetId: otherTweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );

    expect(response.status).toBe(404);
    expect(mocks.postTweet).not.toHaveBeenCalled();
  });

  it('returns 409 when another cron or manual run holds the agent lock', async () => {
    const agent = await createAgent({
      handle: 'manual-post-blocked',
      name: 'Manual Post Guard',
      soulMd: '# soul',
      apiKey: 'encoded-app-key',
      apiSecret: 'encoded-app-secret',
      accessToken: 'encoded-access-token',
      accessSecret: 'encoded-access-secret',
      isConnected: 1,
      xUserId: 'x-guard-1',
    } as any);
    const tweet = await createTweet({
      agentId: agent.id,
      content: 'one writer at a time',
      type: 'original',
      status: 'queued',
      topic: 'infra',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    mocks.requireAgentAccess.mockResolvedValue({ user: { id: 'user-1' }, agent });
    mocks.acquireAutopilotLock.mockResolvedValue({
      acquired: false,
      owner: 'blocked-owner',
      lock: {
        agentId: agent.id,
        owner: 'cron',
        purpose: 'cron',
        acquiredAt: '2026-05-25T15:00:00.000Z',
        expiresAt: '2026-05-25T15:08:00.000Z',
      },
    });

    const response = await POST(
      new Request('http://localhost/api/agents/twitter/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: tweet.content, tweetId: tweet.id }),
      }) as any,
      { params: Promise.resolve({ id: agent.id }) }
    );

    expect(response.status).toBe(409);
    expect(mocks.postTweet).not.toHaveBeenCalled();
    expect(mocks.releaseAutopilotLock).not.toHaveBeenCalled();
  });
});
