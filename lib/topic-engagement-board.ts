import { scoreTopicBanditSignal, type BanditPolicy } from './bandit';
import { canonicalizeLearningTopic } from './learning-topic';
import { collapsePerformanceSnapshots } from './performance-history';
import {
  computeEngagementQualitySignals,
  endorsementGatedSpreadEngagement,
  isMaturePerformance,
  median,
} from './performance-signals';
import type { EnrichedTrendingTopic } from './source-planner';
import type { StoryCluster, TweetPerformance } from './types';

export interface TopicEngagementBoardEntry {
  topic: string;
  sampleCount: number;
  avgLikes: number;
  avgRetweets: number;
  avgQuotes: number;
  avgBookmarks: number;
  avgImpressions: number;
  avgEngagement: number;
  rtPer1kImpressions: number;
  likesPer1kImpressions: number;
  ratioedCount: number;
  banditMeanReward: number | null;
  banditPrior: number;
  explorationBonus: number;
  engagementScore: number;
  reason: string;
}

export interface TopicExplorationBet {
  topic: string;
  source: 'story' | 'trending' | 'bandit_arm';
  headline: string;
  outcomePulls: number;
  explorationBonus: number;
  fitScore: number;
  priorityScore: number;
  why: string;
}

export interface TopicEngagementBoard {
  generatedAt: string;
  maturePostCount: number;
  baselineAvgLikes: number;
  baselineAvgRetweets: number;
  provenWinners: TopicEngagementBoardEntry[];
  explorationBets: TopicExplorationBet[];
  underperformers: TopicEngagementBoardEntry[];
}

