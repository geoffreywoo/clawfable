import { createHash } from 'node:crypto';
import type { Tweet, TweetPerformance } from './types';
import { verifiedHumanOriginal, buildHumanBaseline, reachesBreakoutPercentile } from './human-spread';
import { endorsementGatedSpreadEngagement, median } from './performance-signals';
import { canonicalizeLearningTopic } from './learning-topic';

export const EDITORIAL_TOPIC_LEARNING_VERSION = 'editorial-topic-outcomes-2';
const DAY = 86_400_000;
const WINDOW_DAYS = 90;
const MINIMUM_MATURE_HOURS = 18;
const MINIMUM_BASELINE_POSTS = 5;
const MINIMUM_TOPIC_POSTS = 2;
const PRIOR_POSTS = 4;
const MAXIMUM_ADJUSTMENT = .25;

/** Descriptive within-topic comparison of published writing, independent of author identity. */
export interface EditorialSpreadComparison {
  id: string;
  feature: 'hook' | 'structure';
  shape: string;
  withShape: { posts: number; medianRepostsPer1000Impressions: number };
  otherShapes: { posts: number; medianRepostsPer1000Impressions: number };
}

interface MeasuredShape {
  hook: string;
  structure: string;
  repostsPer1000Impressions: number;
}

/** A subject-allocation prior, never author identity, factual evidence or approval. */
export interface EditorialTopicOutcomePrior {
  id: string;
  topic: string;
  topicKey: string;
  sampleCount: number;
  baselinePostCount: number;
  baselineEngagement: number;
  observedEngagement: number;
  smoothedEngagement: number;
  breakoutRate?: number;
  humanPosts?: number;
  confidence: number;
  adjustment: number;
  evidenceIds: string[];
  xTweetIds: string[];
  latestMeasuredAt: string;
  positiveBoostSuppressed?: 'recently_committed';
  spreadEvidence?: EditorialSpreadComparison[];
}

export interface EditorialTopicOutcomeLearning {
  version: typeof EDITORIAL_TOPIC_LEARNING_VERSION;
  id: string;
  generatedAt: string;
  windowDays: number;
  minimumMatureHours: number;
  baseline: { postCount: number; meanEngagement: number; evidenceIds: string[] };
  topics: EditorialTopicOutcomePrior[];
  canonicalTopics?: EditorialTopicOutcomePrior[];
}

