import { describe, expect, it, vi } from 'vitest';
import { blendCalibratedOutcome, CALIBRATOR_FEATURE_NAMES, extractCalibratorFeatures, fitOutcomeCalibrator, minimumQualifiedCvAuroc, predictOutcomeCalibrator } from '@/lib/outcome-calibrator';
import { buildCalibratorSamples, buildGrowthCalibrationMetrics, spearmanRankCorrelation } from '@/lib/growth-calibration';
import { editorialTweet } from './fixtures/original-editorial-receipt';
import { weeklyOutcomeCalibrator } from '@/lib/kv-storage';
import type { Tweet, TweetPerformance } from '@/lib/types';

const now = Date.parse('2026-12-08T08:00:00Z'), day = 86_400_000;
const ago = (days: number) => new Date(now - days * day).toISOString();
const neutral = extractCalibratorFeatures({ content: 'The meter is in the rack.' });
const high = extractCalibratorFeatures({ content: 'compute prices will erase the software margin in 2027', posture: 'civilizational_bet' });
const low = extractCalibratorFeatures({ content: "inference product i'd like: a new meter." });
const samples = Array.from({ length: 60 }, (_, i) => ({ features: i % 2 ? high : low,
  beatHumanP50: i % 2 === 1, hitHumanP90: i % 4 === 1 }));

function measured(id: string, likes: number, extra: Partial<TweetPerformance> = {}): TweetPerformance {
  return { xTweetId: id, tweetId: '', source: 'timeline', authorshipProvenance: 'attested_owner_external', content: 'The public price of the rack moved again.',
    topic: 'AI', format: 'short', postedAt: ago(3), checkedAt: ago(1), likes, replies: 0, quotes: 0, bookmarks: 0, retweets: 0,
    impressions: 100, engagementRate: 1, wasViral: false, ...extra };
}

