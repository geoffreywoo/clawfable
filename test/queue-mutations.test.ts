import { afterEach, describe, expect, it } from 'vitest';
import {
  addAgentToUser,
  createAgent,
  createTweet,
  deleteAgent,
  getFeedback,
  getIdeaCandidates,
  getLearningSignals,
  getOrCreateUser,
  getSemanticBlocks,
  getTweet,
  resetReadCache,
  upsertIdeaCandidates,
} from '@/lib/kv-storage';
import { buildAntiFundPortfolioContext, ANTIFUND_PORTFOLIO_COMPANIES } from '@/lib/antifund-portfolio';
import {
  deleteAgentQueuedTweet,
  enqueueOperatorTweet,
  mutateAgentQueuedTweet,
  QueueMutationError,
} from '@/lib/queue-mutations';
import { buildResearchSemanticKey } from '@/lib/research-utils';
import { useCurrentPortfolioFixtureDate } from './fixtures/portfolio-registry-clock';

async function seedOwnedPrimaryAgent() {
  resetReadCache();
  const user = await getOrCreateUser('owner-qm-1', 'geoffwoo', 'Geoffrey Woo');
  const agent = await createAgent({
    handle: 'geoffwoo',
    name: 'Geoffrey Woo',
    soulMd: '# Voice\nSpecific, builder-operator tone.\n# Topics\n- AI infrastructure\n- biotechnology',
  } as any);
  await addAgentToUser(user.id, agent.id);
  return { agent, user };
}

describe('queue mutations service', () => {
  const createdAgentIds: string[] = [];

  afterEach(async () => {
    for (const id of createdAgentIds.splice(0)) {
      await deleteAgent(id);
    }
    resetReadCache();
  });

  it('enqueues an operator_written tweet with portfolio and story metadata', async () => {
    useCurrentPortfolioFixtureDate();
    const { agent, user } = await seedOwnedPrimaryAgent();
    createdAgentIds.push(agent.id);

    const portfolioCompanyContext = buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'cognition')!,
      'constructive_conviction',
    );

    const tweet = await enqueueOperatorTweet({ agent, user }, {
      content: 'Coding agents only matter once your verification harness catches regressions automatically.',
      type: 'original',
      topic: 'AI engineering',
      portfolioCompanyContext,
      storyClusterId: 'story-custom-1',
    });

    expect(tweet.status).toBe('queued');
    expect(tweet.contentProvenance).toBe('operator_written');
    expect(tweet.storyClusterId).toBe('story-custom-1');
    expect(tweet.portfolioCompanyContext?.companyId).toBe('cognition');
  });

  it('creates an immutable child draft and quarantines the V2 parent when edited', async () => {
    const { agent, user } = await seedOwnedPrimaryAgent();
    createdAgentIds.push(agent.id);

    const parent = await createTweet({
      agentId: agent.id,
      content: 'Automated battery testing still bottlenecks cell factories more than chemistry.',
      type: 'original',
      status: 'queued',
      topic: 'manufacturing',
      pipelineVersion: 'v2',
      ideaId: 'idea-parent-1',
      draftCandidateId: 'draft-parent-1',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const child = await mutateAgentQueuedTweet({ agent, user }, parent.id, {
      content: 'Cell factories stall on cycling verification queues long before chemistry hits a wall.',
    });

    expect(child.id).not.toBe(parent.id);
    expect(child.immutableParentId).toBe(parent.id);
    expect(child.contentProvenance).toBe('operator_written');
    expect(child.parentTweetId).toBe(parent.id);
    expect(child.status).toBe('queued');

    const refreshedParent = await getTweet(parent.id, { fresh: true });
    expect(refreshedParent?.status).toBe('quarantined');

    const signals = await getLearningSignals(agent.id);
    expect(signals.some((s) => s.signalType === 'edited_before_queue' && s.tweetId === child.id)).toBe(true);
  });

  it('records feedback, deleted_from_x signal, and semantic block on deletionReason except skipped', async () => {
    const { agent, user } = await seedOwnedPrimaryAgent();
    createdAgentIds.push(agent.id);

    const deletedPost = await createTweet({
      agentId: agent.id,
      content: 'This post had a bad premise. Do not regenerate this angle.',
      type: 'original',
      status: 'deleted_from_x',
      topic: 'AI startups',
      pipelineVersion: 'v2',
      ideaId: 'idea-del-x',
      xTweetId: '99887766',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    await upsertIdeaCandidates(agent.id, [{
      id: 'idea-del-x',
      agentId: agent.id,
      runId: 'run-x',
      briefId: 'brief-x',
      storyClusterId: 'story-x',
      semanticKey: buildResearchSemanticKey('bad startup premise'),
      topic: 'AI startups',
      claim: 'Bad startup claim',
      tension: 'None',
      implication: 'Skip it',
      authorReason: 'Owner interest',
      evidenceIds: [],
      status: 'selected',
      rejectionCodes: [],
      judgeScore: 0.5,
      judgeBreakdown: null,
      createdAt: new Date().toISOString(),
    } as any]);

    await mutateAgentQueuedTweet({ agent, user }, deletedPost.id, {
      deletionReason: 'Bad premise. Do not regenerate this angle.',
    });

    expect((await getFeedback(agent.id)).some((f) => f.tweetId === deletedPost.id)).toBe(true);
    expect((await getLearningSignals(agent.id)).some((s) => s.signalType === 'deleted_from_x')).toBe(true);
    expect((await getSemanticBlocks(agent.id)).length).toBeGreaterThan(0);

    const skippedPost = await createTweet({
      agentId: agent.id,
      content: 'Dismissed reason check.',
      type: 'original',
      status: 'deleted_from_x',
      topic: 'AI',
      xTweetId: '99887767',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });
    const signalCountBefore = (await getLearningSignals(agent.id)).length;
    await mutateAgentQueuedTweet({ agent, user }, skippedPost.id, { deletionReason: 'skipped' });
    expect((await getLearningSignals(agent.id)).length).toBe(signalCountBefore);
  });

  it('deletes a queued draft with feedback and semantic block, and throws 404 for unknown tweet', async () => {
    const { agent } = await seedOwnedPrimaryAgent();
    createdAgentIds.push(agent.id);

    const queued = await createTweet({
      agentId: agent.id,
      content: 'Generic filler about moats and compounding systems.',
      type: 'original',
      status: 'queued',
      topic: 'AI',
      pipelineVersion: 'v2',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const result = await deleteAgentQueuedTweet({ agent }, queued.id, {
      reason: 'Sounds manufactured and generic',
      reasonCode: 'bad_writing',
      permanent: false,
    });

    expect(result.success).toBe(true);
    expect(result.feedbackSource).toBe('user');
    expect(result.reasonCode).toBe('bad_writing');
    expect(await getTweet(queued.id, { fresh: true })).toBeNull();
    expect((await getSemanticBlocks(agent.id)).length).toBeGreaterThan(0);

    await expect(
      deleteAgentQueuedTweet({ agent }, 'missing-id', { permanent: false, reason: 'nope' }),
    ).rejects.toBeInstanceOf(QueueMutationError);
  });
});
