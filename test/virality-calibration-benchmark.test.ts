import { describe, expect, it, vi } from 'vitest';
import archive from './fixtures/virality-measurements.json';
import { buildVoiceCorpusSnapshot, applyVoiceCorpusMetadata } from '@/lib/voice-corpus';
import { humanAnchorAudit } from '@/lib/generation-quality-audit';
import { buildCalibratorSamples, buildGrowthCalibrationMetrics } from '@/lib/growth-calibration';
import { blendCalibratedOutcome, extractCalibratorFeatures, fitOutcomeCalibrator, minimumQualifiedCvAuroc, predictOutcomeCalibrator, type CalibratorSample } from '@/lib/outcome-calibrator';
import { buildHumanBaseline, reachesBreakoutPercentile } from '@/lib/human-spread';
import { endorsementGatedSpreadEngagement, median, spreadPercentile } from '@/lib/performance-signals';
import { seededBanditRandom } from '@/lib/bandit-sampling';
import { editorialTweet } from './fixtures/original-editorial-receipt';
import { buildBanditPolicy } from '@/lib/bandit';
import { candidateEditorialDecision, EDITORIAL_DIMENSIONS, type EditorialAssessment } from '@/lib/editorial-contract';
import { breakoutTakeRankScore, ORIGINAL_EDITORIAL_POLICY_VERSION, originalEditorialPreflightBlockers } from '@/lib/original-editorial-policy';
import { buildGenerationBriefsV2, preflightDraft, qualifyContinuousOriginalDrafts, rankOriginalSubjects } from '@/lib/generation-v2';
import { buildOriginalEditorialContext } from '@/lib/original-editorial-context';
import { buildSubjectPacket } from '@/lib/subject-packet';
import { assessClaimEvidence } from '@/lib/claim-evidence';
import { assessRollingShapeDiversity } from '@/lib/shape-signature';
import { buildOriginalRepetitionContext, matchesOriginalCopy } from '@/lib/original-repetition';
import { DEFAULT_CONTENT_STYLE } from '@/lib/content-style';
import type { AccountAnalysis, Tweet, TweetPerformance } from '@/lib/types';

// Read-only snapshot of @geoffwoo's stored X observations, closed at midnight Pacific on December 8.
// Fields are public ID, origin, copy, topic, posted/checked UTC, likes, RTs, replies, quotes, bookmarks,
// impressions, reference type and media. The reference contains only IDs, timestamps and counts.
const NOW = Date.parse('2026-12-08T08:00:00Z');
const DAY = 86_400_000;
function archived(r: Array<string | number | boolean | null>): TweetPerformance {
  const [id, source, content, topic, posted, checked, likes, reposts, replies, quotes, bookmarks, impressions, ref, media] = r;
  return { agentId: '13', xTweetId: String(id), tweetId: source === 'autopilot' ? 'internal-' + id : '', source: source as TweetPerformance['source'],
    content: String(content), topic: String(topic), format: 'unknown', postedAt: String(posted), checkedAt: String(checked),
    likes: Number(likes), retweets: Number(reposts), replies: Number(replies), quotes: Number(quotes), bookmarks: Number(bookmarks),
    impressions: Number(impressions), referenceType: ref as TweetPerformance['referenceType'], hasMedia: Boolean(media),
    isTextComplete: true, engagementRate: 0, wasViral: false };
}
const measuredTraining = archive.training.map(archived), native = archive.nativeCandidates.map(archived);
const december = archive.decemberLowSpread.map(archived), registers = archive.registerControls.map(archived);
const reference = archive.humanReference.map(([id, posted, checked, ...counts]) =>
  archived([id, 'timeline', '', '', posted, checked, ...counts, null, false]));
// Keep the original count-only benchmark labels reproducible. The archive lacks
// copy and authorship receipts, so it cannot seed a verified owner baseline.
const avgLikes = median(reference.map(row => row.likes), 0), avgRetweets = median(reference.map(row => row.retweets), 0);
const historicalSpreads = reference.map(row => endorsementGatedSpreadEngagement(row, { avgLikes, avgRetweets }));
const baseline = { ...buildHumanBaseline([], NOW), avgLikes, avgRetweets, likes: avgLikes, retweets: avgRetweets,
  sampleCount: reference.length, p50: median(historicalSpreads, 0), p75: spreadPercentile(historicalSpreads, .75),
  p90: spreadPercentile(historicalSpreads, .90) };
