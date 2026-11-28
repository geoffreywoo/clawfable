import { useCurrentPortfolioFixtureDate } from './fixtures/portfolio-registry-clock';
import { describe, expect, it, vi } from 'vitest';
import {
  createAgent,
  addLearningSignal,
  createTweet,
  getFeedback,
  getIdeaCandidates,
  getLearningSignals,
  getSemanticBlocks,
  getTweet,
  saveFeedback,
  upsertIdeaCandidates,
} from '@/lib/kv-storage';

vi.mock('@/lib/auth', () => ({
  requireAgentAccess: vi.fn(async (id: string) => ({
    user: { id: 'user-1' },
    agent: { id, name: `Agent ${id}`, soulMd: '# soul' },
  })),
  handleAuthError: vi.fn((err: unknown) => {
    throw err;
  }),
}));

vi.mock('@/lib/delete-intent', () => ({
  inferDeleteIntent: vi.fn(async ({ tweetText }: { tweetText: string }) => `Inferred intent for: ${tweetText}`),
}));

vi.mock('@/lib/automation-entitlement', async () => {
  const actual = await vi.importActual<typeof import('@/lib/automation-entitlement')>('@/lib/automation-entitlement');
  return {
    ...actual,
    assertAgentAutomationEntitlement: vi.fn(async () => ({
      source: 'agent_exemption',
      eligible: true,
      reason: 'test exemption',
      verifiedAt: new Date().toISOString(),
      paidThrough: null,
      paidInvoiceId: null,
      paidAmountCents: null,
      paidCurrency: null,
    })),
  };
});

import { inferDeleteIntent } from '@/lib/delete-intent';
import { DELETE, PATCH } from '@/app/api/agents/[id]/queue/[tweetId]/route';
import { ANTIFUND_PORTFOLIO_COMPANIES, buildAntiFundPortfolioContext } from '@/lib/antifund-portfolio';

