import { describe, expect, it, vi } from 'vitest';
import { deriveMaturePerformanceRewards } from '@/lib/performance-rewards';
import { buildHumanBaseline } from '@/lib/human-spread';
import { buildOutcomeEpisode, computePerformanceLiftReward } from '@/lib/outcome-rewards';
import { computeActionRewards } from '@/lib/virality-signals';
import { buildBanditPolicy, episodeBanditReward } from '@/lib/bandit';
import { buildEditorialTopicOutcomeLearning } from '@/lib/editorial-topic-learning';
import { observedEditorialExamples, editorialExamplesForTopic, buildCriticCalibrationFlops } from '@/lib/editorial-performance';
import { getPredictedOutcomeValue } from '@/lib/learning-snapshot';
import { DEFAULT_CONTENT_STYLE, effectiveExplorationRate } from '@/lib/content-style';
import { buildGenerationBriefsV2, rankOriginalSubjects } from '@/lib/generation-v2';
import type { BriefFailure } from '@/lib/original-subject-rotation';
import { buildOriginalRepetitionContext } from '@/lib/original-repetition';
import { buildOriginalEditorialContext, ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS } from '@/lib/original-editorial-context';
import { originalModelContext } from '@/lib/original-prompts';
import { buildSubjectPacket } from '@/lib/subject-packet';
import { classifyGeoffreyTopicDomain } from '@/lib/source-planner';
import type { Tweet, TweetPerformance, AccountAnalysis } from '@/lib/types';

const DAY = 86_400_000;
const now = Date.parse('2026-12-08T02:00:00Z');
const iso = (days: number) => new Date(now - days * DAY).toISOString();
const profile = { accountHandle: 'geoffwoo', summary: 'Founder and investor.', antiGoals: [], topics: ['AI', 'markets'],
  tone: 'direct', communicationStyle: 'Use concrete details.' };

function measurement(id: number, likes: number, overrides: Partial<TweetPerformance> = {}): TweetPerformance {
  return { agentId: '13', tweetId: '', xTweetId: String(9200000 + id), content: `I would pay for a meter on inference rack ${id}.`,
    topic: 'AI', format: 'observation', source: 'timeline', authorshipProvenance: 'attested_owner_external',
    postedAt: iso(3), checkedAt: iso(2), likes, retweets: 0, replies: 0, bookmarks: 0, quotes: 0,
    impressions: 1000, engagementRate: likes / 10, wasViral: false, ...overrides };
}

const bot = (id: number, likes: number, overrides: Partial<TweetPerformance> = {}) =>
  measurement(id, likes, { source: 'autopilot', authorshipProvenance: 'known_clawfable_generated', ...overrides });
const baselineRows = () => Array.from({ length: 20 }, (_, i) => measurement(i, 73));

