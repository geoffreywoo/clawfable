import { describe, expect, it } from 'vitest';
import { buildOutcomeEpisode, buildOutcomeEpisodes, computePerformanceLiftReward, summarizeEditDelta } from '@/lib/outcome-rewards';
import type { LearningSignal, Tweet, TweetPerformance } from '@/lib/types';

function tweet(overrides: Partial<Tweet> = {}): Tweet {
  return {
    id: overrides.id || 'tweet-1',
    agentId: overrides.agentId || 'agent-1',
    content: overrides.content || 'Founders confuse attention with leverage.',
    originalContent: overrides.originalContent,
    type: overrides.type || 'original',
    status: overrides.status || 'queued',
    format: overrides.format ?? 'hot_take',
    topic: overrides.topic ?? 'Startups',
    xTweetId: overrides.xTweetId ?? null,
    quoteTweetId: overrides.quoteTweetId ?? null,
    quoteTweetAuthor: overrides.quoteTweetAuthor ?? null,
    scheduledAt: overrides.scheduledAt ?? null,
    deletionReason: overrides.deletionReason ?? null,
    createdAt: overrides.createdAt || '2026-04-01T00:00:00.000Z',
  };
}

function signal(overrides: Partial<LearningSignal> = {}): LearningSignal {
  return {
    id: overrides.id || 'signal-1',
    agentId: overrides.agentId || 'agent-1',
    tweetId: overrides.tweetId || 'tweet-1',
    signalType: overrides.signalType || 'approved_without_edit',
    surface: overrides.surface || 'queue',
    rewardDelta: overrides.rewardDelta ?? 0.85,
    createdAt: overrides.createdAt || '2026-04-01T00:05:00.000Z',
    reason: overrides.reason,
    inferred: overrides.inferred,
    metadata: overrides.metadata,
  };
}

function performance(overrides: Partial<TweetPerformance> = {}): TweetPerformance {
  return {
    tweetId: overrides.tweetId || 'tweet-1',
    xTweetId: overrides.xTweetId || 'x-1',
    content: overrides.content || 'Founders confuse attention with leverage.',
    format: overrides.format || 'hot_take',
    topic: overrides.topic || 'Startups',
    hook: overrides.hook || 'bold_claim',
    tone: overrides.tone || 'analytical',
    specificity: overrides.specificity || 'concrete',
    structure: overrides.structure || 'single_punch',
    thesis: overrides.thesis || 'founders attention leverage',
    postedAt: overrides.postedAt || '2026-04-01T00:00:00.000Z',
    checkedAt: overrides.checkedAt || '2026-04-02T00:00:00.000Z',
    likes: overrides.likes ?? 40,
    retweets: overrides.retweets ?? 8,
    replies: overrides.replies ?? 6,
    quotes: overrides.quotes,
    bookmarks: overrides.bookmarks,
    experimentHoldout: overrides.experimentHoldout,
    impressions: overrides.impressions ?? 1000,
    engagementRate: overrides.engagementRate ?? 5.4,
    wasViral: overrides.wasViral ?? true,
    source: overrides.source || 'autopilot',
    authorshipProvenance: overrides.authorshipProvenance,
  };
}

describe('summarizeEditDelta', () => {
  it('extracts richer edit signals from a rewrite', () => {
    const result = summarizeEditDelta(
      'I think startups win when they move fast',
      'Why do so many startups still optimize for optics over shipping?\n\n3 examples say the opposite.'
    );

    expect(result.metadata.hookChanged).toBe(true);
    expect(result.metadata.addedSpecificity).toBe(true);
    expect(result.metadata.addedStructure).toBe(true);
    expect(result.metadata.changedFeatureCount).toBeGreaterThanOrEqual(3);
    expect(result.preferenceHints.length).toBeGreaterThan(0);
  });
});