const round = (value: number) => Number(value.toFixed(6));
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
/** Exact normalized topic labels only. Content overlap never establishes interest. */
export function editorialTopicKey(topic: string): string {
  return topic.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function optionalCount(value: unknown): boolean {
  return value === undefined || value === null || count(value);
}
function isEvaluation(tweet: Tweet): boolean {
  return tweet.assessmentReceipt?.evaluationOnly === true;
}

function compareWritingShapes(samples: Array<{ measuredShape?: MeasuredShape; evidenceId: string }>): EditorialSpreadComparison[] {
  const observations = samples.flatMap(row => row.measuredShape ? [{ ...row.measuredShape, id: row.evidenceId }] : []);
  const minimumGroupSize = 3;
  if (observations.length < 2 * minimumGroupSize) return [];
  const group = (rows: typeof observations) => ({
    posts: rows.length,
    medianRepostsPer1000Impressions: round(median(rows.map(row => row.repostsPer1000Impressions), 0)),
  });
  const comparisons: Array<{ comparison: EditorialSpreadComparison; difference: number; members: string }> = [];
  for (const feature of ['hook', 'structure'] as const) {
    for (const shape of new Set(observations.map(row => row[feature]))) {
      const matched = observations.filter(row => row[feature] === shape);
      const others = observations.filter(row => row[feature] !== shape);
      if (matched.length < minimumGroupSize || others.length < minimumGroupSize) continue;
      const withShape = group(matched);
      const otherShapes = group(others);
      const difference = withShape.medianRepostsPer1000Impressions - otherShapes.medianRepostsPer1000Impressions;
      if (difference <= 0 || withShape.medianRepostsPer1000Impressions < otherShapes.medianRepostsPer1000Impressions * 1.25) continue;
      const members = digest(matched.map(row => row.id));
      comparisons.push({ difference, members, comparison: {
        id: `spread-comparison:${digest([feature, shape, members, others.map(row => row.id)])}`,
        feature, shape, withShape, otherShapes,
      } });
    }
  }
  comparisons.sort((a, b) => b.difference - a.difference || a.comparison.id.localeCompare(b.comparison.id));
  return comparisons.filter((row, index) => comparisons.findIndex(other => other.members === row.members) === index)
    .slice(0, 2).map(row => row.comparison);
}

/**
 * Derive a bounded prior from actual official performance rows joined to this
 * account's published originals. Choose one latest valid mature snapshot per
 * exact X ID; never merge metric maxima, project early metrics or use wasViral.
 * No provider/model calls, storage writes or new topic creation. Writing shapes use final text only.
 */
export function buildEditorialTopicOutcomeLearning({ tweets, performance, now = Date.now() }: {
  tweets: Tweet[];
  performance: TweetPerformance[];
  now?: number;
}): EditorialTopicOutcomeLearning {
  if (!Number.isFinite(now)) throw new Error('editorial_topic_learning_invalid_time');
  const owners = new Set(tweets.map(tweet => String(tweet.agentId)).filter(Boolean));
  if (owners.size > 1) throw new Error('editorial_topic_learning_account_mismatch');
  // Any conflicting lifecycle row wins over a stale posted copy of the same ID.
  const allByXId = new Map<string, Tweet[]>();
  for (const tweet of tweets) {
    if (typeof tweet.xTweetId !== 'string' || !/^[1-9]\d{0,29}$/.test(tweet.xTweetId)) continue;
    const entries = allByXId.get(tweet.xTweetId) || [];
    entries.push(tweet);
    allByXId.set(tweet.xTweetId, entries);
  }
  const ownedOriginals = new Map<string, Tweet>();
  for (const [xTweetId, entries] of allByXId) {
    if (entries.some(tweet => tweet.status !== 'posted' || tweet.type !== 'original'
      || Boolean(tweet.quarantinedAt) || isEvaluation(tweet))) continue;
    const ids = new Set(entries.map(tweet => String(tweet.id)));
    if (ids.size !== 1) continue;
    ownedOriginals.set(xTweetId, entries[0]);
  }
  type Sample = { xTweetId: string; topic: string; topicKey: string; checkedAt: string; checked: number;
    postedAt: string; score: number; weight: number; evidenceId: string; measuredShape?: MeasuredShape };
  const latest = new Map<string, Sample>();
  const ownerId = [...owners][0];
  const humanBaseline = buildHumanBaseline(performance.filter(row => !row.agentId || !ownerId || row.agentId === ownerId), now);
  for (const row of performance) {
    if (typeof row.xTweetId !== 'string') continue;
    if (!/^[1-9]\d{0,29}$/.test(row.xTweetId)) continue;
    if (row.agentId && ownerId && row.agentId !== ownerId) continue;
    const human = verifiedHumanOriginal(row);
    const external = human && !allByXId.has(row.xTweetId) && !row.tweetId;
    const original = ownedOriginals.get(row.xTweetId) || (external ? {
      id: `timeline:${row.xTweetId}`, agentId: ownerId || row.agentId, content: row.content, topic: row.topic,
      postedAt: row.postedAt, followupForTweetId: undefined, quoteTweetId: undefined,
    } : undefined);
    if (!original || row.tweetId && String(row.tweetId) !== String(original.id)) continue;
    if (!['autopilot', 'manual', 'timeline'].includes(row.source)
      || row.referenceType === 'replied_to' || row.referenceType === 'retweeted') continue;
    const posted = Date.parse(row.postedAt), checked = Date.parse(row.checkedAt);
    const originalPosted = Date.parse(original.postedAt || '');
    if (!Number.isFinite(posted) || !Number.isFinite(checked) || !Number.isFinite(originalPosted)
      || posted > now || checked > now || originalPosted > now
      || Math.abs(posted - originalPosted) > 2000
      || posted < now - WINDOW_DAYS * DAY || originalPosted < now - WINDOW_DAYS * DAY
      || checked - posted < MINIMUM_MATURE_HOURS * 3_600_000
      || checked - originalPosted < MINIMUM_MATURE_HOURS * 3_600_000) continue;
    if (![row.likes, row.retweets, row.replies, row.impressions].every(count)
      || !optionalCount(row.quotes) || !optionalCount(row.bookmarks)
      || typeof row.engagementRate !== 'number' || !Number.isFinite(row.engagementRate) || row.engagementRate < 0) continue;
    const topic = typeof original.topic === 'string' && original.topic.trim()
      ? original.topic.trim() : typeof row.topic === 'string' ? row.topic.trim() : '';
    const key = editorialTopicKey(topic);
    const usableTopic = topic.length <= 160 && !['', 'unknown', 'general'].includes(key);
    // This is observed spread, not a forecast or a sticky viral classification.
    const score = endorsementGatedSpreadEngagement(row, humanBaseline);
    if (!Number.isFinite(score)) continue;
    const evidenceId = `topic-outcome:${digest([original.agentId, original.id, row.xTweetId, original.postedAt,
      usableTopic ? key : '', row.postedAt, row.checkedAt,
      row.likes, row.retweets, row.replies, row.quotes ?? null, row.bookmarks ?? null, row.impressions])}`;
    const sample: Sample = { xTweetId: row.xTweetId, topic: usableTopic ? topic : '', topicKey: usableTopic ? key : '',
      postedAt: row.postedAt, checkedAt: row.checkedAt, checked, score, weight: human ? 1.5 : 1, evidenceId };
    // Do not attribute a quoted post, media attachment, or edited/missing text's reach
    // to the phrasing of a text original. Likes, approval and model scores never enter this rate.
    if (row.impressions >= 100 && row.retweets <= row.impressions && !row.referenceType && !row.hasMedia
      && !original.followupForTweetId && !original.quoteTweetId && row.isTextComplete !== false
      && !row.voiceCorpusDispositions?.some(value => value === 'negative' || value === 'excluded')
      && typeof row.content === 'string' && row.content.trim() && row.content.trim() === original.content?.trim()) {
      // Literal layout features avoid interpreting a catch-all "bold claim" label as measured conviction.
      const lines = row.content.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const opening = lines[0].split(/(?<=[.!?])\s+/, 1)[0];
      sample.measuredShape = {
        hook: opening.endsWith('?') ? 'question_opening'
          : /\d/.test(opening) ? 'opening_with_a_number' : 'statement_opening_without_a_number',
        structure: lines.length === 1 ? 'single_line' : 'multiple_lines',
        repostsPer1000Impressions: row.retweets / row.impressions * 1000,
      };
    }
    const previous = latest.get(row.xTweetId);
    // Deterministic tie-break; contradictory same-time snapshots cannot choose
    // the largest engagement just because a ledger happened to list it first.
    if (!previous || checked > previous.checked || checked === previous.checked && evidenceId < previous.evidenceId) {
      latest.set(row.xTweetId, sample);
    } else if (evidenceId === previous.evidenceId && !sample.measuredShape) {
      // Identical measurements with contradictory content or attachment metadata
      // can support a topic outcome but cannot establish a writing shape.
      delete previous.measuredShape;
    }
  }
  const samples = [...latest.values()].sort((a, b) => a.xTweetId.localeCompare(b.xTweetId));
  const baselineEvidenceIds = samples.map(row => row.evidenceId);
  const learningId = `topic-learning:${digest([EDITORIAL_TOPIC_LEARNING_VERSION,
    samples.map(row => [row.evidenceId, row.topicKey, row.weight, row.measuredShape?.hook, row.measuredShape?.structure])])}`;
  const baseline = samples.length ? samples.reduce((sum, row) => sum + row.score * row.weight, 0) / samples.reduce((sum, row) => sum + row.weight, 0) : 0;
  const grouped = new Map<string, Sample[]>();
  const canonicalGrouped = new Map<string, Sample[]>();
  for (const sample of samples) {
    if (sample.topicKey) {
      const group = grouped.get(sample.topicKey) || [];
      group.push(sample); grouped.set(sample.topicKey, group);
    }
    const canonical = editorialTopicKey(canonicalizeLearningTopic({ topic: sample.topic, content: '' }));
    if (canonical && canonical !== 'general') {
      const group = canonicalGrouped.get(canonical) || [];
      group.push(sample); canonicalGrouped.set(canonical, group);
    }
  }
  const buildTopicPriors = (sourceMap: Map<string, Sample[]>): EditorialTopicOutcomePrior[] =>
    samples.length < MINIMUM_BASELINE_POSTS ? []
      : [...sourceMap.entries()].filter(([, rows]) => rows.length >= MINIMUM_TOPIC_POSTS).map(([topicKey, rows]) => {
        const weight = rows.reduce((sum, row) => sum + row.weight, 0);
        const total = rows.reduce((sum, row) => sum + row.score * row.weight, 0);
        const breakoutRate = rows.reduce((sum, row) => sum + (reachesBreakoutPercentile(row.score, humanBaseline.p90) ? row.weight : 0), 0) / weight;
        const smoothed = (total + baseline * PRIOR_POSTS) / (weight + PRIOR_POSTS);
        const confidence = weight / (weight + PRIOR_POSTS);
        // Smoothing already shrinks sparse data toward the account baseline.
        // Keep topic outcomes subordinate to author fit and current evidence.
        const adjustment = Math.max(-MAXIMUM_ADJUSTMENT, Math.min(MAXIMUM_ADJUSTMENT,
          Math.log2((smoothed + 1) / (baseline + 1)) * .18 + confidence * (breakoutRate - .1) * .15));
        const evidenceIds = rows.map(row => row.evidenceId);
        const spreadEvidence = compareWritingShapes(rows);
        return { id: `topic-prior:${digest([EDITORIAL_TOPIC_LEARNING_VERSION, topicKey, learningId, evidenceIds])}`,
          topic: [...rows].sort((a, b) => b.checked - a.checked || a.evidenceId.localeCompare(b.evidenceId))[0].topic,
          topicKey, sampleCount: rows.length, baselinePostCount: samples.length, baselineEngagement: round(baseline),
          observedEngagement: round(total / weight), breakoutRate: round(breakoutRate), humanPosts: rows.filter(row => row.weight > 1).length, smoothedEngagement: round(smoothed), confidence: round(confidence),
          adjustment: round(adjustment), evidenceIds, xTweetIds: rows.map(row => row.xTweetId),
          ...(spreadEvidence.length ? { spreadEvidence } : {}),
          latestMeasuredAt: [...rows].sort((a, b) => b.checked - a.checked)[0].checkedAt };
      }).sort((a, b) => b.adjustment - a.adjustment || a.topicKey.localeCompare(b.topicKey));
  const topics = buildTopicPriors(grouped);
  const canonicalTopics = buildTopicPriors(canonicalGrouped);
  return { version: EDITORIAL_TOPIC_LEARNING_VERSION,
    id: learningId,
    generatedAt: new Date(now).toISOString(), windowDays: WINDOW_DAYS, minimumMatureHours: MINIMUM_MATURE_HOURS,
    baseline: { postCount: samples.length, meanEngagement: round(baseline), evidenceIds: baselineEvidenceIds },
    topics,
    ...(canonicalTopics.length ? { canonicalTopics } : {}) };
}

/** Apply only to a topic already established by the ordinary account selector. */
export function editorialTopicOutcomePriorFor(learning: EditorialTopicOutcomeLearning | null | undefined,
  topic: string, recentlyCommitted = false): EditorialTopicOutcomePrior | undefined {
  if (learning?.version !== EDITORIAL_TOPIC_LEARNING_VERSION || learning.baseline.postCount < MINIMUM_BASELINE_POSTS) return undefined;
  const exactKey = editorialTopicKey(topic);
  const canonicalKey = editorialTopicKey(canonicalizeLearningTopic({ topic, content: '' }));
  const hasCanonical = Boolean(canonicalKey && canonicalKey !== 'general');
  const prior = (exactKey !== canonicalKey ? learning.topics.find(row => row.topicKey === exactKey) : undefined)
    || (hasCanonical
      ? (learning.canonicalTopics?.find(row => row.topicKey === canonicalKey)
        || learning.topics.find(row => row.topicKey === canonicalKey))
      : learning.topics.find(row => row.topicKey === exactKey));
  if (!prior || prior.sampleCount < MINIMUM_TOPIC_POSTS || !Number.isFinite(prior.adjustment)) return undefined;
  const adjustment = Math.max(-MAXIMUM_ADJUSTMENT, Math.min(MAXIMUM_ADJUSTMENT, prior.adjustment));
  return { ...prior, evidenceIds: [...prior.evidenceIds], xTweetIds: [...prior.xTweetIds],
    adjustment, ...(recentlyCommitted && adjustment > 0
      ? { adjustment: 0, positiveBoostSuppressed: 'recently_committed' as const } : {}) };
}
