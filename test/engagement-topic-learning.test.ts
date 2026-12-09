import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBanditPolicy,
  scoreLearnedArmPrior,
  scoreTopicBanditSignal,
  summarizeBanditExploitLessons,
  type BanditArmScore,
  type BanditPolicy,
} from '@/lib/bandit';
import { buildGenerationBriefsV2 } from '@/lib/generation-v2';
import {
  addAgentToUser,
  addPerformanceEntry,
  createAgent,
  createTweet,
  deleteAgent,
  getFeedback,
  getOrCreateUser,
  getTweet,
  resetReadCache,
  setTrendingCache,
  upsertSourceDocuments,
  upsertStoryClusters,
} from '@/lib/kv-storage';
import {
  deleteOperatorQueueDraft,
  getOperatorLearning,
  getOperatorTopics,
  preflightOperatorDraft,
} from '@/lib/operator-driver';
import { computePerformanceLiftReward } from '@/lib/outcome-rewards';
import {
  buildPerformanceSignalBaseline,
  computeEngagementQualitySignals,
  computeRelativeSpreadSignal,
} from '@/lib/performance-signals';
import { clusterAndQualifySources } from '@/lib/research-pipeline';
import { buildManualTopicProfile, enrichTrendingTopics } from '@/lib/source-planner';
import { buildTopicEngagementBoard } from '@/lib/topic-engagement-board';
import type { TrendingTopic } from '@/lib/trending';
import type { ResearchAgenda, SourceDocument, StoryCluster, TweetPerformance } from '@/lib/types';
import type { VoiceProfile } from '@/lib/soul-parser';
import { computeActionRewards } from '@/lib/virality-signals';
import { formatOperatorOutput } from '@/scripts/clawfable';

const BASE_NOW = new Date('2026-08-25T12:00:00.000Z');

function makePerformance(
  overrides: Partial<TweetPerformance> = {},
): TweetPerformance {
  return {
    tweetId: overrides.tweetId ?? 'tweet-1',
    xTweetId: overrides.xTweetId ?? 'x-1',
    content: overrides.content ?? 'Inference economics invert once memory bandwidth becomes the bottleneck.',
    format: overrides.format ?? 'hot_take',
    topic: overrides.topic ?? 'AI infrastructure',
    postedAt: overrides.postedAt ?? '2026-08-22T12:00:00.000Z',
    checkedAt: overrides.checkedAt ?? '2026-08-24T12:00:00.000Z',
    likes: overrides.likes ?? 24,
    retweets: overrides.retweets ?? 4,
    replies: overrides.replies ?? 3,
    quotes: overrides.quotes ?? 2,
    bookmarks: overrides.bookmarks ?? 5,
    impressions: overrides.impressions ?? 3000,
    engagementRate: overrides.engagementRate ?? 1.8,
    wasViral: overrides.wasViral ?? false,
    source: overrides.source ?? 'autopilot',
    performanceCheckpoint: overrides.performanceCheckpoint ?? 'full_24h',
    ...overrides,
  };
}

function makeArm(
  overrides: Partial<BanditArmScore> & Pick<BanditArmScore, 'arm' | 'family'>,
): BanditArmScore {
  return {
    pulls: overrides.pulls ?? 4,
    localPulls: overrides.localPulls ?? overrides.pulls ?? 4,
    outcomePulls: overrides.outcomePulls ?? overrides.pulls ?? 4,
    globalPulls: overrides.globalPulls ?? 1,
    priorPulls: overrides.priorPulls ?? 2,
    successes: overrides.successes ?? 2,
    failures: overrides.failures ?? 0.5,
    meanReward: overrides.meanReward ?? 0.65,
    globalMeanReward: overrides.globalMeanReward ?? 0.55,
    explorationBonus: overrides.explorationBonus ?? 0.16,
    uncertainty: overrides.uncertainty ?? 0.18,
    alpha: overrides.alpha ?? 2,
    beta: overrides.beta ?? 1,
    ucbScore: overrides.ucbScore ?? 0.8,
    thompsonScore: overrides.thompsonScore ?? 0.78,
    coldStart: overrides.coldStart ?? false,
    source: overrides.source ?? 'local_evidence',
    localShare: overrides.localShare ?? 0.8,
    ...overrides,
  };
}

function makePolicy(topicArms: BanditArmScore[]): BanditPolicy {
  return {
    trainingSource: 'autopilot',
    totalPulls: 24,
    successThreshold: 12,
    globalPriorWeight: 0.25,
    localEvidenceWeight: 0.75,
    formatArms: [makeArm({ arm: 'hot_take', family: 'format', outcomePulls: 5, meanReward: 0.76 })],
    topicArms,
    lengthArms: [makeArm({ arm: 'medium', family: 'length' })],
    hookArms: [makeArm({ arm: 'bold_claim', family: 'hook', outcomePulls: 5, meanReward: 0.74 })],
    toneArms: [makeArm({ arm: 'analytical', family: 'tone', outcomePulls: 5, meanReward: 0.72 })],
    specificityArms: [makeArm({ arm: 'concrete', family: 'specificity' })],
    structureArms: [makeArm({ arm: 'argument', family: 'structure', outcomePulls: 5, meanReward: 0.71 })],
    summary: [],
  };
}

