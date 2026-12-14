import { expect, it } from 'vitest';
import {
  assessRollingShapeDiversity,
  classifyDraftShapeSignature,
  getSaturatedShapes,
  isPrescriptiveDraft,
  recentOriginalShapeContents,
} from '@/lib/shape-signature';
import type { Tweet } from '@/lib/types';

it.each([
  ["i'd pay for an inference desk", 'first_person_wishlist'],
  ["i'd happily pay $200 a month for an agent", 'first_person_wishlist'],
  ['someone needs to build a better phone', 'first_person_wishlist'],
  ["inference product i'd like: physical receipts", 'first_person_wishlist'],
  ['i want a quieter board.', 'first_person_preference'],
  ['put a circuit breaker on every agent wallet.', 'imperative_prescription'],
  ['i bet silicon valley gets there first.', 'first_person_bet'],
  ['the defense budget makes more sense if you price compute in years instead of dollars.', 'declarative_thesis'],
  ['either they ship or the budget vanishes.', 'conditional_either'],
  ['who pays to keep the clocks in sync?', 'question'],
  ['per @lab, the doors are open.', 'attributed_news'],
  ['two costs: heat and rent.', 'colon_list'],
  ['cheap tokens tax attention.', 'short_punch'],
])('classifies the opening of %s', (content, expected) => {
  expect(classifyDraftShapeSignature(content).openingClass).toBe(expected);
});

it('recognizes saturation in five originals and tests each boilerplate flag independently', () => {
  const codes = (candidate: string, history: string[]) => assessRollingShapeDiversity(candidate, history).diagnosticCodes;
  const punch = 'cheap tokens tax attention.';
  expect(codes(punch, [])).toEqual([]);
  expect(codes(punch, ['pay the landlord.'])).toEqual([]);
  expect(codes(punch, ['pay the landlord.', 'buy the lot.'])).toEqual([]);
  expect(codes(punch, ['pay the landlord.', ...Array(4).fill('who owns it?'), 'buy the lot.'])).toEqual([]);
  expect(codes('bet on rent, not the rack.', ['who needs a key, not a password?'])).toEqual(['shape_repeat_not_x_pivot']);
  expect(codes('@lab says the desk is open.', ['my inbox says otherwise.'])).toEqual([]);
  expect(codes('@lab says the desk is open.', ['the filing states the books closed.'])).toEqual(['shape_repeat_attributed_says']);
  expect(codes('from @lab, the desk is open.', ['my inbox says otherwise.'])).toEqual([]);
});

it.each([
  ["i'd pay for a quieter pager.", 2], ['i bet the doors stay open.', 2],
  ['the paper reports a difference.', 2], ['power: pipes and pumps.', 2],
  ['unless the buyer walks away.', 2], ['who pays the rent?', 2],
])('applies the opening limit to %s', (draft, limit) => {
  // Attribution also has its independent one-repeat limit. Use another news opener in history.
  const previous = draft === 'the paper reports a difference.' ? 'per @lab, the doors are open.' : String(draft);
  const history = Array(Number(limit)).fill(previous);
  expect(assessRollingShapeDiversity(String(draft), history.slice(1)).diagnosticCodes).toEqual([]);
  expect(assessRollingShapeDiversity(String(draft), history).diagnosticCodes).toEqual(['shape_repeat']);
});

it.each([
  ['cheap tokens tax attention.', 'short_punch'],
  ['the transformer costs more to move across the street than it does to run.', 'declarative_thesis'],
])('softly diversifies broad openings after three of five for %s', (text, opening) => {
  expect(assessRollingShapeDiversity(text, Array(2).fill(text)).diagnosticCodes).toEqual([]);
  for (const count of [3, 4, 5]) {
    const history = Array(count).fill(text);
    expect(assessRollingShapeDiversity(text, history).diagnosticCodes).toEqual(['shape_repeat']);
    expect(getSaturatedShapes(history)).toEqual([opening]);
  }
});

it.each([
  "i'd give a team taking that long a failing grade.",
  "i don't want fund ii to be bigger than fund i.",
  'i want the factories here.',
  'i wish i had bought it sooner.',
  'i want to see the real invoice.',
  'stop paying per seat. hire the engineer.',
])('preserves a personal choice or judgment in %s', text => {
  expect(isPrescriptiveDraft(text)).toBe(false);
});

it.each(['the united states has tariffs.', 'insurance claims take time.', 'earnings reports are due.',
  'everyone says the same thing.'])('recognizes ordinary language in %s', text => {
  expect(classifyDraftShapeSignature(text).hasAttributedSaysBoilerplate).toBe(false);
  expect(classifyDraftShapeSignature(text).openingClass).not.toBe('attributed_news');
});