const spread = (r: TweetPerformance) => endorsementGatedSpreadEngagement(r, baseline);
const standalone = (r: TweetPerformance) => !r.referenceType && !r.hasMedia && !/https?:\/\//.test(r.content);
const bangers = native.filter(row => standalone(row) && reachesBreakoutPercentile(spread(row), baseline.p90));
const all = [...measuredTraining, ...native, ...december, ...registers];
const attestation = { id: 'owner-outside-authorship-2026-09-27', agentId: '13', scope: 'posts_published_outside_clawfable' as const,
  source: 'explicit_owner_statement' as const, recordedAt: '2026-09-28T04:10:00.000Z', statement: 'Owner-authored posts outside Clawfable.' };
const corpus = buildVoiceCorpusSnapshot({ agentId: '13', accountHandle: 'geoffwoo', history: all.filter(standalone), rawHistory: all, tweets: [],
  postLog: [], signals: [], curation: { pinnedXTweetIds: [], blockedXTweetIds: [], updatedAt: null },
  attestation, generatedAt: new Date(NOW).toISOString() });
const enriched = (rows: TweetPerformance[]) => applyVoiceCorpusMetadata(rows, corpus);
const register = (id: string) => registers.find(row => row.xTweetId === id)!;
// These exact-copy/idea controls are separate from the measured P90 labels. The recorded ASI
// post uses a different second clause, and the real estate post contains a media link.
const conviction = [
  'either the sf asi pilled people are right or they are retarded. we will know in 2027',
  register('2129801526587924826').content,
  register('2128557368493609375').content,
  register('2129725814740860961').content,
  register('2126779860672778589').content.replace(/https?:\/\/\S+/g, '').trim(),
  register('2122896638457119160').content,
  'saas multiples are dead because agents price outcomes',
  'asi makes the defense budget obsolete',
  native.find(r => r.xTweetId === '2114138221273845967')!.content,
];
// A passing critic isolates deterministic preflight and copy gates in the editorial controls.
const uniformAssessment: EditorialAssessment = { editorialScore: .85, explanation: 'Fixed offline editorial control.',
  hardBlockers: [], diagnostics: [], dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(d => [
    d, { score: .85, explanation: 'Passing editorial control.' },
  ])) as EditorialAssessment['dimensions'] };
function auc(positive: number[], negative: number[]) {
  return positive.reduce((sum, p) => sum + negative.reduce((n, v) => n + (p === v ? .5 : Number(p > v)), 0), 0)
    / (positive.length * negative.length);
}

function assessmentAt(editorialScore: number): EditorialAssessment {
  return { ...uniformAssessment, editorialScore, dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(d =>
    [d, { score: editorialScore, explanation: 'Synthetic prepublication critic score.' }])) as EditorialAssessment['dimensions'] };
}

function measurement(id: string, likes: number, human = false): TweetPerformance {
  return { agentId: '13', xTweetId: id, tweetId: human ? '' : id, source: human ? 'timeline' : 'autopilot',
    authorshipProvenance: human ? 'attested_owner_external' : 'known_clawfable_generated',
    postedAt: '2026-12-04T00:00:00Z', checkedAt: '2026-12-06T00:00:00Z', content: 'The next rack sets the price of compute. ' + id,
    topic: 'compute', format: 'short', likes, retweets: 0, replies: 0, quotes: 0, bookmarks: 0, impressions: 10000, engagementRate: 0, wasViral: false };
}

function scoredTweet(row: TweetPerformance, assessment: EditorialAssessment, topicP90Prior?: number, posture?: string) {
  const features = extractCalibratorFeatures({ assessment, content: row.content, topicP90Prior, posture });
  return editorialTweet({ id: row.tweetId, agentId: '13', status: 'posted', xTweetId: row.xTweetId, postedAt: row.postedAt,
    content: row.content, posture, scoreProvenance: { calibratorFeatures: features } as Tweet['scoreProvenance'] }, assessment);
}

