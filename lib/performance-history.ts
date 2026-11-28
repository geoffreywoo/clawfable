import type { TweetPerformance } from './types';
import { STANDARD_STYLE_MODE } from './style-mode';
import { weightedSpreadEngagement } from './performance-signals';

export interface CollapsedPerformanceHistory {
  entries: TweetPerformance[];
  inputRows: number;
  uniquePosts: number;
  collapsedSnapshots: number;
}

function timestamp(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function engagement(entry: TweetPerformance): number {
  return weightedSpreadEngagement(entry);
}

function entryKey(entry: TweetPerformance): string {
  return String(entry.xTweetId || `${entry.tweetId}:${entry.postedAt}:${entry.content}`);
}

function sourcePriority(source: TweetPerformance['source']): number {
  if (source === 'manual') return 3;
  if (source === 'autopilot') return 2;
  return 1;
}

function mergeEntries(primary: TweetPerformance, secondary: TweetPerformance): TweetPerformance {
  const likes = Math.max(primary.likes, secondary.likes);
  const retweets = Math.max(primary.retweets, secondary.retweets);
  const replies = Math.max(primary.replies, secondary.replies);
  const quotes = typeof primary.quotes === 'number' || typeof secondary.quotes === 'number'
    ? Math.max(primary.quotes || 0, secondary.quotes || 0)
    : undefined;
  const bookmarks = typeof primary.bookmarks === 'number' || typeof secondary.bookmarks === 'number'
    ? Math.max(primary.bookmarks || 0, secondary.bookmarks || 0)
    : undefined;
  const impressions = Math.max(primary.impressions, secondary.impressions);
  const totalEngagement = likes + retweets + replies + (quotes || 0) + (bookmarks || 0);
  const earlierPostedAt = timestamp(primary.postedAt) <= timestamp(secondary.postedAt)
    ? (primary.postedAt || secondary.postedAt)
    : secondary.postedAt;

  const sameCopy = primary.content === secondary.content;
  return {
    ...secondary,
    ...primary,
    tweetId: primary.tweetId || secondary.tweetId,
    xTweetId: primary.xTweetId || secondary.xTweetId,
    content: primary.content || secondary.content,
    format: sameCopy && (!primary.format || primary.format === 'unknown') ? secondary.format : primary.format,
    topic: sameCopy && (!primary.topic || ['general', 'unknown'].includes(primary.topic.toLowerCase())) ? secondary.topic : primary.topic,
    hook: primary.hook || secondary.hook,
    tone: primary.tone || secondary.tone,
    specificity: primary.specificity || secondary.specificity,
    structure: primary.structure || secondary.structure,
    thesis: primary.thesis || secondary.thesis,
    styleMode: primary.styleMode || secondary.styleMode || STANDARD_STYLE_MODE,
    postedAt: earlierPostedAt,
    checkedAt: timestamp(primary.checkedAt) >= timestamp(secondary.checkedAt)
      ? primary.checkedAt
      : secondary.checkedAt,
    likes,
    retweets,
    replies,
    quotes,
    bookmarks,
    impressions,
    engagementRate: impressions > 0
      ? Math.round((totalEngagement / impressions) * 10000) / 100
      : Math.max(primary.engagementRate, secondary.engagementRate),
    wasViral: primary.wasViral || secondary.wasViral,
    relativeSpreadScore: Math.max(primary.relativeSpreadScore || 0, secondary.relativeSpreadScore || 0) || undefined,
    spreadMetricCoverage: Math.max(primary.spreadMetricCoverage || 0, secondary.spreadMetricCoverage || 0) || undefined,
    source: sourcePriority(primary.source) >= sourcePriority(secondary.source) ? primary.source : secondary.source,
  };
}

export function collapsePerformanceSnapshotsWithStats(history: TweetPerformance[]): CollapsedPerformanceHistory {
  const sorted = [...history].sort((a, b) => (
    timestamp(b.checkedAt) - timestamp(a.checkedAt)
    || engagement(b) - engagement(a)
  ));
  const deduped = new Map<string, TweetPerformance>();

  for (const entry of sorted) {
    const key = entryKey(entry);
    const existing = deduped.get(key);
    deduped.set(key, existing ? mergeEntries(existing, entry) : entry);
  }

  const entries = [...deduped.values()].sort((a, b) => timestamp(b.checkedAt) - timestamp(a.checkedAt));
  return {
    entries,
    inputRows: history.length,
    uniquePosts: entries.length,
    collapsedSnapshots: Math.max(0, history.length - entries.length),
  };
}

export function collapsePerformanceSnapshots(history: TweetPerformance[]): TweetPerformance[] {
  return collapsePerformanceSnapshotsWithStats(history).entries;
}
