import { describe, expect, it } from 'vitest';
import {
  buildPerformanceSignalBaseline,
  confidenceAdjustedPerformanceAverage,
  computeRelativeSpreadSignal,
  summarizeFollowerGrowth,
  weightedSpreadEngagement,
} from '@/lib/performance-signals';
import type { TweetPerformance } from '@/lib/types';

function performance(overrides: Partial<TweetPerformance> = {}): TweetPerformance {
  return {
    tweetId: overrides.tweetId || 'tweet-1',
    xTweetId: overrides.xTweetId || 'x-1',
    content: overrides.content || 'AI capability keeps moving faster than hiring plans.',
    format: overrides.format || 'hot_take',
    topic: overrides.topic || 'AI',
    postedAt: overrides.postedAt || '2026-08-20T00:00:00.000Z',
    checkedAt: overrides.checkedAt || '2026-08-21T00:00:00.000Z',
    likes: overrides.likes ?? 20,
    retweets: overrides.retweets ?? 3,
    replies: overrides.replies ?? 2,
    quotes: overrides.quotes ?? 1,
    bookmarks: overrides.bookmarks ?? 2,
    impressions: overrides.impressions ?? 2_000,
    engagementRate: overrides.engagementRate ?? 1.4,
    wasViral: overrides.wasViral ?? false,
    source: overrides.source || 'timeline',
    performanceCheckpoint: overrides.performanceCheckpoint || 'full_24h',
  };
}

describe('relative performance signals', () => {
  it('shrinks one-post topic spikes toward the account baseline', () => {
    const onePostSpike = confidenceAdjustedPerformanceAverage(100, 1, 50, 4);
    const establishedTopic = confidenceAdjustedPerformanceAverage(8 * 70, 8, 50, 4);

    expect(onePostSpike).toBe(60);
    expect(establishedTopic).toBeGreaterThan(onePostSpike);
  });

  it('values quote and bookmark spread above raw likes', () => {
    const history = Array.from({ length: 10 }, (_, index) => performance({
      tweetId: `baseline-${index}`,
      xTweetId: `x-baseline-${index}`,
    }));
    const baseline = buildPerformanceSignalBaseline(history);
    const likeHeavy = computeRelativeSpreadSignal(performance({
      likes: 100,
      retweets: 1,
      replies: 2,
      quotes: 0,
      bookmarks: 0,
    }), baseline);
    const shareHeavy = computeRelativeSpreadSignal(performance({
      likes: 18,
      retweets: 12,
      replies: 2,
      quotes: 9,
      bookmarks: 16,
    }), baseline);

    expect(shareHeavy.score).toBeGreaterThan(likeHeavy.score);
    expect(weightedSpreadEngagement(performance({ quotes: 9, bookmarks: 16 })))
      .toBeGreaterThan(weightedSpreadEngagement(performance({ likes: 100, quotes: 0, bookmarks: 0 })));
  });

  it('projects early velocity without treating a young post as a mature miss', () => {
    const history = Array.from({ length: 10 }, (_, index) => performance({
      tweetId: `baseline-${index}`,
      xTweetId: `x-baseline-${index}`,
    }));
    const signal = computeRelativeSpreadSignal(performance({
      postedAt: '2026-08-22T00:00:00.000Z',
      checkedAt: '2026-08-22T02:00:00.000Z',
      performanceCheckpoint: 'momentum_2h',
      likes: 12,
      retweets: 2,
      replies: 1,
      quotes: 1,
      bookmarks: 2,
      impressions: 1_100,
      engagementRate: 1.5,
    }), buildPerformanceSignalBaseline(history));

    expect(signal.projectedTo24Hours).toBe(true);
    expect(signal.score).toBeGreaterThan(0.5);
    expect(signal.metricCoverage).toBe(1);
  });

  it('uses a robust mature baseline instead of letting one viral outlier reset the bar', () => {
    const history = [
      ...Array.from({ length: 9 }, (_, index) => performance({
        tweetId: `normal-${index}`,
        xTweetId: `x-normal-${index}`,
        likes: 10,
      })),
      performance({ tweetId: 'outlier', xTweetId: 'x-outlier', likes: 50_000 }),
    ];

    expect(buildPerformanceSignalBaseline(history).likes).toBe(10);
  });
});