function generatedCohort(split: string, n: number) {
  const input = seededBanditRandom('features:' + split), response = seededBanditRandom('response:' + split);
  const history: TweetPerformance[] = [], tweets: Tweet[] = [];
  for (let i = 0; i < n; i++) {
    // The critic observes a noisy reading of latent appeal. A separate audience draw realizes the outcome.
    const appeal = input(), topic = input(), bold = input() > .5;
    const assessment = assessmentAt(.80 + .15 * (.80 * appeal + .20 * input()));
    for (const dim of EDITORIAL_DIMENSIONS) assessment.dimensions[dim].score = .80 + .15 * (.70 * appeal + .30 * input());
    const audience = .65 * appeal + .23 * topic + .12 * Number(bold) + .16 * (response() - .5);
    const row = measurement(split + '-' + i, Math.round(130 * Math.exp(6 * (audience - .5))));
    history.push(row);
    tweets.push(scoredTweet(row, assessment, .05 + .6 * topic, bold ? 'civilizational_bet' : 'question'));
  }
  return buildCalibratorSamples(history, tweets, NOW, baseline);
}

function heldOutAuc(model: ReturnType<typeof fitOutcomeCalibrator>, rows: CalibratorSample[]) {
  const byHead = (target: 'beatHumanP50' | 'hitHumanP90', probability: 'pBeatHumanP50' | 'pHitHumanP90') => {
    const positive: number[] = [], negative: number[] = [];
    for (const row of rows) (row[target] ? positive : negative).push(predictOutcomeCalibrator(model, row.features)[probability]);
    return auc(positive, negative);
  };
  return [byHead('beatHumanP50', 'pBeatHumanP50'), byHead('hitHumanP90', 'pHitHumanP90')];
}

function permutedLabels(rows: CalibratorSample[], seed: number) {
  const shuffled = [...rows], random = seededBanditRandom('permutation:' + seed);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  // Move both labels together so the null retains the original prevalence and nesting.
  return rows.map((row, i) => ({ features: row.features, beatHumanP50: shuffled[i].beatHumanP50, hitHumanP90: shuffled[i].hitHumanP90 }));
}

/** Source-free opinion input for the same preflight and approval functions used by the worker. */
function opinionCase(content: string, recent: string[] = []): Parameters<typeof preflightDraft>[0] {
  const topic = 'frontier technology';
  const at = new Date(NOW).toISOString();
  const lineage = { schemaVersion: 2 as const, agentId: '13', generationRunId: 'offline', storyClusterId: null,
    status: 'generated' as const, createdAt: at, updatedAt: at, evidenceIds: [], judgeScore: null, rejectionCodes: [] };
  return {
    brief: { id: 'subject', topic, title: 'Frontier forecasts', summary: 'A personal thesis.', authorOpportunity: 'State a judgment.',
      sourceLane: 'manual_core_exploit', evidenceMode: 'operator_opinion', storyClusterId: null, trendTopicId: null, trendHeadline: null,
      evidence: [], evidenceIds: [], sourceDocumentIds: [], qualifiedClaimIds: [], sourceBrief: 'No verified facts supplied.',
      identityScore: .9, evidenceScore: 1, freshnessScore: 1 },
    idea: { ...lineage, id: 'idea', briefId: 'subject', topic, claim: 'A personal thesis about technology and institutions.',
      tension: '', implication: '', authorReason: 'Frontier investing.', factualRisk: 'low', semanticKey: 'forecast',
      counterargument: null, evidenceScore: 1, identityScore: .9, noveltyScore: .9 },
    draft: { ...lineage, id: 'draft', ideaId: 'idea', content, format: 'short', posture: 'opinion',
      voiceAnchorIds: [], generationModel: 'gpt-6-astra', generationProvider: 'openai', judgeModel: null, judgeProvider: null },
    anchors: [], documents: [], blocks: [], input: { agentId: '13', durableGeneration: true, count: 1, modelStack: 'publishing_v2_astra',
      originalEditorialPolicy: ORIGINAL_EDITORIAL_POLICY_VERSION, originalModelCall: async () => { throw new Error('unexpected offline call'); },
      voiceProfile: { accountHandle: 'geoffwoo', topics: [topic], tone: 'direct', communicationStyle: 'direct', summary: 'Founder and investor.', antiGoals: [] },
      style: DEFAULT_CONTENT_STYLE, analysis: {} as AccountAnalysis, learnings: null, recentPosts: [], memory: null, signals: [], trending: [],
      allTweets: recent.map((copy, i) => ({ id: String(i), content: copy, type: 'original', status: 'posted', createdAt: at } as Tweet)) },
  };
}

