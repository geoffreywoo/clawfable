import { buildHumanBaseline, latestMatureMeasurements, reachesBreakoutPercentile, verifiedCorpusAuthorship, verifiedHumanOriginal, type HumanSpreadBaseline } from './human-spread';
import { editorialHash, parseEditorialAssessment } from './editorial-contract';
import { endorsementGatedSpreadEngagement, isMaturePerformance, median, spreadPercentile } from './performance-signals';
import { classifyDraftShapeSignature } from './shape-signature';
import { extractCalibratorFeatures, textCalibratorSignals, validCalibratorFeatures, type CalibratorSample } from './outcome-calibrator';
import type { Tweet, TweetPerformance, VoiceCorpusEntry } from './types';

const DAY = 86_400_000;

function isGenerated(row: { source?: TweetPerformance['source']; authorshipProvenance?: TweetPerformance['authorshipProvenance'];
  contentProvenance?: Tweet['contentProvenance'] }) {
  return row.source === 'autopilot' || row.contentProvenance === 'generated_v2' || row.authorshipProvenance === 'known_clawfable_generated';
}

export function humanBreakoutAnchorCounts(entries: VoiceCorpusEntry[]) {
  // Older snapshots did not retain media status. Wait for their next refresh
  // before reporting text-only recall from a saved snapshot.
  const mature = entries.filter(entry => entry.hasMedia === false && verifiedCorpusAuthorship(entry) && entry.source
    && verifiedHumanOriginal({ ...entry, tweetId: entry.tweetId || '', source: entry.source, authorshipProvenance: entry.provenance,
      voiceCorpusDispositions: entry.dispositions })
    && entry.checkedAt && isMaturePerformance({ postedAt: entry.postedAt, checkedAt: entry.checkedAt })
    && Number.isFinite(entry.spreadEngagement));
  const threshold = spreadPercentile(mature.map(row => row.spreadEngagement!), .9);
  const breakouts = mature.filter(row => reachesBreakoutPercentile(row.spreadEngagement!, threshold));
  const anchors = breakouts.filter(row => row.dispositions.includes('diction_anchor')).length;
  return { p90HumanAnchorRecall: breakouts.length ? anchors / breakouts.length : null,
    p90HumanPostCount: breakouts.length, p90HumanAnchorCount: anchors };
}

/** Each X ID contributes its latest actual mature observation. Match prepublication metadata to exact published copy. */
function measuredOriginals(history: TweetPerformance[], tweets: Tweet[], now: number, reference?: HumanSpreadBaseline) {
  const byXId = new Map(tweets.filter(t => t.xTweetId && t.type !== 'reply' && !t.followupForTweetId).map(t => [t.xTweetId!, t]));
  const mature = latestMatureMeasurements(history.filter(r => Date.parse(r.postedAt) >= now - 180 * DAY && !r.referenceType
    && !r.hasMedia && !r.followupForTweetId && r.isTextComplete !== false && r.content?.trim()
    && [r.likes, r.retweets, r.replies].every(v => Number.isFinite(v) && v >= 0)), now);
  const baseline = reference ?? buildHumanBaseline(mature.filter(verifiedHumanOriginal), now);
  const rows = mature.flatMap(row => {
    const local = byXId.get(row.xTweetId);
    const tweet = local?.content === row.content ? local : undefined;
    const human = verifiedHumanOriginal(row);
    const bot = !['codex_assisted', 'operator_composed', 'attested_owner_external'].includes(row.authorshipProvenance || '')
      && (isGenerated(row) || (tweet && isGenerated(tweet)));
    return human || bot ? [{ row, tweet, human, spread: endorsementGatedSpreadEngagement(row, baseline) }] : [];
  });
  return { rows, baseline };
}

export function buildCalibratorSamples(history: TweetPerformance[], tweets: Tweet[], now: number, reference?: HumanSpreadBaseline): CalibratorSample[] {
  // Fix the human target before gathering generated observations for calibration.
  // Exploration/holdout posts are real published spread observations; only evaluationOnly
  // fixtures remain excluded.
  const { rows, baseline } = measuredOriginals(history, tweets, now, reference);
  if (!baseline.sampleCount) return [];
  return rows.flatMap(({ row, tweet, human, spread }) => {
    if (human || !tweet) return [];
    const receipt = tweet.assessmentReceipt;
    const assessment = parseEditorialAssessment(receipt?.editorialDecision?.assessment);
    if (!assessment || receipt.evaluationOnly || (receipt.contentHash && receipt.contentHash !== editorialHash(row.content))
      || (receipt.assessedAt && !(Date.parse(receipt.assessedAt) <= Date.parse(row.postedAt)))) return [];
    const saved = tweet.scoreProvenance?.calibratorFeatures;
    const hasSaved = validCalibratorFeatures(saved);
    // Keep only pre-publication topic and arm priors seen by the writer; recompute critic and text features under the current definitions.
    return [{ features: extractCalibratorFeatures({
      content: row.content,
      posture: tweet.styleMode === 'shitpoast' ? 'high_voltage_shitpoast' : (tweet.posture || row.posture),
      assessment,
      ...(hasSaved ? { topicP90Prior: saved[5], armBreakoutPrior: saved[6] } : {}),
    }), beatHumanP50: spread >= baseline.p50, hitHumanP90: reachesBreakoutPercentile(spread, baseline.p90) }];
  });
}

