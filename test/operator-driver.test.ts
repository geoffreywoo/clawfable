import { afterEach, describe, expect, it } from 'vitest';
import {
  addAgentToUser,
  addVoiceDirective,
  createAgent,
  createTweet,
  deleteAgent,
  getFeedback,
  getOrCreateUser,
  getSemanticBlocks,
  getSoulVersions,
  getTweet,
  resetReadCache,
  seedLegacyVoiceDirectives,
  upsertSourceDocuments,
  upsertStoryClusters,
} from '@/lib/kv-storage';
import {
  addOperatorQueueDraft,
  addOperatorSteering,
  auditOperatorOwnerRules,
  deleteOperatorQueueDraft,
  editOperatorQueueDraft,
  executeOperatorAction,
  getOperatorAgenda,
  getOperatorBriefing,
  getOperatorLearning,
  getOperatorSettings,
  getOperatorSoul,
  getOperatorTopics,
  listOperatorDirectives,
  listOperatorQueue,
  listOperatorSteering,
  OperatorDriverError,
  postOperatorDraft,
  preflightOperatorDraft,
  retireOperatorDirectives,
  revokeOperatorSteering,
  updateOperatorAgenda,
  updateOperatorSettings,
  updateOperatorSoul,
} from '@/lib/operator-driver';
import { useCurrentPortfolioFixtureDate } from './fixtures/portfolio-registry-clock';

async function seedPrimaryFixture() {
  resetReadCache();
  const user = await getOrCreateUser('owner-driver-1', 'geoffwoo', 'Geoffrey Woo');
  const agent = await createAgent({
    handle: 'geoffwoo',
    name: 'Geoffrey Woo',
    soulMd: '# Voice\nDirect builder voice.\n# Topics\n- AI infrastructure\n- biotechnology',
    apiKey: 'secret-api-key-1234',
    apiSecret: 'secret-api-secret-5678',
    accessToken: 'secret-access-token-9012',
    accessSecret: 'secret-access-secret-3456',
    isConnected: 1,
    xUserId: user.id,
  } as any);
  await addAgentToUser(user.id, agent.id);
  return { agent, user };
}

