import { describe, expect, it } from 'vitest';
import { buildAudienceRanking, selectionAdjustment, selectionEvidence } from '@/lib/audience-ranking';
import { benchmarkPair, summarizeBenchmark, type BenchmarkArm } from '@/lib/editorial-benchmark';
import { observeChoice } from '@/lib/editorial-preferences';
import { continuousSelectionScore, premiseSelectionScore } from '@/lib/editorial-selection-score';
import { rankOriginalPremises } from '@/lib/original-production-adapter';

const posts = (n = 5) => [
  ...Array.from({ length: n }, (_, i) => ({ text: 'a thought ' + i, impressions: 1000, likes: 20, clicks: 5, bookmarks: 2 })),
  ...Array.from({ length: n }, (_, i) => ({ text: 'a question ' + i + '?', impressions: 2000, likes: 40, clicks: 20, bookmarks: 4 })),
];

describe('audience and owner evidence for approved originals', () => {
  it('shrinks matched-age comparisons by the smaller group and resists one oversized post', () => {
    const rows = posts();
    expect(buildAudienceRanking(rows.slice(1))).toEqual({});
    expect(buildAudienceRanking([...rows.slice(1), { ...rows[0], bookmarks: null }])).toEqual({});
    const profile = buildAudienceRanking(rows).ranking!;
    expect(profile.contrasts).toHaveLength(1);
    expect(profile.contrasts[0]).toMatchObject({
      feature: 'question', present: { posts: 5, reach: 2000, profileClicksPer1000: 10 },
      absent: { posts: 5, reach: 1000, profileClicksPer1000: 5 }, adjustment: .01,
    });
    expect(JSON.stringify(profile)).not.toContain('a thought');
    rows[0] = { ...rows[0], impressions: 80000, clicks: 9000, likes: 5000 };
    expect(buildAudienceRanking(rows).ranking).toEqual(profile);
    expect(buildAudienceRanking(posts(20)).ranking!.contrasts[0].adjustment).toBe(.02);
  });

  it('requires both reach and click-rate lift and guards like and bookmark rates', () => {
    for (const patch of [{ clicks: 9 }, { impressions: 1000 }, { likes: 25 }, { bookmarks: 2 }]) {
      const sample = posts().map(row => row.text.includes('?') ? { ...row, ...patch } : row);
      expect(buildAudienceRanking(sample).ranking!.contrasts[0].adjustment).toBe(0);
    }
  });

  it('penalizes low-performing patterns without stacking correlated evidence or using wording to allocate premises', () => {
    const sample = posts().map(row => ({ ...row, text: row.text.includes('?') ? 'a plain line' : 'my bet on rates?' }));
    const profile = buildAudienceRanking(sample).ranking!;
    const copy = 'my bet on interest rates?';
    const evidence = selectionEvidence(copy, 'wording', [], profile)!;
    expect(evidence.audience!.contrasts).toHaveLength(2);
    expect(selectionAdjustment(evidence, 'wording').audienceAdjustment).toBe(-.01);
    expect(selectionEvidence(copy, 'premise', [], profile)).toBeUndefined();
    expect(selectionEvidence('another plain line', 'wording', [], profile)).toBeUndefined();
  });

  it('uses only the comparison traits scoped to each dimension and preserves the premise base', () => {
    const premise = 'robots get better while a model lab captures the upside';
    const wording = 'if your automation only spares managers, you protect a hierarchy';
    const preference = [{ id: 'scoped', topicA: 'robotics',
      chosenTraits: [observeChoice('premise', 'robotics', premise), observeChoice('wording', 'robotics', wording)] }];
    expect(selectionEvidence(premise, 'wording', preference)).toBeUndefined();
    expect(selectionEvidence(wording, 'premise', preference)).toBeUndefined();
    const matching = selectionEvidence('if your rule only exempts insiders, you protect privilege', 'wording', preference)!;
    const copy = continuousSelectionScore(.76, .8, wording, [], false, matching);
    expect(copy).toMatchObject({ preferenceAdjustment: .008, audienceAdjustment: 0 });
    const subjects = [{ id: 'robots', topic: 'robotics', editorialContext: { ownerComparisons: preference } }] as any;
    const [ranked] = rankOriginalPremises([{ id: 'test', topic: 'robotics', briefId: 'robots', claim: premise }] as any, subjects);
    const receipt = ranked.premiseRanking;
    expect('baseScore' in receipt && receipt.score - receipt.baseScore).toBeCloseTo(.008);
    expect(premiseSelectionScore(receipt)).toBe(receipt.score);
    expect(JSON.stringify(receipt)).not.toContain(premise);
  });

  it('replays the ranking with the original evidence and keeps the editorial threshold binding', () => {
    const ranking = buildAudienceRanking(posts()).ranking;
    const arm = (wording: string, editorial: number): BenchmarkArm => ({
      draftId: wording, ideaId: wording, topic: 'test', wording, premise: wording, assessmentHash: 'h',
      editorial, outcome: .85, diagnostics: [], calibrated: false, belowThreshold: editorial < .75, premiseRanking: null,
      selectionEvidence: selectionEvidence(wording, 'wording', [], ranking),
    });
    const pair = benchmarkPair([], 'run', '00000000', arm('a plain line', .82), arm('a question?', .81));
    expect(pair.frozen.wording).toBe('B');
    const report = summarizeBenchmark([{ pair, premise: 'neither', wording: 'B' }], [], 1);
    expect(report.holdout.replay.wording.matched).toBe(1);
    expect(benchmarkPair([], 'run', '00000000', arm('plain', .75), arm('question?', .749)).frozen.wording).toBe('A');
  });
});
