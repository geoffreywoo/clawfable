import { getAuthorityProofIssue } from '@/lib/virality-signals';
import { assessClaimEvidence } from '@/lib/claim-evidence';
import { describe, expect, it, vi } from 'vitest';
import { hasUnsupportedOperatorEvidenceV2, isGenericOperatorProductWishlistV2 } from '@/lib/generation-v2';

describe('owned questions and hypothetical contract conditions', () => {
  it('does not classify a financing question as a generic product request', () => {
    expect(isGenericOperatorProductWishlistV2('I want to know whether an AI company could skip growth rounds and scale on a compute credit line. If inference does the paid work, I’d rather borrow for tokens than give VCs the upside.')).toBe(false);
    expect(isGenericOperatorProductWishlistV2('I want to understand whether an AI company needs a board before its first customer.')).toBe(false);
  });
  it.each([
    'I want an AI company that does everything.',
    'I want to build an AI company with fewer meetings.',
    'I want to see an AI startup that runs itself.',
    'I want to know whether someone should build an AI company.',
    'I want to know who is building an AI app.',
  ])('keeps the generic product-request gate: %s', (text) => {
    expect(isGenericOperatorProductWishlistV2(text)).toBe(true);
  });
  it('permits the recorded conditional without treating signed as an asserted event', () => {
    expect(hasUnsupportedOperatorEvidenceV2('I’m betting inference credit lines let breakout AI companies skip growth rounds within a year. If signed customer work can cover the compute bill, I don’t see why a growth fund deserves permanent ownership just for fronting the cash.')).toBe(false);
    expect(hasUnsupportedOperatorEvidenceV2('Assuming signed contracts could cover the payments, I would consider debt.')).toBe(false);
  });
  it.each([
    'I think OpenAI signed customer contracts today.',
    'OpenAI’s board asked if signed contracts could cover the compute bill.',
    'OpenAI is deciding if signed contracts can cover the compute bill.',
    'Cognition is assuming signed customer work can cover the compute bill.',
    'If the signed OpenAI contract can cover the compute bill, I would lend.',
    'If signed contracts with OpenAI could cover the payments, I would lend.',
    'I signed contracts and would borrow against them.',
    'If signed customer work can cover the compute bill, OpenAI acquired a lender.',
    'If signed customer work can cover the compute bill, I would finance 20 factories.',
    'If signed customer work can cover the compute bill, I met the founder yesterday.',
  ])('still requires evidence for assertions outside the generic condition: %s', (text) => {
    expect(hasUnsupportedOperatorEvidenceV2(text)).toBe(true);
  });
});

describe('source-free conviction and factual assertions', () => {
  it.each([
    ['saas multiples are dead. a seat is a strange thing to sell to a machine.',
      'saas multiples are dead. the median fell 41% last quarter.'],
    ['asi makes the defense budget look like a rounding error.',
      'asi makes the defense budget look like a rounding error. i met the procurement chief.'],
    ['either the sf asi pilled people are right or they are retarded. we will know in 2027',
      'either way we will know in 2027. the lab served 80 million users in 2024.'],
    ['we will know in 2027. a seat is a strange unit to sell.',
      'we will know in 2027. customers pay $45 per seat.'],
    ['the business could be worth $45 billion in 2027.',
      'the business was worth $45 billion last winter and we will know more in 2027.'],
    ['everyone now realizes the easiest saas seat to cut is your own.',
      'the ceo said "our easiest seat to cut is yours."'],
  ])('lets the conviction stand and requires evidence for the added fact: %s', (conviction, assertion) => {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-12-08T12:00:00Z');
    try {
      expect(hasUnsupportedOperatorEvidenceV2(conviction)).toBe(false);
      expect(hasUnsupportedOperatorEvidenceV2(assertion)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each(['i saw the die photos.', 'i used the new compiler.', 'i built the first prototype.',
    'i heard the founder describe the meeting.', 'the teams held a meeting in 2025.'])('preserves the experience boundary: %s', text => {
    expect(hasUnsupportedOperatorEvidenceV2(text)).toBe(true);
  });
  it.each(['aws product idea: metered inference by latency',
    "inference product i'd like: a budget for each call", "i'd pay for a separate inference queue",
    "i'd include a manual override", 'someone should build a pager for this'])('recognizes unrequested product wishlists: %s', text => {
    expect(isGenericOperatorProductWishlistV2(text)).toBe(true);
  });
  it('keeps independent certainty claims visible after a rhetorical opening', () => {
    expect(getAuthorityProofIssue('everyone now realizes saas multiples are dead.')).toBeTruthy();
    expect(getAuthorityProofIssue('everybody now understands what comes next.')).toBeTruthy();
    expect(getAuthorityProofIssue('everyone now realizes this return is guaranteed.')).toBeTruthy();
  });
});

describe('source-free factual boundaries', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  it.each([
    ['in 2026 openai passed google in consumer usage', true],
    ['in 2026 openai beat google and might win again', true],
    ['agi will hit in 2026', false],
    ['in 2026 openai leads. we could find out why tomorrow.', true],
    ['we might know in 2026', false], ['we will know in 2027', false],
    ['we will know in 2025', true], ['we will know in 2027, after a 22% gain', true],
    ['people inside anthropic say revenue is ahead of plan', true],
    ['nvidia gross margins are the highest in semis', true],
    ['the fastest usage growth belongs to acme', true],
    ['saas multiples are dead because agents price outcomes', false],
    ['asi makes the defense budget obsolete', false],
  ] as const)('checks %s against the supplied reference date', (content, blocked) => {
    expect(hasUnsupportedOperatorEvidenceV2(content, true, now)).toBe(blocked);
  });
  it('interprets the same forecast using its evaluation clock', () => {
    expect(hasUnsupportedOperatorEvidenceV2('we will know in 2027', true, Date.UTC(2028, 0, 1))).toBe(true);
  });
  it.each(['founders keep telling me the rollout is over.', "i've talked to a dozen ceos.",
    'i have spoken with the buyers.', 'i recently met the buyers.', 'a friend at openai says demand is up.',
    'heard from the people handling the sale.', 'we passed on cursor at seed.', 'we passed on cursor at pre-seed.',
    'we passed on cursor at series b.'])('requires evidence of the personal experience in %s', content => {
    expect(assessClaimEvidence(content).personalExperienceSupported).toBe(false);
    expect(hasUnsupportedOperatorEvidenceV2(content)).toBe(true);
  });
  it('requires the actual attributed quote', () => {
    const quote = 'ship the whole thing';
    const content = `as one founder put it, “${quote}.”`;
    expect(assessClaimEvidence(content).unsupportedQuotes).toEqual([quote + '.']);
    expect(hasUnsupportedOperatorEvidenceV2(content)).toBe(true);
    expect(assessClaimEvidence(content, [content]).unsupportedQuotes).toEqual([]);
  });
  it.each(["i'd pay $200 a month for an agent", 'i would pay 10x for a pager', "i'd happily pay for a queue",
    'i would pay gladly for an alarm', 'i wish someone would build a better clipboard', 'someone needs to build a magnet',
    'my dream product: a phone that rings once', 'feature request for the desk: a doorbell'])('identifies %s as a wishlist', content => {
    expect(isGenericOperatorProductWishlistV2(content)).toBe(true);
  });
});
