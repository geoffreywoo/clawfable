import { useCurrentPortfolioFixtureDate } from './fixtures/portfolio-registry-clock';
import { describe, expect, it } from 'vitest';
import {
  ANTIFUND_AUTONOMOUS_PROMOTION_COMPANIES,
  ANTIFUND_PORTFOLIO_COMPANIES,
  ANTIFUND_PORTFOLIO_SNAPSHOT_VERSION,
  ANTIFUND_AUTONOMOUS_PROMOTION_COMPANY_IDS,
  ANTIFUND_PROMOTION_EXCLUDED_COMPANY_IDS,
  ANTIFUND_PORTFOLIO_POLICY_VERSION,
  ANTIFUND_PORTFOLIO_CONVICTION_DETECTOR_VERSION,
  ANTIFUND_PORTFOLIO_PROMOTION_POLICY_VERSION,
  ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT,
  ANTIFUND_PROMOTION_COMPANIES,
  buildAntiFundPortfolioContext,
  findAntiFundPortfolioCompanies,
  findSingleAntiFundPortfolioCompany,
  findOfficialAntiFundPortfolioPublisher,
  getAntiFundPortfolioContextIssues,
  getAntiFundAutonomousPromotionPolicyIssue,
  getAntiFundPortfolioPolicyIssues,
  isAntiFundAutonomousPromotionEligible,
  isAntiFundPortfolioBriefDue,
  isAntiFundPortfolioPromotionEligible,
  isAntiFundPortfolioSnapshotExpired,
  resolveAntiFundPortfolioContext,
  selectAntiFundPortfolioCompany,
} from '@/lib/antifund-portfolio';