describe('summarizeFollowerGrowth', () => {
  it('summarizes a 7-day trend only with enough span', () => {
    const lines = summarizeFollowerGrowth([
      { capturedAt: '2026-08-30T00:00:00.000Z', followersCount: 1240 },
      { capturedAt: '2026-08-27T00:00:00.000Z', followersCount: 1190 },
      { capturedAt: '2026-08-24T00:00:00.000Z', followersCount: 1180 },
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('gained 60');
    expect(lines[0]).toContain('now 1240');
  });

  it('refuses to fabricate a trend from a single snapshot or a short span', () => {
    expect(summarizeFollowerGrowth([])).toEqual([]);
    expect(summarizeFollowerGrowth([
      { capturedAt: '2026-08-30T00:00:00.000Z', followersCount: 1240 },
    ])).toEqual([]);
    expect(summarizeFollowerGrowth([
      { capturedAt: '2026-08-30T06:00:00.000Z', followersCount: 1240 },
      { capturedAt: '2026-08-30T00:00:00.000Z', followersCount: 1200 },
    ])).toEqual([]);
  });

  it('reports losses and flat periods honestly', () => {
    const lost = summarizeFollowerGrowth([
      { capturedAt: '2026-08-30T00:00:00.000Z', followersCount: 1100 },
      { capturedAt: '2026-08-25T00:00:00.000Z', followersCount: 1150 },
    ]);
    expect(lost[0]).toContain('lost 50');
    const flat = summarizeFollowerGrowth([
      { capturedAt: '2026-08-30T00:00:00.000Z', followersCount: 1100 },
      { capturedAt: '2026-08-25T00:00:00.000Z', followersCount: 1100 },
    ]);
    expect(flat[0]).toContain('flat');
  });
});

describe('baseline and projection honesty', () => {
  it('keeps a sparse mature baseline unchanged by many early or invalid snapshots', () => {
    const mature = [performance({ likes: 10, retweets: 2, replies: 1, quotes: 0, bookmarks: 1 })];
    const early = Array.from({ length: 20 }, (_, index) => performance({
      tweetId: `early-${index}`, xTweetId: `early-x-${index}`,
      checkedAt: '2026-08-20T02:00:00.000Z', performanceCheckpoint: 'full_24h',
      likes: 100_000, retweets: 10_000, replies: 1_000, quotes: 1_000, bookmarks: 10_000,
    }));
    const invalid = performance({ checkedAt: 'invalid', performanceCheckpoint: 'late', likes: 100_000 });
    const measuredBaseline = buildPerformanceSignalBaseline(mature);
    const mixedBaseline = buildPerformanceSignalBaseline([...mature, ...early, invalid]);

    expect(mixedBaseline).toEqual(measuredBaseline);
    expect(mixedBaseline.sampleCount).toBe(1);
    expect(computeRelativeSpreadSignal(mature[0], mixedBaseline))
      .toEqual(computeRelativeSpreadSignal(mature[0], measuredBaseline));
    expect(buildPerformanceSignalBaseline([...early, invalid])).toEqual({
      likes: 12, retweets: 2, replies: 2, quotes: null, bookmarks: null,
      impressions: 1000, engagementRate: 2, sampleCount: 0,
    });
  });

  it.each(['full_24h', 'late'] as const)('projects an early snapshot even when its legacy label is %s', (performanceCheckpoint) => {
    const baseline = buildPerformanceSignalBaseline([performance()]);
    const early = performance({ checkedAt: '2026-08-20T02:00:00.000Z', performanceCheckpoint });
    const projected = computeRelativeSpreadSignal(early, baseline);

    expect(projected.projectedTo24Hours).toBe(true);
    expect(projected).toEqual(computeRelativeSpreadSignal({ ...early, performanceCheckpoint: 'momentum_2h' }, baseline));
  });

  it('keeps a zero quote median at zero instead of inventing a baseline of one', () => {
    const history = Array.from({ length: 10 }, (_, index) => performance({
      tweetId: `zero-${index}`,
      xTweetId: `x-zero-${index}`,
      quotes: 0,
      bookmarks: 0,
    }));
    const baseline = buildPerformanceSignalBaseline(history);
    expect(baseline.quotes).toBe(0);
    expect(baseline.bookmarks).toBe(0);
    expect(computeRelativeSpreadSignal(history[0], baseline)).toMatchObject({ score: .5, metricCoverage: 1 });
    expect(computeRelativeSpreadSignal({ ...history[0], quotes: 1, bookmarks: 1 }, baseline).score).toBeGreaterThan(.5);
  });

  it('does not project engagement rate to 24h for a young post', () => {
    const history = Array.from({ length: 10 }, (_, index) => performance({
      tweetId: `base-${index}`,
      xTweetId: `x-base-${index}`,
    }));
    const baseline = buildPerformanceSignalBaseline(history);
    const rateOnly = {
      likes: 0,
      retweets: 0,
      replies: 0,
      quotes: 0,
      bookmarks: 0,
      impressions: 0,
      engagementRate: 12,
    };
    const young = computeRelativeSpreadSignal(performance({
      ...rateOnly,
      postedAt: '2026-08-20T00:00:00.000Z',
      checkedAt: '2026-08-20T01:00:00.000Z',
      performanceCheckpoint: 'initial_15m',
    }), baseline);
    const mature = computeRelativeSpreadSignal(performance({
      ...rateOnly,
      postedAt: '2026-08-20T00:00:00.000Z',
      checkedAt: '2026-08-21T00:00:00.000Z',
      performanceCheckpoint: 'full_24h',
    }), baseline);

    expect(young.score).toBeCloseTo(mature.score, 6);
  });
});