describe('buildOutcomeEpisode', () => {
  it('derives mature action rewards from metrics instead of divergent cached rewards', () => {
    const raw = performance();
    const cached = { ...raw, actionRewards: { total: -0.99, qualityAdjustedGrowthReward: -0.99 } as any };
    const repaired = buildOutcomeEpisode({ agentId: 'agent-1', tweet: tweet(), signals: [], performance: cached, performanceHistory: [cached] });
    const current = buildOutcomeEpisode({ agentId: 'agent-1', tweet: tweet(), signals: [], performance: raw, performanceHistory: [raw] });
    expect({ ...repaired.reward, computedAt: undefined }).toEqual({ ...current.reward, computedAt: undefined });
    expect(repaired.reward.actionRewards?.total).not.toBe(-0.99);
    expect(cached.actionRewards.total).toBe(-0.99);
  });

  it('keeps an early snapshot out of final rewards, then learns from the mature outcome', () => {
    const young = performance({ checkedAt: '2026-04-01T00:15:00.000Z', likes: 0, retweets: 0, replies: 0 });
    const early = buildOutcomeEpisode({ agentId: 'agent-1', tweet: tweet(), signals: [signal()], performance: young });
    expect(early.stage).toBe('immediate');
    expect(early.reward.delayedTotal).toBe(0);
    expect(early.reward.immediateTotal).toBe(0.85);
    expect(computePerformanceLiftReward(young)).toBe(0);
    const mature = buildOutcomeEpisode({ agentId: 'agent-1', tweet: tweet(), signals: [signal()],
      performance: { ...young, checkedAt: '2026-04-02T00:00:00.000Z' } });
    expect(mature.stage).toBe('final');
    expect(mature.reward.delayedTotal).toBeLessThan(0);
  });

  it('does not treat a bad timestamp or an old incorrect checkpoint label as maturity', () => {
    for (const row of [performance({ checkedAt: 'invalid' }),
      { ...performance({ checkedAt: '2026-04-01T01:00:00.000Z' }), performanceCheckpoint: 'full_24h' as const }]) {
      expect(buildOutcomeEpisode({ agentId: 'agent-1', tweet: tweet(), signals: [], performance: row }).stage).toBe('immediate');
      expect(computePerformanceLiftReward(row)).toBe(0);
    }
  });

  it('ignores legacy inferred removals until verified while retaining explicit owner deletions', () => {
    const episode = (inferred: boolean, verifiedRemoval?: boolean) => buildOutcomeEpisode({ agentId: 'agent-1', tweet: tweet(),
      signals: [signal({ signalType: 'deleted_from_x', inferred, metadata: { verifiedRemoval: verifiedRemoval ?? null } })] });
    expect(episode(true).reward.deletionPenalty).toBe(0);
    expect(episode(true, true).reward.deletionPenalty).toBeLessThan(0);
    expect(episode(false).reward.deletionPenalty).toBeLessThan(0);
  });
  it('normalizes immediate and delayed rewards into one composite score', () => {
    const episode = buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet({ status: 'posted', xTweetId: 'x-1' }),
      signals: [
        signal({
          signalType: 'approved_without_edit',
          metadata: { timeToApprovalMins: 12 },
        }),
        signal({
          id: 'signal-2',
          signalType: 'x_post_succeeded',
          rewardDelta: 0.72,
          createdAt: '2026-04-01T00:10:00.000Z',
        }),
      ],
      performance: performance(),
      baseline: { avgLikes: 10, avgRetweets: 2 },
    });

    expect(episode.reward.immediateTotal).toBeGreaterThan(0.8);
    expect(episode.reward.delayedTotal).toBeGreaterThan(0);
    expect(episode.reward.total).toBeGreaterThan(0.9);
    expect(episode.stage).toBe('final');
  });

  it('no longer punishes slow approvals in the latency reward', () => {
    const episode = (mins: number) => buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [signal({
        signalType: 'approved_without_edit',
        metadata: { timeToApprovalMins: mins },
      })],
      performance: undefined,
      baseline: null,
    });

    const fast = episode(10).reward.immediateTotal;
    const slow = episode(1440).reward.immediateTotal;
    const medium = episode(300).reward.immediateTotal;

    expect(fast).toBeGreaterThan(slow);
    // A day-later approval scores the same as a 5-hour one: no deliberation penalty.
    expect(slow).toBe(medium);
  });

  it('shields exploration holdouts from negative lift without hiding disasters', () => {
    const rows = Array.from({ length: 8 }, (_, index) => performance({
      tweetId: `hold-base-${index}`,
      xTweetId: `x-hold-base-${index}`,
      likes: 30,
      retweets: 5,
      replies: 4,
      quotes: 3,
      bookmarks: 5,
      wasViral: false,
    }));
    const flop = (experimentHoldout: boolean) => computePerformanceLiftReward(
      performance({
        tweetId: 'hold-x',
        xTweetId: 'x-hold-x',
        likes: 6,
        retweets: 1,
        replies: 1,
        quotes: 0,
        bookmarks: 0,
        experimentHoldout,
        // Within the 30-day experiment window; the shield expires after it.
        postedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        checkedAt: new Date().toISOString(),
      }),
      { avgLikes: 30, avgRetweets: 5 },
      rows,
    );

    const shielded = flop(true);
    const unshielded = flop(false);
    expect(shielded).toBeGreaterThan(unshielded);
    // The shield softens, it does not erase: a real flop still reads negative.
    expect(shielded).toBeLessThan(0);
    // Outside the 30-day window the same row reads unshielded.
    const expired = computePerformanceLiftReward(
      performance({
        tweetId: 'hold-old',
        xTweetId: 'x-hold-old',
        likes: 6,
        retweets: 1,
        replies: 1,
        quotes: 0,
        bookmarks: 0,
        experimentHoldout: true,
        postedAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(),
        checkedAt: new Date().toISOString(),
      }),
      { avgLikes: 30, avgRetweets: 5 },
      rows,
    );
    expect(expired).toBe(unshielded);
  });

  it('keeps a low-reach shielded flop negative instead of flipping it positive', () => {
    const rows = Array.from({ length: 8 }, (_, index) => performance({
      tweetId: `hold-thin-base-${index}`,
      xTweetId: `x-hold-thin-base-${index}`,
      likes: 40,
      retweets: 6,
      replies: 5,
      wasViral: false,
    }));
    const flop = (impressions: number, experimentHoldout: boolean) => computePerformanceLiftReward(
      performance({
        tweetId: 'hold-thin',
        xTweetId: 'x-hold-thin',
        likes: 0,
        retweets: 0,
        replies: 0,
        quotes: 0,
        bookmarks: 0,
        impressions,
        engagementRate: 0,
        wasViral: false,
        experimentHoldout,
        postedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
        checkedAt: new Date().toISOString(),
      }),
      { avgLikes: 40, avgRetweets: 6 },
      rows,
    );

    for (const impressions of [40, 100, 300]) {
      const shielded = flop(impressions, true);
      const unshielded = flop(impressions, false);
      // The shield softens the damped penalty; it never flips a flop positive.
      expect(shielded).toBeLessThan(0);
      expect(shielded).toBeGreaterThan(unshielded);
    }
  });

  it('scores a median post as near-neutral lift on the spread-weighted scale', () => {
    // 8 typical rows; the post under test matches them exactly. With the
    // baseline derived from history on the same spread scale, lift must be
    // near zero - the old like/RT-only baseline read this as a big win.
    const rows = Array.from({ length: 8 }, (_, index) => performance({
      source: 'manual', authorshipProvenance: 'operator_composed', tweetId: `median-${index}`,
      xTweetId: `x-median-${index}`,
      likes: 12,
      retweets: 2,
      replies: 3,
      quotes: 2,
      bookmarks: 4,
      wasViral: false,
    }));
    const lift = computePerformanceLiftReward(
      performance({ tweetId: 'median-x', xTweetId: 'x-median-x', likes: 12, retweets: 2, replies: 3, quotes: 2, bookmarks: 4 }),
      { avgLikes: 12, avgRetweets: 2 },
      rows,
    );
    expect(Math.abs(lift)).toBeLessThan(0.15);
  });

  it('keeps an operational archive neutral and still penalizes a targeted deletion', () => {
    const episode = (metadata?: Record<string, boolean>) => buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [signal({
        signalType: 'deleted_from_queue',
        rewardDelta: -0.2,
        metadata,
      })],
      performance: undefined,
      baseline: null,
    });

    const soft = episode({ softArchive: true }).reward.immediateTotal;
    const hard = episode().reward.immediateTotal;
    expect(soft).toBeGreaterThan(hard);
    expect(soft).toBe(0);
    expect(hard).toBe(-0.78);
  });

  it('drops housekeeping before deduplication and never trains a neutral episode for a refresh', () => {
    const draft = tweet();
    const operational = [
      signal({ signalType: 'deleted_from_queue', metadata: { softArchive: true }, reason: 'Refresh' }),
      signal({ signalType: 'x_post_rejected', reason: 'Provider unavailable' }),
    ];
    expect(buildOutcomeEpisodes({ agentId: 'agent-1', tweets: [draft], signals: operational, performanceHistory: [] })).toEqual([]);
    const actual = buildOutcomeEpisode({ agentId: 'agent-1', tweet: draft, signals: [...operational, signal()] });
    expect(actual.signals).toEqual(['approved_without_edit']);
    expect(actual.reward).toMatchObject({ immediateTotal: .85, notes: [] });
  });

  it('credits quotes and bookmarks as spread signals in the lift reward', () => {
    const history = Array.from({ length: 6 }, (_, index) => performance({
      tweetId: `hist-${index}`,
      xTweetId: `x-hist-${index}`,
      likes: 12,
      retweets: 2,
      replies: 2,
      quotes: 0,
      bookmarks: 0,
      wasViral: false,
    }));
    const base = { avgLikes: 12, avgRetweets: 2 };
    const quietSpread = computePerformanceLiftReward(
      performance({ likes: 14, retweets: 2, replies: 2, quotes: 0, bookmarks: 0 }),
      base,
      history,
    );
    const heavySpread = computePerformanceLiftReward(
      performance({ likes: 14, retweets: 2, replies: 2, quotes: 6, bookmarks: 10 }),
      base,
      history,
    );

    // Same likes; quote/bookmark spread must now raise the reward.
    expect(heavySpread).toBeGreaterThan(quietSpread);
  });

  it('counts a duplicated signal record only once in the reward', () => {
    const single = buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [signal({ signalType: 'approved_without_edit' })],
      performance: undefined,
      baseline: null,
    });
    const duplicated = buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [
        signal({ signalType: 'approved_without_edit' }),
        signal({ signalType: 'approved_without_edit' }),
        signal({ signalType: 'approved_without_edit' }),
      ],
      performance: undefined,
      baseline: null,
    });

    expect(duplicated.reward.approval).toBe(single.reward.approval);
    expect(duplicated.reward.immediateTotal).toBe(single.reward.immediateTotal);
  });

  it('still counts distinct signal records of the same type separately', () => {
    const twoEdits = buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [
        signal({ id: 'edit-1', signalType: 'edited_before_queue', metadata: { changedFeatureCount: 1 } }),
        signal({ id: 'edit-2', signalType: 'edited_before_queue', metadata: { changedFeatureCount: 1 } }),
      ],
      performance: undefined,
      baseline: null,
    });
    const oneEdit = buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [signal({ id: 'edit-1', signalType: 'edited_before_queue', metadata: { changedFeatureCount: 1 } })],
      performance: undefined,
      baseline: null,
    });

    expect(twoEdits.reward.editBurden).toBeLessThan(oneEdit.reward.editBurden);
  });

  it('ignores malformed negative approval latency instead of treating it as instant', () => {
    const episode = (mins: number) => buildOutcomeEpisode({
      agentId: 'agent-1',
      tweet: tweet(),
      signals: [signal({
        signalType: 'approved_without_edit',
        metadata: { timeToApprovalMins: mins },
      })],
      performance: undefined,
      baseline: null,
    });

    expect(episode(-30).reward.timeToApproval).toBe(0);
    expect(episode(10).reward.timeToApproval).toBeGreaterThan(0);
  });

  it('dampens the lift reward for low-reach posts with noisy counts', () => {
    const history = Array.from({ length: 8 }, (_, index) => performance({
      tweetId: `hist-${index}`,
      xTweetId: `x-hist-${index}`,
      likes: 12,
      retweets: 2,
      replies: 2,
      impressions: 1000,
      engagementRate: 1.6,
      wasViral: false,
    }));
    const base = { avgLikes: 12, avgRetweets: 2 };
    const highReach = computePerformanceLiftReward(
      performance({ likes: 40, retweets: 8, replies: 6, impressions: 5000 }),
      base,
      history,
    );
    const thinReach = computePerformanceLiftReward(
      performance({ likes: 40, retweets: 8, replies: 6, impressions: 40, engagementRate: 5.4 }),
      base,
      history,
    );

    expect(highReach).toBeGreaterThan(thinReach);
  });

  it('uses the newest performance checkpoint per tweet in batch episodes', () => {
    const stale = performance({ checkedAt: '2026-04-02T00:00:00.000Z', likes: 5, retweets: 1, replies: 0, wasViral: false });
    const fresh = performance({ checkedAt: '2026-04-05T00:00:00.000Z', likes: 60, retweets: 12, replies: 8 });
    const episodes = buildOutcomeEpisodes({
      agentId: 'agent-1',
      tweets: [tweet({ status: 'posted', xTweetId: 'x-1' })],
      signals: [signal({ signalType: 'x_post_succeeded' })],
      performanceHistory: [fresh, stale],
      baseline: { avgLikes: 10, avgRetweets: 2 },
    });
    const reversed = buildOutcomeEpisodes({
      agentId: 'agent-1',
      tweets: [tweet({ status: 'posted', xTweetId: 'x-1' })],
      signals: [signal({ signalType: 'x_post_succeeded' })],
      performanceHistory: [stale, fresh],
      baseline: { avgLikes: 10, avgRetweets: 2 },
    });

    // Insertion order must not decide which checkpoint is learned from.
    expect(episodes[0].observedAt).toBe('2026-04-05T00:00:00.000Z');
    expect(reversed[0].observedAt).toBe('2026-04-05T00:00:00.000Z');
    expect(episodes[0].reward.total).toBe(reversed[0].reward.total);
  });

  it('keeps performance-only episodes so action rewards are not dropped', () => {
    const episodes = buildOutcomeEpisodes({
      agentId: 'agent-1',
      tweets: [tweet({ status: 'posted', xTweetId: 'x-1' })],
      signals: [],
      performanceHistory: [performance()],
      baseline: { avgLikes: 40, avgRetweets: 8 },
    });

    expect(episodes).toHaveLength(1);
    expect(episodes[0].stage).toBe('final');
  });
});