describe('Anti Fund portfolio generation policy', () => {
  it('keeps the official portfolio broad and marks sports-adjacent companies for a narrower business rule', () => {
    expect(ANTIFUND_PORTFOLIO_COMPANIES).toHaveLength(57);
    expect(ANTIFUND_PROMOTION_COMPANIES).toHaveLength(17);
    expect(ANTIFUND_PROMOTION_COMPANIES.map((company) => company.name)).toEqual([
      'OpenAI',
      'Anduril',
      'Helion',
      'Saronic',
      'General Matter',
      'Cognition',
      'Etched',
      'Physical Intelligence',
      'Ramp',
      'ElevenLabs',
      'Polymarket',
      'Kings League',
      'Ketone-IQ',
      'Eight Sleep',
      'Betr',
      'Chronosphere',
      'SpaceX',
    ]);
    expect(ANTIFUND_PORTFOLIO_COMPANIES.filter((company) => company.sportsAdjacent).map((company) => company.name)).toEqual([
      'Kings League',
      'Betr',
    ]);
    expect(ANTIFUND_PROMOTION_COMPANIES.every((company) => company.officialXHandles.length > 0)).toBe(true);
    expect(ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'elevenlabs')?.officialXHandles).toEqual(['elevenlabs']);
    expect(ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'modal')?.officialXHandles).toEqual(['modal']);
    expect(findAntiFundPortfolioCompanies('i think Etched gets to the next rack faster than people expect').map((company) => company.name)).toContain('Etched');
    expect(findAntiFundPortfolioCompanies('Betr should own sports media').map((company) => company.name)).toContain('Betr');
  });

  it('hard-excludes Natural and keeps ordinary portfolio companies outside automatic promotion', () => {
    const natural = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'natural')!;
    const melius = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'melius')!;

    expect(natural.promotionTier).toBe('excluded');
    expect(melius.promotionTier).toBe('standard');
    expect(isAntiFundPortfolioPromotionEligible(natural)).toBe(false);
    expect(isAntiFundPortfolioPromotionEligible(melius)).toBe(false);
    expect(getAntiFundPortfolioContextIssues(
      buildAntiFundPortfolioContext(natural, 'constructive_conviction'),
      new Date('2026-08-22T00:00:00.000Z'),
    )).toEqual(expect.arrayContaining([
      'portfolio_company_promotion_excluded',
      'portfolio_company_not_flagship',
    ]));
    expect(getAntiFundPortfolioPolicyIssues(
      'Natural can own payments infrastructure for AI agents.',
    )).toEqual(expect.arrayContaining([
      'portfolio_company_promotion_excluded',
      'portfolio_company_not_flagship',
    ]));
    expect(getAntiFundPortfolioPolicyIssues('Natural will win.')).toContain(
      'portfolio_company_promotion_excluded',
    );
    expect(getAntiFundPortfolioPolicyIssues('Natural language models keep improving.')).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues(
      'Melius can build the creative workspace for AI agents.',
      buildAntiFundPortfolioContext(melius, 'constructive_conviction'),
    )).toContain('portfolio_company_not_flagship');
    expect(getAntiFundPortfolioPolicyIssues(
      'Melius released a new creative workspace for AI agents.',
    )).toEqual([]);
  });

  it('retains the broad flagship set but rotates autonomous promotion only across OpenAI and Cognition', () => {
    const selected = new Set(Array.from({ length: 250 }, (_, index) => (
      selectAntiFundPortfolioCompany([], `rotation-${index}`)?.id
    )).filter(Boolean));

    expect(ANTIFUND_AUTONOMOUS_PROMOTION_COMPANIES.map((company) => company.name)).toEqual([
      'OpenAI',
      'Cognition',
    ]);
    expect(selected).toEqual(new Set(['openai', 'cognition']));
    expect(ANTIFUND_PORTFOLIO_PROMOTION_POLICY_VERSION).toBe('antifund-priority-promotion-2');
  });

  it('limits standing conviction promotion without blocking a qualified live development', () => {
    const openai = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'openai')!;
    const cognition = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'cognition')!;
    const elevenLabs = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'elevenlabs')!;

    expect(isAntiFundAutonomousPromotionEligible(openai)).toBe(true);
    expect(isAntiFundAutonomousPromotionEligible(cognition)).toBe(true);
    expect(isAntiFundAutonomousPromotionEligible(elevenLabs)).toBe(false);
    expect(getAntiFundAutonomousPromotionPolicyIssue(
      buildAntiFundPortfolioContext(elevenLabs, 'constructive_conviction'),
    )).toContain('prioritize OpenAI and Cognition');
    expect(getAntiFundAutonomousPromotionPolicyIssue(
      buildAntiFundPortfolioContext(elevenLabs, 'live_development'),
    )).toBeNull();
  });

  it('recognizes exact official company accounts as first-party portfolio sources', () => {
    expect(findOfficialAntiFundPortfolioPublisher('@Etched')).toMatchObject({
      id: 'etched',
      name: 'Etched',
    });
    expect(findOfficialAntiFundPortfolioPublisher('@random_commentator')).toBeNull();
  });

  it('does not infer generic portfolio names from unrelated prose or ambiguous stories', () => {
    const unrelated = 'Natural language models improve after the Archive team decides to Merge workflows and Ramp adoption.';
    expect(findAntiFundPortfolioCompanies(unrelated)).toEqual([]);
    expect(findAntiFundPortfolioCompanies('Ramp launches a new finance product.', {
      exactEntities: ['Ramp'],
    }).map((company) => company.name)).toContain('Ramp');
    expect(findSingleAntiFundPortfolioCompany('OpenAI and Etched announce a shared benchmark.')).toBeNull();
  });

  it('allows constructive conviction but rejects criticism, fake access, ads, and dropped subjects', () => {
    useCurrentPortfolioFixtureDate();
    const etched = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'etched')!;
    const context = buildAntiFundPortfolioContext(etched, 'constructive_conviction');

    expect(context.policyVersion).toBe(ANTIFUND_PORTFOLIO_POLICY_VERSION);
    expect(context.snapshotExpiresAt).toBe(ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT);
    expect(getAntiFundPortfolioPolicyIssues(
      'i think Etched gets to the next rack faster than people expect.',
      context,
    )).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues(
      'Etched shipping its first rack to Jane Street is the endorsement I would put above the valuation.',
      context,
    )).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues(
      'Jane Street receiving the first Etched rack makes this round unusually concrete.',
      context,
    )).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues(
      'Etched has earned the right to make the valuation sound less hypothetical.',
      context,
    )).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues('Etched is overrated and cannot compete.', context)).toContain('portfolio_disparagement');
    expect(getAntiFundPortfolioPolicyIssues('we met the Etched team and they showed me the next chip.', context)).toContain('portfolio_invented_access');
    expect(getAntiFundPortfolioPolicyIssues('check Etched out and sign up now.', context)).toContain('portfolio_ad_copy');
    expect(getAntiFundPortfolioPolicyIssues('this company will be huge.', context)).toContain('portfolio_company_dropped');
    expect(getAntiFundPortfolioPolicyIssues('OpenAI should be stopped.', buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'openai')!,
      'constructive_conviction',
    ))).toContain('portfolio_disparagement');
    expect(getAntiFundPortfolioPolicyIssues('OpenAI can harm users.', buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'openai')!,
      'constructive_conviction',
    ))).toContain('portfolio_disparagement');
    expect(getAntiFundPortfolioPolicyIssues('OpenAI will collapse.', buildAntiFundPortfolioContext(
      ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'openai')!,
      'constructive_conviction',
    ))).toContain('portfolio_disparagement');
  });

  it('recognizes the saved positive Cognition ideas without approving the neutral milestone', () => {
    useCurrentPortfolioFixtureDate();
    const cognition = ANTIFUND_PORTFOLIO_COMPANIES.find(company => company.id === 'cognition')!;
    const positive = [
      'smart move by @cognition to make its milestone post a customer showcase. making your customer look like a genius is a better pitch than making your product look like one.',
      'i expect @cognition’s next big growth story to be customers giving devin more work, not just more customers signing up.',
    ];
    positive.push(
      'i expect @cognition to grow as customers assign it more work.',
      'i expect Cognition to expand into additional teams.',
      'i expect @cognition revenue to increase.',
      'i expect Cognition’s customers to give it more work.',
    );
    const neutral = 'the @cognition update is a business milestone, not a benchmark flex. the company says it’s crossed $1b in annualized revenue run rate.';
    for (const intent of ['live_development', 'constructive_conviction'] as const) {
      const context = buildAntiFundPortfolioContext(cognition, intent);
      for (const content of positive) expect(getAntiFundPortfolioPolicyIssues(content, context)).toEqual([]);
      expect(getAntiFundPortfolioPolicyIssues(neutral, context)).toContain('portfolio_constructive_conviction_missing');
      expect(context.policyVersion).toBe('antifund-portfolio-alignment-3');
    }
    expect(ANTIFUND_PORTFOLIO_CONVICTION_DETECTOR_VERSION).toBe('antifund-portfolio-conviction-detector-2');
  });

  it('does not turn negated praise, another company, or arbitrary expectations into constructive conviction', () => {
    useCurrentPortfolioFixtureDate();
    const context = buildAntiFundPortfolioContext(ANTIFUND_PORTFOLIO_COMPANIES.find(company => company.id === 'cognition')!, 'live_development');
    for (const content of [
      'not a smart move by @cognition to announce this.',
      'hardly a smart move by @cognition to announce this.',
      'smart move by @cognition? no.',
      'smart move by @cognition to stop listening. that was a mistake.',
      'smart move by @etched. @cognition also announced a milestone.',
      'i expect @cognition to collapse.',
      'i expect @cognition to announce something tomorrow.',
      'i expect @cognition growth to stall.',
      'i expect @cognition revenue to decrease.',
      'i expect @cognition to announce something tomorrow. demand will increase.',
      'i expect @cognition’s next big growth story to disappear.',
      'i expect @cognition’s next big growth story to be customers giving devin less work.',
      'i expect @cognition’s next big growth story not to be customers giving devin more work.',
      'i expect @cognition’s next big growth story to be customers giving devin more work. i was wrong.',
      'i expect @etched’s next big growth story to be customers giving its chip more work. @cognition is mentioned too.',
    ]) expect(getAntiFundPortfolioPolicyIssues(content, context), content).toContain('portfolio_constructive_conviction_missing');
  });

  it('retains company, disparagement, access and advertising guards when the new praise form matches', () => {
    useCurrentPortfolioFixtureDate();
    const context = buildAntiFundPortfolioContext(ANTIFUND_PORTFOLIO_COMPANIES.find(company => company.id === 'cognition')!, 'live_development');
    const praise = 'smart move by @cognition to put its customers first.';
    expect(getAntiFundPortfolioPolicyIssues(`${praise} @cognition is trash.`, context)).toContain('portfolio_disparagement');
    expect(getAntiFundPortfolioPolicyIssues(`${praise} we met the team yesterday.`, context)).toContain('portfolio_invented_access');
    expect(getAntiFundPortfolioPolicyIssues(`${praise} sign up now.`, context)).toContain('portfolio_ad_copy');
    expect(getAntiFundPortfolioPolicyIssues('smart move by that company to put customers first.', context)).toContain('portfolio_company_dropped');
  });

  it('rejects stale or forged context and rebuilds operator edits from the canonical registry', () => {
    const betr = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'betr')!;
    const canonical = buildAntiFundPortfolioContext(betr, 'constructive_conviction');
    const forged = { ...canonical, companyName: 'NBA', policyVersion: 'old-policy' };

    expect(getAntiFundPortfolioContextIssues(forged, new Date('2026-08-22T00:00:00.000Z'))).toEqual(expect.arrayContaining([
      'portfolio_context_policy_stale',
      'portfolio_context_canonical_mismatch',
    ]));
    expect(getAntiFundPortfolioContextIssues(canonical, new Date(ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT))).toContain(
      'portfolio_context_snapshot_expired',
    );
    expect(resolveAntiFundPortfolioContext(
      'Betr can build a much bigger consumer media brand.',
      forged,
    )).toEqual(canonical);
  });

  it('allows Betr and Kings League company strategy but blocks random sports or player takes', () => {
    useCurrentPortfolioFixtureDate();
    const betr = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'betr')!;
    const kingsLeague = ANTIFUND_PORTFOLIO_COMPANIES.find((company) => company.id === 'kings-league')!;
    const betrContext = buildAntiFundPortfolioContext(betr, 'constructive_conviction');
    const kingsContext = buildAntiFundPortfolioContext(kingsLeague, 'constructive_conviction');

    expect(getAntiFundPortfolioPolicyIssues(
      'Betr can build the consumer media and distribution brand for sports betting.',
      betrContext,
    )).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues(
      "Kings League's creator format can expand the global soccer audience.",
      kingsContext,
    )).toEqual([]);
    expect(getAntiFundPortfolioPolicyIssues(
      "Betr should take the odds on tonight's UFC matchup.",
      betrContext,
    )).toContain('portfolio_sports_business_relevance_missing');
    expect(getAntiFundPortfolioPolicyIssues(
      'Kings League should sign this player after the game tonight.',
      kingsContext,
    )).toContain('portfolio_sports_business_relevance_missing');
    expect(getAntiFundPortfolioPolicyIssues(
      'Betr business will sign this NBA player tonight.',
      betrContext,
    )).toContain('portfolio_sports_business_relevance_missing');
  });

  it('keeps standing portfolio promotion to one subject in the last ten', () => {
    const base = (id: string, content: string) => ({
      id,
      agentId: 'agent-1',
      content,
      type: 'original',
      status: 'posted',
      topic: 'startups',
      xTweetId: id,
      createdAt: '2026-08-21T00:00:00.000Z',
    }) as any;

    expect(isAntiFundPortfolioBriefDue([
      base('1', 'generic AI prediction'),
      base('2', 'another startup thought'),
      base('3', 'founder capital markets'),
      base('4', 'software company quality'),
      base('5', 'a market question'),
    ])).toBe(true);
    expect(isAntiFundPortfolioBriefDue([
      base('1', 'i think OpenAI gets there faster'),
      base('2', 'another startup thought'),
      base('3', 'founder capital markets'),
      base('4', 'software company quality'),
      base('5', 'a market question'),
    ])).toBe(false);
    expect(isAntiFundPortfolioBriefDue([
      { ...base('1', 'i think OpenAI gets there faster'), status: 'deleted_from_x' },
      base('2', 'another startup thought'),
      base('3', 'founder capital markets'),
      base('4', 'software company quality'),
      base('5', 'a market question'),
    ])).toBe(true);
    expect(isAntiFundPortfolioBriefDue([
      base('1', 'generic AI prediction'),
      base('2', 'another startup thought'),
      base('3', 'founder capital markets'),
    ], [{
      id: 'signal-1',
      agentId: 'agent-1',
      tweetId: 'deleted-portfolio-draft',
      signalType: 'deleted_from_queue',
      surface: 'queue',
      rewardDelta: -0.75,
      createdAt: '2026-08-21T12:00:00.000Z',
      metadata: { portfolioCompanyId: 'cognition' },
    }], new Date('2026-08-21T18:00:00.000Z'))).toBe(false);
    expect(isAntiFundPortfolioBriefDue([
      base('1', 'generic AI prediction'),
      base('2', 'another startup thought'),
      base('3', 'founder capital markets'),
    ], [{
      id: 'signal-betr',
      agentId: 'agent-1',
      tweetId: 'deleted-betr-draft',
      signalType: 'deleted_from_queue',
      surface: 'queue',
      rewardDelta: -0.75,
      createdAt: '2026-08-21T12:00:00.000Z',
      metadata: { portfolioCompanyId: 'betr' },
    }], new Date('2026-08-21T18:00:00.000Z'))).toBe(true);
  });

  it('tracks portfolio snapshot expiration before and at the expiry boundary', () => {
    expect(isAntiFundPortfolioSnapshotExpired(Date.parse('2027-03-07T23:59:59.999Z'))).toBe(false);
    expect(isAntiFundPortfolioSnapshotExpired(Date.parse(ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT))).toBe(true);
    expect(isAntiFundPortfolioSnapshotExpired(Date.parse('2026-12-08T00:00:00.000Z'))).toBe(false);
    expect(Date.parse(ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT) - Date.parse('2026-12-08T00:00:00Z')).toBe(90 * 86_400_000);
  });
});