function round(value: number, digits = 3): number {
  return Number(value.toFixed(digits));
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function resolveTopicSignal(
  banditPolicy: BanditPolicy | null | undefined,
  canonicalTopic: string,
) {
  const direct = scoreTopicBanditSignal(banditPolicy, canonicalTopic);
  if (direct.meanReward !== null || !banditPolicy?.topicArms?.length) return direct;
  const matchingArm = banditPolicy.topicArms.find((arm) => (
    canonicalizeLearningTopic({ topic: arm.arm, content: arm.arm }) === canonicalTopic
  ));
  return matchingArm ? scoreTopicBanditSignal(banditPolicy, matchingArm.arm) : direct;
}

function summarizeTopicEntry(
  topic: string,
  rows: TweetPerformance[],
  baselineAvgLikes: number,
  baselineAvgRetweets: number,
  banditPolicy?: BanditPolicy | null,
): TopicEngagementBoardEntry {
  const avgLikes = round(average(rows.map((row) => Math.max(0, row.likes || 0))), 1);
  const avgRetweets = round(average(rows.map((row) => Math.max(0, row.retweets || 0))), 1);
  const avgQuotes = round(average(rows.map((row) => Math.max(0, row.quotes || 0))), 1);
  const avgBookmarks = round(average(rows.map((row) => Math.max(0, row.bookmarks || 0))), 1);
  const avgImpressions = Math.round(average(rows.map((row) => Math.max(0, row.impressions || 0))));
  const avgEngagement = Math.round(average(rows.map((row) => (
    endorsementGatedSpreadEngagement(row, {
      avgLikes: baselineAvgLikes,
      avgRetweets: baselineAvgRetweets,
    })
  ))));

  const withImpressions = rows.filter((row) => (row.impressions || 0) >= 200);
  const impressionSum = withImpressions.reduce((sum, row) => sum + (row.impressions || 0), 0);
  const rtPer1kImpressions = impressionSum > 0
    ? round((withImpressions.reduce((sum, row) => sum + Math.max(0, row.retweets || 0), 0) / impressionSum) * 1000, 2)
    : 0;
  const likesPer1kImpressions = impressionSum > 0
    ? round((withImpressions.reduce((sum, row) => sum + Math.max(0, row.likes || 0), 0) / impressionSum) * 1000, 2)
    : 0;

  const ratioedCount = rows.filter((row) => (
    computeEngagementQualitySignals(row, {
      avgLikes: baselineAvgLikes,
      avgRetweets: baselineAvgRetweets,
    }).ratioRisk >= 0.15
  )).length;

  const signal = resolveTopicSignal(banditPolicy, topic);
  const likeLift = avgLikes / Math.max(1, baselineAvgLikes);
  const rtLift = avgRetweets / Math.max(1, baselineAvgRetweets);
  const shareLift = (avgQuotes + avgBookmarks) / Math.max(2, baselineAvgRetweets * 2);
  const confidence = Math.min(1, rows.length / 3);
  const ratioPenalty = (ratioedCount / Math.max(1, rows.length)) * 0.65;
  const engagementScore = round(
    Math.max(
      0,
      (((rtLift * 0.48) + (likeLift * 0.34) + (shareLift * 0.18)) * confidence)
      + (signal.prior * 0.35)
      - ratioPenalty,
    ),
  );

  const reason = ratioedCount > 0 && ratioedCount >= rows.length / 2
    ? `${ratioedCount}/${rows.length} mature posts drew unendorsed reply pile-ons without like/RT backing.`
    : `${rows.length} mature post${rows.length === 1 ? '' : 's'} averaging ${avgLikes} likes and ${avgRetweets} RTs`
      + (signal.meanReward !== null ? ` (bandit reward ${Math.round(signal.meanReward * 100)}%).` : '.');

  return {
    topic,
    sampleCount: rows.length,
    avgLikes,
    avgRetweets,
    avgQuotes,
    avgBookmarks,
    avgImpressions,
    avgEngagement,
    rtPer1kImpressions,
    likesPer1kImpressions,
    ratioedCount,
    banditMeanReward: signal.meanReward,
    banditPrior: signal.prior,
    explorationBonus: signal.explorationBonus,
    engagementScore,
    reason,
  };
}

/**
 * Summarize topic-level mature engagement (likes, retweets, ratio health)
 * alongside qualified under-tested exploration candidates for operator review.
 */
export function buildTopicEngagementBoard({
  performance,
  banditPolicy,
  trending = [],
  stories = [],
  now = new Date(),
}: {
  performance: TweetPerformance[];
  banditPolicy?: BanditPolicy | null;
  trending?: EnrichedTrendingTopic[];
  stories?: StoryCluster[];
  now?: Date;
}): TopicEngagementBoard {
  const mature = collapsePerformanceSnapshots(performance).filter(isMaturePerformance);
  const baselineAvgLikes = round(median(mature.map((row) => Math.max(0, row.likes || 0)), 12), 1);
  const baselineAvgRetweets = round(median(mature.map((row) => Math.max(0, row.retweets || 0)), 2), 1);
  const baselineAvgEngagement = round(
    median(
      mature.map((row) => endorsementGatedSpreadEngagement(row, {
        avgLikes: baselineAvgLikes,
        avgRetweets: baselineAvgRetweets,
      })),
      Math.max(1, baselineAvgLikes + (baselineAvgRetweets * 3)),
    ),
    1,
  );

  const buckets = new Map<string, TweetPerformance[]>();
  for (const row of mature) {
    const topic = canonicalizeLearningTopic(row);
    if (topic === 'general') continue;
    const list = buckets.get(topic) || [];
    list.push(row);
    buckets.set(topic, list);
  }

  const entries = [...buckets.entries()].map(([topic, rows]) => (
    summarizeTopicEntry(topic, rows, baselineAvgLikes, baselineAvgRetweets, banditPolicy)
  ));

  const underperformers: TopicEngagementBoardEntry[] = [];
  const provenWinners: TopicEngagementBoardEntry[] = [];
  const underperformerKeys = new Set<string>();

  for (const entry of entries) {
    const ratioDominated = entry.ratioedCount > 0 && entry.ratioedCount >= entry.sampleCount / 2;
    const negativeBandit = entry.banditPrior < -0.08 && entry.sampleCount >= 2;
    const clearlyBelowBaseline = entry.sampleCount >= 2
      && entry.avgLikes < baselineAvgLikes * 0.65
      && entry.avgRetweets < Math.max(1, baselineAvgRetweets * 0.65);

    if (ratioDominated || negativeBandit || clearlyBelowBaseline) {
      underperformers.push(entry);
      underperformerKeys.add(entry.topic.toLowerCase());
      continue;
    }

    const beatsLikeOrRtBaseline = entry.avgRetweets >= Math.max(1.5, baselineAvgRetweets * 1.15)
      || entry.avgLikes >= Math.max(10, baselineAvgLikes * 1.15)
      || entry.avgEngagement > baselineAvgEngagement * 1.2;
    if (entry.banditPrior >= 0.08 || (entry.sampleCount >= 2 && beatsLikeOrRtBaseline)) {
      provenWinners.push(entry);
    }
  }

  provenWinners.sort((left, right) => (
    right.engagementScore - left.engagementScore
    || right.avgRetweets - left.avgRetweets
    || right.avgLikes - left.avgLikes
    || left.topic.localeCompare(right.topic)
  ));
  underperformers.sort((left, right) => (
    left.engagementScore - right.engagementScore
    || right.ratioedCount - left.ratioedCount
    || left.topic.localeCompare(right.topic)
  ));

  const betByKey = new Map<string, TopicExplorationBet>();
  const considerBet = (
    topic: string,
    source: TopicExplorationBet['source'],
    headline: string,
    fitScore: number,
    why: string,
  ) => {
    const cleanTopic = String(topic || '').trim();
    const key = cleanTopic.toLowerCase();
    const canonical = canonicalizeLearningTopic({ topic: cleanTopic, content: headline });
    const canonicalKey = canonical !== 'general' ? canonical : key;
    if (!cleanTopic || key === 'general' || underperformerKeys.has(key) || underperformerKeys.has(canonicalKey)) return;
    const signal = scoreTopicBanditSignal(banditPolicy, canonical !== 'general' ? canonical : cleanTopic);
    if (!signal.underTested || signal.explorationBonus <= 0) return;
    const candidate: TopicExplorationBet = {
      topic: cleanTopic,
      source,
      headline: headline.slice(0, 140),
      outcomePulls: signal.outcomePulls,
      explorationBonus: signal.explorationBonus,
      fitScore: round(Math.max(0, fitScore)),
      priorityScore: round(signal.explorationBonus + (Math.max(0, fitScore) * 0.5)),
      why,
    };
    const existing = betByKey.get(canonicalKey);
    if (!existing || candidate.priorityScore > existing.priorityScore) {
      betByKey.set(canonicalKey, candidate);
    }
  };

  for (const story of stories) {
    if (!story.evidenceQualified || story.blockReason || story.scores.identityFit < 0.35) continue;
    considerBet(
      story.topic,
      'story',
      story.title,
      story.scores.total,
      `Qualified story (${story.primarySourceCount} primary / ${story.independentSourceCount} sources) on an under-tested topic.`,
    );
  }

  for (const trend of trending) {
    if (trend.sourceLane === 'reject' || (trend.fitScores.identityFit ?? 0) < 0.25) continue;
    considerBet(
      trend.category || trend.semanticDomain || trend.headline,
      'trending',
      trend.headline,
      trend.fitScores.total,
      trend.plannerReason || 'Qualified trending signal with exploration upside.',
    );
  }

  for (const arm of banditPolicy?.topicArms || []) {
    if ((arm.outcomePulls || 0) >= 3) continue;
    considerBet(
      arm.arm,
      'bandit_arm',
      arm.arm,
      arm.meanReward,
      `Under-tested topic arm (${Math.round(arm.outcomePulls || 0)} mature pulls, prior mean ${Math.round(arm.meanReward * 100)}%).`,
    );
  }

  const explorationBets = [...betByKey.values()]
    .sort((left, right) => (
      right.priorityScore - left.priorityScore
      || right.explorationBonus - left.explorationBonus
      || left.topic.localeCompare(right.topic)
    ))
    .slice(0, 8);

  return {
    generatedAt: now.toISOString(),
    maturePostCount: mature.length,
    baselineAvgLikes,
    baselineAvgRetweets,
    provenWinners: provenWinners.slice(0, 8),
    explorationBets,
    underperformers: underperformers.slice(0, 6),
  };
}