function ranks(values: number[]) {
  const sorted = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranked: number[] = [];
  for (let start = 0; start < sorted.length;) {
    let end = start + 1;
    while (end < sorted.length && sorted[end].v === sorted[start].v) end++;
    const middle = (start + end - 1) / 2;
    for (let i = start; i < end; i++) ranked[sorted[i].i] = middle;
    start = end;
  }
  return ranked;
}

export function spearmanRankCorrelation(pairs: Array<[number, number]>): number | null {
  const sample = pairs.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  if (sample.length < 3) return null;
  const x = ranks(sample.map(p => p[0])), y = ranks(sample.map(p => p[1]));
  const center = (sample.length - 1) / 2;
  let cov = 0, xx = 0, yy = 0;
  x.forEach((v, i) => { const a = v - center, b = y[i] - center; cov += a * b; xx += a * a; yy += b * b; });
  return xx && yy ? cov / Math.sqrt(xx * yy) : null;
}

export function getPredictedOutcomeValue(tweet: Tweet): number | null {
  const p = tweet.rewardPrediction;
  if (typeof p !== 'number' || !Number.isFinite(p)) return null;
  const provenance = tweet.scoreProvenance;
  if (p === 0 && !provenance?.predictionVersion && provenance?.predictedReward === 0
    && provenance.globalPrior === 0 && provenance.localPrior === 0) return null;
  return Math.max(0, Math.min(1, p));
}

export function buildGrowthCalibrationMetrics(history: TweetPerformance[], tweets: Tweet[], now: number,
  p90HumanAnchorRecall: number | null = null, reference?: HumanSpreadBaseline) {
  const { rows, baseline } = measuredOriginals(history, tweets, now, reference);
  const bots = rows.filter(row => !row.human);
  const spread = bots.map(b => b.spread);
  const scored = bots.flatMap(({ tweet, spread }) => {
    const prediction = tweet && getPredictedOutcomeValue({ ...tweet, rewardPrediction: tweet.predictedEngagementScore ?? tweet.rewardPrediction });
    return prediction == null ? [] : [{ version: tweet.scoreProvenance?.predictionVersion ?? null, pair: [prediction, Math.log1p(spread)] as [number, number] }];
  });
  // Mature originals are newest first. Prefer the most recent explicit scale, then unversioned history.
  const predictionVersion = scored.find(row => row.version)?.version ?? null;
  const scores = scored.filter(row => row.version === predictionVersion).map(row => row.pair);
  // One published original per X ID across the last 30 days. App-only posts may still be maturing.
  const recent = new Map<string, { content: string; posture?: string; generated: boolean }>();
  const inWindow = (at: string) => Date.parse(at) <= now && Date.parse(at) >= now - 30 * DAY;
  const observed = history.filter(r => r.xTweetId && !r.referenceType && !r.hasMedia && !r.followupForTweetId && r.isTextComplete !== false
    && inWindow(r.postedAt) && Date.parse(r.checkedAt) <= now && r.content?.trim()
    && (verifiedHumanOriginal(r) || isGenerated(r)));
  for (const row of observed.sort((a, b) => Date.parse(a.checkedAt) - Date.parse(b.checkedAt))) {
    recent.set(row.xTweetId, { content: row.content, posture: row.posture, generated: isGenerated(row) });
  }
  for (const t of tweets) {
    if (t.status === 'posted' && t.type !== 'reply' && !t.followupForTweetId && !t.quoteTweetId && t.content?.trim() && inWindow(t.postedAt || '')) {
      const id = t.xTweetId || 'local:' + t.id;
      recent.set(id, { content: t.content, posture: t.posture, generated: isGenerated(t) || recent.get(id)?.generated === true });
    }
  }
  const shapes = new Map<string, number>();
  let hedges = 0, recentGeneratedCount = 0;
  const postures = new Set(['civilizational_bet', 'status_takedown', 'one_liner', 'dinner_provocation',
    'named_conviction', 'question', 'short_punch', 'high_voltage_shitpoast']);
  for (const { content, posture, generated } of recent.values()) {
    const signature = classifyDraftShapeSignature(content).openingClass + '/' + (postures.has(posture || '') ? posture : 'unspecified');
    shapes.set(signature, (shapes.get(signature) || 0) + 1);
    if (generated) {
      recentGeneratedCount++;
      hedges += Number(textCalibratorSignals(content).hedgedOpener);
    }
  }
  const entropy = [...shapes.values()].reduce((sum, count) => {
    const p = count / recent.size;
    return sum - p * Math.log(p);
  }, 0);
  return {
    botVsHumanP50Ratio: spread.length && baseline.sampleCount && baseline.p50 > 0 ? median(spread, 0) / baseline.p50 : null,
    botVsHumanP90Ratio: spread.length && baseline.sampleCount && baseline.p90 > 0 ? spreadPercentile(spread, .9) / baseline.p90 : null,
    p90BreakoutRate: bots.length && baseline.sampleCount ? bots.filter(b => reachesBreakoutPercentile(b.spread, baseline.p90)).length / bots.length : null,
    hedgeWishlistRate: recentGeneratedCount ? hedges / recentGeneratedCount : null, recentGeneratedCount,
    structuralEntropy: recent.size > 1 ? entropy / Math.log(Math.min(recent.size, 10 * (1 + postures.size))) : recent.size ? 0 : null,
    scoreSpreadSpearman: spearmanRankCorrelation(scores), predictionVersion, p90HumanAnchorRecall,
    humanSampleCount: baseline.sampleCount, botSampleCount: bots.length, scoredPostCount: scores.length, recentOriginalCount: recent.size,
  };
}