it('binds the refreshed registry dates without widening standing promotion', () => {
  expect(ANTIFUND_PORTFOLIO_SNAPSHOT_VERSION).toBe('antifund-portfolio-2026-12-08');
  expect(ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT).toBe('2027-03-08T00:00:00.000Z');
  expect(ANTIFUND_AUTONOMOUS_PROMOTION_COMPANY_IDS).toEqual(['openai', 'cognition']);
  expect(ANTIFUND_PROMOTION_EXCLUDED_COMPANY_IDS).toEqual(['natural']);
});

it('matches the additions, removals and identifiers on the December public portfolio', () => {
  const additions = [
    ['Cathedral', 'https://cathedral.com/'], ['The Boring Company', 'https://www.boringcompany.com/'],
    ['Tachyon', 'https://www.tachyonindustrial.com/'], ['Manifest OS', 'https://manifestos.com/'],
    ['Whop', 'https://whop.com/'], ['Liquid', 'https://www.liquid.trade/'], ['Entropy', 'https://x.com/entropyio'],
    ['Catalyst', 'https://catalyst.app/'], ['Healthier Intelligence', 'https://www.healthier.inc/'],
  ];
  for (const [i, [name, url]] of additions.entries()) {
    const company = ANTIFUND_PORTFOLIO_COMPANIES.find(row => row.name === name);
    expect(company).toMatchObject({ url, promotionTier: 'standard',
      category: i < 3 ? 'ai_infrastructure_national_resilience' : 'software_finance_applied_ai' });
    expect(findSingleAntiFundPortfolioCompany(url)?.name).toBe(name);
  }
  for (const removed of ['Cluely', 'Creed', 'Passes']) {
    expect(ANTIFUND_PORTFOLIO_COMPANIES.some(row => row.name === removed)).toBe(false);
  }
  for (const [alias, name] of [['Boring Company', 'The Boring Company'], ['Tachyon Industrial', 'Tachyon'], ['Liquid Trade', 'Liquid']]) {
    expect(findSingleAntiFundPortfolioCompany(alias)?.name).toBe(name);
  }
  expect(findOfficialAntiFundPortfolioPublisher('@entropyio')?.name).toBe('Entropy');
  expect(findAntiFundPortfolioCompanies('Liquid cooling is a catalyst for entropy. https://x.com/someone')).toEqual([]);
});