describe('queue ownership route guard', () => {
  it('answers 400 for a malformed JSON body instead of a parser 500', async () => {
    const agent = await createAgent({
      handle: 'queue-malformed-json',
      name: 'Queue Malformed',
      soulMd: '# soul',
    } as any);
    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'A complete queued draft with a concrete claim.',
      type: 'original',
      status: 'queued',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: queuedTweet.id }) },
    );
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data.error).toBe('Invalid JSON body');
    expect((await getTweet(queuedTweet.id))?.status).toBe('queued');
  });

  it('preserves canonical portfolio provenance when an operator edits a qualified sports-adjacent draft', async () => {
    useCurrentPortfolioFixtureDate();
    const agent = await createAgent({
      handle: 'portfolio-edit-qualified',
      name: 'Geoff Woo',
      soulMd: '# soul',
    } as any);
    const context = buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'betr')!,
      'constructive_conviction',
    );
    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'Betr can build the consumer media and distribution layer for sports betting.',
      type: 'original',
      status: 'queued',
      topic: 'Betr startup conviction',
      pipelineVersion: 'v2',
      portfolioCompanyContext: context,
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Betr can build an even larger media distribution business.' }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: queuedTweet.id }) },
    );
    const child = await response.json();

    expect(response.status).toBe(200);
    expect(child).toMatchObject({
      status: 'queued',
      portfolioCompanyContext: { companyId: 'betr', policyVersion: context.policyVersion },
    });
    expect(await getTweet(queuedTweet.id)).toMatchObject({ status: 'quarantined' });
    expect((await getLearningSignals(agent.id))[0].metadata).toMatchObject({
      portfolioCompanyId: 'betr',
      portfolioCompanyPolicyVersion: context.policyVersion,
      originalDraft: queuedTweet.content,
      editedDraft: child.content,
      acceptedEdit: true,
    });
  });

  it('rejects a portfolio edit that mixes business language with random players and events', async () => {
    const agent = await createAgent({
      handle: 'portfolio-edit-event',
      name: 'Geoff Woo',
      soulMd: '# soul',
    } as any);
    const context = buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'betr')!,
      'constructive_conviction',
    );
    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'Betr can build the consumer media and distribution layer for sports betting.',
      type: 'original',
      status: 'queued',
      topic: 'Betr startup conviction',
      pipelineVersion: 'v2',
      portfolioCompanyContext: context,
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Betr business will sign this NBA player tonight.' }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: queuedTweet.id }) },
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'account_publish_policy' });
    expect(await getTweet(queuedTweet.id)).toMatchObject({ status: 'queued' });
  });

  it('returns 404 when updating a tweet that belongs to another agent', async () => {
    const primaryAgent = await createAgent({
      handle: 'queue-owner-primary',
      name: 'Queue Owner Primary',
      soulMd: '# soul',
    } as any);
    const otherAgent = await createAgent({
      handle: 'queue-owner-other',
      name: 'Queue Owner Other',
      soulMd: '# soul',
    } as any);
    const foreignTweet = await createTweet({
      agentId: otherAgent.id,
      content: 'foreign tweet',
      type: 'original',
      status: 'draft',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'queued' }),
      }) as any,
      { params: Promise.resolve({ id: primaryAgent.id, tweetId: foreignTweet.id }) }
    );

    expect(response.status).toBe(404);
    await expect(getTweet(foreignTweet.id)).resolves.not.toBeNull();
  });

  it('returns 404 when deleting a tweet that belongs to another agent', async () => {
    const primaryAgent = await createAgent({
      handle: 'queue-delete-primary',
      name: 'Queue Delete Primary',
      soulMd: '# soul',
    } as any);
    const otherAgent = await createAgent({
      handle: 'queue-delete-other',
      name: 'Queue Delete Other',
      soulMd: '# soul',
    } as any);
    const foreignTweet = await createTweet({
      agentId: otherAgent.id,
      content: 'foreign delete tweet',
      type: 'original',
      status: 'draft',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await DELETE(
      new Request('http://localhost/api/queue', { method: 'DELETE' }) as any,
      { params: Promise.resolve({ id: primaryAgent.id, tweetId: foreignTweet.id }) }
    );

    expect(response.status).toBe(404);
    await expect(getTweet(foreignTweet.id)).resolves.not.toBeNull();
  });

  it('stores an explicit delete reason as negative feedback', async () => {
    const agent = await createAgent({
      handle: 'queue-delete-feedback',
      name: 'Queue Delete Feedback',
      soulMd: '# soul',
    } as any);
    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'delete me with explicit reason',
      type: 'original',
      status: 'queued',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await DELETE(
      new Request('http://localhost/api/queue', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Too generic and sounds unlike the operator.' }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: queuedTweet.id }) }
    );

    expect(response.status).toBe(200);
    await expect(getTweet(queuedTweet.id)).resolves.toBeNull();

    const feedback = await getFeedback(agent.id);
    expect(feedback.some((entry) =>
      entry.source === 'queue_delete' &&
      entry.tweetId === queuedTweet.id &&
      entry.reason === 'Too generic and sounds unlike the operator.' &&
      entry.userProvidedReason === true
    )).toBe(true);
  });

  it('infers delete intent when the operator skips a reason', async () => {
    const agent = await createAgent({
      handle: 'queue-delete-infer',
      name: 'Queue Delete Infer',
      soulMd: '# soul',
    } as any);
    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'delete me without a reason',
      type: 'original',
      status: 'queued',
      topic: 'AI',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await DELETE(
      new Request('http://localhost/api/queue', { method: 'DELETE' }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: queuedTweet.id }) }
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.feedbackSource).toBe('inferred');

    const feedback = await getFeedback(agent.id);
    expect(feedback.some((entry) =>
      entry.source === 'queue_delete' &&
      entry.tweetId === queuedTweet.id &&
      entry.userProvidedReason === false &&
      typeof entry.intentSummary === 'string' &&
      entry.intentSummary.length > 0
    )).toBe(true);
  });

  it('routes structured V2 premise feedback into semantic memory and candidate lineage', async () => {
    const agent = await createAgent({
      handle: 'queue-delete-v2-feedback',
      name: 'Queue Delete V2 Feedback',
      soulMd: '# soul',
    } as any);
    const now = new Date().toISOString();
    await upsertIdeaCandidates(agent.id, [{
      schemaVersion: 2,
      id: 'idea-v2-feedback',
      agentId: agent.id,
      generationRunId: 'run-v2-feedback',
      briefId: 'brief-v2-feedback',
      storyClusterId: 'story-v2-feedback',
      topic: 'AI startups',
      claim: 'Small AI teams gain company-formation leverage before incumbents gain efficiency.',
      tension: 'The incumbent story obscures new company formation.',
      implication: 'Founders should pursue larger product scope.',
      authorReason: 'The operator builds and invests in new companies.',
      evidenceIds: [],
      counterargument: null,
      factualRisk: 'low',
      semanticKey: 'ai:company:formation:leverage',
      noveltyScore: 0.9,
      evidenceScore: 0.5,
      identityScore: 0.9,
      judgeScore: 0.9,
      status: 'selected',
      rejectionCodes: [],
      createdAt: now,
      updatedAt: now,
    }]);
    const queuedTweet = await createTweet({
      agentId: agent.id,
      content: 'Small AI teams gain company-formation leverage before incumbents gain efficiency.',
      type: 'original',
      status: 'queued',
      topic: 'AI startups',
      pipelineVersion: 'v2',
      generationRunId: 'run-v2-feedback',
      storyClusterId: 'story-v2-feedback',
      ideaId: 'idea-v2-feedback',
      draftCandidateId: null,
      evidenceReferences: [],
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await DELETE(
      new Request('http://localhost/api/queue', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reasonCode: 'bad_premise', reason: 'Wrong company-formation claim.', permanent: true }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: queuedTweet.id }) },
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ reasonCode: 'bad_premise', blockScope: 'idea', permanentBlock: true });
    expect(await getSemanticBlocks(agent.id)).toEqual([
      expect.objectContaining({ ideaId: 'idea-v2-feedback', reasonCode: 'bad_premise', permanent: true }),
    ]);
    expect((await getIdeaCandidates(agent.id))[0]).toMatchObject({
      status: 'deleted',
      rejectionCodes: ['feedback:bad_premise'],
    });
    expect((await getLearningSignals(agent.id))[0].metadata).toMatchObject({
      pipelineVersion: 'v2',
      feedbackStage: 'idea',
      feedbackReasonCode: 'bad_premise',
    });
  });

  it('upserts deleted-from-X feedback when the operator supplies a better reason later', async () => {
    const agent = await createAgent({
      handle: 'queue-delete-from-x-explicit',
      name: 'Queue Delete From X Explicit',
      soulMd: '# soul',
    } as any);
    const deletedTweet = await createTweet({
      agentId: agent.id,
      content: 'tweet deleted from x',
      type: 'original',
      status: 'deleted_from_x',
      topic: 'AI',
      xTweetId: 'x-123',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    await saveFeedback(agent.id, {
      tweetId: deletedTweet.id,
      tweetText: deletedTweet.content,
      rating: 'down',
      generatedAt: '2026-04-01T00:00:00.000Z',
      intentSummary: 'Inferred intent',
      source: 'queue_delete',
      userProvidedReason: false,
    });

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deletionReason: 'Too promotional' }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: deletedTweet.id }) }
    );

    expect(response.status).toBe(200);

    const feedback = await getFeedback(agent.id);
    const matching = feedback.filter((entry) => entry.tweetId === deletedTweet.id);
    expect(matching.length).toBe(1);
    expect(matching[0].reason).toBe('Too promotional');
    expect(matching[0].userProvidedReason).toBe(true);
  });

  it('attributes explicit V2 live-deletion writing feedback without poisoning the idea', async () => {
    const agent = await createAgent({
      handle: 'queue-delete-from-x-v2-writing',
      name: 'Queue Delete From X V2 Writing',
      soulMd: '# soul',
    } as any);
    const now = new Date().toISOString();
    await upsertIdeaCandidates(agent.id, [{
      schemaVersion: 2,
      id: 'idea-v2-live-delete',
      agentId: agent.id,
      generationRunId: 'run-v2-live-delete',
      briefId: 'brief-v2-live-delete',
      storyClusterId: null,
      topic: 'AI startups',
      claim: 'Tiny teams can attempt larger companies.',
      tension: 'The efficiency framing misses company formation.',
      implication: 'Founders can start with broader product scope.',
      authorReason: 'The operator builds and invests in these teams.',
      evidenceIds: [],
      counterargument: null,
      factualRisk: 'low',
      semanticKey: 'ai:company:formation:teams',
      noveltyScore: 0.9,
      evidenceScore: 0.5,
      identityScore: 0.9,
      judgeScore: 0.9,
      status: 'posted',
      rejectionCodes: [],
      createdAt: now,
      updatedAt: now,
    }]);
    const deletedTweet = await createTweet({
      agentId: agent.id,
      content: 'tiny teams can now attempt much larger companies',
      type: 'original',
      status: 'deleted_from_x',
      topic: 'AI startups',
      pipelineVersion: 'v2',
      generationRunId: 'run-v2-live-delete',
      ideaId: 'idea-v2-live-delete',
      draftCandidateId: 'draft-v2-live-delete',
      xTweetId: 'x-v2-delete',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deletionReason: 'The writing sounds stiff and packaged.' }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: deletedTweet.id }) },
    );

    expect(response.status).toBe(200);
    expect((await getIdeaCandidates(agent.id))[0]).toMatchObject({ status: 'selected', rejectionCodes: [] });
    expect(await getSemanticBlocks(agent.id)).toEqual([
      expect.objectContaining({ scope: 'copy', reasonCode: 'bad_writing' }),
    ]);
    expect((await getLearningSignals(agent.id))[0].metadata).toMatchObject({
      pipelineVersion: 'v2',
      feedbackStage: 'writing',
      feedbackReasonCode: 'bad_writing',
    });
  });

  it.each([false, true])('keeps a skipped deletion reason unknown and preserves prior verified evidence (verified=%s)', async (verified) => {
    const agent = await createAgent({
      handle: `queue-delete-from-x-skip-${verified}`,
      name: 'Queue Delete From X Skip',
      soulMd: '# soul',
    } as any);
    const deletedTweet = await createTweet({
      agentId: agent.id,
      content: 'tweet skipped after deletion',
      type: 'original',
      status: 'deleted_from_x',
      topic: 'AI',
      xTweetId: 'x-456',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    if (verified) {
      await addLearningSignal(agent.id, {
        tweetId: deletedTweet.id, xTweetId: deletedTweet.xTweetId!, signalType: 'deleted_from_x',
        surface: 'cron', rewardDelta: -0.8, inferred: true,
        reason: 'Two official checks confirmed removal; editorial reason unknown.',
        metadata: { verifiedRemoval: true, confirmationCount: 2 },
      });
    }
    const priorSignals = await getLearningSignals(agent.id);
    vi.mocked(inferDeleteIntent).mockClear();

    const response = await PATCH(
      new Request('http://localhost/api/queue', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deletionReason: 'skipped' }),
      }) as any,
      { params: Promise.resolve({ id: agent.id, tweetId: deletedTweet.id }) }
    );

    expect(response.status).toBe(200);

    const updatedTweet = await getTweet(deletedTweet.id);
    expect(updatedTweet?.deletionReason).toBe('skipped');

    expect(await getFeedback(agent.id)).toEqual([]);
    expect(await getLearningSignals(agent.id)).toEqual(priorSignals);
    expect(inferDeleteIntent).not.toHaveBeenCalled();

  });
});