it.each(['@lab says so.', 'The company claims a record.', 'OpenAI reports demand.', 'The paper states its assumptions.'])(
  'recognizes a named attribution in %s', text => {
    expect(classifyDraftShapeSignature(text)).toMatchObject({ hasAttributedSaysBoilerplate: true, openingClass: 'attributed_news' });
  });

it.each(["it's distribution, not intelligence.", 'rent, not just power.', 'land, not an option.',
  "it isn't a shortage. it's a queue.", 'it isn’t a shortage! It’s a queue.', 'not the lab, but the landlord.'])(
  'counts the contrast in %s across opening classes', text => {
    expect(classifyDraftShapeSignature(text).hasNotXPivot).toBe(true);
    expect(assessRollingShapeDiversity(text, ['power, not heat.']).diagnosticCodes).toEqual(['shape_repeat_not_x_pivot']);
  });

it('identifies prescriptive drafts, line shapes, two-beat saturation, and saturated shapes', () => {
  expect(isPrescriptiveDraft('i want an ai pager.\nmostly so meetings end on time.')).toBe(true);
  expect(isPrescriptiveDraft('put the meter on the desk.\nevery bill shrinks after that.')).toBe(true);
  expect(isPrescriptiveDraft('labs hate the benchmark. i want to see the real invoice.')).toBe(false);
  expect(isPrescriptiveDraft('ai founders: build for someone doing the job for the first time.')).toBe(false);
  expect(isPrescriptiveDraft('mineral startups: show me the customer.')).toBe(false);
  expect(isPrescriptiveDraft('cheaper homework help is too small a goal.\n\nbuild a whole curriculum.')).toBe(false);
  expect(isPrescriptiveDraft('labs hate the benchmark, i want to see the invoice.')).toBe(false);
  expect(isPrescriptiveDraft("don't bet against the power grid.")).toBe(false);
  expect(isPrescriptiveDraft('ship the robot, then raise.')).toBe(false);
  expect(isPrescriptiveDraft("i'd rather pay for power capacity now.")).toBe(false);
  expect(isPrescriptiveDraft('cheap tokens tax attention.')).toBe(false);
  expect(classifyDraftShapeSignature('cheap tokens tax attention.').lineShape).toBe('one_liner');
  expect(classifyDraftShapeSignature('line one.\nline two.').lineShape).toBe('two_beat');
  const twoBeatHistory = ['first claim.\nfirst reason.', 'second claim.\nsecond reason.', 'third claim.\nthird reason.'];
  expect(assessRollingShapeDiversity('fresh premise.\nstill two beats.', twoBeatHistory).diagnosticCodes).toContain('shape_repeat');
  expect(assessRollingShapeDiversity('claim line.\nsecond line.\nthird micro beat.', twoBeatHistory).diagnosticCodes).toContain('shape_repeat');
  const longEssay = 'why does this matter? ' + 'a'.repeat(100) + '\n' + 'b'.repeat(100) + '\n' + 'c'.repeat(100);
  expect(assessRollingShapeDiversity(longEssay, twoBeatHistory).diagnosticCodes).not.toContain('shape_repeat');
  expect(assessRollingShapeDiversity('who pays the rent?', Array(4).fill('who sets the price?')).diagnosticCodes).toEqual(['shape_repeat_formulaic_streak']);
  expect(getSaturatedShapes([...twoBeatHistory, "i'd pay for a better agent", 'bet on rent, not the rack.']))
    .toEqual(expect.arrayContaining(['first_person_wishlist', 'two_beat', 'not_x_pivot']));
});

it('avoids false positives on non-pivot phrases and non-wishlist i-would-include sentences', () => {
  expect(classifyDraftShapeSignature("it's cheap, not yet priced.").hasNotXPivot).toBe(false);
  expect(classifyDraftShapeSignature("you're late, not sure why anyone assumed otherwise.").hasNotXPivot).toBe(false);
  expect(classifyDraftShapeSignature('no, not really.').hasNotXPivot).toBe(false);
  expect(classifyDraftShapeSignature("i'd include china in that list.").openingClass).toBe('short_punch');
  expect(classifyDraftShapeSignature('i am short consumer wearables at 10x revenue.').openingClass).toBe('first_person_bet');
});

it('selects posted and queued originals by recency and excludes replies, followups and quarantines', () => {
  const tweet = (id: number, fields: Partial<Tweet> = {}) => ({ id: String(id), content: 'post ' + id,
    type: 'original', status: 'posted', createdAt: new Date(id * 1000).toISOString(), ...fields }) as Tweet;
  expect(recentOriginalShapeContents([tweet(1), tweet(2), tweet(3), tweet(4), tweet(5),
    tweet(6, { status: 'queued' }), tweet(7, { type: 'reply' }), tweet(8, { followupForTweetId: '1' }),
    tweet(9, { quarantinedAt: new Date().toISOString() }), tweet(10, { status: 'draft' })])).toEqual(
      ['post 6', 'post 5', 'post 4', 'post 3', 'post 2']);
});