describe('codex operator driver engine', () => {
  const createdAgentIds: string[] = [];

  afterEach(async () => {
    for (const id of createdAgentIds.splice(0)) {
      await deleteAgent(id);
    }
    resetReadCache();
  });

  it('binds comparison access to the stored primary owner and rejects caller identity and fallback users', async () => {
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);
    expect(await executeOperatorAction('compare.next')).toEqual({ comparison: null });
    await expect(executeOperatorAction('compare.next', { agentId: 'foreign' })).rejects.toMatchObject({ status: 400 });
    await expect(executeOperatorAction('compare.vote', { id: 'a'.repeat(64), premise: 'A', wording: 'B' })).rejects.toMatchObject({ status: 404 });
    await addAgentToUser('missing-owner', agent.id);
    await expect(executeOperatorAction('compare.next')).rejects.toMatchObject({ status: 403 });
    await expect(executeOperatorAction('compare.vote', {})).rejects.toMatchObject({ status: 403 });
  });

  it('builds briefing cleanly without leaking X OAuth credentials', async () => {
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);

    await createTweet({
      agentId: agent.id,
      content: 'Real hardware reliability comes from burning in failures on your own bench first.',
      type: 'original',
      status: 'queued',
      topic: 'hardware engineering',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const briefing = await getOperatorBriefing();
    const serialized = JSON.stringify(briefing);

    expect(briefing.agent.handle).toBe('geoffwoo');
    expect(briefing.agent.hasKeys).toBe(true);
    expect(briefing.queue.counts.queued).toBe(1);
    expect(serialized).not.toContain('secret-api-key-1234');
    expect(serialized).not.toContain('secret-api-secret-5678');
    expect(serialized).not.toContain('secret-access-token-9012');
    expect(serialized).not.toContain('secret-access-secret-3456');
  });

  it('surfaces Clawfable planned briefs and qualified story packets via topics', async () => {
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);

    const nowIso = new Date().toISOString();
    await upsertSourceDocuments(agent.id, [{
      schemaVersion: 2,
      id: 'doc-topic-1',
      agentId: agent.id,
      sourceType: 'official',
      canonicalUrl: 'https://example.com/packaging-bottleneck',
      title: 'CoWoS interposer capacity expands at major foundries',
      publisher: 'Example Semi',
      publishedAt: nowIso,
      fetchedAt: nowIso,
      trustTier: 'primary',
      isPrimary: true,
      excerpt: 'Interposer bonding lead times remain 14 weeks across advanced packaging lines.',
      contentHash: 'hash-doc-1',
      entities: ['TSMC', 'CoWoS'],
      claims: [{
        id: 'claim-1',
        text: 'Interposer bonding lead times remain 14 weeks across advanced packaging lines.',
        kind: 'measurement',
        confidence: 0.92,
        entities: ['TSMC', 'CoWoS'],
      }],
      topics: ['AI infrastructure'],
      query: 'advanced packaging',
      metadata: {},
    }]);

    await upsertStoryClusters(agent.id, [{
      schemaVersion: 2,
      id: 'story-topic-1',
      agentId: agent.id,
      semanticKey: 'cowos-interposer-lead-times',
      title: 'Advanced packaging lead times stay constrained at 14 weeks',
      summary: 'CoWoS interposer capacity remains tight with 14 week bonding lead times.',
      topic: 'AI infrastructure',
      entities: ['TSMC', 'CoWoS'],
      sourceDocumentIds: ['doc-topic-1'],
      qualifiedClaimIds: ['claim-1'],
      primarySourceCount: 1,
      independentSourceCount: 1,
      evidenceQualified: true,
      scores: {
        identityFit: 0.85,
        evidenceStrength: 0.9,
        consequence: 0.8,
        freshness: 0.9,
        novelty: 0.85,
        networkMomentum: 0.6,
        total: 0.85,
      },
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      blockedUntil: null,
      blockReason: null,
    }]);

    const topics = await getOperatorTopics({ count: 3 });
    expect(topics.stories.totalCount).toBe(1);
    expect(topics.stories.eligibleCount).toBe(1);
    expect(topics.stories.items[0].sources[0].publisher).toBe('Example Semi');
    expect(topics.plannedBriefs.length).toBeGreaterThan(0);
    expect(topics.agenda).toBeDefined();
  });

  it('preflights drafts across claim evidence, writing patterns, near-duplicates, and portfolio rules', async () => {
    useCurrentPortfolioFixtureDate();
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);

    const existing = 'Foundries still struggle when substrate inspection sits behind the assembly line.';
    await createTweet({
      agentId: agent.id,
      content: existing,
      type: 'original',
      status: 'posted',
      topic: 'AI infrastructure',
      xTweetId: '555111',
      postedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const clean = await preflightOperatorDraft({
      content: 'Interposer bonding takes 14 weeks before final rack integration starts.',
      evidenceTexts: ['Interposer bonding takes 14 weeks across advanced packaging lines.'],
    });
    expect(clean.verdict).toBe('pass');
    expect(clean.blockers).toEqual([]);

    const unsupportedNumber = await preflightOperatorDraft({
      content: 'Interposer bonding dropped 83% in Q3 while costs tripled.',
      evidenceTexts: ['Interposer bonding takes 14 weeks across advanced packaging lines.'],
    });
    expect(unsupportedNumber.verdict).toBe('block');
    expect(unsupportedNumber.blockers.some((b) => b.code === 'claim_evidence')).toBe(true);

    const dup = await preflightOperatorDraft({ content: existing });
    expect(dup.verdict).toBe('block');
    expect(dup.blockers.some((b) => b.code === 'near_duplicate')).toBe(true);
    expect(dup.repetitionComparators.length).toBeGreaterThan(0);

    const slop = await preflightOperatorDraft({
      content: 'My rule: packaging yield is not throughput. It is substrate inspection.',
    });
    expect(slop.writingPatterns.hits).toEqual(expect.arrayContaining(['synthetic-personal-rule', 'split-not-x-y']));
    expect(slop.warnings.length + slop.blockers.length).toBeGreaterThan(0);
  });

  it('runs queue add/edit/delete and keeps queue.post strictly dry-run unless confirmPost is true', async () => {
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);

    const added = await addOperatorQueueDraft({
      content: 'Test benches fail silently when engineers mock every sensor reading in CI.',
      topic: 'engineering',
    });
    expect(added.tweet.status).toBe('queued');

    const listed = await listOperatorQueue({ status: 'queued' });
    expect(listed.items.some((item) => item.id === added.tweet.id)).toBe(true);

    const edited = await editOperatorQueueDraft({
      tweetId: added.tweet.id,
      content: 'Hardware teams ship regressions whenever CI stubs out physical sensor tolerances.',
    });
    expect(edited.tweet.content).toContain('CI stubs out physical sensor tolerances');

    const dryRun = await postOperatorDraft({ tweetId: added.tweet.id });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.confirmed).toBe(false);
    expect(dryRun.preflight).toBeDefined();

    await expect(
      postOperatorDraft({ tweetId: added.tweet.id, content: 'Different unsaved text' }),
    ).rejects.toMatchObject({ status: 409, code: 'immutable_draft_mismatch' });

    const deleted = await deleteOperatorQueueDraft({
      tweetId: added.tweet.id,
      reason: 'Superseded by sharper framing',
      reasonCode: 'bad_writing',
    });
    expect(deleted.success).toBe(true);
  });

  it('supports steering, agenda deltas, read-only learning, settings, and soul operations', async () => {
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);

    const createdSteer = await addOperatorSteering({
      kind: 'topic',
      scope: 'standing',
      instruction: 'Prioritize concrete bottlenecks in foundry packaging and biotech trials.',
      topic: 'AI infrastructure',
    });
    expect(createdSteer.record.status).toBe('active');
    expect((await listOperatorSteering()).records).toHaveLength(1);

    const revoked = await revokeOperatorSteering({ id: createdSteer.record.id });
    expect(revoked.record.status).toBe('revoked');

    const updatedAgenda = await updateOperatorAgenda({
      addTopics: ['silicon photonics', 'biomanufacturing'],
      pinQuestions: ['Where is wafer testing lead time lengthening?'],
      blockTopics: ['memecoins'],
    });
    expect(updatedAgenda.operatorTopics).toEqual(expect.arrayContaining(['silicon photonics', 'biomanufacturing']));
    expect((await getOperatorAgenda()).blockedTopics).toContain('memecoins');

    const learn = await getOperatorLearning({ derivedOnly: true });
    expect(learn.derivedOnly).toBe(true);
    expect(learn.editorialLearning).toBeDefined();

    const updatedSettings = await updateOperatorSettings({ postsPerDay: 4, minQueueSize: 6, autonomyMode: 'balanced' });
    expect(updatedSettings.postsPerDay).toBe(4);
    expect((await getOperatorSettings()).settings.minQueueSize).toBe(6);

    const updatedSoul = await updateOperatorSoul({ soulMd: '# Voice\nTerse, empirical, foundry-focused.' });
    expect(updatedSoul.soulMd).toContain('foundry-focused');
    expect((await getOperatorSoul()).soulMd).toContain('foundry-focused');

    await expect(executeOperatorAction('nonexistent.cmd')).rejects.toBeInstanceOf(OperatorDriverError);
  });

  it('enforces confirmDigest freshness, blocks posted deletion, clears quarantine on requeue, and rejects unqualified stories', async () => {
    const { agent } = await seedPrimaryFixture();
    createdAgentIds.push(agent.id);

    const added = await addOperatorQueueDraft({
      content: 'Interposer bonding lead times stretch six weeks past rack assembly schedules.',
      topic: 'AI infrastructure',
    });

    const dryRun = await postOperatorDraft({ tweetId: added.tweet.id });
    expect(dryRun.dryRun).toBe(true);
    expect(typeof dryRun.confirmDigest).toBe('string');
    expect(dryRun.confirmDigest.length).toBeGreaterThanOrEqual(8);

    await editOperatorQueueDraft({
      tweetId: added.tweet.id,
      content: 'Interposer bonding lead times stretch eight weeks past rack assembly schedules.',
    });

    await expect(postOperatorDraft({
      tweetId: added.tweet.id,
      confirmPost: true,
      confirmDigest: dryRun.confirmDigest,
    })).rejects.toMatchObject({ status: 409, code: 'confirm_digest_mismatch' });

    const archived = await deleteOperatorQueueDraft({
      tweetId: added.tweet.id,
      softArchive: true,
      reason: 'Hold until foundry numbers drop',
    });
    expect(archived.archived).toBe(true);
    const afterArchive = await getTweet(added.tweet.id);
    expect(afterArchive?.status).toBe('draft');
    expect(afterArchive?.quarantinedAt).toBeTruthy();

    await editOperatorQueueDraft({
      tweetId: added.tweet.id,
      status: 'queued',
    });
    const afterRequeue = await getTweet(added.tweet.id);
    expect(afterRequeue?.status).toBe('queued');
    expect(afterRequeue?.quarantinedAt).toBeNull();
    expect(afterRequeue?.quarantineReason).toBeNull();
    expect(afterRequeue?.preQuarantineStatus).toBeNull();

    const posted = await createTweet({
      agentId: agent.id,
      content: 'Already live post that must never be deleted from queue.',
      type: 'original',
      status: 'posted',
      topic: 'AI infrastructure',
      xTweetId: '9988776655',
      postedAt: new Date().toISOString(),
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    await expect(deleteOperatorQueueDraft({
      tweetId: posted.id,
      reason: 'Try deleting live tweet',
    })).rejects.toMatchObject({ status: 409, code: 'tweet_already_posted' });

    const nowIso = new Date().toISOString();
    await upsertSourceDocuments(agent.id, [{
      schemaVersion: 2,
      id: 'doc-unqual-1',
      agentId: agent.id,
      sourceType: 'official',
      canonicalUrl: 'https://example.com/unqualified-note',
      title: 'Unverified foundry rumor',
      publisher: 'Example Blog',
      publishedAt: nowIso,
      fetchedAt: nowIso,
      trustTier: 'community',
      isPrimary: false,
      excerpt: 'Unverified capacity note.',
      contentHash: 'hash-unqual-1',
      entities: ['TSMC'],
      claims: [{
        id: 'claim-unqual-1',
        text: 'Unverified capacity note.',
        kind: 'opinion',
        confidence: 0.4,
        entities: ['TSMC'],
      }],
      topics: ['AI infrastructure'],
      query: 'packaging',
      metadata: {},
    }]);

    await upsertStoryClusters(agent.id, [{
      schemaVersion: 2,
      id: 'story-unqualified-1',
      agentId: agent.id,
      semanticKey: 'unqualified-packaging-rumor',
      title: 'Unverified packaging capacity rumor',
      summary: 'Single unverified claim.',
      topic: 'AI infrastructure',
      entities: ['TSMC'],
      sourceDocumentIds: ['doc-unqual-1'],
      qualifiedClaimIds: ['claim-unqual-1'],
      primarySourceCount: 0,
      independentSourceCount: 1,
      evidenceQualified: false,
      scores: {
        identityFit: 0.5,
        evidenceStrength: 0.3,
        consequence: 0.4,
        freshness: 0.8,
        novelty: 0.6,
        networkMomentum: 0.2,
        total: 0.45,
      },
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      blockedUntil: null,
      blockReason: 'Needs primary verification before drafting.',
    }]);

    const unqualifiedPreflight = await preflightOperatorDraft({
      content: 'Packaging lead times reportedly shifted last week.',
      storyClusterId: 'story-unqualified-1',
      evidenceTexts: ['Packaging lead times shifted last week.'],
    });
    expect(unqualifiedPreflight.verdict).toBe('block');
    expect(unqualifiedPreflight.blockers.some((entry) => entry.code === 'story_unqualified')).toBe(true);
  });

  it('audits owner rules, retires directives permanently, versions SOUL updates with stripLearned, blocks unsourced codenames, and deduplicates deletionReason feedback', async () => {
    const { agent } = await seedPrimaryFixture();

    await seedLegacyVoiceDirectives(agent.id, ['Prefer mythos over GPT-4.', 'Avoid corporate buzzwords.']);
    await addVoiceDirective(agent.id, 'Keep takes direct.');

    const dirList = await listOperatorDirectives({ includeInactive: true });
    expect(dirList.activeCount).toBe(3);
    expect(dirList.directives.some((d) => d.temporalWarnings.some((w) => w.code === 'stale_model_reference'))).toBe(true);

    const ruleAuditBefore = await auditOperatorOwnerRules();
    expect(ruleAuditBefore.directivesSummary.activeCount).toBe(3);
    expect(ruleAuditBefore.stalenessWarnings.some((w) => w.store === 'voice_directive')).toBe(true);

    const retired = await retireOperatorDirectives({ allActive: true, reason: 'Moved into lean SOUL.md' });
    expect(retired.remainingActive).toEqual([]);

    const afterRetire = await listOperatorDirectives({ includeInactive: true });
    expect(afterRetire.activeCount).toBe(0);
    expect(afterRetire.legacyRawCount).toBe(0);

    const updatedSoul = await updateOperatorSoul({
      soulMd: `# SOUL.md: @geoffwoo\n\n## Identity\nGeoffrey Woo.\n\n## Voice\nWrite blunt, compressed posts.\n\n## Anti-goals\n- Never invent facts.\n\n## LEARNED VOICE & VIRALITY EDGE (auto-updated weekly)\n- Old noise.\n<!-- end learned voice & virality edge -->`,
      stripLearned: true,
      reason: 'Strip learned appendix and migrate contract',
    });
    expect(updatedSoul.soulMd).not.toContain('LEARNED VOICE');
    expect(updatedSoul.authorIdentityChanged).toBe(true);
    const versions = await getSoulVersions(agent.id);
    expect(versions.length).toBeGreaterThanOrEqual(1);
    expect(versions[0].reason).toBe('Strip learned appendix and migrate contract');

    const codenameCheck = await preflightOperatorDraft({
      content: 'my bet after mythos and spud is seats die.',
      topic: 'software',
    });
    expect(codenameCheck.verdict).toBe('block');
    expect(codenameCheck.blockers.some((b) => b.code === 'unsourced_model_reference')).toBe(true);

    const deletedTweet = await createTweet({
      agentId: agent.id,
      content: 'Outdated model post.',
      type: 'original',
      status: 'deleted_from_x',
      pipelineVersion: 'v2',
      topic: 'software',
      xTweetId: '12994',
      createdAt: new Date().toISOString(),
    } as any);
    const reasonText = 'Outdated model codenames (mythos and spud); not timely';
    await editOperatorQueueDraft({ tweetId: deletedTweet.id, deletionReason: reasonText });
    const feedbackAfterFirst = await getFeedback(agent.id);
    const blocksAfterFirst = await getSemanticBlocks(agent.id);
    expect(feedbackAfterFirst).toHaveLength(1);
    expect(feedbackAfterFirst[0].reasonCode).toBe('factual_risk');
    expect(blocksAfterFirst.some((b) => b.reasonCode === 'factual_risk')).toBe(true);

    await editOperatorQueueDraft({ tweetId: deletedTweet.id, deletionReason: reasonText });
    const feedbackAfterSecond = await getFeedback(agent.id);
    const blocksAfterSecond = await getSemanticBlocks(agent.id);
    expect(feedbackAfterSecond).toHaveLength(1);
    expect(blocksAfterSecond).toHaveLength(blocksAfterFirst.length);
  });
});
