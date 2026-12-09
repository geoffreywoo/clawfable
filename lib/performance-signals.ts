import type { TweetPerformance } from './types';

export interface PerformanceSignalBaseline {
  likes: number;
  retweets: number;
  replies: number;
  quotes: number | null;
  bookmarks: number | null;
  impressions: number;
  engagementRate: number;
  sampleCount: number;
}

export interface RelativeSpreadSignal {
  score: number;
  metricCoverage: number;
  projectedTo24Hours: boolean;
}

export interface EngagementQualitySignals {
  likes: number;
  retweets: number;
  replies: number;
  quotes: number;
  bookmarks: number;
  impressions: number;
  engagementRate: number;
  totalInteractions: number;
  endorsementInteractions: number;
  rtPer1kImpressions: number;
  likesPer1kImpressions: number;
  replyToLikeRatio: number;
  endorsementGate: number;
  ratioRisk: number;
  likeRetweetQualityBonus: number;
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function finite(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, numeric) : 0;
}

export function spreadPercentile(values: number[], percentile: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)] ?? 0;
}

export function median(values: number[], fallback: number): number {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return fallback;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

export function confidenceAdjustedPerformanceAverage(
  total: number,
  count: number,
  globalAverage: number,
  priorCount = 4,
): number {
  const observedCount = Math.max(0, count);
  const prior = Math.max(0, priorCount);
  if (observedCount + prior === 0) return 0;
  return ((Math.max(0, total)) + (Math.max(0, globalAverage) * prior)) / (observedCount + prior);
}

function observedAgeHours(entry: Pick<TweetPerformance, 'postedAt' | 'checkedAt'>): number | null {
  const posted = Date.parse(entry.postedAt);
  const checked = Date.parse(entry.checkedAt);
  if (!Number.isFinite(posted) || !Number.isFinite(checked) || checked < posted) return null;
  return Math.max(0.25, (checked - posted) / (60 * 60 * 1000));
}

export function isMaturePerformance(entry: Pick<TweetPerformance, 'postedAt' | 'checkedAt'>): boolean {
  const posted = Date.parse(entry.postedAt);
  const checked = Date.parse(entry.checkedAt);
  // Checkpoint labels from older versions can be wrong. Measured elapsed time
  // is the authority; a missing timestamp is not a mature outcome.
  return Number.isFinite(posted) && Number.isFinite(checked)
    && checked - posted >= 18 * 60 * 60 * 1000;
}

export function weightedSpreadEngagement(
  entry: Pick<TweetPerformance, 'likes' | 'retweets' | 'replies' | 'quotes' | 'bookmarks'>,
): number {
  return finite(entry.likes)
    + (finite(entry.retweets) * 3)
    + (finite(entry.replies) * 2)
    + (finite(entry.quotes) * 5)
    + (finite(entry.bookmarks) * 4);
}

export function buildPerformanceSignalBaseline(history: TweetPerformance[]): PerformanceSignalBaseline {
  // A sparse account keeps its small measured sample (or explicit defaults).
  // Early snapshots must never move the baseline used to judge final outcomes.
  const sample = history.filter(isMaturePerformance);
  const directQuoteRows = sample.filter((entry) => typeof entry.quotes === 'number');
  const directBookmarkRows = sample.filter((entry) => typeof entry.bookmarks === 'number');
  return {
    likes: Math.max(1, median(sample.map((entry) => finite(entry.likes)), 12)),
    retweets: Math.max(1, median(sample.map((entry) => finite(entry.retweets)), 2)),
    replies: Math.max(1, median(sample.map((entry) => finite(entry.replies)), 2)),
    // Raw medians: a 0-quote account must not be handed a phantom baseline of 1
    // that then penalizes every median post for "falling below" it.
    quotes: directQuoteRows.length > 0
      ? median(directQuoteRows.map((entry) => finite(entry.quotes)), 0)
      : null,
    bookmarks: directBookmarkRows.length > 0
      ? median(directBookmarkRows.map((entry) => finite(entry.bookmarks)), 0)
      : null,
    impressions: Math.max(100, median(sample.map((entry) => finite(entry.impressions)), 1000)),
    engagementRate: Math.max(0.25, median(sample.map((entry) => finite(entry.engagementRate)), 2)),
    sampleCount: sample.length,
  };
}

function projectedMetric(value: number, entry: TweetPerformance): { value: number; projected: boolean } {
  const ageHours = observedAgeHours(entry);
  // Old checkpoint labels can be wrong. Only actual elapsed time controls
  // projection; unknown ages have no defensible projection to fabricate.
  if (ageHours === null || ageHours >= 18) {
    return { value, projected: false };
  }
  const multiplier = Math.min(3.5, Math.sqrt(24 / Math.max(1, ageHours)));
  return { value: value * multiplier, projected: multiplier > 1.01 };
}

function relativeLiftScore(value: number, baseline: number): number {
  const ratio = (Math.max(0, value) + 1) / (Math.max(0, baseline) + 1);
  return clamp(0.5 + (Math.log2(ratio) * 0.17));
}

export function endorsementGatedSpreadEngagement(
  entry: Pick<TweetPerformance, 'likes' | 'retweets' | 'replies' | 'quotes' | 'bookmarks' | 'impressions' | 'engagementRate'>,
  baseline?: { avgLikes?: number | null; avgRetweets?: number | null } | null,
): number {
  const quality = computeEngagementQualitySignals(entry, baseline);
  const endorsementSupport = quality.likes + (quality.retweets * 3) + quality.bookmarks;
  // Cap reply contribution by observed endorsements so unendorsed reply pile-ons earn 0 reply credit.
  const cappedReplies = endorsementSupport <= 0
    ? 0
    : Math.min(quality.replies, Math.max(2, endorsementSupport * 1.5));
  return Number((
    quality.likes
    + (quality.retweets * 4)
    + (cappedReplies * 2 * quality.endorsementGate)
    + (quality.quotes * 6 * (1 - quality.ratioRisk))
    + (quality.bookmarks * 5)
  ).toFixed(3));
}

/**
 * Compute endorsement-gated engagement quality metrics emphasizing likes and
 * retweets while down-weighting rage-bait/ratioed replies.
 */
export function computeEngagementQualitySignals(
  entry: Pick<TweetPerformance, 'likes' | 'retweets' | 'replies' | 'quotes' | 'bookmarks' | 'impressions' | 'engagementRate'>,
  baseline?: { avgLikes?: number | null; avgRetweets?: number | null } | null,
): EngagementQualitySignals {
  const likes = finite(entry.likes);
  const retweets = finite(entry.retweets);
  const replies = finite(entry.replies);
  const quotes = finite(entry.quotes);
  const bookmarks = finite(entry.bookmarks);
  const impressions = finite(entry.impressions);
  const engagementRate = finite(entry.engagementRate);

  const totalInteractions = likes + retweets + replies + quotes + bookmarks;
  const endorsementInteractions = likes + retweets + quotes + bookmarks;
  const rtPer1kImpressions = impressions >= 200 ? (retweets / impressions) * 1000 : 0;
  const likesPer1kImpressions = impressions >= 200 ? (likes / impressions) * 1000 : 0;
  const endorsementSupport = likes + (retweets * 3) + bookmarks;
  const replyToLikeRatio = replies / Math.max(1, likes + (retweets * 2));
  const replyToEndorsement = replies / Math.max(1, endorsementSupport);

  // Smooth continuous endorsement gate: avoids a discontinuous cliff at retweets === 2.
  const endorsementGate = replies <= 0
    ? 1
    : Number(clamp(endorsementSupport / Math.max(1, replies), 0.1, 1).toFixed(3));

  const avgLikes = typeof baseline?.avgLikes === 'number' && baseline.avgLikes > 0 ? baseline.avgLikes : null;
  const avgRetweets = typeof baseline?.avgRetweets === 'number' && baseline.avgRetweets > 0 ? baseline.avgRetweets : null;
  // Debate bangers with strong absolute likes/retweets shouldn't be branded as ratioed.
  const hasStrongEndorsement = (avgLikes !== null && likes >= Math.max(20, avgLikes * 1.4))
    || (likes >= 20 && retweets >= 4);
  const ratioRisk = replies >= 5
    && replyToEndorsement > 1.5
    && (!hasStrongEndorsement || replyToEndorsement > 3.5)
    ? Number(clamp((replyToEndorsement - 1.5) * 0.14, 0, 0.55).toFixed(3))
    : 0;

  const rtLift = avgRetweets !== null ? Math.max(0, (retweets - avgRetweets) / Math.max(1, avgRetweets)) : 0;
  const likeLift = avgLikes !== null ? Math.max(0, (likes - avgLikes) / Math.max(1, avgLikes)) : 0;
  const baselineResonance = Math.min(0.12, (rtLift * 0.06) + (likeLift * 0.03));
  const densityBonus = impressions >= 200
    ? clamp((rtPer1kImpressions - 1.5) / 10, 0, 0.1) + clamp((likesPer1kImpressions - 10) / 50, 0, 0.08)
    : 0;
  const likeRetweetQualityBonus = Number(
    clamp((baselineResonance + Math.min(0.14, densityBonus)) * (1 - ratioRisk), 0, 0.22).toFixed(3),
  );

  return {
    likes,
    retweets,
    replies,
    quotes,
    bookmarks,
    impressions,
    engagementRate,
    totalInteractions,
    endorsementInteractions,
    rtPer1kImpressions: Number(rtPer1kImpressions.toFixed(3)),
    likesPer1kImpressions: Number(likesPer1kImpressions.toFixed(3)),
    replyToLikeRatio: Number(replyToLikeRatio.toFixed(3)),
    endorsementGate,
    ratioRisk,
    likeRetweetQualityBonus,
  };
}

export function computeRelativeSpreadSignal(
  entry: TweetPerformance,
  baseline: PerformanceSignalBaseline,
): RelativeSpreadSignal {
  const quality = computeEngagementQualitySignals(entry, {
    avgLikes: baseline.likes,
    avgRetweets: baseline.retweets,
  });
  const hasMeasuredImpressions = finite(entry.impressions) > 0;
  const metrics: Array<{ value: number; baseline: number; weight: number; direct: boolean; projectable?: boolean }> = [
    { value: finite(entry.likes), baseline: baseline.likes, weight: 0.18, direct: true },
    { value: finite(entry.retweets), baseline: baseline.retweets, weight: 0.26, direct: true },
    { value: finite(entry.replies) * quality.endorsementGate, baseline: baseline.replies, weight: 0.06, direct: true },
    { value: finite(entry.impressions), baseline: baseline.impressions, weight: 0.04, direct: hasMeasuredImpressions },
    // Engagement rate is already normalized by impressions; it does not grow
    // with age, so projecting it to 24h only inflates young posts.
    { value: finite(entry.engagementRate), baseline: baseline.engagementRate, weight: 0.05, direct: hasMeasuredImpressions, projectable: false },
    {
      value: finite(entry.quotes),
      baseline: baseline.quotes ?? 0,
      weight: 0.22,
      direct: typeof entry.quotes === 'number' && baseline.quotes !== null,
    },
    {
      value: finite(entry.bookmarks),
      baseline: baseline.bookmarks ?? 0,
      weight: 0.19,
      direct: typeof entry.bookmarks === 'number' && baseline.bookmarks !== null,
    },
  ];
  const available = metrics.filter((metric) => metric.direct);
  const availableWeight = available.reduce((sum, metric) => sum + metric.weight, 0);
  if (availableWeight <= 0) return { score: 0.5, metricCoverage: 0, projectedTo24Hours: false };

  let projectedTo24Hours = false;
  const total = available.reduce((sum, metric) => {
    const projected = metric.projectable === false
      ? { value: metric.value, projected: false }
      : projectedMetric(metric.value, entry);
    projectedTo24Hours ||= projected.projected;
    return sum + (relativeLiftScore(projected.value, metric.baseline) * metric.weight);
  }, 0);

  return {
    score: Number(clamp((total / availableWeight) - (quality.ratioRisk * 0.22)).toFixed(3)),
    metricCoverage: Number(availableWeight.toFixed(3)),
    projectedTo24Hours,
  };
}

/**
 * 7-day follower growth summary lines for personalization memory. Requires at
 * least two snapshots spanning 24h so a single fetch never fabricates a trend.
 * Snapshots are newest first.
 */
export function summarizeFollowerGrowth(
  snapshots: Array<{ capturedAt: string; followersCount: number }>,
): string[] {
  if (snapshots.length < 2) return [];
  const newest = snapshots[0];
  const newestAt = Date.parse(newest.capturedAt);
  if (!Number.isFinite(newestAt)) return [];
  const weekAgo = newestAt - 7 * 24 * 60 * 60 * 1000;
  const baselineEntry = [...snapshots].reverse().find((entry) => {
    const at = Date.parse(entry.capturedAt);
    return Number.isFinite(at) && at >= weekAgo;
  });
  if (!baselineEntry || baselineEntry === newest) return [];
  const spanHours = (newestAt - Date.parse(baselineEntry.capturedAt)) / (60 * 60 * 1000);
  if (spanHours < 24) return [];
  const delta = newest.followersCount - baselineEntry.followersCount;
  const spanDays = Math.max(1, Math.round(spanHours / 24));
  if (delta === 0) return [`Followers flat at ${newest.followersCount} over the last ${spanDays}d.`];
  const direction = delta > 0 ? 'gained' : 'lost';
  return [`Account ${direction} ${Math.abs(delta)} follower${Math.abs(delta) === 1 ? '' : 's'} over the last ${spanDays}d (now ${newest.followersCount}).`];
}