const voiceProfile: VoiceProfile = {
  tone: 'direct technical founder',
  topics: ['AI infrastructure', 'biotechnology', 'aerospace'],
  antiGoals: ['hype filler'],
  communicationStyle: 'concrete analytical observations',
  summary: 'Founder and deep-tech investor.',
};

describe('engagement, like, RT, and topic exploration learning', () => {
  const createdAgentIds: string[] = [];

  afterEach(async () => {
    for (const id of createdAgentIds.splice(0)) {
      await deleteAgent(id);
    }
    resetReadCache();
  });

  it('rewards high likes/RTs and penalizes unendorsed rage-bait ratios across signal evaluators', () => {
    const history = Array.from({ length: 6 }, (_, index) => makePerformance({
      tweetId: `hist-${index}`,
      xTweetId: `xh-${index}`,
      topic: 'AI infrastructure',
      likes: 12,
      retweets: 2,
      replies: 2,
      quotes: 1,
      bookmarks: 2,
      impressions: 2000,
      engagementRate: 1.0,
    }));

    const endorsedWinner = makePerformance({
      tweetId: 'winner',
      xTweetId: 'x-winner',
      likes: 88,
      retweets: 19,
      replies: 9,
      quotes: 6,
      bookmarks: 22,
      impressions: 4200,
      engagementRate: 3.4,
    });

    const ratioBait = makePerformance({
      tweetId: 'ratio',
      xTweetId: 'x-ratio',
      likes: 2,
      retweets: 0,
      replies: 28,
      quotes: 0,
      bookmarks: 0,
      impressions: 4200,
      engagementRate: 0.7,
    });

    const winnerQuality = computeEngagementQualitySignals(endorsedWinner, { avgLikes: 12, avgRetweets: 2 });
    const ratioQuality = computeEngagementQualitySignals(ratioBait, { avgLikes: 12, avgRetweets: 2 });

    expect(winnerQuality.endorsementGate).toBe(1);
    expect(winnerQuality.ratioRisk).toBe(0);
    expect(winnerQuality.likeRetweetQualityBonus).toBeGreaterThan(0.1);

    expect(ratioQuality.endorsementGate).toBeLessThan(0.2);
    expect(ratioQuality.ratioRisk).toBeGreaterThan(0.35);
    expect(ratioQuality.likeRetweetQualityBonus).toBe(0);

    const baseline = buildPerformanceSignalBaseline(history);
    expect(computeRelativeSpreadSignal(endorsedWinner, baseline).score)
      .toBeGreaterThan(computeRelativeSpreadSignal(ratioBait, baseline).score);

    const winnerAction = computeActionRewards(endorsedWinner, { avgLikes: 12, avgRetweets: 2, avgQuotes: 1, avgBookmarks: 2 });
    const ratioAction = computeActionRewards(ratioBait, { avgLikes: 12, avgRetweets: 2, avgQuotes: 1, avgBookmarks: 2 });
    expect(winnerAction.total).toBeGreaterThan(ratioAction.total);
    expect(winnerAction.repostReward).toBeGreaterThan(ratioAction.repostReward);
    expect(ratioAction.negativeFeedbackRisk).toBeGreaterThan(winnerAction.negativeFeedbackRisk);

    const winnerLift = computePerformanceLiftReward(endorsedWinner, { avgLikes: 12, avgRetweets: 2 }, history);
    const ratioLift = computePerformanceLiftReward(ratioBait, { avgLikes: 12, avgRetweets: 2 }, history);
    expect(winnerLift).toBeGreaterThan(0.35);
    expect(ratioLift).toBeLessThan(winnerLift);
    expect(ratioLift).toBeLessThan(0);
  });

  it('scores topic bandit priors, exploration bonuses, and exploit lessons cleanly', () => {
    const policy = makePolicy([
      makeArm({ arm: 'AI infrastructure', family: 'topic', pulls: 8, outcomePulls: 6, meanReward: 0.84, explorationBonus: 0.05 }),
      makeArm({ arm: 'aerospace', family: 'topic', pulls: 1, outcomePulls: 1, meanReward: 0.56, explorationBonus: 0.34 }),
      makeArm({ arm: 'crypto hype', family: 'topic', pulls: 7, outcomePulls: 5, meanReward: 0.22, explorationBonus: 0.06 }),
    ]);

    const winnerSignal = scoreTopicBanditSignal(policy, 'ai infrastructure');
    const underTestedSignal = scoreTopicBanditSignal(policy, 'aerospace');
    const coldSignal = scoreTopicBanditSignal(policy, 'biotechnology');
    const lagSignal = scoreTopicBanditSignal(policy, 'crypto hype');

    expect(winnerSignal.prior).toBeGreaterThan(0.5);
    expect(winnerSignal.explorationBonus).toBe(0);
    expect(winnerSignal.underTested).toBe(false);

    expect(underTestedSignal.prior).toBe(0);
    expect(underTestedSignal.underTested).toBe(true);
    expect(underTestedSignal.explorationBonus).toBeGreaterThan(0.15);

    expect(coldSignal.prior).toBe(0);
    expect(coldSignal.underTested).toBe(true);
    expect(coldSignal.explorationBonus).toBeGreaterThan(0.1);

    expect(lagSignal.prior).toBeLessThan(-0.35);
    expect(lagSignal.explorationBonus).toBe(0);

    const winnerPrior = scoreLearnedArmPrior(policy, {
      format: 'hot_take',
      topic: 'AI infrastructure',
      hook: 'bold_claim',
      tone: 'analytical',
      structure: 'argument',
    });
    expect(winnerPrior.families).toContain('topic');
    expect(winnerPrior.prior).toBeGreaterThan(0.4);

    const lessons = summarizeBanditExploitLessons(policy, 5);
    expect(lessons.some((line) => line.startsWith('Topic "AI infrastructure"'))).toBe(true);
  });

  it('ranks manual topic clusters by confidence-adjusted per-post quality rather than sheer volume', () => {
    const nowIso = new Date().toISOString();
    const highQualityPosts = [
      makePerformance({
        tweetId: 'q1',
        xTweetId: 'xq-1',
        topic: 'compute',
        likes: 110,
        retweets: 24,
        quotes: 8,
        bookmarks: 30,
        impressions: 6000,
        postedAt: nowIso,
        checkedAt: nowIso,
        relativeSpreadScore: 0.85,
        content: 'Memory bandwidth shapes inference latency far more than peak FLOPS at scale.',
      }),
      makePerformance({
        tweetId: 'q2',
        xTweetId: 'xq-2',
        topic: 'compute',
        likes: 95,
        retweets: 18,
        quotes: 5,
        bookmarks: 22,
        impressions: 5200,
        postedAt: nowIso,
        checkedAt: nowIso,
        relativeSpreadScore: 0.82,
        content: 'Co-packaged optics changes cluster topology years before power density plateaus.',
      }),
    ];
    const noisyVolumePosts = Array.from({ length: 12 }, (_, idx) => makePerformance({
      tweetId: `n-${idx}`,
      xTweetId: `xn-${idx}`,
      topic: 'startups',
      likes: 6,
      retweets: 0,
      replies: 1,
      quotes: 0,
      bookmarks: 0,
      impressions: 900,
      postedAt: nowIso,
      checkedAt: nowIso,
      relativeSpreadScore: 0.25,
      content: `Founder hiring note number ${idx} with concrete bench cycle observations.`,
    }));

    const profile = buildManualTopicProfile([...noisyVolumePosts, ...highQualityPosts], null);
    expect(profile.length).toBeGreaterThanOrEqual(2);
    expect(profile[0].topic).toBe('compute');
    expect(profile[0].avgLikes).toBeGreaterThan(90);
    expect(profile[0].avgRetweets).toBeGreaterThan(15);
    expect(profile[0].avgImpressions).toBeGreaterThan(5000);
  });

  it('propagates topic outcomes and exploration bonuses into trending, stories, and brief planning', () => {
    const policy = makePolicy([
      makeArm({ arm: 'AI infrastructure', family: 'topic', pulls: 8, outcomePulls: 6, meanReward: 0.86 }),
      makeArm({ arm: 'biotechnology', family: 'topic', pulls: 8, outcomePulls: 6, meanReward: 0.18 }),
      makeArm({ arm: 'aerospace', family: 'topic', pulls: 0, outcomePulls: 0, meanReward: 0.5, explorationBonus: 0.35 }),
    ]);

    const nowTs = BASE_NOW.toISOString();
    const baseTopic: Omit<TrendingTopic, 'id' | 'category' | 'headline'> = {
      source: 'x_network',
      relevanceScore: 70,
      timestamp: nowTs,
      tweetCount: 5,
      sourceCount: 3,
      isPrimarySource: true,
      topTweet: {
        id: 't-top',
        author: 'builder',
        text: 'Concrete engineering constraint',
        likes: 80,
        retweets: 22,
      },
    };

    const enriched = enrichTrendingTopics([
      { ...baseTopic, id: 1, category: 'biotechnology', headline: 'Biotechnology clinical trial supply timelines tighten' },
      { ...baseTopic, id: 2, category: 'aerospace', headline: 'Aerospace launch cadence depends on propellant valves' },
      { ...baseTopic, id: 3, category: 'AI infrastructure', headline: 'AI infrastructure optical interconnect yields improve' },
    ], voiceProfile, null, 'moderate', policy);

    const byCat = Object.fromEntries(enriched.map((t) => [t.category, t]));
    expect(byCat['AI infrastructure'].fitScores.total).toBeGreaterThan(byCat.biotechnology.fitScores.total);
    expect(byCat.aerospace.fitScores.explorationBonus).toBeGreaterThan(0);
    expect(byCat.aerospace.fitScores.total).toBeGreaterThan(byCat.biotechnology.fitScores.total);

    const doc = (id: string, topic: string, title: string): SourceDocument => ({
      schemaVersion: 2,
      id,
      agentId: 'agent-1',
      sourceType: 'official',
      canonicalUrl: `https://example.com/${id}`,
      publisher: `Publisher ${id}`,
      title,
      publishedAt: nowTs,
      fetchedAt: nowTs,
      trustTier: 'primary',
      isPrimary: true,
      excerpt: `${title} backed by primary engineering release benchmarks.`,
      contentHash: `hash-${id}`,
      entities: [topic],
      claims: [{ id: `claim-${id}`, text: `${title} measured concrete throughput gains.`, kind: 'fact', confidence: 0.9, entities: [topic] }],
      topics: [topic],
      query: topic,
      metadata: { networkMomentum: 0.7 },
    });

    const researchAgenda: ResearchAgenda = {
      schemaVersion: 2,
      agentId: 'agent-1',
      queries: ['AI infrastructure', 'biotechnology', 'aerospace'],
      pinnedQuestions: [],
      blockedTopics: [],
      blockedStoryKeys: [],
      domainWeights: { ai: 0.8, biotech: 0.8, aerospace: 0.8 },
      rssFeeds: [],
      githubRepositories: [],
      updatedAt: nowTs,
    };

    const docs = [
      doc('d-bio', 'biotechnology', 'Biotechnology manufacturing yield report'),
      doc('d-aero', 'aerospace', 'Aerospace propulsion reusability test results'),
      doc('d-ai', 'AI infrastructure', 'AI infrastructure silicon interposer benchmark'),
    ];
    const stories = clusterAndQualifySources({
      agentId: 'agent-1',
      documents: docs,
      agenda: researchAgenda,
      now: BASE_NOW,
    });
    const storyByTopic = Object.fromEntries(stories.map((s) => [s.topic, s]));
    expect(storyByTopic['AI infrastructure'].evidenceQualified).toBe(true);
    expect(storyByTopic.aerospace.evidenceQualified).toBe(true);
    expect(storyByTopic.biotechnology.evidenceQualified).toBe(true);

    const briefs = buildGenerationBriefsV2({
      count: 3,
      stories,
      documents: docs,
      voiceProfile,
      analysis: {
        agentId: 'agent-1',
        analyzedAt: nowTs,
        sampleSize: 20,
        avgLikes: 20,
        avgRetweets: 3,
        avgReplies: 2,
        topFormats: ['hot_take'],
        engagementPatterns: {
          bestHours: [14],
          bestFormats: ['hot_take'],
          topTopics: ['biotechnology', 'aerospace', 'AI infrastructure'],
          avgLength: 160,
        },
        voiceProfile,
      } as any,
      learnings: null,
      style: {
        autonomyMode: 'explore',
        trendMixTarget: 100,
        trendTolerance: 'moderate',
        exploration: { rate: 50, underusedFormats: [], underusedTopics: ['aerospace'] },
        banditPolicy: policy,
      } as any,
      trending: [],
      allTweets: [],
      now: BASE_NOW,
    });

    const firstStoryBrief = briefs.find((brief) => brief.storyClusterId !== null);
    expect(firstStoryBrief?.topic).toBe('AI infrastructure');
  });

  it('builds engagementTopicBoard separating proven winners, exploration bets, and underperformers, and surfaces it in operator driver & CLI', async () => {
    const policy = makePolicy([
      makeArm({ arm: 'AI infrastructure', family: 'topic', pulls: 6, outcomePulls: 5, meanReward: 0.84 }),
      makeArm({ arm: 'politics', family: 'topic', pulls: 5, outcomePulls: 4, meanReward: 0.2 }),
      makeArm({ arm: 'robotics', family: 'topic', pulls: 1, outcomePulls: 1, meanReward: 0.58, explorationBonus: 0.3 }),
    ]);

    const history: TweetPerformance[] = [
      makePerformance({ tweetId: 'w1', xTweetId: 'xw1', topic: 'AI infrastructure', likes: 90, retweets: 20, replies: 8, quotes: 6, bookmarks: 20, impressions: 4000 }),
      makePerformance({ tweetId: 'w2', xTweetId: 'xw2', topic: 'AI infrastructure', likes: 70, retweets: 15, replies: 5, quotes: 4, bookmarks: 14, impressions: 3200 }),
      makePerformance({ tweetId: 'w3', xTweetId: 'xw3', topic: 'AI infrastructure', likes: 65, retweets: 12, replies: 6, quotes: 3, bookmarks: 11, impressions: 2800 }),
      makePerformance({ tweetId: 'm1', xTweetId: 'xm1', topic: 'startups', likes: 16, retweets: 2, replies: 2, quotes: 1, bookmarks: 2, impressions: 2000 }),
      makePerformance({ tweetId: 'u1', xTweetId: 'xu1', topic: 'politics', likes: 3, retweets: 0, replies: 26, quotes: 0, bookmarks: 0, impressions: 3500 }),
      makePerformance({ tweetId: 'u2', xTweetId: 'xu2', topic: 'politics', likes: 4, retweets: 0, replies: 19, quotes: 0, bookmarks: 0, impressions: 2600 }),
    ];

    const qualifiedStory: StoryCluster = {
      schemaVersion: 2,
      id: 'story-robotics',
      agentId: 'agent-1',
      semanticKey: 'robotics-actuators',
      title: 'Humanoids cut actuator gear backlash with harmonic drives',
      summary: 'Primary actuator teardown measured backlash reduction across 10k cycles.',
      topic: 'robotics',
      entities: ['robotics'],
      sourceDocumentIds: ['doc-r1'],
      qualifiedClaimIds: ['claim-r1'],
      primarySourceCount: 1,
      independentSourceCount: 2,
      evidenceQualified: true,
      scores: {
        identityFit: 0.85,
        evidenceStrength: 0.8,
        consequence: 0.78,
        freshness: 0.9,
        novelty: 0.85,
        networkMomentum: 0.7,
        total: 0.82,
      },
      firstSeenAt: BASE_NOW.toISOString(),
      lastSeenAt: BASE_NOW.toISOString(),
      blockedUntil: null,
      blockReason: null,
    };

    const board = buildTopicEngagementBoard({
      performance: history,
      banditPolicy: policy,
      stories: [qualifiedStory],
      now: BASE_NOW,
    });

    expect(board.provenWinners[0]?.topic).toBe('ai');
    expect(board.provenWinners[0]?.avgLikes).toBe(75);
    expect(board.provenWinners[0]?.avgRetweets).toBeCloseTo(15.7, 1);
    expect(board.provenWinners[0]?.banditPrior).toBeGreaterThan(0);
    expect(board.underperformers.some((entry) => entry.topic === 'politics_geopolitics' && entry.ratioedCount === 2)).toBe(true);
    expect(board.explorationBets.some((bet) => bet.topic === 'robotics')).toBe(true);

    resetReadCache();
    const user = await getOrCreateUser('owner-board-1', 'geoffwoo', 'Geoffrey Woo');
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# Voice\nDirect builder voice.\n# Topics\n- AI infrastructure\n- robotics',
      isConnected: 1,
      xUserId: user.id,
    } as any);
    await addAgentToUser(user.id, agent.id);
    createdAgentIds.push(agent.id);

    const nowIso = new Date().toISOString();
    for (const row of history) {
      await addPerformanceEntry(agent.id, { ...row, postedAt: '2026-08-20T12:00:00.000Z', checkedAt: '2026-08-22T12:00:00.000Z' });
    }
    await upsertSourceDocuments(agent.id, [{
      schemaVersion: 2,
      id: 'doc-r1',
      agentId: agent.id,
      sourceType: 'official',
      canonicalUrl: 'https://example.com/r1',
      publisher: 'Actuator Lab',
      title: qualifiedStory.title,
      publishedAt: nowIso,
      fetchedAt: nowIso,
      trustTier: 'primary',
      isPrimary: true,
      excerpt: qualifiedStory.summary,
      contentHash: 'hash-r1',
      entities: ['robotics'],
      claims: [{ id: 'claim-r1', text: qualifiedStory.summary, kind: 'fact', confidence: 0.9, entities: ['robotics'] }],
      topics: ['robotics'],
      query: 'robotics',
      metadata: {},
    }]);
    await upsertStoryClusters(agent.id, [{
      ...qualifiedStory,
      agentId: agent.id,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
    }]);
    await setTrendingCache(agent.id, [{
      id: 99,
      headline: 'Robotics actuator supply chain tightens',
      source: 'x_network',
      relevanceScore: 84,
      category: 'robotics',
      timestamp: nowIso,
      tweetCount: 8,
    }]);

    const topicsResult = await getOperatorTopics({ count: 3 });
    expect(topicsResult.engagementTopicBoard.provenWinners.length).toBeGreaterThan(0);
    expect(topicsResult.engagementTopicBoard.explorationBets.some((bet) => bet.topic === 'robotics')).toBe(true);

    const learningResult = await getOperatorLearning({});
    expect(learningResult.engagementTopicBoard.provenWinners[0]?.topic).toBe('ai');
    expect(learningResult.engagementTopicBoard.underperformers.some((entry) => entry.topic === 'politics_geopolitics')).toBe(true);

    const cliTopicsText = formatOperatorOutput('topics', topicsResult, false);
    expect(cliTopicsText).toContain('Proven engagement winners');
    expect(cliTopicsText).toContain('ai');
    expect(cliTopicsText).toContain('Exploration bets');

    const cliLearnText = formatOperatorOutput('learn', learningResult, false);
    expect(cliLearnText).toContain('[WIN] ai');
    expect(cliLearnText).toContain('[LAG] politics_geopolitics');
  });

  it('penalizes 5-like/40-reply rage-bait negatively (even with 0 impressions) while exempting debate bangers', () => {
    const baselineRows = Array.from({ length: 6 }, (_, index) => makePerformance({
      tweetId: `rb-${index}`,
      xTweetId: `x-rb-${index}`,
      topic: 'AI infrastructure',
      likes: 14,
      retweets: 2,
      replies: 2,
      quotes: 1,
      bookmarks: 2,
      impressions: 1800,
    }));

    const rageBait = makePerformance({
      tweetId: 'rage-unmeasured',
      xTweetId: 'x-rage-unmeasured',
      topic: 'AI infrastructure',
      likes: 5,
      retweets: 0,
      replies: 40,
      quotes: 0,
      bookmarks: 0,
      impressions: 0,
      engagementRate: 0,
    });
    const cleanWinner = makePerformance({
      tweetId: 'clean-win',
      xTweetId: 'x-clean-win',
      topic: 'AI infrastructure',
      likes: 34,
      retweets: 8,
      replies: 3,
      quotes: 2,
      bookmarks: 7,
      impressions: 2400,
      engagementRate: 2.3,
    });

    expect(computePerformanceLiftReward(rageBait, { avgLikes: 14, avgRetweets: 2 }, baselineRows)).toBeLessThan(0);
    expect(computePerformanceLiftReward(cleanWinner, { avgLikes: 14, avgRetweets: 2 }, baselineRows)).toBeGreaterThan(0.15);

    const debateBangerQuality = computeEngagementQualitySignals(
      makePerformance({
        likes: 80,
        retweets: 15,
        replies: 90,
        quotes: 4,
        bookmarks: 12,
        impressions: 12000,
      }),
      { avgLikes: 15, avgRetweets: 3 },
    );
    expect(debateBangerQuality.ratioRisk).toBe(0);
  });

  it('merges topic aliases and distinguishes trust failures from measured misses when allocating exploration', () => {
    const recentChecked = new Date().toISOString();
    const recentPosted = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const policy = buildBanditPolicy({
      performanceHistory: [
        makePerformance({
          tweetId: 'ai-1',
          xTweetId: 'xai-1',
          topic: 'ai',
          postedAt: recentPosted,
          checkedAt: recentChecked,
          likes: 90,
          retweets: 20,
          replies: 5,
          quotes: 4,
          bookmarks: 15,
          impressions: 4200,
        }),
        makePerformance({
          tweetId: 'ai-2',
          xTweetId: 'xai-2',
          topic: 'AI infrastructure',
          postedAt: recentPosted,
          checkedAt: recentChecked,
          likes: 75,
          retweets: 16,
          replies: 4,
          quotes: 3,
          bookmarks: 12,
          impressions: 3600,
        }),
        makePerformance({
          tweetId: 'ai-3',
          xTweetId: 'xai-3',
          topic: 'AI',
          postedAt: recentPosted,
          checkedAt: recentChecked,
          likes: 65,
          retweets: 14,
          replies: 3,
          quotes: 2,
          bookmarks: 9,
          impressions: 3000,
        }),
        makePerformance({
          tweetId: 'ai-4',
          xTweetId: 'xai-4',
          topic: 'ai infrastructure',
          postedAt: recentPosted,
          checkedAt: recentChecked,
          likes: 82,
          retweets: 18,
          replies: 4,
          quotes: 3,
          bookmarks: 11,
          impressions: 3900,
        }),
      ],
      feedback: [],
      signals: [],
      allTweets: [],
      allowedFormats: ['hot_take'],
      candidateTopics: ['ai', 'AI', 'AI infrastructure'],
      baseline: { avgLikes: 15, avgRetweets: 2 },
    });

    const aiArms = policy.topicArms.filter((arm) => arm.arm === 'ai');
    expect(aiArms).toHaveLength(1);
    const sigShort = scoreTopicBanditSignal(policy, 'ai');
    const sigLong = scoreTopicBanditSignal(policy, 'AI infrastructure');
    expect(sigShort.outcomePulls).toBeCloseTo(sigLong.outcomePulls, 3);
    expect(sigLong.prior).toBeGreaterThan(0);

    const failingExplorePolicy = makePolicy([
      makeArm({
        arm: 'crypto',
        family: 'topic',
        pulls: 3,
        outcomePulls: 2,
        failures: 3,
        trustFailures: 3,
        meanReward: 0.25,
        explorationBonus: 0.28,
      }),
    ]);
    const failingSignal = scoreTopicBanditSignal(failingExplorePolicy, 'crypto');
    expect(failingSignal.underTested).toBe(true);
    expect(failingSignal.explorationBonus).toBeLessThan(0.1);
    expect(failingSignal.prior).toBeLessThan(0);
    const legacy = { ...failingExplorePolicy.topicArms[0] };
    delete legacy.trustFailures;
    const ordinaryMiss = scoreTopicBanditSignal(makePolicy([legacy]), 'crypto');
    expect(ordinaryMiss.explorationBonus).toBeGreaterThan(failingSignal.explorationBonus);
    expect(ordinaryMiss.prior).toBe(0);
  });

  it('blocks synonymous underperforming topics from leaking into explorationBets', () => {
    const policy = makePolicy([
      makeArm({ arm: 'politics_geopolitics', family: 'topic', pulls: 4, outcomePulls: 4, failures: 4, meanReward: 0.2 }),
    ]);
    const history: TweetPerformance[] = [
      makePerformance({ tweetId: 'pol-1', xTweetId: 'x-pol-1', topic: 'politics', likes: 3, retweets: 0, replies: 24, impressions: 3200 }),
      makePerformance({ tweetId: 'pol-2', xTweetId: 'x-pol-2', topic: 'politics', likes: 4, retweets: 0, replies: 18, impressions: 2500 }),
      makePerformance({ tweetId: 'ref-1', xTweetId: 'x-ref-1', topic: 'compute', likes: 20, retweets: 3, replies: 2, impressions: 2200 }),
    ];

    const synonymStory: StoryCluster = {
      schemaVersion: 2,
      id: 'story-pol-synonym',
      agentId: 'agent-1',
      semanticKey: 'politics-policy-test',
      title: 'Congressional election hearings draw lobbyist debate',
      summary: 'Policy debate without concrete technology edge.',
      topic: 'Politics & Policy',
      entities: ['Congress'],
      sourceDocumentIds: ['d-pol'],
      qualifiedClaimIds: ['c-pol'],
      primarySourceCount: 1,
      independentSourceCount: 2,
      evidenceQualified: true,
      scores: { identityFit: 0.65, evidenceStrength: 0.8, consequence: 0.7, freshness: 0.9, novelty: 0.8, networkMomentum: 0.5, total: 0.75 },
      firstSeenAt: BASE_NOW.toISOString(),
      lastSeenAt: BASE_NOW.toISOString(),
      blockedUntil: null,
      blockReason: null,
    };

    const board = buildTopicEngagementBoard({
      performance: history,
      banditPolicy: policy,
      stories: [synonymStory],
      trending: [],
      now: BASE_NOW,
    });

    expect(board.underperformers.some((entry) => entry.topic === 'politics_geopolitics')).toBe(true);
    expect(board.explorationBets.some((bet) => /politics/i.test(bet.topic))).toBe(false);
  });

  it('reserves an exploration brief slot in buildGenerationBriefsV2 when count >= 3', () => {
    const policy = makePolicy([
      makeArm({ arm: 'AI infrastructure', family: 'topic', pulls: 10, outcomePulls: 8, meanReward: 0.9 }),
      makeArm({ arm: 'startups', family: 'topic', pulls: 8, outcomePulls: 7, meanReward: 0.85 }),
      makeArm({ arm: 'compute', family: 'topic', pulls: 8, outcomePulls: 7, meanReward: 0.82 }),
      makeArm({ arm: 'biotechnology', family: 'topic', pulls: 8, outcomePulls: 6, meanReward: 0.8 }),
      makeArm({ arm: 'robotics', family: 'topic', pulls: 0, outcomePulls: 0, meanReward: 0.52, explorationBonus: 0.35 }),
    ]);

    const briefs = buildGenerationBriefsV2({
      count: 3,
      stories: [],
      documents: [],
      voiceProfile: {
        tone: 'direct technical founder',
        topics: ['AI infrastructure', 'startups', 'compute', 'biotechnology', 'robotics'],
        antiGoals: ['hype filler'],
        communicationStyle: 'concrete technical observations',
        summary: 'Founder and deep-tech investor.',
      },
      analysis: {
        agentId: 'agent-1',
        analyzedAt: BASE_NOW.toISOString(),
        sampleSize: 20,
        avgLikes: 20,
        avgRetweets: 3,
        avgReplies: 2,
        topFormats: ['hot_take'],
        engagementPatterns: {
          bestHours: [14],
          bestFormats: ['hot_take'],
          topTopics: ['AI infrastructure', 'startups', 'compute', 'biotechnology'],
          avgLength: 160,
        },
        voiceProfile: {
          tone: 'direct technical founder',
          topics: ['AI infrastructure', 'startups', 'compute', 'biotechnology', 'robotics'],
          antiGoals: [],
          communicationStyle: 'concrete',
          summary: 'Founder',
        },
      } as any,
      learnings: null,
      style: {
        autonomyMode: 'explore',
        trendMixTarget: 0,
        trendTolerance: 'moderate',
        exploration: { rate: 50, underusedFormats: [], underusedTopics: ['robotics'] },
        banditPolicy: policy,
      } as any,
      trending: [],
      allTweets: [],
      now: BASE_NOW,
    });

    expect(briefs.some((brief) => brief.topic === 'robotics')).toBe(true);
  });

  it('exposes qualitySignals in preflightOperatorDraft and supports softArchive without negative feedback', async () => {
    resetReadCache();
    const user = await getOrCreateUser('owner-soft-arch', 'geoffwoo', 'Geoffrey Woo');
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# Voice\nDirect builder voice.\n# Topics\n- AI infrastructure',
      isConnected: 1,
      xUserId: user.id,
    } as any);
    await addAgentToUser(user.id, agent.id);
    createdAgentIds.push(agent.id);

    await addPerformanceEntry(agent.id, {
      tweetId: '',
      xTweetId: 'x-qs-1',
      content: 'memory bandwidth gates real cluster utilization before peak FLOPS matter',
      format: 'hot_take',
      topic: 'AI infrastructure',
      postedAt: '2026-08-18T12:00:00.000Z',
      checkedAt: '2026-08-20T12:00:00.000Z',
      likes: 75,
      retweets: 14,
      replies: 4,
      quotes: 2,
      bookmarks: 11,
      impressions: 3800,
      engagementRate: 2.9,
      wasViral: false,
      source: 'manual',
      performanceCheckpoint: 'full_24h',
    });

    const preflight = await preflightOperatorDraft({
      content: 'Memory bandwidth on inference clusters gates utilization well before peak FLOPS show up.',
      topic: 'AI infrastructure',
    });
    expect(preflight.qualitySignals).toBeDefined();
    expect(typeof preflight.qualitySignals.slopScore).toBe('number');
    expect(typeof preflight.qualitySignals.voiceScore).toBe('number');
    expect(typeof preflight.qualitySignals.viralityUpside).toBe('number');
    expect(preflight.qualitySignals.featureTags).toBeDefined();
    expect(preflight.qualitySignals.topicSignal?.topic).toBe('AI infrastructure');

    const queued = await createTweet({
      agentId: agent.id,
      content: 'Co-packaged optics changes datacenter rack thermal budgets before interconnect latency hurts.',
      type: 'original',
      status: 'queued',
      topic: 'compute',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    const archived = await deleteOperatorQueueDraft({
      tweetId: queued.id,
      softArchive: true,
      reason: 'saving for next week',
    });
    expect(archived.archived).toBe(true);

    const persisted = await getTweet(queued.id);
    expect(persisted?.status).toBe('draft');
    expect(persisted?.quarantineReason).toBe('saving for next week');

    const feedbackRows = await getFeedback(agent.id);
    expect(feedbackRows).toHaveLength(0);
  });

  it('keeps zero-endorsement reply pile-ons negative across extreme reply counts and avoids inflating flat single-post boards', () => {
    const baselineHistory = Array.from({ length: 4 }, (_, index) => makePerformance({
      tweetId: `zero-base-${index}`,
      xTweetId: `x-zb-${index}`,
      likes: 14,
      retweets: 2,
      replies: 2,
      quotes: 1,
      bookmarks: 2,
      impressions: 2400,
    }));

    for (const replies of [100, 500, 2000, 10000]) {
      const pileOn = makePerformance({
        tweetId: `pileon-${replies}`,
        xTweetId: `x-pileon-${replies}`,
        likes: 0,
        retweets: 0,
        quotes: 0,
        bookmarks: 0,
        replies,
        impressions: 10000,
      });
      const lift = computePerformanceLiftReward(pileOn, { avgLikes: 14, avgRetweets: 2 }, baselineHistory);
      expect(lift).toBeLessThan(0);
      expect(lift).toBeLessThanOrEqual(-0.5);
    }

    const flatTopics = ['AI infrastructure', 'biotechnology', 'robotics', 'energy'].map((topic, index) => makePerformance({
      tweetId: `flat-${index}`,
      xTweetId: `x-flat-${index}`,
      topic,
      likes: 18,
      retweets: 3,
      replies: 2,
      quotes: 1,
      bookmarks: 3,
      impressions: 2500,
    }));

    const flatBoard = buildTopicEngagementBoard({
      performance: flatTopics,
      banditPolicy: null,
      stories: [],
      trending: [],
      now: BASE_NOW,
    });
    expect(flatBoard.provenWinners).toHaveLength(0);
  });

  it('re-attributes mature general-labeled rows to content topics and retains deleted tweet topic/format in bandit feedback', async () => {
    const recentChecked = new Date().toISOString();
    const recentPosted = new Date(Date.now() - 36 * 3_600_000).toISOString();
    const policy = buildBanditPolicy({
      performanceHistory: [
        makePerformance({
          tweetId: 'gen-rob-1',
          xTweetId: 'x-gen-rob-1',
          topic: 'general',
          content: 'Humanoid robot factories bottleneck on actuator torque tolerances and gearbox thermal budgets.',
          postedAt: recentPosted,
          checkedAt: recentChecked,
          likes: 92,
          retweets: 21,
          replies: 6,
          quotes: 4,
          bookmarks: 18,
          impressions: 4800,
        }),
        makePerformance({
          tweetId: 'gen-rob-2',
          xTweetId: 'x-gen-rob-2',
          topic: 'general',
          content: 'Dexterous robotics startups win when teleoperation data pipelines feed closed-loop grasp policies.',
          postedAt: recentPosted,
          checkedAt: recentChecked,
          likes: 76,
          retweets: 15,
          replies: 4,
          quotes: 3,
          bookmarks: 14,
          impressions: 4100,
        }),
      ],
      feedback: [],
      signals: [],
      allTweets: [],
      allowedFormats: ['hot_take'],
      candidateTopics: ['robotics'],
      baseline: { avgLikes: 14, avgRetweets: 2 },
    });

    const roboticsArm = policy.topicArms.find((arm) => arm.arm === 'robotics');
    expect(roboticsArm).toBeDefined();
    expect(roboticsArm!.outcomePulls).toBeGreaterThan(1.4);
    expect(policy.topicArms.find((arm) => arm.arm === 'general')).toBeUndefined();

    resetReadCache();
    const user = await getOrCreateUser('owner-del-bandit', 'geoffwoo', 'Geoffrey Woo');
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# Voice\nDirect builder voice.\n# Topics\n- robotics',
      isConnected: 1,
      xUserId: user.id,
    } as any);
    await addAgentToUser(user.id, agent.id);
    createdAgentIds.push(agent.id);

    const queued = await createTweet({
      agentId: agent.id,
      content: 'Generic robotics fluff that should not ship.',
      type: 'original',
      status: 'queued',
      format: 'hot_take',
      topic: 'robotics',
      xTweetId: null,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
    });

    await deleteOperatorQueueDraft({
      tweetId: queued.id,
      reason: 'Weak generic framing',
      reasonCode: 'bad_writing',
    });

    expect(await getTweet(queued.id)).toBeNull();
    const feedback = await getFeedback(agent.id);
    expect(feedback).toHaveLength(1);
    expect(feedback[0].topic).toBe('robotics');
    expect(feedback[0].format).toBe('hot_take');

    const policyAfterDelete = buildBanditPolicy({
      performanceHistory: [],
      feedback,
      signals: [],
      allTweets: [],
      allowedFormats: ['hot_take'],
      candidateTopics: ['robotics'],
      baseline: { avgLikes: 14, avgRetweets: 2 },
    });
    const postDeleteRoboticsArm = policyAfterDelete.topicArms.find((arm) => arm.arm === 'robotics');
    expect(postDeleteRoboticsArm).toBeDefined();
    expect(postDeleteRoboticsArm!.failures).toBeGreaterThan(0);
    expect(postDeleteRoboticsArm!.pulls).toBeGreaterThan(0);
  });
});