describe('weekly outcome calibration', () => {
  it('uses finite bounded features, a sparse empirical prior and a deterministic two-target ridge fit', () => {
    expect(high).toHaveLength(CALIBRATOR_FEATURE_NAMES.length);
    expect(high.slice(7, 10)).toEqual([1, 1, 0]);
    expect(low[9]).toBe(1);
    expect(extractCalibratorFeatures({ content: 'x'.repeat(5000), topicP90Prior: Infinity, armBreakoutPrior: -1 })
      .every(x => x >= 0 && x <= 1 && Number.isFinite(x))).toBe(true);
    const fallback = fitOutcomeCalibrator(samples.slice(0, 14));
    expect(fallback.calibrated).toBe(false);
    expect(predictOutcomeCalibrator(fallback, low)).toMatchObject({ calibrated: false, calibratedWeight: 0 });
    expect(blendCalibratedOutcome(.71, predictOutcomeCalibrator(fallback, high))).toBe(.71);
    expect(predictOutcomeCalibrator(undefined, neutral)).toMatchObject({ calibrated: false, pHitHumanP90: .1, pBeatHumanP50: .5 });
    const model = fitOutcomeCalibrator(samples);
    expect(model).toEqual(fitOutcomeCalibrator(samples));
    expect(model).toMatchObject({ calibrated: true, positivesP50: 30, positivesP90: 15, p50: { active: true }, p90: { active: true } });
    expect(model.p90.weights).not.toEqual(model.p50.weights);
    const best = predictOutcomeCalibrator(model, high), weak = predictOutcomeCalibrator(model, low);
    expect(best.pHitHumanP90).toBeGreaterThan(weak.pHitHumanP90);
    expect(best.pBeatHumanP50).toBeGreaterThan(weak.pBeatHumanP50);
    expect(best.pHitHumanP90).toBeLessThanOrEqual(best.pBeatHumanP50);
    expect(predictOutcomeCalibrator({ ...model, scales: [] }, high).calibrated).toBe(false);
  });

  it('enforces each head’s count, out-of-fold skill and inversion gates when blending', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      features: [.8 + i / 250, ...neutral.slice(1)], beatHumanP50: i >= 20, hitHumanP90: i >= 45,
    }));
    const p50Only = fitOutcomeCalibrator(rows);
    expect(p50Only).toMatchObject({ calibrated: true, positivesP90: 5, p50: { active: true }, p90: { active: false } });
    const p = predictOutcomeCalibrator(p50Only, rows[40].features);
    expect(p.calibratedWeight).toBeCloseTo(.12);
    expect(p.calibratedScore).toBeCloseTo(p.pBeatHumanP50);
    const inverted = fitOutcomeCalibrator(rows.map(row => ({ ...row, beatHumanP50: !row.beatHumanP50, hitHumanP90: !row.beatHumanP50 })));
    expect(inverted.cvAurocP50).toBeGreaterThan(.9);
    expect(inverted.p50.weights[0]).toBeLessThan(-.05);
    expect(inverted).toMatchObject({ calibrated: false, inversionGuarded: true });
    const p90Only = fitOutcomeCalibrator(rows.map((row, i) => ({ ...row, beatHumanP50: i % 2 === 0, hitHumanP90: i >= 35 })));
    expect(p90Only).toMatchObject({ p50: { active: false }, p90: { active: true } });
    const q = predictOutcomeCalibrator(p90Only, rows[49].features);
    expect(q.calibratedWeight).toBeCloseTo(.18);
    expect(q.calibratedScore).toBeCloseTo(q.pHitHumanP90);
    // Stored metadata, forged flags, small-n noise above 0.60, and a previous-version model cannot bypass prediction-time validation.
    expect(minimumQualifiedCvAuroc(60, 20)).toBeGreaterThan(.73);
    expect(minimumQualifiedCvAuroc(480, 120)).toBe(.60);
    expect(minimumQualifiedCvAuroc(24, 6)).toBeLessThan(1);
    const min24 = Array.from({ length: 24 }, (_, i) => ({
      features: [.75 + i / 100, ...neutral.slice(1)], beatHumanP50: i >= 12, hitHumanP90: i >= 18,
    }));
    expect(fitOutcomeCalibrator(min24)).toMatchObject({ calibrated: true, sampleCount: 24, positivesP90: 6, p50: { active: true }, p90: { active: true } });
    for (const stale of [{ ...inverted, calibrated: true, p50: { ...inverted.p50, active: true } },
      { ...p50Only, cvAurocP50: .59 }, { ...p50Only, cvAurocP50: .70 },
      { ...p50Only, sampleCount: 23 }, { ...p50Only, version: 'ridge-logistic-spread-2' as any }]) {
      expect(blendCalibratedOutcome(.87, predictOutcomeCalibrator(stale, neutral))).toBe(.87);
    }
    // Inversion guard also trips when dimensional critic weights sum below -0.05 even with non-negative editorialScore.
    const axisInverted = rows.map(row => {
      const f = [...row.features];
      f[0] = .85;
      return { features: f, beatHumanP50: row.features[0] < .90, hitHumanP90: false };
    }).map((row, i) => {
      const f = [...neutral];
      f[0] = .85;
      f[1] = .6 + i / 200; f[2] = .6 + i / 200; f[3] = .6 + i / 200; f[4] = .6 + i / 200;
      return { features: f, beatHumanP50: i < 20, hitHumanP90: false };
    });
    const axisFit = fitOutcomeCalibrator(axisInverted);
    expect(axisFit).toMatchObject({ calibrated: false, inversionGuarded: true });
    expect(axisFit.p50.weights.slice(1, 5).reduce((s, w) => s + w, 0)).toBeLessThan(-.05);

    // Narrowed boldPosture separates civilizational_bet / short_punch from long ordinary named_conviction,
    // and mild collinear primary weight with strong positive axisSum is not falsely treated as inverted.
    expect(extractCalibratorFeatures({
      content: 'large enterprise software procurement cycles take eighteen months because risk officers control the budget.',
      posture: 'named_conviction',
    })[7]).toBe(0);
    expect(extractCalibratorFeatures({
      content: 'cheap tokens tax attention.',
      posture: 'named_conviction',
    })[7]).toBe(1);
    expect(extractCalibratorFeatures({
      content: 'compute prices will erase software margins over the next decade.',
      posture: 'civilizational_bet',
    })[7]).toBe(1);
    const collinear = Array.from({ length: 40 }, (_, i) => {
      const f = [...neutral];
      f[0] = i >= 20 ? .79 : .80;
      f[1] = .50 + i / 80;
      f[2] = .50 + i / 100;
      return { features: f, beatHumanP50: i >= 20, hitHumanP90: false };
    });
    const collinearFit = fitOutcomeCalibrator(collinear);
    expect(collinearFit.p50.weights[0]).toBeLessThan(-.05);
    expect(collinearFit.p50.weights.slice(0, 5).reduce((s, w) => s + w, 0)).toBeGreaterThan(.05);
    expect(collinearFit).toMatchObject({ inversionGuarded: false, p50: { active: true } });

    // Strongly negative editorialScore (w[0] < -0.20) or negative raw critic gradient must trip isCriticInverted.
    const rawInverted = Array.from({ length: 40 }, (_, i) => {
      const f = [...neutral];
      f[0] = i >= 20 ? .75 : .95;
      f[1] = .10 + i / 40;
      f[2] = .55;
      return { features: f, beatHumanP50: i >= 20, hitHumanP90: false };
    });
    const rawInvertedFit = fitOutcomeCalibrator(rawInverted);
    expect(rawInvertedFit).toMatchObject({ inversionGuarded: true, calibrated: false, p50: { active: false } });

    // Unrecognized legacy posture strings fall back to shapeBold rather than forcing non-bold.
    expect(extractCalibratorFeatures({
      content: 'software margins compress.',
      posture: 'Variant 1',
    })[7]).toBe(1);
    expect(extractCalibratorFeatures({
      content: 'large enterprise software procurement cycles take eighteen months because risk officers control the budget.',
      posture: 'opinion',
    })[7]).toBe(0);
  });

  it('can learn either sign for a hedge and bold posture from observed labels', () => {
    const fit = fitOutcomeCalibrator(samples.map(row => ({ ...row, beatHumanP50: !row.beatHumanP50 })));
    expect(fit.p50.weights[CALIBRATOR_FEATURE_NAMES.indexOf('hedgedOpener')]).toBeGreaterThan(0);
    expect(fit.p50.weights[CALIBRATOR_FEATURE_NAMES.indexOf('boldPosture')]).toBeLessThan(0);
    const constant = fitOutcomeCalibrator(samples.map(row => ({ ...row, features: high })));
    expect(constant.p50.weights.every(w => Math.abs(w) < 1e-10)).toBe(true);
  });

  it('refreshes once per week when calibrated and every 24h while uncalibrated, including concurrent fits', async () => {
    const id = 'calibration-' + crypto.randomUUID();
    const train = (time: number) => fitOutcomeCalibrator(samples, { fittedAt: new Date(time).toISOString() });
    const first = await Promise.all([weeklyOutcomeCalibrator(id, now, () => train(now)),
      weeklyOutcomeCalibrator(id, now, () => train(now + 1))]);
    expect(first[0]).toEqual(first[1]);
    const early = vi.fn(() => train(now + day));
    expect(await weeklyOutcomeCalibrator(id, now + day, early)).toEqual(first[0]);
    expect(early).not.toHaveBeenCalled();
    const next = await weeklyOutcomeCalibrator(id, now + 8 * day, () => train(now + 8 * day));
    expect(next.fittedAt).toBe(ago(-8));

    const uncalibratedId = 'uncal-' + crypto.randomUUID();
    const uncalTrain = (time: number) => fitOutcomeCalibrator(samples.slice(0, 10), { fittedAt: new Date(time).toISOString() });
    const firstUncal = await weeklyOutcomeCalibrator(uncalibratedId, now, () => uncalTrain(now));
    expect(firstUncal.calibrated).toBe(false);
    const withinDay = vi.fn(() => uncalTrain(now + 12 * 3_600_000));
    expect(await weeklyOutcomeCalibrator(uncalibratedId, now + 12 * 3_600_000, withinDay)).toEqual(firstUncal);
    expect(withinDay).not.toHaveBeenCalled();
    expect(await weeklyOutcomeCalibrator(uncalibratedId, now + 25 * 3_600_000, () => uncalTrain(now + 25 * 3_600_000))).toMatchObject({ fittedAt: new Date(now + 25 * 3_600_000).toISOString() });

    const p50OnlyId = 'p50-only-' + crypto.randomUUID();
    const p50OnlyTrain = (time: number) => fitOutcomeCalibrator(
      samples.slice(0, 30).map((row, idx) => ({ ...row, hitHumanP90: idx >= 26 })),
      { fittedAt: new Date(time).toISOString() },
    );
    const firstP50Only = await weeklyOutcomeCalibrator(p50OnlyId, now, () => p50OnlyTrain(now));
    expect(firstP50Only).toMatchObject({ calibrated: true, p50: { active: true }, p90: { active: false } });
    const afterDayP50Only = await weeklyOutcomeCalibrator(p50OnlyId, now + 25 * 3_600_000, () => p50OnlyTrain(now + 25 * 3_600_000));
    expect(afterDayP50Only.fittedAt).toBe(new Date(now + 25 * 3_600_000).toISOString());
  });

  it('matches mature spread to prepublication predictions, deduplicates X IDs, includes holdouts, and excludes evaluationOnly', () => {
    const bot = (id: string, likes: number, content: string) => measured(id, likes, { content, source: 'autopilot', authorshipProvenance: 'known_clawfable_generated' });
    const bots = [bot('b1', 10, 'i want an ai that checks my lease.'), bot('b2', 55, 'a markup can disappear overnight.'),
      bot('b3', 600, 'either the bank or the customer owns that spread.')];
    const base = Array.from({ length: 20 }, (_, i) => measured('h' + i, i < 16 ? 50 : 100, { postedAt: ago(35) }));
    const tweets = bots.map((r, i) => editorialTweet({ xTweetId: r.xTweetId, id: r.xTweetId, content: r.content, status: 'posted', postedAt: r.postedAt,
      predictedEngagementScore: .2 + i * .25 }));
    const saved = extractCalibratorFeatures({ content: bots[0].content, assessment: tweets[0].assessmentReceipt!.editorialDecision!.assessment, topicP90Prior: .73 });
    tweets[0].scoreProvenance = { calibratorFeatures: saved } as Tweet['scoreProvenance'];
    const history = [...base, ...bots, { ...bots[0], likes: 9000, checkedAt: ago(2.8) }, { ...bots[1], checkedAt: ago(-1), likes: 10000 },
      measured('unverified', 1000, { authorshipProvenance: 'unknown' }), measured('reply', 200, { referenceType: 'replied_to' })];
    const metrics = buildGrowthCalibrationMetrics(history, tweets, now, 1);
    expect(metrics).toMatchObject({ botVsHumanP50Ratio: 1.1, botVsHumanP90Ratio: 6, p90BreakoutRate: 1 / 3, hedgeWishlistRate: 1 / 3,
      recentOriginalCount: 3, humanSampleCount: 20, botSampleCount: 3, scoreSpreadSpearman: 1, p90HumanAnchorRecall: 1 });
    expect(metrics.structuralEntropy).toBeGreaterThan(0);
    expect(buildGrowthCalibrationMetrics(history, tweets.map(t => ({ ...t, content: 'edited' })), now).scoredPostCount).toBe(0);
    expect(buildGrowthCalibrationMetrics([], [], now)).toMatchObject({ scoreSpreadSpearman: null, p90BreakoutRate: null, structuralEntropy: null });
    const withHoldout = buildCalibratorSamples(history, tweets.map((t, i) => ({ ...t, experimentHoldout: i === 1 })), now);
    expect(withHoldout).toHaveLength(3);
    expect(withHoldout.find(s => !s.beatHumanP50)?.features).toEqual(saved);
    expect(withHoldout.filter(s => s.hitHumanP90)).toHaveLength(1);
    const noReceipt = tweets.map(t => ({ ...t, assessmentReceipt: null, scoreProvenance: { calibratorFeatures: saved } as Tweet['scoreProvenance'] }));
    expect(buildCalibratorSamples(history, noReceipt, now)).toEqual([]);
    expect(buildCalibratorSamples(history, tweets.map(t => ({ ...t, assessmentReceipt: { ...t.assessmentReceipt!, evaluationOnly: true } })), now)).toHaveLength(0);
    expect(buildCalibratorSamples(history, tweets.map(t => ({ ...t, assessmentReceipt: { ...t.assessmentReceipt!, contentHash: 'obsolete-copy' } })), now)).toEqual([]);
    expect(buildCalibratorSamples(history, tweets.map(t => ({ ...t, assessmentReceipt: { ...t.assessmentReceipt!, assessedAt: ago(.5) } })), now)).toEqual([]);
    const staleV2 = [...saved];
    staleV2[7] = 1; // stale v2 boldPosture
    staleV2[9] = 0; // stale v2 hedgedOpener for "i want an ai that checks my lease."
    const [recomputed] = buildCalibratorSamples([...base, bots[0]], [{ ...tweets[0], scoreProvenance: { calibratorFeatures: staleV2 } as Tweet['scoreProvenance'] }], now);
    expect(recomputed.features[5]).toBeCloseTo(.73);
    expect(recomputed.features[7]).toBe(0);
    expect(recomputed.features[9]).toBe(1);
    const medianTie = { ...bots[2], likes: 50 };
    expect(buildCalibratorSamples([...base, medianTie], tweets, now)).toMatchObject([{ beatHumanP50: true, hitHumanP90: false }]);
    expect(buildCalibratorSamples([...base, medianTie, { ...medianTie, checkedAt: ago(2.8), experimentHoldout: true }], tweets, now)).toHaveLength(1);
    // Human holdouts still define the reference. Removing all four high humans would lower P90 to 50.
    const reference = base.map((r, i) => ({ ...r, experimentHoldout: i >= 16 }));
    expect(buildCalibratorSamples([...reference, bots[1]], tweets, now)).toMatchObject([{ beatHumanP50: true, hitHumanP90: false }]);
    expect(spearmanRankCorrelation([[1, 1], [1, 2], [1, 3]])).toBeNull();
    expect(spearmanRankCorrelation([[1, 2], [2, 1], [2, 1]])).toBe(-1);
  });
  it('reports Spearman on the newest tagged scale and hedge rate on generated originals only', () => {
    const history = Array.from({ length: 6 }, (_, i) => measured('bot-' + i, 10 * (i + 1), {
      source: 'autopilot', authorshipProvenance: 'known_clawfable_generated', postedAt: ago(9 - i), content: 'The price follows the rack ' + i,
    }));
    const tweets = history.map((row, i) => ({
      id: row.xTweetId, xTweetId: row.xTweetId, content: row.content, status: 'posted', type: 'original', postedAt: row.postedAt,
      predictedEngagementScore: i < 3 ? .80 + i * .05 : .20 + (i - 3) * .05,
      scoreProvenance: { predictionVersion: i < 3 ? 'human-spread-1' : 'ridge-logistic-spread-2' },
    } as Tweet));
    const human = measured('human', 800, { content: "i'd pay for a better pager." });
    const local = editorialTweet({ status: 'posted', postedAt: ago(.5), content: "i'd pay for a better pager." });
    const untagged = { ...history[0], xTweetId: 'untagged', postedAt: ago(2.5) };
    const legacy = { ...tweets[0], xTweetId: untagged.xTweetId, scoreProvenance: null, predictedEngagementScore: .99 };
    const metrics = buildGrowthCalibrationMetrics([...history, human, untagged], [...tweets, legacy, local], now);
    expect(metrics).toMatchObject({ predictionVersion: 'ridge-logistic-spread-2', scoredPostCount: 3, scoreSpreadSpearman: 1,
      recentOriginalCount: 9, recentGeneratedCount: 8, hedgeWishlistRate: 1 / 8 });
    const onlyLegacy = buildGrowthCalibrationMetrics(history, tweets.map(t => ({ ...t, scoreProvenance: null })), now);
    expect(onlyLegacy).toMatchObject({ predictionVersion: null, scoredPostCount: 6 });
    expect(onlyLegacy.scoreSpreadSpearman).toBeLessThan(0);
    expect(buildGrowthCalibrationMetrics([human], [], now).hedgeWishlistRate).toBeNull();
  });
});