const opinionPreflight = (content: string, recent?: string[]) => preflightDraft(opinionCase(content, recent)).draft;

describe('frozen @geoffwoo virality benchmark', () => {
  it('recalls all measured standalone native P90 diction and excludes generated copy', () => {
    expect(bangers.length).toBeGreaterThanOrEqual(6);
    for (const post of bangers) {
      const entry = corpus.entries.find(r => r.xTweetId === post.xTweetId)!;
      expect(entry.provenance).toBe('attested_owner_external');
      expect(entry.dictionAuthorshipAttestationId).toBe(attestation.id);
      expect(entry.dispositions, post.xTweetId + ' ' + entry.exclusionReasons.join(', ')).toContain('diction_anchor');
    }
    const anchors = corpus.entries.filter(e => e.dispositions.includes('diction_anchor'));
    const corpusPurity = anchors.filter(e => e.provenance === 'attested_owner_external').length / anchors.length;
    const audit = humanAnchorAudit(corpus.entries);
    console.info('Offline corpus', JSON.stringify({ anchors: anchors.length, corpusPurity, knownGeneratedAnchorCount: corpus.knownGeneratedAnchorCount,
      p90HumanAnchorCount: audit.p90HumanAnchorCount, p90HumanPostCount: audit.p90HumanPostCount, p90HumanAnchorRecall: audit.p90HumanAnchorRecall }));
    expect(corpusPurity).toBe(1);
    expect(corpus.knownGeneratedAnchorCount).toBe(0);
    expect(audit.p90HumanAnchorRecall).toBe(1);
  });

  it('accepts declarative owner conviction and blocks fabricated experience, quotes and realized numbers', () => {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(NOW);
    try {
      for (const content of conviction) {
        const draft = opinionPreflight(content);
        expect(draft.rejectionCodes, content).toEqual([]);
        expect(candidateEditorialDecision(uniformAssessment, .75, originalEditorialPreflightBlockers(draft.rejectionCodes)).accepted).toBe(true);
      }
      for (const content of ['I met the procurement chief yesterday.', 'the CEO said “our revenue tripled.”',
        'saas multiples are dead. the median fell 41% last quarter.', 'openai served 80 million customers last quarter.']) {
        const draft = opinionPreflight(content);
        expect(draft.rejectionCodes, content).toContain('unsupported_operator_fact');
        const blockers = originalEditorialPreflightBlockers(draft.rejectionCodes);
        expect(candidateEditorialDecision(uniformAssessment, .75, blockers)).toMatchObject({ accepted: false });
      }
      expect(assessClaimEvidence('as the founder put it, “the pilot is signed.”').unsupportedQuotes.length).toBeGreaterThan(0);
    } finally { vi.useRealTimers(); }
  });

  it('detects each unrequested wishlist and repeated attribution, pivot and opener', () => {
    const wishlists = [december.find(r => r.content.startsWith('aws product idea:'))!.content,
      register('2129055863218270243').content, "i'd pay for a queue that holds my inference bill.",
      'i want an ai that negotiates the renewal for me.', 'my dream product: a pager that watches the training run.'];
    for (const content of wishlists) expect(opinionPreflight(content).rejectionCodes, content).toContain('generic_product_wishlist');
    for (const [content, subject] of [['i would pay any price for nvidia here', 'Nvidia valuation'], ["i'd pay for peace of mind", 'Personal preferences']]) {
      const example = opinionCase(content);
      example.brief.title = subject;
      expect(preflightDraft(example).draft.rejectionCodes, content).toEqual([]);
      expect(breakoutTakeRankScore(uniformAssessment, content)).toBe(breakoutTakeRankScore(uniformAssessment));
    }
    const hardShapes: [string, string[], string][] = [
      ['buy the outcomes, not the seats.', ['subsidize capacity, not promises.'], 'shape_repeat_not_x_pivot'],
      ['@nvidia says its cluster is available.', ['@openai says its new model ships today.'], 'shape_repeat_attributed_says'],
      ['aws product idea: a queue.', [wishlists[1], wishlists[3]], 'shape_repeat'],
    ];
    for (const [copy, recent, expectedCode] of hardShapes) {
      expect(assessRollingShapeDiversity(copy, recent).diagnosticCodes).toContain(expectedCode);
      expect(opinionPreflight(copy, recent).rejectionCodes).toContain(expectedCode === 'shape_repeat' ? 'generic_product_wishlist' : expectedCode);
    }
    const softRepeat = opinionPreflight('who pays for inference?', ['who owns the rack?', 'who sets the rate?']);
    expect(softRepeat.diagnosticCodes).toContain('shape_repeat');
    expect(softRepeat.rejectionCodes).not.toContain('shape_repeat');
  });

  it('excludes critic-less humans and keeps seeded uncorrelated critics inactive without inversion', () => {
    const humans = Array.from({ length: 60 }, (_, i) => measurement('human-' + i, i < 48 ? 100 : 300, true));
    let activations = 0, inversions = 0;
    for (let seed = 0; seed < 50; seed++) {
      const rng = seededBanditRandom('uncorr:' + seed);
      const bots = Array.from({ length: 120 }, (_, i) => measurement('generated-' + seed + '-' + i, i % 20 < 14 ? 25 : i % 20 < 18 ? 130 : 325));
      const tweets = bots.map(row => scoredTweet(row, assessmentAt(.78 + .18 * rng())));
      const samples = buildCalibratorSamples([...humans, ...bots], tweets, NOW);
      expect(samples).toHaveLength(120);
      expect(samples.every(row => row.features[0] >= .78)).toBe(true);
      const model = fitOutcomeCalibrator(samples);
      if (model.calibrated) activations++;
      const rank = (assessment: EditorialAssessment) => {
        const content = 'The next rack sets the price of compute.';
        const prediction = predictOutcomeCalibrator(model, extractCalibratorFeatures({ content, assessment }));
        return blendCalibratedOutcome(breakoutTakeRankScore(assessment, content), prediction);
      };
      if (rank(assessmentAt(.95)) <= rank(assessmentAt(.80))) inversions++;
    }
    expect(activations).toBeLessThanOrEqual(1);
    expect(inversions).toBe(0);
    console.info('Anti-inversion (50 seeded random runs)', JSON.stringify({ activations, inversions }));
  });

  it('enforces sample-size-aware CV skill on generated cohorts and rejects null permutations at n=60, 120, and 480', () => {
    for (const n of [60, 120]) {
      const smallCohort = generatedCohort('perm-' + n, n);
      const permRuns = Array.from({ length: 50 }, (_, i) => fitOutcomeCalibrator(permutedLabels(smallCohort, i + n)));
      const permAct = permRuns.filter(r => r.calibrated).length;
      const meanCvP50 = permRuns.reduce((s, r) => s + (r.cvAurocP50 ?? .5), 0) / permRuns.length;
      expect(permAct).toBeLessThanOrEqual(1);
      expect(meanCvP50).toBeGreaterThanOrEqual(.40);
      expect(meanCvP50).toBeLessThanOrEqual(.60);
    }
    const train = generatedCohort('train', 480), heldOut = generatedCohort('held-out', 200);
    expect([train.length, heldOut.length]).toEqual([480, 200]);
    const model = fitOutcomeCalibrator(train), heldOutScores = heldOutAuc(model, heldOut);
    expect(model).toMatchObject({ calibrated: true, calibratedWeight: .30, p50: { active: true }, p90: { active: true } });
    for (const score of [model.cvAurocP50, model.cvAurocP90, ...heldOutScores]) expect(score).toBeGreaterThanOrEqual(.85);
    const permutations = Array.from({ length: 50 }, (_, i) => {
      const shuffled = fitOutcomeCalibrator(permutedLabels(train, i));
      return { cv: [shuffled.cvAurocP50!, shuffled.cvAurocP90!], heldOut: heldOutAuc(shuffled, heldOut), active: shuffled.calibrated };
    });
    const means = (key: 'cv' | 'heldOut') => [0, 1].map(j => permutations.reduce((sum, run) => sum + run[key][j], 0) / permutations.length);
    const meanNullCv = means('cv'), meanNullHeldOut = means('heldOut');
    expect(permutations.every(run => !run.active && run.cv[0] < minimumQualifiedCvAuroc(train.length, train.filter(r => r.beatHumanP50).length))).toBe(true);
    for (const score of [...meanNullCv, ...meanNullHeldOut]) {
      expect(score).toBeGreaterThanOrEqual(.42);
      expect(score).toBeLessThanOrEqual(.58);
    }
    console.info('Generated-only validation', JSON.stringify({ train: train.length, heldOut: heldOut.length,
      positives: [model.positivesP50, model.positivesP90], cv: [model.cvAurocP50, model.cvAurocP90], heldOutAuc: heldOutScores,
      permutations: permutations.length, meanNullCv, meanNullHeldOut, activeNull: permutations.filter(p => p.active).length }));
  }, 60_000);

  it('keeps frozen account telemetry inactive against the historical count-only reference', () => {
    expect(buildHumanBaseline(reference, NOW).sampleCount).toBe(0);
    expect(baseline).toMatchObject({ sampleCount: 89, p90: 336 });
    const history = enriched(all);
    const recordedGenerated = history.filter(row => row.source === 'autopilot').map(row => ({
      id: row.tweetId, xTweetId: row.xTweetId, agentId: row.agentId, content: row.content, type: 'original', status: 'posted',
      contentProvenance: 'generated_v2', postedAt: row.postedAt,
    } as Tweet));
    expect(recordedGenerated).toHaveLength(69);
    const samples = buildCalibratorSamples(history, recordedGenerated, NOW, baseline);
    const model = fitOutcomeCalibrator(samples);
    expect(model).toMatchObject({ sampleCount: 0, positivesP50: 0, positivesP90: 0,
      cvAurocP50: null, cvAurocP90: null, calibrated: false, calibratedWeight: 0 });
    expect(predictOutcomeCalibrator(model, extractCalibratorFeatures({ content: conviction[0], assessment: uniformAssessment })).calibratedWeight).toBe(0);
    // A scored observation between the old cohort cutoff (162) and 336 must receive the same label in either split.
    const between = measurement('reference-control', 200);
    for (const cohort of [[], enriched(measuredTraining), history]) {
      expect(buildCalibratorSamples([...cohort, between], [scoredTweet(between, uniformAssessment)], NOW, baseline))
        .toMatchObject([{ beatHumanP50: true, hitHumanP90: false }]);
    }
    expect(buildGrowthCalibrationMetrics([between], [], NOW, null, baseline)).toMatchObject({ humanSampleCount: 89, p90BreakoutRate: 0 });
  });

  it('ranks the 7×25 + 3×600 breakout arm above ten 55-engagement posts without false trust failures', () => {
    const observed = (r: TweetPerformance, likes: number, index: number, posture: string): TweetPerformance =>
      ({ ...r, xTweetId: 'arm-' + index, likes, retweets: 0, replies: 0, quotes: 0, bookmarks: 0, posture,
        postedAt: new Date(NOW - 3 * DAY).toISOString(), checkedAt: new Date(NOW - DAY).toISOString() });
    const rows = [...Array.from({ length: 20 }, (_, i) => observed(enriched(native)[0], i < 16 ? 45 : 100, i, 'question')),
      ...Array.from({ length: 10 }, (_, i) => observed(enriched(december)[0], i < 7 ? 25 : 600, 100 + i, 'civilizational_bet')),
      ...Array.from({ length: 10 }, (_, i) => observed(enriched(december)[0], 55, 200 + i, 'one_liner'))];
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(NOW);
    try {
      const arms = buildBanditPolicy({ performanceHistory: rows, allTweets: [], feedback: [], signals: [],
        allowedFormats: [], candidateTopics: [], seed: 13 }).postureArms!;
      const high = arms.find(a => a.arm === 'civilizational_bet')!, safe = arms.find(a => a.arm === 'one_liner')!;
      expect(high.meanReward).toBeGreaterThan(safe.meanReward);
      expect(high.thompsonScore).toBeGreaterThan(safe.thompsonScore);
      expect([high.trustFailures, safe.trustFailures]).toEqual([0, 0]);
    } finally { vi.useRealTimers(); }
  });

  it('funds a spaced 30-day native winner outside the app tweet table and rejects verbatim reuse', async () => {
    const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
    // Counterfactual clock isolates the 30-day spacing boundary. The copy, X IDs and metrics stay frozen.
    const winner = { ...enriched(native)[0], postedAt: ago(30), checkedAt: ago(29) };
    const intervening = enriched(measuredTraining.filter(r => r.source === 'timeline')).slice(0, 24)
      .map((row, i) => ({ ...row, postedAt: ago(26 - i), checkedAt: ago(25 - i) }));
    const history = [winner, ...intervening];
    const id = 'timeline:' + winner.xTweetId;
    const context = buildOriginalRepetitionContext({ tweets: [], performance: history, agentId: '13', query: '', now: NOW });
    expect(context.comparators.find(row => row.tweetId === id)).toMatchObject({ reuseEligible: true });
    expect(matchesOriginalCopy(context, winner.content)).toBe(true);
    const briefs = buildGenerationBriefsV2({ agentId: '13', count: 1, durable: true, now: new Date(NOW), allTweets: [],
      performance: history, voiceProfile: { accountHandle: 'geoffwoo', topics: ['startups', 'AI'], summary: 'Founder and investor.',
        communicationStyle: 'direct', tone: 'direct', antiGoals: [] }, style: DEFAULT_CONTENT_STYLE, learnings: null,
      analysis: { engagementPatterns: { topTopics: [] } } as AccountAnalysis, documents: [], stories: [], trending: null });
    const selected = rankOriginalSubjects(() => briefs, { durable: true, style: DEFAULT_CONTENT_STYLE, runId: 'gold-return', steering: [] }).slice(0, 2);
    expect(selected).toContainEqual(expect.objectContaining({ sourceLane: 'banger_return', priorWinningPostId: id }));
    const sample = opinionCase(winner.content);
    const brief = selected.find(row => row.priorWinningPostId === id)!;
    sample.brief = { ...brief, subjectPacket: buildSubjectPacket(brief, [], NOW) };
    sample.idea = { ...sample.idea, briefId: brief.id, topic: brief.topic };
    sample.input.originalEditorialContext = buildOriginalEditorialContext({ subject: sample.brief.subjectPacket!,
      voiceProfile: sample.input.voiceProfile, contentMode: 'opinion', voiceExamples: [] });
    sample.input.originalRepetitionContext = context;
    sample.input.originalModelCall = async () => ({ provider: 'openai', model: 'gpt-6-astra', stopReason: 'stop',
      text: JSON.stringify({ assessments: [{ id: sample.draft.id, assessment: uniformAssessment,
        repetition: { verdict: 'repeat', matchedTweetIds: [id], explanation: 'The original winner is fully spaced.' } }] }) });
    const copy = preflightDraft(sample);
    expect(copy.draft.status).toBe('generated');
    expect(await qualifyContinuousOriginalDrafts({ evaluations: [copy], input: sample.input, calls: [] })).toEqual([]);
    expect(copy.draft.rejectionCodes).toContain('editorial_substantive_duplicate');
  });
});
