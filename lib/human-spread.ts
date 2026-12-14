import type { TweetPerformance, VoiceCorpusEntry, VoiceCorpusSnapshot } from './types';
import { buildPerformanceSignalBaseline, computeEngagementQualitySignals, endorsementGatedSpreadEngagement, isMaturePerformance, median, spreadPercentile } from './performance-signals';

/** A saved external authorship decision must carry its owner statement. */
export function verifiedCorpusAuthorship(entry: VoiceCorpusEntry): boolean {
  if (!entry.xTweetId?.trim() || entry.source === 'autopilot') return false;
  return entry.provenance === 'attested_owner_external'
    ? Boolean(entry.dictionAuthorshipAttestationId?.trim()) && !entry.tweetId
    : entry.provenance === 'operator_composed' && Boolean(entry.tweetId?.trim());
}

/** Join only the account and exact public copy classified by the corpus. */
export function withEditorialProvenance(agentId: string, rawHistory: TweetPerformance[], corpus: VoiceCorpusSnapshot | null): TweetPerformance[] {
  const history = rawHistory.filter(row => !row.agentId || row.agentId === agentId);
  if (!corpus || corpus.agentId !== agentId) return history;
  const byId = new Map(corpus.entries.map(entry => [entry.xTweetId, entry]));
  return history.map(row => {
    const entry = byId.get(row.xTweetId);
    if (!entry) return row;
    if (entry.content !== row.content) return { ...row, authorshipProvenance: 'unknown' };
    if (entry.provenance === 'operator_composed' || entry.provenance === 'attested_owner_external') {
      // A successful manual receipt can correct a legacy autopilot source. It
      // cannot reverse explicit generation lineage or relabel unrelated copy.
      if (row.authorshipProvenance === 'known_clawfable_generated' || row.authorshipProvenance === 'codex_assisted') return row;
      if (!verifiedCorpusAuthorship(entry) || (row.tweetId && row.tweetId !== entry.tweetId)
        || (row.source === 'autopilot' && !(entry.source === 'manual' && row.tweetId && row.tweetId === entry.tweetId))) {
        return { ...row, authorshipProvenance: 'unknown' };
      }
    }
    return { ...row, source: entry.source || row.source, authorshipProvenance: entry.provenance,
      authorshipConfidence: entry.authorshipConfidence, voiceCorpusVersion: corpus.snapshotId,
      hasMedia: entry.hasMedia || row.hasMedia, referenceType: row.referenceType || entry.referenceType,
      voiceCorpusDispositions: [...new Set([...(row.voiceCorpusDispositions || []), ...(entry.dispositions || [])])] };
  });
}

type OriginalEvidence = Pick<TweetPerformance, 'source' | 'content' | 'tweetId' | 'authorshipProvenance' | 'referenceType'
  | 'referencedTweetId' | 'hasMedia' | 'mediaExperimentType' | 'followupForTweetId' | 'isTextComplete'
  | 'draftExperimentId' | 'experimentBatchId' | 'voiceCorpusDispositions'>;

export function verifiedHumanOriginal(row: OriginalEvidence): boolean {
  const prose = (row.content || '').replace(/https?:\/\/\S+/gi, '').trim();
  return (row.source === 'timeline' || row.source === 'manual')
    && (row.authorshipProvenance === 'operator_composed' || (row.authorshipProvenance === 'attested_owner_external' && !row.tweetId))
    && !row.referenceType && !row.referencedTweetId && !row.followupForTweetId && row.isTextComplete !== false
    && !row.hasMedia && (!row.mediaExperimentType || row.mediaExperimentType === 'text_only')
    && !row.draftExperimentId && !row.experimentBatchId
    && !row.voiceCorpusDispositions?.some(d => d === 'excluded' || d === 'negative' || d === 'mechanics_only')
    && !/^(?:[RQ]T\s+@|@)/i.test(prose) && prose.length >= 25 && prose.split(/\s+/).length >= 4;
}

