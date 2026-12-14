import { buildHumanBaseline } from './human-spread';
import type { TweetPerformance } from './types';
import { computeRelativeSpreadSignal, isMaturePerformance, type PerformanceSignalBaseline } from './performance-signals';
import { computeActionRewards } from './virality-signals';

export const PERFORMANCE_REWARD_DERIVATION_VERSION = 'human-amplification-v4';

/** Recompute derived rewards from measured metrics; never mutate stored evidence. */
export function deriveMaturePerformanceReward(entry: TweetPerformance, baseline: PerformanceSignalBaseline): TweetPerformance {
  if (!isMaturePerformance(entry)) return entry;
  const actionRewards = computeActionRewards(entry, {
    ...baseline,
    avgLikes: baseline.likes,
    avgRetweets: baseline.retweets,
    avgQuotes: baseline.quotes ?? undefined,
    avgBookmarks: baseline.bookmarks ?? undefined,
  });
  const spread = computeRelativeSpreadSignal(entry, baseline);
  return {
    ...entry,
    actionRewards,
    qualityAdjustedGrowthScore: actionRewards.qualityAdjustedGrowthScore,
    relativeSpreadScore: spread.score,
    spreadMetricCoverage: spread.metricCoverage,
  };
}

export function deriveMaturePerformanceRewards(history: TweetPerformance[], measurements = history): TweetPerformance[] {
  const baseline = buildHumanBaseline(measurements);
  return history.map((entry) => deriveMaturePerformanceReward(entry, baseline));
}