describe('buildOutcomeEpisodes checkpoint selection', () => {
  it('uses the latest checkpoint row for a tweet, not the oldest row in a newest-first list', () => {
    const history: TweetPerformance[] = [
      performance({ checkedAt: '2026-04-02T00:00:00.000Z', likes: 120, retweets: 20, replies: 10, performanceCheckpoint: 'full_24h' }),
      performance({ checkedAt: '2026-04-01T00:15:00.000Z', likes: 2, retweets: 0, replies: 0, performanceCheckpoint: 'initial_15m' }),
      ...Array.from({ length: 6 }, (_, index) => performance({
        tweetId: `baseline-${index}`,
        xTweetId: `x-baseline-${index}`,
        likes: 40,
        retweets: 8,
        replies: 6,
        performanceCheckpoint: 'full_24h',
      })),
    ];
    const [episode] = buildOutcomeEpisodes({
      agentId: 'agent-1',
      tweets: [tweet()],
      signals: [signal()],
      performanceHistory: history,
      baseline: { avgLikes: 40, avgRetweets: 8 },
    });

    expect(episode.stage).toBe('final');
    expect(episode.observedAt).toBe('2026-04-02T00:00:00.000Z');
    expect(episode.reward.engagementLift).toBeGreaterThan(0);
  });
});