/** Use one actual mature measurement per public post. Never merge an early peak into a mature outcome. */
export function latestMatureMeasurements(history: TweetPerformance[], now: number): TweetPerformance[] {
  const rows = new Map<string, TweetPerformance>();
  for (const row of history) {
    if (!row.xTweetId || !isMaturePerformance(row) || Date.parse(row.checkedAt) > now) continue;
    const prior = rows.get(row.xTweetId);
    if (!prior || Date.parse(row.checkedAt) > Date.parse(prior.checkedAt)) rows.set(row.xTweetId, row);
  }
  return [...rows.values()].sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt) || a.xTweetId.localeCompare(b.xTweetId));
}

export function buildHumanBaseline(history: TweetPerformance[], now = Date.now(), fallback?: { avgLikes: number; avgRetweets: number } | null) {
  const human = latestMatureMeasurements(history, now).filter(row => verifiedHumanOriginal(row)
    && [row.likes, row.retweets, row.replies].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0));
  const recent = human.filter(row => Date.parse(row.postedAt) >= now - 180 * 86_400_000);
  const sample = recent.length >= 20 ? recent : human.slice(0, 20);
  const measured = buildPerformanceSignalBaseline(sample);
  const avgLikes = sample.length ? median(sample.map(r => r.likes), 0) : fallback?.avgLikes ?? 12;
  const avgRetweets = sample.length ? median(sample.map(r => r.retweets), 0) : fallback?.avgRetweets ?? 2;
  const scores = sample.map(row => endorsementGatedSpreadEngagement(row, { avgLikes, avgRetweets }));
  const p50 = median(scores, avgLikes + 4 * avgRetweets);
  const exposed = sample.filter(row => row.impressions >= 200);
  const density = (field: 'retweets' | 'bookmarks' | 'profileClicks', prior: number) => median(exposed.flatMap(r =>
    typeof r[field] === 'number' ? [r[field]! * 1000 / r.impressions] : []), prior);
  return { ...measured, likes: avgLikes, retweets: avgRetweets, avgLikes, avgRetweets,
    avgQuotes: measured.quotes ?? undefined, avgBookmarks: measured.bookmarks ?? undefined,
    p50, p75: scores.length ? spreadPercentile(scores, .75) : p50 * 1.5,
    p90: scores.length ? spreadPercentile(scores, .90) : p50 * 3,
    rtPer1k: density('retweets', 1), bmPer1k: density('bookmarks', 1), profilePer1k: density('profileClicks', 4) };
}

export type HumanSpreadBaseline = ReturnType<typeof buildHumanBaseline>;
export const logLift = (value: number, reference: number) => Math.log2((Math.max(0, value) + 1) / (Math.max(0, reference) + 1));

/** Percentiles include ties. A post needs an observed interaction even on an all-zero account. */
export const reachesBreakoutPercentile = (spread: number, p90: number) => spread > 0 && spread >= p90;

/** The [0, 1] prediction target used for both past outcomes and calibration. */
export const spreadPredictionTarget = (lift: number) => .5 + .5 * Math.tanh(lift);

export function measuredSpreadLift(row: TweetPerformance, baseline: Pick<HumanSpreadBaseline,
  'avgLikes' | 'avgRetweets' | 'p50' | 'p90' | 'rtPer1k' | 'bmPer1k' | 'profilePer1k'>): number {
  const spread = endorsementGatedSpreadEngagement(row, baseline);
  const quality = computeEngagementQualitySignals(row, baseline);
  const densityLift = (value: number | undefined | null, reference: number) =>
    row.impressions >= 200 && typeof value === 'number' ? logLift(1000 * value / row.impressions, reference) : 0;
  const impressions = Number.isFinite(row.impressions) ? Math.max(0, row.impressions) : 0;
  const confidence = Math.max(.2, Math.min(1, impressions / 300));
  const breakout = reachesBreakoutPercentile(spread, baseline.p90) ? .12 : 0;
  const reach = row.followersCount > 0 && impressions > row.followersCount ? Math.log2(impressions / row.followersCount) : 0;
  return confidence * (.36 * logLift(spread, baseline.p50) + breakout
    + .045 * densityLift(row.retweets, baseline.rtPer1k) + .035 * densityLift(row.bookmarks, baseline.bmPer1k)
    + .025 * densityLift(row.profileClicks, baseline.profilePer1k) + .03 * reach) - quality.ratioRisk;
}