describe('human-relative spread and breakout learning', () => {
  it('uses only mature, verified owner originals and never fills a sparse reference with unverified posts', () => {
    const invalid: Partial<TweetPerformance>[] = [
      { authorshipProvenance: undefined }, { authorshipProvenance: 'timeline_unmatched' },
      { source: 'manual', authorshipProvenance: 'unknown' }, { source: 'manual', authorshipProvenance: 'codex_assisted' },
      { source: 'manual', authorshipProvenance: 'known_clawfable_generated' }, { source: 'autopilot' }, { tweetId: 'app-linked' },
      { hasMedia: true }, { mediaExperimentType: 'image' }, { referenceType: 'quoted' }, { referencedTweetId: 'other' },
      { followupForTweetId: 'followup' }, { isTextComplete: false }, { draftExperimentId: 'draft' }, { experimentBatchId: 'batch' },
      { voiceCorpusDispositions: ['negative'] }, { voiceCorpusDispositions: ['excluded'] }, { voiceCorpusDispositions: ['mechanics_only'] },
      { content: 'RT @owner some very long copied words' }, { content: 'https://example.org/' }, { replies: -1 },
    ];
    const noise = invalid.map((props, i) => measurement(i, 9000, props));
    const human = [measurement(100, 20), measurement(101, 30, { source: 'manual', authorshipProvenance: 'operator_composed' })];
    expect(buildHumanBaseline([...noise, ...human], now)).toEqual(buildHumanBaseline(human, now));
    expect(buildHumanBaseline(human, now)).toMatchObject({ sampleCount: 2, p50: 25 });
    expect(buildHumanBaseline(noise, now)).toMatchObject({ sampleCount: 0, p50: 20, p90: 60 });
    expect(buildHumanBaseline(noise, now, { avgLikes: 5, avgRetweets: 1 })).toMatchObject({ sampleCount: 0, p50: 9, p90: 27 });
    const newerMismatch = { ...human[0], checkedAt: iso(1), authorshipProvenance: 'unknown' as const };
    expect(buildHumanBaseline([...human, newerMismatch], now)).toMatchObject({ sampleCount: 1, p50: 30 });
  });

  it('keeps an early peak in a collapsed history row out of the mature owner reference', () => {
    const owner = measurement(1, 30), candidate = bot(2, 31);
    const early = { ...owner, checkedAt: iso(2.9), likes: 9000 };
    const collapsed = [{ ...owner, likes: early.likes }, candidate];
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(now);
    try {
      const mature = deriveMaturePerformanceRewards(collapsed, [early, owner, candidate]);
      expect(mature[1].actionRewards).toEqual(deriveMaturePerformanceRewards([owner, candidate])[1].actionRewards);
      expect(mature[1].actionRewards).not.toEqual(deriveMaturePerformanceRewards(collapsed)[1].actionRewards);
    } finally { vi.useRealTimers(); }
  });

  it('compares every bot to mature human percentiles, preserves the tail and ignores prepublication risk', () => {
    const humans = baselineRows();
    const history = [...Array.from({ length: 80 }, (_, i) => bot(100 + i, 15)), ...humans,
      measurement(500, 9000, { postedAt: iso(182), checkedAt: iso(181) }),
      measurement(501, 9000, { checkedAt: iso(2.9) }), measurement(502, 9000, { checkedAt: iso(-1) }),
      measurement(503, 9000, { source: 'manual', authorshipProvenance: 'known_clawfable_generated' })];
    const baseline = buildHumanBaseline(history, now);
    expect(baseline).toMatchObject({ sampleCount: 20, p50: 73, p75: 73, p90: 73, rtPer1k: 0, bmPer1k: 0 });
    const lift = (likes: number) => computePerformanceLiftReward(bot(700, likes, { checkedAt: iso(0) }), null, history);
    expect(lift(25)).toBeCloseTo(.36 * Math.log2(26 / 74), 2);
    expect(lift(15 * 73)).toBeGreaterThan(lift(3 * 73));
    expect(lift(25 * 73)).toBeGreaterThan(lift(20 * 73));
    const episode = (likes: number) => buildOutcomeEpisode({ agentId: '13',
      tweet: { id: 'measured', agentId: '13', content: 'The metered rack.', type: 'original' } as Tweet, signals: [],
      performance: bot(700, likes), performanceHistory: history, rewardBaseline: baseline });
    expect(episode(25 * 73).reward.delayedTotal).toBeGreaterThan(episode(15 * 73).reward.delayedTotal);
    expect(episode(15 * 73).reward.total).toBeGreaterThan(episode(3 * 73).reward.total);
    expect(episodeBanditReward(episode(25 * 73))).toBeGreaterThan(episodeBanditReward(episode(15 * 73)));
    const rewards = (likes: number, risk: number) => computeActionRewards(bot(700, likes, { creativeRiskScore: risk }), baseline);
    expect(rewards(25, 1)).toEqual(rewards(25, 0));
    expect(rewards(15 * 73, 1).total).toBeGreaterThan(rewards(3 * 73, 0).total);
    const dense = { retweets: 6, bookmarks: 4, profileClicks: 9, followersCount: 400 };
    expect(computeActionRewards(bot(700, 73, dense), baseline).total).toBeGreaterThan(rewards(73, 0).total);
    expect(buildHumanBaseline([measurement(500, 32, { postedAt: iso(182), checkedAt: iso(181) })], now)).toMatchObject({ p50: 32, sampleCount: 1 });
  });

  it('combines the two measured posteriors and log tail with reproducible Thompson draws', () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
    try {
      const history = [...Array.from({ length: 20 }, (_, i) => measurement(i, i < 16 ? 45 : 100, { posture: 'question' })),
        ...Array.from({ length: 10 }, (_, i) => bot(100 + i, i < 7 ? 25 : 600, { posture: 'civilizational_bet' })),
        ...Array.from({ length: 10 }, (_, i) => bot(200 + i, 55, { posture: 'one_liner' }))];
      const policy = (seed: number, complaints: string[] = []) => buildBanditPolicy({ performanceHistory: history, allTweets: [],
        feedback: [], signals: [], allowedFormats: [], candidateTopics: [], seed, complaintXTweetIds: complaints }).postureArms!;
      const arms = policy(13);
      const breakout = arms.find(a => a.arm === 'civilizational_bet')!, safe = arms.find(a => a.arm === 'one_liner')!;
      expect(breakout.breakoutPosterior!.alpha).toBeGreaterThan(safe.breakoutPosterior!.alpha);
      expect(breakout.hitPosterior!.alpha).toBeLessThan(safe.hitPosterior!.alpha);
      expect(breakout.meanLogTail!).toBeGreaterThan(safe.meanLogTail!);
      expect(breakout.meanReward).toBeGreaterThan(safe.meanReward);
      expect(breakout.thompsonScore).toBeGreaterThan(safe.thompsonScore);
      expect(breakout.trustFailures).toBe(0);
      expect(arms).toEqual(policy(13));
      expect(arms.some(a => a.arm === 'short_punch')).toBe(true);
      vi.setSystemTime(now + 12 * 3600_000);
      expect(policy(13)).toEqual(arms);
      expect(policy(14).map(a => a.thompsonScore)).not.toEqual(arms.map(a => a.thompsonScore));
      expect(policy(13, [history[29].xTweetId]).find(a => a.arm === breakout.arm)!.meanReward).toBeLessThan(breakout.meanReward);

      const cleanConvictionHistory = [
        ...history,
        ...Array.from({ length: 4 }, (_, i) => bot(500 + i, 120, {
          posture: 'named_conviction',
          content: 'inference costs will squeeze seat-based software.',
        })),
      ];
      const pollutedHistory = [
        ...cleanConvictionHistory,
        ...Array.from({ length: 4 }, (_, i) => bot(400 + i, 5, {
          posture: 'named_conviction',
          content: 'i want an ai that schedules my dentist appointments.',
        })),
      ];
      const cleanArms = buildBanditPolicy({
        performanceHistory: cleanConvictionHistory,
        allTweets: [],
        feedback: [],
        signals: [],
        allowedFormats: [],
        candidateTopics: [],
        seed: 13,
      }).postureArms!;
      const routedArms = buildBanditPolicy({
        performanceHistory: pollutedHistory,
        allTweets: [],
        feedback: [],
        signals: [],
        allowedFormats: [],
        candidateTopics: [],
        seed: 13,
      }).postureArms!;
      const wishlistArm = routedArms.find(a => a.arm === 'personal_wishlist')!;
      const convictionArm = routedArms.find(a => a.arm === 'named_conviction')!;
      const cleanConvictionArm = cleanArms.find(a => a.arm === 'named_conviction')!;
      expect(wishlistArm.outcomePulls).toBeGreaterThan(3);
      expect(convictionArm.outcomePulls).toBeCloseTo(cleanConvictionArm.outcomePulls, 10);
      expect(convictionArm.meanReward).toBeCloseTo(cleanConvictionArm.meanReward, 10);
      expect(convictionArm.meanReward).toBeGreaterThan(wishlistArm.meanReward);
    } finally { vi.useRealTimers(); }
  });

  it('preserves measured zeros and rewards reach even when an older caller has only human averages', () => {
    const zeros = buildHumanBaseline(baselineRows().map(row => ({ ...row, likes: 0, profileClicks: 0 })), now);
    expect(zeros).toMatchObject({ avgLikes: 0, avgRetweets: 0, p50: 0, p75: 0, p90: 0, profilePer1k: 0 });
    expect(computeActionRewards(bot(850, 0, { profileClicks: 0 }), zeros)).toMatchObject({
      likeReward: 0, repostReward: 0, profileClickReward: 0,
    });
    const sparse = { avgLikes: 73, avgRetweets: 0, p50: 73 };
    const shortReach = computeActionRewards(bot(851, 73, { followersCount: 2000 }), sparse);
    const broadReach = computeActionRewards(bot(852, 73, { followersCount: 100 }), sparse);
    expect(broadReach.total).toBeGreaterThan(shortReach.total);
    expect(broadReach.repostReward).toBe(0);
  });

  it('weights verified external originals 1.5 to 1, counts each post once and exposes a labeled register contrast', () => {
    const human = measurement(100, 300, { topic: 'AI pricing', retweets: 2, quotes: 1, bookmarks: 1 });
    const botRow = bot(300, 25, { topic: human.topic, tweetId: 'draft-1' });
    const tweets = [{ id: 'draft-1', agentId: '13', type: 'original', status: 'posted', xTweetId: botRow.xTweetId,
      postedAt: botRow.postedAt, topic: botRow.topic, content: botRow.content }] as Tweet[];
    const rows = [...baselineRows(), human, botRow, { ...human, likes: 1200, checkedAt: iso(2.1) },
      measurement(110, 900, { topic: human.topic, authorshipProvenance: 'unknown', content: 'UNVERIFIED EXAMPLE' }),
      measurement(111, 900, { topic: human.topic, referenceType: 'replied_to' })];
    const learning = buildEditorialTopicOutcomeLearning({ tweets, performance: rows, now });
    const prior = learning.topics.find(topic => topic.topic === human.topic)!;
    expect(prior).toMatchObject({ sampleCount: 2, humanPosts: 1, breakoutRate: .6, observedEngagement: (319 * 1.5 + 25) / 2.5 });
    const examples = editorialExamplesForTopic(observedEditorialExamples(rows, now), human.topic);
    expect(examples.viralityLessons[0]).toMatchObject({ xTweetId: human.xTweetId, reposts: 2, quotes: 1, bookmarks: 1 });
    expect(examples.contrastiveRegister).toMatchObject({ lowSpreadBot: { text: botRow.content }, humanP90: { text: human.content } });
    expect(examples.contrastiveRegister!.use).toContain('Never copy');
    expect(JSON.stringify(examples)).not.toContain('UNVERIFIED EXAMPLE');

    const globalBad = bot(301, 2, { topic: 'culture', impressions: 1200, content: 'i want a culture bot.' });
    const zeroImpressions = bot(302, 0, { topic: 'energy', impressions: 10, content: 'zero reach energy glitch.' });
    const topicFlop = bot(303, 18, { topic: 'energy nuclear', impressions: 1000, content: 'put nuclear permits in software.' });
    const observedWithFlops = observedEditorialExamples([...rows, globalBad, zeroImpressions, topicFlop], now);
    const energyFlops = buildCriticCalibrationFlops(observedWithFlops, 'energy');
    expect(energyFlops.map(f => f.id)).toEqual([topicFlop.xTweetId, globalBad.xTweetId]);
    const vcFlop = bot(304, 8, { topic: 'investing', impressions: 1000, content: 'put fee structure in a deck.' });
    const observedVc = observedEditorialExamples([...rows, globalBad, vcFlop], now);
    expect(buildCriticCalibrationFlops(observedVc, 'vc').map(f => f.id)[0]).toBe(vcFlop.xTweetId);
  });

  it('does not calibrate legacy zero placeholders or editorial confidence as outcome predictions', () => {
    expect(getPredictedOutcomeValue({ confidenceScore: .99, candidateScore: 98 } as Tweet)).toBeNull();
    expect(getPredictedOutcomeValue({ rewardPrediction: 0, scoreProvenance: { predictedReward: 0, globalPrior: 0, localPrior: 0 } } as Tweet)).toBeNull();
    expect(getPredictedOutcomeValue({ rewardPrediction: .71, confidenceScore: .99 } as Tweet)).toBe(.71);
  });
});

