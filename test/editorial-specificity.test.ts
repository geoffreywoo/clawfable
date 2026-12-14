import { describe, expect, it } from 'vitest';
import { hasConcreteConsequence, hasEmptyAnalogy, hasUnbackedPremise } from '@/lib/editorial-specificity';
import { continuousSelectionScore } from '@/lib/generation-v2';
import { assessFormulaicCadence } from '@/lib/virality-signals';
import { matchedEditorialOutcomes } from '@/lib/editorial-outcomes';
import type { Tweet, TweetPerformance } from '@/lib/types';

describe('specificity is an independent preference, never a length target', () => {
  const rank = (text: string, editorial: number, prior: number, diagnostics: string[] = []) =>
    continuousSelectionScore(editorial, prior, text, diagnostics, false).selectionScore;

  it('prefers an ownership tradeoff to a price headline in a close contest', () => {
    const allocation = 'A bus company can run twice as many routes while its software supplier captures the upside.';
    expect(rank(allocation, .84, .76)).toBeGreaterThan(rank('A $90M seed round in transit. Wild.', .85, .77));
    expect(rank(allocation, .76, .65)).toBeLessThan(rank('The first bus has no driver but three chaperones.', .87, .78));
  });

  it('lets an incisive short line beat a near tie and keeps outcome evidence meaningful', () => {
    expect(rank('You replaced the interns. Who hires the directors?', .87, .77))
      .toBeGreaterThan(rank('There is a direct relationship between marketing and brand awareness.', .85, .772));
    expect(rank('My office is my kitchen.', .81, .9)).toBeGreaterThan(rank('My office is the park.', .84, .78));
    expect(rank('cheap software, expensive meetings.', .81, .76, ['generated_writing_pattern', 'final_cringe_risk']))
      .toBeLessThan(rank('cheap software, expensive meetings.', .81, .76));
    expect(rank('a short joke.', .81, .76, ['final_cringe_risk'])).toBe(rank('a short joke.', .81, .76));
    expect(rank('you failed the test.', .86, .75, ['generated_writing_pattern', 'final_cringe_risk']))
      .toBeLessThan(rank('How long did it take to rebuild the original test?', .82, .72));
    expect(continuousSelectionScore(.82, .77, 'plain advice', [], true).editorialWeight)
      .toBeLessThan(continuousSelectionScore(.82, .77, 'plain advice', [], false).editorialWeight);
  });

  it('distinguishes vague metaphors and time labels from a change of behavior', () => {
    const empty = 'Compute is the new oil. The winners will be whoever owns the future.';
    expect(hasConcreteConsequence('power is the big story this year')).toBe(false);
    expect(hasEmptyAnalogy(empty)).toBe(true);
    expect(assessFormulaicCadence(empty).hits).toContain('analogy-without-consequence');
    expect(hasEmptyAnalogy('If compute is as cheap as water, whoever pays the power bill keeps the margin.')).toBe(false);
    expect(hasConcreteConsequence('we stopped hiring drivers')).toBe(true);
  });
});

describe('factual premises', () => {
  it('requires the complete assertion, including the actor and polarity', () => {
    const text = 'North Co ignores every cost.';
    for (const facts of [null, ['West Co ignores every cost.'], ['It is false that North Co ignores every cost.']]) {
      expect(hasUnbackedPremise(text, facts)).toBe(true);
    }
    expect(hasUnbackedPremise(text, ['North Co ignores every cost'])).toBe(false);
    expect(hasUnbackedPremise('Can we trust North Co when it ignores every cost?')).toBe(true);
  });
  it.each([
    'Why trust a study when it ignores every cost of waiting?',
    'How is a policy fair when it values the extra delay at zero?',
    'Pricing time off at zero invalidates your entire estimate.',
    'This is the highest-return investment in retail.',
  ])('holds an unsupported assertion even inside a question in %s', text => {
    expect(hasUnbackedPremise(text)).toBe(true);
    expect(hasUnbackedPremise(text, ['the commission studied the effect of waiting'])).toBe(true);
    expect(hasUnbackedPremise(text, [text])).toBe(text.endsWith('?'));
  });
  it.each([
    'What would it cost to wait another year?',
    'If the city prices congestion at zero, the road will fill up.',
    'Does the city price congestion at zero?',
    'What if we treated waiting as free?',
    'I think it could be the highest-return investment in retail.',
    'Our tiny cafe has the best coffee in town.',
  ])('does not suppress genuine questions, conditional judgments or opinions in %s', text => {
    expect(hasUnbackedPremise(text)).toBe(false);
  });
});

it('uses one observation per original within the same age window and metric-specific denominators', () => {
  const start = Date.UTC(2026, 9, 1);
  const at = (hours: number) => new Date(start + hours * 3600000).toISOString();
  const tweet = (id: string, h: number) => ({ id, agentId: '13', xTweetId: id, postedAt: at(h), status: 'posted',
    type: 'original', contentProvenance: 'generated_v2' }) as Tweet;
  const sample = (id: string, h: number, likes: number, profileClicks?: number) => ({
    xTweetId: id, checkedAt: at(h), likes, impressions: 1000, profileClicks, retweets: 0,
  }) as TweetPerformance;
  const tweets = [tweet('a', 0), tweet('a', 0), tweet('b', 1), tweet('c', 2), { ...tweet('d', 2), type: 'reply' as const }];
  const result = matchedEditorialOutcomes(tweets, [
    sample('a', 17, 100), sample('a', 19, 90), sample('a', 18, 4, 2), sample('b', 19, 6),
    { ...sample('c', 20, 99), agentId: '99' }, sample('c', 22, 200), sample('d', 20, 999),
  ], start + 24 * 3600000);
  expect(result.latest).toMatchObject({ posts: 3, observed: 2, missing: 1,
    likes: { perThousand: 5 }, reposts: { perThousand: 0 }, profileClicks: { posts: 1, perThousand: 2 },
    bookmarks: { posts: 0, perThousand: null } });
  expect(result.previous.posts).toBe(0);
});
