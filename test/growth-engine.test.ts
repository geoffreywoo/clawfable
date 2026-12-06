import { describe, expect, it } from 'vitest';
import {
  buildViralityPostmortem,
  inferPortfolioRole,
  mineReplyInsights,
} from '@/lib/growth-engine';
import type { Mention, TweetPerformance } from '@/lib/types';

function perf(overrides: Partial<TweetPerformance> = {}): TweetPerformance {
  return {
    tweetId: 't1',
    xTweetId: 'x1',
    content: 'Most founders confuse attention with leverage.',
    format: 'hot_take',
    topic: 'startups',
    postedAt: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
    checkedAt: new Date().toISOString(),
    likes: 18,
    retweets: 2,
    replies: 3,
    impressions: 600,
    engagementRate: 3.83,
    wasViral: false,
    source: 'autopilot',
    performanceCheckpoint: 'early_30m',
    earlyVelocityScore: 0.7,
    ...overrides,
  };
}

describe('growth-engine', () => {
  it('infers portfolio role from draft shape', () => {
    expect(inferPortfolioRole({
      content: 'Most people are wrong about AI agents because they optimize demos, not reliability.',
      creativeLane: 'contrarian_angle',
      format: 'hot_take',
    })).toBe('contrarian');
  });

  it('mines reply questions', () => {
    const mentions: Mention[] = [{
      id: 'm1',
      agentId: 'agent-1',
      author: 'A Builder',
      authorHandle: 'builder',
      content: 'Can you give a concrete example of this?',
      tweetId: 'x3',
      conversationId: null,
      inReplyToTweetId: null,
      engagementLikes: 5,
      engagementRetweets: 1,
      createdAt: new Date().toISOString(),
    }];

    expect(mineReplyInsights(mentions)[0].theme).toBe('requested explanation');
  });

  it('does not turn voice complaints into reply-mined idea prompts', () => {
    const complaints: Mention[] = [{
      id: 'm-complaint',
      agentId: 'agent-1',
      author: 'Reader',
      authorHandle: 'reader',
      content: 'Can you stop with the AI slop? This does not sound like you.',
      tweetId: 'x-complaint',
      conversationId: 'x-parent',
      inReplyToTweetId: 'x-parent',
      engagementLikes: 12,
      engagementRetweets: 2,
      createdAt: new Date().toISOString(),
    }];

    expect(mineReplyInsights(complaints)).toEqual([]);
  });

  it('builds postmortems from velocity performance entries', () => {
    const entry = perf();

    const postmortem = buildViralityPostmortem('agent-1', entry);
    expect(postmortem.performanceSummary).toContain('18 likes');
    expect(postmortem.nextExperiments.length).toBeGreaterThan(0);
  });
});