describe('spaced human returns in funded subject selection', () => {
  it('includes an owner-backed geopolitics subject in automatic native selection', () => {
    const topic = 'Congress and the satellite export market';
    expect(classifyGeoffreyTopicDomain(topic)).toBe('politics_geopolitics');
    const briefs = buildGenerationBriefsV2({ agentId: '13', count: 2, stories: [], documents: [], trending: null,
      allTweets: [], voiceProfile: { ...profile, topics: [topic] }, style: DEFAULT_CONTENT_STYLE,
      analysis: { engagementPatterns: { topTopics: [] } } as AccountAnalysis, learnings: null,
      durable: true, now: new Date(now) });
    expect(briefs).toContainEqual(expect.objectContaining({ topic, sourceLane: 'manual_core_exploit', trendTopicId: null }));
  });

  const build = (history: TweetPerformance[], tweets: Tweet[] = [],
    options: { priorBriefFailures?: BriefFailure[]; priorReturnLanePauseAt?: number; requestedTopic?: string } = {}) => buildGenerationBriefsV2({
    ...options,
    agentId: '13', count: 1, stories: [], documents: [], trending: null, allTweets: tweets, performance: history,
    voiceProfile: profile, style: DEFAULT_CONTENT_STYLE, analysis: { engagementPatterns: { topTopics: [], viralThreshold: 100 } } as AccountAnalysis,
    learnings: null, now: new Date(now), durable: true,
  });
  const winner = measurement(900, 300, { postedAt: iso(31), checkedAt: iso(30), topic: 'AI',
    content: 'I want an AI that disputes the procurement budget before it signs the order.' });
  const recent = Array.from({ length: 24 }, (_, i) => measurement(i, i >= 20 ? 80 : 50, { postedAt: iso(25 - i), checkedAt: iso(24 - i),
    content: `An independently measured load on rack ${i}. `.padEnd(840, 'draw ') }));
  it('protects a timeline-only winner within the model budget and funds a fresh return brief', () => {
    const others = [1, 2, 3].map(i => measurement(900 + i, 300 - i * 10, {
      postedAt: iso(31 + i), checkedAt: iso(30 + i), content: 'I would bid for the stranded rack at auction ' + i + '.',
    }));
    const history = [winner, ...others, ...recent], id = 'timeline:' + winner.xTweetId;
    const repetition = buildOriginalRepetitionContext({ agentId: '13', tweets: [], performance: history, query: 'rack', now });
    expect(repetition.comparators[0]).toMatchObject({ tweetId: id, reuseEligible: true, viralEvidence: { likes: 300 } });
    const protectedIds = [winner, ...others].map(row => 'timeline:' + row.xTweetId);
    expect(repetition.comparators.slice(0, 4).map(row => row.tweetId)).toEqual(protectedIds);
    const slots = rankOriginalSubjects(() => build(history), { runId: 'human-return', durable: true, style: DEFAULT_CONTENT_STYLE, steering: [] }).slice(0, 2);
    const brief = slots.find(b => b.sourceLane === 'banger_return')!;
    expect(brief).toMatchObject({ priorWinningPostId: id, trendTopicId: null, sourceDocumentIds: [] });
    expect(brief.sourceBrief).toMatch(/fresh 2026 angle.*Never copy/);
    expect(brief.sourceBrief).not.toContain(winner.content);
    const subject = buildSubjectPacket(brief, [], now);
    const context = buildOriginalEditorialContext({ voiceProfile: { ...profile, antiGoals: Array.from({ length: 7 }, (_, i) => `Rule ${i} `.padEnd(1450, 'word ')) },
      subject, contentMode: 'opinion', voiceExamples: [], priorWinningPostId: id, repetitionHistory: repetition });
    const payload = originalModelContext(context);
    expect(payload.repetitionHistory!.comparators.length).toBeLessThan(repetition.comparators.length);
    expect(payload.repetitionHistory!.comparators.slice(0, 4).map(row => row.tweetId)).toEqual(protectedIds);
    expect(payload.returnGuidance).toMatch(/Never reuse/);
    expect(JSON.stringify(payload).length).toBeLessThanOrEqual(ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS);
  });

  it('requires 21 days, 20 intervening originals and open cadence, and respects authorship', () => {
    const emitted = (rows: TweetPerformance[], tweets: Tweet[] = []) => build(rows, tweets).some(b => b.sourceLane === 'banger_return');
    expect(emitted([winner, ...recent.slice(0, 19)])).toBe(false);
    expect(emitted([{ ...winner, postedAt: iso(20), checkedAt: iso(19) }, ...recent])).toBe(false);
    expect(emitted([{ ...winner, authorshipProvenance: 'unknown' }, ...recent])).toBe(false);
    const returning = { id: 'return', agentId: '13', type: 'original', content: 'A second look at the earlier decision.',
      status: 'queued', priorWinningPostId: 'timeline:' + winner.xTweetId, createdAt: iso(1) } as Tweet;
    expect(emitted([winner, ...recent], [returning])).toBe(false);
    expect(emitted([winner, ...recent], [{ ...returning, status: 'posted', postedAt: iso(.5), xTweetId: '123' }])).toBe(false);
  });

  it('rests a quarantined winner for a day and can fund another measured return during that window', () => {
    const id = 'timeline:' + winner.xTweetId;
    const blocked = { id: 'attempt', agentId: '13', type: 'original', content: 'A new pitch.', status: 'quarantined',
      priorWinningPostId: id, quarantinedAt: iso(.1), createdAt: iso(.2) } as Tweet;
    const other = measurement(901, 250, { postedAt: iso(32), checkedAt: iso(31), content: 'I would buy the physical factory first.' });
    const pick = (history: TweetPerformance[], quarantined: Tweet) => build([...history, ...recent], [quarantined])
      .find(brief => brief.sourceLane === 'banger_return')?.priorWinningPostId;
    expect(pick([winner], blocked)).not.toBe(id);
    expect(pick([winner, other], blocked)).toBe('timeline:' + other.xTweetId);
    expect(pick([winner], { ...blocked, quarantinedAt: iso(1) })).toBe(id);
  });

  it('skips the same exit incentive across winner IDs without excluding a different founder argument', () => {
    const prior = { ...winner, content: 'Founder liquidity eases pressure to sell the company.' };
    const sibling = measurement(901, 265, { postedAt: iso(32), checkedAt: iso(31),
      content: 'A founder taking cash off the table can turn down an acquisition and stay independent.' });
    const different = measurement(902, 245, { postedAt: iso(33), checkedAt: iso(32),
      content: 'Founder secondary pricing can distort a preferred valuation when the liquidation preferences differ.' });
    const q = { id: 'bad', status:'quarantined', priorWinningPostId:'timeline:' + prior.xTweetId, quarantinedAt:iso(.2) } as Tweet;
    const rows = [prior, sibling, different, ...recent];
    const selected = (t: Tweet) => build(rows, [t]).find(b => b.sourceLane === 'banger_return')?.priorWinningPostId;
    expect(selected(q)).toBe('timeline:' + different.xTweetId);
    expect(selected({ ...q, quarantinedAt: iso(1) })).toBe('timeline:' + prior.xTweetId);
    expect(build(rows, [q], { requestedTopic: 'AI' })[0]?.topic).toBe('AI');
  });

  it('skips proactive returns for a single round before considering a different eligible winner', () => {
    const history = [winner, ...recent];
    const quarantines = ['12583', '12438'].map((id, i) => ({ id: String(i), agentId: '13', type: 'original',
      status: 'quarantined', priorWinningPostId: id, quarantinedAt: iso(.1), createdAt: iso(.2) } as Tweet));
    const failed: BriefFailure = { briefId: 'other-return', jobId: 'last', sourceLane: 'banger_return', reason: 'quality_empty', until: now + 1000 };
    for (const subjects of [build(history, quarantines), build(history, [], { priorBriefFailures: [failed] })]) {
      expect(subjects.length).toBeGreaterThan(0);
      expect(subjects.some(b => b.sourceLane === 'banger_return')).toBe(false);
    }
    const resumed = build(history, quarantines, { priorReturnLanePauseAt: now - 500 });
    expect(resumed.find(b => b.sourceLane === 'banger_return')?.priorWinningPostId).toBe('timeline:' + winner.xTweetId);
    const directed = build(history, quarantines, { requestedTopic: 'AI', priorBriefFailures: [failed] });
    expect(directed[0]?.topic).toBe('AI');
    expect(build(history, [], { priorBriefFailures: [{ ...failed, until: now }] }).some(b => b.sourceLane === 'banger_return')).toBe(true);
  });

  it('uses the inclusive measured human P90 even when the median ties the threshold', () => {
    const old = { ...winner, likes: 73 };
    const history = [old, ...recent.map(row => ({ ...row, likes: 73 }))];
    const eligible = build(history).find(brief => brief.sourceLane === 'banger_return');
    expect(eligible).toBeDefined();
    const context = buildOriginalRepetitionContext({ agentId: '13', tweets: [], performance: history, query: '', now, viralLikesThreshold: 100 });
    expect(context.comparators.find(row => row.tweetId === eligible!.priorWinningPostId)).toMatchObject({
      reuseEligible: true, viralEvidence: { criterion: 'human_p90_breakout', amplification: 73, humanP90: 73 },
    });
    expect(build(history.map(row => ({ ...row, likes: 0 }))).some(brief => brief.sourceLane === 'banger_return')).toBe(false);
  });

  it('lets a grounded AGI subject compete without displacing the lead, experiments, or explicit requests', () => {
    const base = build([winner, ...recent]).find(b => b.sourceLane === 'banger_return')!;
    const candidates = ['health', 'markets', 'AGI', 'AI inference cost'].map(topic => ({
      ...base, id: topic, topic, title: topic, creativeSeed: null, identityScore: .9,
      sourceLane: 'manual_core_exploit' as const, priorWinningPostId: null,
    }));
    const pick = (accountHandle: string, requestedTopic?: string) => rankOriginalSubjects(() => candidates, {
      runId: 'selection', style: { ...DEFAULT_CONTENT_STYLE, exploration: { ...DEFAULT_CONTENT_STYLE.exploration, rate: 0 } },
      steering: [], durable: true,
      voiceProfile: { ...profile, accountHandle }, requestedTopic,
    });
    expect(pick('geoffwoo').slice(0, 2).map(b => b.id)).toEqual(['health', 'AI inference cost']);
    expect(pick('geoffwoo')[1].frontierChallenger).toBe(true);
    expect(pick('geoffwoo', 'markets')[1].id).toBe('markets');
    expect(pick('anotherowner')[1].id).toBe('markets');
    candidates[1].experimentHoldout = true;
    expect(pick('geoffwoo')[1].id).toBe('markets');
    candidates[1].experimentHoldout = false;
    candidates[3].identityScore = .2;
    expect(pick('geoffwoo')[1].id).toBe('markets');
  });

  it('selects reproducible exploration and high-voltage allocations at the configured rates', () => {
    const base = build([winner, ...recent]).find(b => b.sourceLane === 'banger_return')!;
    const candidates = ['health', 'markets', 'AI'].map((topic, i) => ({ ...base, id: topic, topic, sourceLane: 'manual_core_exploit' as const,
      priorWinningPostId: null, explorationReserved: i === 2 }));
    const style = { ...DEFAULT_CONTENT_STYLE, autonomyMode: 'explore' as const, shitpoastEnabled: true };
    expect(effectiveExplorationRate(style.autonomyMode, style.exploration.rate)).toBe(45);
    const select = (runId: string) => rankOriginalSubjects(() => candidates, { runId, style, steering: [], durable: true }).slice(0, 2);
    const slots = Array.from({ length: 1000 }, (_, i) => select('return-study-' + i));
    const held = slots.filter(pair => pair[1].experimentHoldout);
    expect(held.length).toBeGreaterThan(400);
    expect(held.length).toBeLessThan(500);
    expect(held.every(pair => pair[0].id === 'health' && pair[1].id === 'AI')).toBe(true);
    expect(slots.filter(pair => !pair[1].experimentHoldout).every(pair => pair[1].id === 'markets')).toBe(true);
    const styled = slots.flat().filter(b => b.styleMode === 'shitpoast');
    expect(styled.length).toBeGreaterThan(380);
    expect(styled.length).toBeLessThan(510);
    expect(slots[13]).toEqual(select('return-study-13'));
  });
});
