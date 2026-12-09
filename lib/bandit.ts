import { buildHumanBaseline, latestMatureMeasurements, logLift, measuredSpreadLift, reachesBreakoutPercentile, spreadPredictionTarget, verifiedHumanOriginal, type HumanSpreadBaseline } from './human-spread';
import { endorsementGatedSpreadEngagement } from './performance-signals';
import { seededBanditRandom, sampleBeta } from './bandit-sampling';
import type {
  ContentSourceLane,
  FeedbackEntry,
  LearningSignal,
  LearningSignalType,
  OutcomeEpisode,
  Tweet,
  TweetPerformance,
  TweetHookType,
  TweetSpecificityType,
  TweetStructureType,
  TweetToneType,
} from './types';
import { buildOutcomeEpisodes } from './outcome-rewards';
import { extractCandidateFeatureTags, extractStructureType } from './tweet-features';
import { collapsePerformanceSnapshotsWithStats } from './performance-history';
import { assessHistoricalWinner, historicalPerformanceEvidenceWeight } from './winner-learning';
import { isMaturePerformance } from './performance-signals';
import { filterLearningEvidence } from './learning-evidence';
import { canonicalizeLearningTopic } from './learning-topic';
import { isPrescriptiveDraft } from './shape-signature';

export type BanditLengthBucket = 'short' | 'medium' | 'long';
export type BanditTrainingSource = 'autopilot' | 'mixed';
export type BanditArmFamily = 'format' | 'topic' | 'length' | 'hook' | 'tone' | 'specificity' | 'structure' | 'posture';

export interface BanditPriorArm {
  arm: string;
  pulls: number;
  rewardSum: number;
  failures: number;
  meanReward: number;
}

export interface BanditGlobalPrior {
  updatedAt: string;
  sourceAccounts: number;
  totalSamples: number;
  families: Partial<Record<BanditArmFamily, BanditPriorArm[]>>;
}

export interface BanditArmScore {
  arm: string;
  family: BanditArmFamily;
  pulls: number;
  localPulls: number;
  /** Weighted pulls backed by measured X performance (final-stage episodes or performance rows); approvals and thumbs never count here. Optional only so hand-built arms elsewhere stay valid; buildArmScores always sets it. */
  outcomePulls?: number;
  globalPulls: number;
  priorPulls: number;
  successes: number;
  failures: number;
  meanReward: number;
  globalMeanReward: number;
  explorationBonus: number;
  uncertainty: number;
  alpha: number;
  beta: number;
  ucbScore: number;
  thompsonScore: number;
  breakoutPosterior?: { alpha: number; beta: number };
  hitPosterior?: { alpha: number; beta: number };
  meanLogTail?: number;
  trustFailures?: number;
  coldStart: boolean;
  source: 'local_evidence' | 'global_prior' | 'mixed';
  localShare: number;
}

export interface BanditPolicy {
  trainingSource: BanditTrainingSource;
  /** Prior across this account's originals, before conditioning on any arm. */
  accountOutcomePrior?: { samples: number; mean: number };
  totalPulls: number;
  successThreshold: number;
  globalPriorWeight: number;
  localEvidenceWeight: number;
  formatArms: BanditArmScore[];
  topicArms: BanditArmScore[];
  lengthArms: BanditArmScore[];
  hookArms: BanditArmScore[];
  toneArms: BanditArmScore[];
  specificityArms: BanditArmScore[];
  structureArms: BanditArmScore[];
  postureArms?: BanditArmScore[];
  summary: string[];
  evidence?: {
    performanceRows: number;
    uniquePerformancePosts: number;
    collapsedSnapshots: number;
    operatorWrittenPosts: number;
    systemWrittenPosts: number;
    qualityDiscountedSystemPosts: number;
  };
}

interface BanditObservation {
  family: BanditArmFamily;
  arm: string;
  reward: number;
  weight: number;
  /** One evidence event (episode, performance row, feedback entry) fans out to up to seven family observations; this id groups them. */
  eventId: string;
  /** True when the reward is derived from measured X performance rather than operator approval/thumbs alone. */
  outcomeBacked: boolean;
  spread?: number;
  trustFailure?: boolean;
}

interface BuildBanditPolicyOptions {
  performanceHistory: TweetPerformance[];
  feedback: FeedbackEntry[];
  signals: LearningSignal[];
  allTweets: Tweet[];
  allowedFormats: string[];
  candidateTopics: string[];
  baseline?: { avgLikes: number; avgRetweets: number } | null;
  globalPrior?: BanditGlobalPrior | null;
  seed?: number | string;
  random?: () => number;
  complaintXTweetIds?: string[];
}

const DEFAULT_MEAN_REWARD = 0.52;
const DEFAULT_PRIOR_PULLS = 2;
const GLOBAL_PRIOR_CAP = 16;
const BANDIT_HALF_LIFE_DAYS = 21;
// Final-stage (performance-backed) episode rewards blend the immediate and
// delayed components so operator approval cannot erase a measured audience miss.
const FINAL_STAGE_IMMEDIATE_WEIGHT = 0.05;
const FINAL_STAGE_DELAYED_WEIGHT = 0.95;
const LEGACY_DELAYED_REWARD_SCALE = 0.8;
const BANDIT_FAILURE_REWARD = 0.35;
const EXPLOIT_LESSON_MIN_OUTCOME_PULLS = 3;
const EXPLOIT_LESSON_MIN_MEAN_REWARD = 0.55;
// A feedback entry is skipped when the same tweet's episode already carries
// the signal that recorded the same click, so one operator decision is
// observed once (episode wins). Entries for hard-deleted tweets, or whose
// episode lacks a matching signal, are still observed.
const FEEDBACK_COVERING_SIGNALS: Record<FeedbackEntry['rating'], LearningSignalType[]> = {
  down: ['deleted_from_x', 'deleted_from_queue', 'taste_less_like_this'],
  up: ['taste_more_like_this', 'approved_without_edit'],
};
const ALL_HOOKS: TweetHookType[] = ['question', 'bold_claim', 'data_point', 'story', 'observation', 'contrarian', 'listicle', 'callout', 'prediction', 'confession', 'how_to'];
const ALL_TONES: TweetToneType[] = ['sarcastic', 'earnest', 'analytical', 'provocative', 'educational', 'casual', 'urgent', 'playful'];
const ALL_SPECIFICITY: TweetSpecificityType[] = ['abstract', 'concrete', 'data_driven', 'tactical', 'story_led'];
const ALL_STRUCTURES: TweetStructureType[] = ['single_punch', 'stacked_lines', 'argument', 'story_arc', 'list', 'question_led', 'comparison', 'manifesto'];

const POSTURES = ['civilizational_bet', 'status_takedown', 'one_liner', 'dinner_provocation', 'named_conviction', 'question', 'high_voltage_shitpoast', 'personal_wishlist', 'short_punch'];

function observedPosture(row: { posture?: string; styleMode?: string; content?: string; format?: string } | undefined) {
  if (!row) return undefined;
  if (row.styleMode === 'shitpoast') return 'high_voltage_shitpoast';
  if (row.posture && POSTURES.includes(row.posture)) return row.posture;
  const text = row.content?.trim() || '';
  if (text && isPrescriptiveDraft(text)) return 'personal_wishlist';
  if (row.format === 'question' || text.endsWith('?')) return 'question';
  if (text && text.length < 140 && !text.includes('\n')) return 'one_liner';
  return undefined;
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function recencyWeight(ts: string, asOf: number): number {
  const ageMs = Math.max(0, asOf - Date.parse(ts));
  const ageDays = ageMs / (24 * 60 * 60 * 1000);
  return Math.pow(0.5, ageDays / BANDIT_HALF_LIFE_DAYS);
}

function sourceSignalWeight(source: TweetPerformance['source']): number {
  if (source === 'manual') return 2;
  if (source === 'timeline') return 1.25;
  return 1;
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value) && value !== 'unknown'))];
}

function sortExploit(arms: BanditArmScore[]): BanditArmScore[] {
  return [...arms].sort((a, b) =>
    b.meanReward - a.meanReward ||
    b.localShare - a.localShare ||
    b.thompsonScore - a.thompsonScore ||
    a.arm.localeCompare(b.arm)
  );
}

function sortExplore(arms: BanditArmScore[]): BanditArmScore[] {
  return [...arms].sort((a, b) =>
    b.uncertainty - a.uncertainty ||
    Number(b.coldStart) - Number(a.coldStart) ||
    b.thompsonScore - a.thompsonScore ||
    a.arm.localeCompare(b.arm)
  );
}

function sortCaution(arms: BanditArmScore[]): BanditArmScore[] {
  return [...arms].sort((a, b) =>
    b.failures - a.failures ||
    a.meanReward - b.meanReward ||
    a.arm.localeCompare(b.arm)
  );
}

export function getLengthBucketFromText(content: string): BanditLengthBucket {
  const length = content.length;
  if (length < 200) return 'short';
  if (length < 500) return 'medium';
  return 'long';
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function canonicalizeTopicArmKey(topic: string | null | undefined, content?: string | null): string {
  const trimmed = topic?.trim() || '';
  const rawLower = trimmed.toLowerCase();
  if ((!trimmed || rawLower === 'unknown') && !content?.trim()) return '';
  const canonical = canonicalizeLearningTopic({ topic: trimmed || 'general', content: content || '' });
  if (canonical !== 'general') return canonical;
  return trimmed && rawLower !== 'unknown' ? rawLower : 'general';
}

function buildFamilyObservation(
  family: BanditArmFamily,
  arm: string | null | undefined,
  reward: number,
  weight: number,
  event: Pick<BanditObservation, 'eventId' | 'outcomeBacked' | 'spread' | 'trustFailure'>,
  content?: string | null,
): BanditObservation | null {
  const normalized = family === 'topic' ? canonicalizeTopicArmKey(arm, content) : arm?.trim();
  if (!normalized || normalized === 'unknown') return null;
  return { family, arm: normalized, reward, weight, ...event };
}

/**
 * Maps an outcome episode onto the bandit's [0.02, 0.98] reward scale.
 * Immediate-stage episodes (no performance yet) keep the additive total.
 * Final-stage episodes let the measured outcome dominate so flops on approved
 * posts fall at or below the failure threshold and strong lifts land near the
 * top. An explicit operator rejection (live deletion, "less like this") caps
 * the reward: it is the terminal verdict on the post, and the approval that
 * preceded it must not outvote it now that the paired feedback entry is no
 * longer observed separately.
 */
export function episodeBanditReward(episode: Pick<OutcomeEpisode, 'stage' | 'reward'>): number {
  const { reward, stage } = episode;
  const delayed = reward.observedSpreadLift === undefined
    ? clamp(reward.delayedTotal / LEGACY_DELAYED_REWARD_SCALE, -1, 1)
    : reward.delayedTotal;
  const base = stage === 'final'
    ? (FINAL_STAGE_IMMEDIATE_WEIGHT * reward.immediateTotal)
      + (FINAL_STAGE_DELAYED_WEIGHT * delayed)
    : reward.total;
  const capped = reward.deletionPenalty < 0 ? Math.min(base, reward.deletionPenalty) : base;
  return clamp((clamp(capped, -1, 1) + 1) / 2, 0.02, 0.98);
}

function collectEpisodeObservations(
  episodes: OutcomeEpisode[],
  allTweets: Tweet[],
  performanceHistory: TweetPerformance[], reference: HumanSpreadBaseline, complaints: Set<string>, asOf: number,
): BanditObservation[] {
  const tweetById = new Map(allTweets.map((tweet) => [String(tweet.id), tweet]));
  const performanceByTweetId = new Map(performanceHistory.filter((entry) => entry.tweetId).map((entry) => [String(entry.tweetId), entry]));
  const performanceByXId = new Map(performanceHistory.filter((entry) => entry.xTweetId).map((entry) => [String(entry.xTweetId), entry]));
  const observations: BanditObservation[] = [];

  for (const episode of episodes) {
    const tweet = tweetById.get(String(episode.tweetId));
    const historicalEntry = performanceByTweetId.get(String(episode.tweetId))
      || (episode.xTweetId ? performanceByXId.get(String(episode.xTweetId)) : null);
    const reward = episodeBanditReward(episode);
    // Applied symmetrically to wins and losses: discounting only wins made
    // pattern-flagged styles unlearnable even when they kept outperforming.
    const qualityEvidenceWeight = historicalEntry
      ? historicalPerformanceEvidenceWeight(historicalEntry)
      : 1;
    const weight = recencyWeight(episode.observedAt, asOf)
      * (episode.stage === 'final' ? 1.1 : 0.9)
      * qualityEvidenceWeight;
    const length = getLengthBucketFromText(tweet?.content || '');
    const tags = episode.featureTags;
    const event = { eventId: `episode:${episode.tweetId}`, outcomeBacked: episode.stage === 'final',
      trustFailure: episode.signals.some(signal => signal === 'deleted_from_x' || signal === 'deleted_from_queue')
        || complaints.has(episode.xTweetId || ''),
      spread: historicalEntry && episode.stage === 'final' ? endorsementGatedSpreadEngagement(historicalEntry, reference) : undefined };

    observations.push(
      buildFamilyObservation('posture', observedPosture(tweet) || observedPosture(historicalEntry), reward, weight, event),
      buildFamilyObservation('format', episode.format, reward, weight, event),
      buildFamilyObservation('topic', episode.topic, reward, weight, event, tweet?.content),
      buildFamilyObservation('length', length, reward, weight, event),
      buildFamilyObservation('hook', tags.hook, reward, weight, event),
      buildFamilyObservation('tone', tags.tone, reward, weight, event),
      buildFamilyObservation('specificity', tags.specificity, reward, weight, event),
      buildFamilyObservation('structure', tags.structure, reward, weight, event),
    );
  }

  return observations.filter((entry): entry is BanditObservation => Boolean(entry));
}

function collectFallbackPerformanceObservations(
  performanceHistory: TweetPerformance[],
  coveredTweetIds: Set<string>,
  reference: HumanSpreadBaseline, complaints: Set<string>, asOf: number,
): BanditObservation[] {
  const observations: BanditObservation[] = [];

  for (const entry of performanceHistory) {
    if (!isMaturePerformance(entry)) continue;
    if (entry.tweetId && coveredTweetIds.has(String(entry.tweetId))) continue;
    const reward = clamp(.5 + .48 * Math.tanh(measuredSpreadLift(entry, reference)));
    const qualityEvidenceWeight = historicalPerformanceEvidenceWeight(entry);
    const weight = recencyWeight(entry.checkedAt, asOf)
      * sourceSignalWeight(entry.source)
      * qualityEvidenceWeight;
    const featureTags = extractCandidateFeatureTags(entry.content, {
      topic: entry.topic,
      thesisHint: entry.thesis,
    });
    const structure = entry.structure || extractStructureType(entry.content);
    const event = { eventId: `performance:${entry.xTweetId || entry.tweetId}`, outcomeBacked: true,
      spread: endorsementGatedSpreadEngagement(entry, reference), trustFailure: complaints.has(entry.xTweetId) };

    observations.push(
      buildFamilyObservation('posture', observedPosture(entry), reward, weight, event),
      buildFamilyObservation('format', entry.format, reward, weight, event),
      buildFamilyObservation('topic', entry.topic, reward, weight, event, entry.content),
      buildFamilyObservation('length', getLengthBucketFromText(entry.content), reward, weight, event),
      buildFamilyObservation('hook', entry.hook || featureTags.hook, reward, weight, event),
      buildFamilyObservation('tone', entry.tone || featureTags.tone, reward, weight, event),
      buildFamilyObservation('specificity', entry.specificity || featureTags.specificity, reward, weight, event),
      buildFamilyObservation('structure', structure, reward, weight, event),
    );
  }

  return observations.filter((entry): entry is BanditObservation => Boolean(entry));
}

function collectFeedbackObservations(
  feedback: FeedbackEntry[],
  allTweets: Tweet[],
  episodeSignalsByTweetId: Map<string, Set<LearningSignalType>>, asOf: number,
): BanditObservation[] {
  const tweetById = new Map(allTweets.map((tweet) => [String(tweet.id), tweet]));
  const observations: BanditObservation[] = [];

  feedback.forEach((entry, index) => {
    if (entry.rating !== 'down' && entry.rating !== 'up') return;
    // Live deletions and taste calibration write a feedback entry AND a
    // learning signal while the Tweet survives, so the episode already
    // observes that click; observing the entry too counted it twice.
    const episodeSignals = entry.tweetId ? episodeSignalsByTweetId.get(String(entry.tweetId)) : undefined;
    if (episodeSignals && FEEDBACK_COVERING_SIGNALS[entry.rating].some((signal) => episodeSignals.has(signal))) return;
    // A queue rejection hard-deletes the Tweet record, and first-batch
    // preview thumbs are saved without a tweetId at all. Both previously
    // dropped the operator's vote here entirely. The feedback entry keeps
    // the draft text, so style arms can still be observed from it; only
    // format/topic (not derivable from text alone) are skipped when no
    // Tweet record is found.
    const tweet = entry.tweetId ? tweetById.get(String(entry.tweetId)) : undefined;
    const content = tweet?.content || entry.tweetText || '';
    if (!content.trim()) return;
    // Thumbs-up is observed too: without it the bandit only ever learned what
    // the operator disliked and had no direct signal about what they endorsed.
    // Positive votes carry slightly less weight than negative ones because an
    // approval is cheaper to give than a rejection.
    const weight = recencyWeight(entry.generatedAt, asOf)
      * (entry.userProvidedReason ? 1.2 : 1)
      * (entry.rating === 'up' ? 0.85 : 1);
    const reward = entry.rating === 'up' ? 0.9 : 0.02;
    const featureTags = tweet?.featureTags || extractCandidateFeatureTags(content, {
      topic: tweet?.topic,
      thesisHint: tweet?.thesis,
    });
    const event = { eventId: `feedback:${index}`, outcomeBacked: false, trustFailure: entry.rating === 'down' && entry.source === 'queue_delete' };
    const feedbackTopic = tweet?.topic || entry.topic;
    observations.push(
      buildFamilyObservation('format', tweet?.format || entry.format, reward, weight, event),
      buildFamilyObservation('topic', feedbackTopic, reward, weight, event, feedbackTopic ? content : undefined),
      buildFamilyObservation('length', getLengthBucketFromText(content), reward, weight, event),
      buildFamilyObservation('hook', featureTags.hook, reward, weight, event),
      buildFamilyObservation('tone', featureTags.tone, reward, weight, event),
      buildFamilyObservation('specificity', featureTags.specificity, reward, weight, event),
      buildFamilyObservation('structure', featureTags.structure, reward, weight, event),
    );
  });

  return observations.filter((entry): entry is BanditObservation => Boolean(entry));
}

export interface TopicBanditSignal {
  topic: string;
  /** Bounded [-1, 1] measured exploit lift from mature topic outcomes. */
  prior: number;
  /** Bounded [0, 0.24] UCB-style exploration upside for under-tested topics. */
  explorationBonus: number;
  pulls: number;
  outcomePulls: number;
  meanReward: number | null;
  ucbScore: number;
  underTested: boolean;
}

function matchTopicArm(arms: BanditArmScore[], topic: string): BanditArmScore | undefined {
  const normalized = topic.trim().toLowerCase();
  if (!normalized || arms.length === 0) return undefined;
  const exact = arms.find((entry) => entry.arm.trim().toLowerCase() === normalized);
  if (exact) return exact;
  const targetCanonical = canonicalizeTopicArmKey(topic);
  if (targetCanonical) {
    const canonicalMatches = arms
      .filter((entry) => canonicalizeTopicArmKey(entry.arm) === targetCanonical)
      .sort((left, right) =>
        (right.outcomePulls || 0) - (left.outcomePulls || 0) ||
        right.pulls - left.pulls ||
        right.arm.length - left.arm.length,
      );
    if (canonicalMatches[0]) return canonicalMatches[0];
  }
  return [...arms]
    .filter((entry) => {
      const armKey = entry.arm.trim().toLowerCase();
      return armKey.length >= 4 && normalized.length >= 4 && (normalized.includes(armKey) || armKey.includes(normalized));
    })
    .sort((left, right) => (right.outcomePulls || 0) - (left.outcomePulls || 0) || right.arm.length - left.arm.length)[0];
}

/**
 * Compute exploit prior and exploration upside for a topic from the bandit's topic arms.
 */
export function scoreTopicBanditSignal(
  policy: Pick<BanditPolicy, 'topicArms'> | null | undefined,
  topic: string | null | undefined,
): TopicBanditSignal {
  const label = String(topic || '').trim();
  if (!policy || !label) {
    return {
      topic: label,
      prior: 0,
      explorationBonus: 0,
      pulls: 0,
      outcomePulls: 0,
      meanReward: null,
      ucbScore: 0.5,
      underTested: true,
    };
  }

  const match = matchTopicArm(policy.topicArms || [], label);
  if (!match) {
    const explorationBonus = 0.18;
    return {
      topic: label,
      prior: 0,
      explorationBonus,
      pulls: 0,
      outcomePulls: 0,
      meanReward: null,
      ucbScore: Number((0.5 + explorationBonus).toFixed(4)),
      underTested: true,
    };
  }

  const outcomePulls = match.outcomePulls || 0;
  const failures = match.trustFailures ?? 0;
  const underTested = outcomePulls < EXPLOIT_LESSON_MIN_OUTCOME_PULLS;
  const prior = !underTested
    ? Number((clamp((match.meanReward - 0.5) * 2, -1, 1) * Math.min(1, outcomePulls / 6)).toFixed(4))
    : failures >= 2 && match.meanReward < 0.4
      ? Number(clamp((match.meanReward - 0.5) * 1.2, -0.45, 0).toFixed(4))
      : 0;
  // Damp exploration bonus on topics with repeated rejections/failures so deleted drafts do not keep re-promoting bad topics.
  const failureDamp = Math.max(0, 1 - (failures * 0.25));
  const rawExplorationBonus = underTested
    ? clamp(Math.max(0.06, ((match.explorationBonus || 0) * 0.45) + ((EXPLOIT_LESSON_MIN_OUTCOME_PULLS - outcomePulls) * 0.04)), 0, 0.24)
    : 0;
  const explorationBonus = Number((rawExplorationBonus * failureDamp).toFixed(4));

  return {
    topic: label,
    prior,
    explorationBonus,
    pulls: match.pulls,
    outcomePulls,
    meanReward: Number(match.meanReward.toFixed(4)),
    ucbScore: Number(clamp(match.meanReward + explorationBonus, 0, 1.5).toFixed(4)),
    underTested,
  };
}

/**
 * Human-readable "what's working" lessons from arms with real local evidence,
 * for injection into the generation prompt via personalization memory. Only
 * arms with enough performance-backed pulls and an above-baseline mean reward
 * qualify: the prompt presents these as live outcome evidence, so approvals
 * and thumbs-up alone (which also raise localPulls) must never promote an
 * arm that has not yet been measured on X.
 */
export function summarizeBanditExploitLessons(
  policy: (Pick<BanditPolicy, 'formatArms' | 'hookArms' | 'toneArms' | 'structureArms'> & Partial<Pick<BanditPolicy, 'topicArms' | 'postureArms'>>) | null | undefined,
  limit = 4,
): string[] {
  if (!policy) return [];
  const families: Array<{ label: string; arms: BanditArmScore[] }> = [
    { label: 'Format', arms: policy.formatArms || [] },
    { label: 'Topic', arms: policy.topicArms || [] },
    { label: 'Posture', arms: policy.postureArms || [] },
    { label: 'Hook', arms: policy.hookArms || [] },
    { label: 'Tone', arms: policy.toneArms || [] },
    { label: 'Structure', arms: policy.structureArms || [] },
  ];
  const lessons: Array<{ line: string; strength: number }> = [];
  for (const { label, arms } of families) {
    const proven = arms
      .filter((arm) => (arm.outcomePulls || 0) >= EXPLOIT_LESSON_MIN_OUTCOME_PULLS && arm.meanReward >= EXPLOIT_LESSON_MIN_MEAN_REWARD)
      .sort((left, right) => right.meanReward - left.meanReward)[0];
    if (!proven) continue;
    const outcomePulls = proven.outcomePulls || 0;
    lessons.push({
      line: `${label} "${proven.arm}" is earning ${Math.round(proven.meanReward * 100)}% mean reward across ${Math.round(outcomePulls)} recent posts with outcome data. Lean into it when the idea fits.`,
      strength: proven.meanReward * Math.min(1, outcomePulls / 6),
    });
  }
  return lessons
    .sort((left, right) => right.strength - left.strength)
    .slice(0, limit)
    .map((lesson) => lesson.line);
}

export interface LearnedArmPrior {
  /**
   * Bounded [-1, 1]. Positive means this account's own measured posts on these
   * arms beat its baseline; zero means no arm carried enough outcome evidence.
   */
  prior: number;
  /** Families that contributed measured evidence; zero means a neutral prior. */
  evidenceArms: number;
  /** Which families contributed, so the adjustment stays explainable. */
  families: BanditArmFamily[];
}

/**
 * How this account's own measured outcomes read on a draft's arms.
 *
 * Only arms with enough performance-backed pulls contribute, so an arm the
 * operator has merely approved — or one the account has never tested — scores
 * neutral rather than negative. Exploration therefore costs a draft nothing:
 * a cold arm carries no evidence instead of a penalty. Each contribution is
 * scaled by how much evidence stands behind it, so three measured posts nudge
 * ordering less than a dozen do.
 */
export function scoreLearnedArmPrior(
  policy: (Pick<BanditPolicy, 'formatArms' | 'hookArms' | 'toneArms' | 'structureArms'> & Partial<Pick<BanditPolicy, 'topicArms' | 'postureArms'>>) | null | undefined,
  tags: {
    format?: string | null;
    posture?: string | null;
    topic?: string | null;
    hook?: string | null;
    tone?: string | null;
    structure?: string | null;
  },
): LearnedArmPrior {
  if (!policy) return { prior: 0, evidenceArms: 0, families: [] };
  const lookups: Array<{ family: BanditArmFamily; arms: BanditArmScore[]; tag: string | null | undefined }> = [
    { family: 'format', arms: policy.formatArms || [], tag: tags.format },
    { family: 'posture', arms: policy.postureArms || [], tag: tags.posture },
    { family: 'topic', arms: policy.topicArms || [], tag: tags.topic },
    { family: 'hook', arms: policy.hookArms || [], tag: tags.hook },
    { family: 'tone', arms: policy.toneArms || [], tag: tags.tone },
    { family: 'structure', arms: policy.structureArms || [], tag: tags.structure },
  ];

  const signals: number[] = [];
  const families: BanditArmFamily[] = [];
  for (const { family, arms, tag } of lookups) {
    if (!tag) continue;
    const match = family === 'topic'
      ? matchTopicArm(arms, tag)
      : arms.find((entry) => entry.arm === tag);
    const outcomePulls = match?.outcomePulls || 0;
    if (!match || outcomePulls < EXPLOIT_LESSON_MIN_OUTCOME_PULLS) continue;
    // meanReward is centered on 0.5, so this maps an arm that matches the
    // account baseline to 0 and only real over/under-performance moves it.
    const centered = clamp((match.meanReward - 0.5) * 2, -1, 1);
    signals.push(centered * Math.min(1, outcomePulls / 6));
    families.push(family);
  }

  if (signals.length === 0) return { prior: 0, evidenceArms: 0, families: [] };
  const prior = signals.reduce((sum, value) => sum + value, 0) / signals.length;
  return {
    prior: Number(clamp(prior, -1, 1).toFixed(4)),
    evidenceArms: signals.length,
    families,
  };
}

/**
 * True when the arm lacks meaningful local outcome evidence. Used to flag
 * exploration holdouts: drafts on under-tested arms get the experimentHoldout
 * marker so the reward path shields them from lift punishment while the
 * learning loop gathers the data it is missing.
 */
export function isUnderTestedBanditArm(
  policy: Pick<BanditPolicy, 'formatArms' | 'hookArms'> | null | undefined,
  family: 'format' | 'hook',
  arm: string | null | undefined,
): boolean {
  if (!policy || !arm) return false;
  const arms = family === 'format' ? policy.formatArms : policy.hookArms;
  const match = (arms || []).find((entry) => entry.arm === arm);
  return Boolean(match && (match.coldStart || match.localPulls < 3));
}

function buildPriorLookup(prior: BanditGlobalPrior | null | undefined, family: BanditArmFamily): Map<string, BanditPriorArm> {
  return new Map((prior?.families[family] || []).map((entry) => [entry.arm, entry]));
}

function buildArmScores(
  family: BanditArmFamily, candidates: string[], observations: BanditObservation[],
  globalPrior: BanditGlobalPrior | null | undefined, reference: HumanSpreadBaseline, random: () => number,
): BanditArmScore[] {
  const priorLookup = buildPriorLookup(globalPrior, family);
  const empty = () => ({ pulls: 0, outcomePulls: 0, rewardSum: 0, failures: 0, measured: 0, breakouts: 0, hits: 0, tail: 0, trust: 0 });
  const grouped = new Map(candidates.map(candidate => [candidate, empty()]));
  for (const observation of observations) {
    if (observation.family !== family) continue;
    const current = grouped.get(observation.arm) || empty();
    const w = observation.weight;
    current.pulls += w;
    if (observation.outcomeBacked) current.outcomePulls += w;
    current.rewardSum += observation.reward * w;
    if (observation.reward <= BANDIT_FAILURE_REWARD) current.failures += w; // diagnostic only
    if (observation.trustFailure) current.trust += w;
    if (observation.spread !== undefined) {
      current.measured += w;
      if (reachesBreakoutPercentile(observation.spread, reference.p90)) current.breakouts += w;
      if (observation.spread >= reference.p50) current.hits += w;
      current.tail += Math.max(0, logLift(observation.spread, reference.p50)) * w;
    }
    grouped.set(observation.arm, current);
  }

  return [...grouped.entries()]
    .map(([arm, local]) => {
      const priorArm = priorLookup.get(arm);
      const globalPulls = Math.min(GLOBAL_PRIOR_CAP, priorArm?.pulls || 0);
      const priorPulls = DEFAULT_PRIOR_PULLS + (globalPulls * 0.45);
      const globalMeanReward = priorArm?.meanReward ?? DEFAULT_MEAN_REWARD;
      const alpha = 1 + local.rewardSum + (globalMeanReward * priorPulls);
      const beta = 1 + Math.max(0, local.pulls - local.rewardSum) + ((1 - globalMeanReward) * priorPulls);
      const breakoutPosterior = { alpha: .5 + local.breakouts, beta: 4.5 + local.measured - local.breakouts };
      const hitPosterior = { alpha: 1 + local.hits, beta: 1 + local.measured - local.hits };
      const meanLogTail = local.tail / (local.measured + 2);
      const posteriorMean = (p: { alpha: number; beta: number }) => p.alpha / (p.alpha + p.beta);
      const legacyMean = alpha / (alpha + beta);
      const extrapolate = (breakout: number, hit: number) => clamp(legacyMean * .32 + .34 + .62 * (breakout - .10)
        + .10 * (hit - .5) + .14 * Math.log1p(meanLogTail) - .4 * local.trust / (local.pulls + priorPulls));
      const meanReward = extrapolate(posteriorMean(breakoutPosterior), posteriorMean(hitPosterior));
      const uncertainty = Math.sqrt(alpha * beta / ((alpha + beta) ** 2 * (alpha + beta + 1)));
      const explorationBonus = uncertainty * (local.pulls === 0 ? 1.25 : 1);
      const thompsonScore = extrapolate(sampleBeta(breakoutPosterior.alpha, breakoutPosterior.beta, random),
        sampleBeta(hitPosterior.alpha, hitPosterior.beta, random));
      const localShare = local.pulls / Math.max(local.pulls + priorPulls, 1);
      const source: BanditArmScore['source'] =
        local.pulls <= 0.2
          ? 'global_prior'
          : globalPulls > 0
            ? 'mixed'
            : 'local_evidence';

      return {
        arm,
        family,
        pulls: Number(local.pulls.toFixed(3)),
        localPulls: Number(local.pulls.toFixed(3)),
        outcomePulls: Number(local.outcomePulls.toFixed(3)),
        globalPulls: Number(globalPulls.toFixed(3)),
        priorPulls: Number(priorPulls.toFixed(3)),
        successes: Number(local.rewardSum.toFixed(3)),
        failures: Number(local.failures.toFixed(3)),
        meanReward: Number(meanReward.toFixed(4)),
        globalMeanReward: Number(globalMeanReward.toFixed(4)),
        explorationBonus: Number(explorationBonus.toFixed(4)),
        uncertainty: Number(uncertainty.toFixed(4)),
        alpha: Number(alpha.toFixed(4)),
        beta: Number(beta.toFixed(4)),
        ucbScore: Number((meanReward + explorationBonus).toFixed(4)), breakoutPosterior, hitPosterior, meanLogTail, trustFailures: local.trust,
        thompsonScore: Number(thompsonScore.toFixed(4)),
        coldStart: local.pulls === 0,
        source,
        localShare: Number(localShare.toFixed(4)),
      };
    })
    .sort((a, b) =>
      b.thompsonScore - a.thompsonScore ||
      b.meanReward - a.meanReward ||
      a.arm.localeCompare(b.arm)
    );
}

function toCandidateList(values: Array<string | null | undefined>): string[] {
  return unique(values);
}

export function buildBanditPolicy({
  performanceHistory,
  feedback,
  signals,
  allTweets,
  allowedFormats,
  candidateTopics,
  baseline,
  globalPrior, seed, random = seed === undefined ? Math.random : seededBanditRandom(seed), complaintXTweetIds = [],
}: BuildBanditPolicyOptions): BanditPolicy {
  ({ signals, feedback } = filterLearningEvidence(signals, feedback, allTweets));
  const now = Date.now();
  const observed = performanceHistory.filter(row => Date.parse(row.checkedAt) <= now);
  // Decay as of the UTC day and the newest real observation. Re-reading unchanged evidence cannot move a seeded arm.
  const utcDayStart = Math.floor(now / 86_400_000) * 86_400_000;
  const asOf = seed === undefined ? now : observed.reduce((latest, row) => Math.max(latest, Date.parse(row.checkedAt)), utcDayStart);
  const collapsed = collapsePerformanceSnapshotsWithStats(observed);
  const matureHistory = latestMatureMeasurements(observed, asOf);
  const reference = buildHumanBaseline(matureHistory, asOf, baseline);
  const complaints = new Set(complaintXTweetIds);
  const autopilotHistory = matureHistory.filter((entry) => entry.source === 'autopilot');
  const operatorHistory = matureHistory.filter((entry) => entry.source !== 'autopilot');
  const generatedOriginals = autopilotHistory.filter(row => !row.referenceType && !row.followupForTweetId);
  const priorOriginals = generatedOriginals.length ? generatedOriginals : operatorHistory.filter(verifiedHumanOriginal);
  const priorTotal = priorOriginals.reduce((sum, row) => sum + spreadPredictionTarget(measuredSpreadLift(row, reference)), 0);
  const trainingHistory = operatorHistory.length > 0
    ? matureHistory
    : autopilotHistory.length >= 10
      ? autopilotHistory
      : matureHistory;
  const trainingSource: BanditTrainingSource = operatorHistory.length === 0 && autopilotHistory.length >= 10 ? 'autopilot' : 'mixed';
  const qualityDiscountedSystemHistory = autopilotHistory.filter((entry) =>
    assessHistoricalWinner(entry).evidenceWeight < 1
  );

  const scoreThreshold = median(trainingHistory.map((entry) => entry.likes + (entry.retweets * 2) + (entry.replies * 1.5)));
  const baselineScore = baseline ? Math.max(1, baseline.avgLikes + (baseline.avgRetweets * 2)) : 0;
  const successThreshold = Math.max(1, scoreThreshold || 0, baselineScore);

  const episodes = buildOutcomeEpisodes({
    agentId: allTweets[0]?.agentId || 'agent',
    tweets: allTweets,
    signals,
    performanceHistory: observed,
    baseline, now: asOf,
  });
  // Every tweet with an episode is covered: its performance lift is already
  // inside the episode reward. Excluding manual tweets here double-counted
  // the identical outcome (episode + x2-weighted fallback observation) and,
  // because the fallback re-extracts feature tags from posted text, could
  // train different arms with the same outcome. Manual emphasis still
  // applies via sourceSignalWeight for rows with no episode (e.g. timeline
  // imports predating Clawfable).
  const coveredTweetIds = new Set(episodes.map((episode) => String(episode.tweetId)));
  const episodeSignalsByTweetId = new Map(episodes.map((episode) => [String(episode.tweetId), new Set(episode.signals)]));
  const observations = [
    ...collectEpisodeObservations(episodes, allTweets, matureHistory, reference, complaints, asOf),
    ...collectFallbackPerformanceObservations(matureHistory, coveredTweetIds, reference, complaints, asOf),
    ...collectFeedbackObservations(feedback, allTweets, episodeSignalsByTweetId, asOf),
  ];
  // Each event fans out to up to seven family observations; the learning tab
  // reads totalPulls as "how many things has the bandit seen", so count events.
  const totalPulls = new Set(observations.map((observation) => observation.eventId)).size;

  const formatCandidates = toCandidateList([...allowedFormats, ...trainingHistory.map((entry) => entry.format)]);
  const topicCandidates = toCandidateList([
    ...candidateTopics.map((topic) => canonicalizeTopicArmKey(topic)),
    ...trainingHistory.map((entry) => canonicalizeTopicArmKey(entry.topic, entry.content)),
  ]);
  const lengthCandidates: BanditLengthBucket[] = ['short', 'medium', 'long'];
  const hookCandidates = toCandidateList([...ALL_HOOKS, ...trainingHistory.map((entry) => entry.hook)]);
  const toneCandidates = toCandidateList([...ALL_TONES, ...trainingHistory.map((entry) => entry.tone)]);
  const specificityCandidates = toCandidateList([...ALL_SPECIFICITY, ...trainingHistory.map((entry) => entry.specificity)]);
  const structureCandidates = toCandidateList([...ALL_STRUCTURES, ...trainingHistory.map((entry) => entry.structure || extractStructureType(entry.content))]);

  const formatArms = buildArmScores('format', formatCandidates, observations, globalPrior, reference, random);
  const topicArms = buildArmScores('topic', topicCandidates, observations, globalPrior, reference, random);
  const lengthArms = buildArmScores('length', lengthCandidates, observations, globalPrior, reference, random);
  const hookArms = buildArmScores('hook', hookCandidates, observations, globalPrior, reference, random);
  const toneArms = buildArmScores('tone', toneCandidates, observations, globalPrior, reference, random);
  const specificityArms = buildArmScores('specificity', specificityCandidates, observations, globalPrior, reference, random);
  const structureArms = buildArmScores('structure', structureCandidates, observations, globalPrior, reference, random);

  const postureArms = buildArmScores('posture', POSTURES, observations, globalPrior, reference, random);
  const allArmGroups = [formatArms, topicArms, lengthArms, hookArms, toneArms, specificityArms, structureArms, postureArms];
  const localEvidenceWeight = Number((
    allArmGroups.flat().reduce((sum, arm) => sum + arm.localShare, 0) /
    Math.max(allArmGroups.flat().length, 1)
  ).toFixed(4));
  const globalPriorWeight = Number((1 - localEvidenceWeight).toFixed(4));

  const exploitFormat = sortExploit(formatArms)[0];
  const exploreFormat = sortExplore(formatArms).find((arm) => arm.coldStart) || sortExplore(formatArms)[0];
  const exploitTopic = sortExploit(topicArms)[0];
  const exploreTopic = sortExplore(topicArms).find((arm) => arm.coldStart) || sortExplore(topicArms)[0];
  const exploitHook = sortExploit(hookArms)[0];
  const exploreHook = sortExplore(hookArms).find((arm) => arm.coldStart) || sortExplore(hookArms)[0];

  const summary = [
    `Learning evidence: ${matureHistory.length} mature unique posts (${operatorHistory.length} operator, ${autopilotHistory.length} system); ${collapsed.collapsedSnapshots} repeated checkpoints collapsed`,
    qualityDiscountedSystemHistory.length > 0
      ? `Quality-adjusted ${qualityDiscountedSystemHistory.length} system post${qualityDiscountedSystemHistory.length === 1 ? '' : 's'} with obsolete generated patterns; discount applies to wins and losses symmetrically`
      : '',
    exploitFormat ? `Exploit format: ${exploitFormat.arm} (${Math.round(exploitFormat.meanReward * 100)}% reward)` : '',
    exploitTopic ? `Exploit topic: ${exploitTopic.arm} (${Math.round(exploitTopic.meanReward * 100)}% reward)` : '',
    exploreFormat ? `Explore format: ${exploreFormat.arm}` : '',
    exploreTopic ? `Explore topic: ${exploreTopic.arm}` : '',
    exploitHook ? `Exploit hook: ${exploitHook.arm}` : '',
    exploreHook ? `Explore hook: ${exploreHook.arm}` : '',
    `Local evidence weight: ${Math.round(localEvidenceWeight * 100)}%`,
    `Global prior weight: ${Math.round(globalPriorWeight * 100)}%`,
  ].filter(Boolean);

  return {
    trainingSource,
    accountOutcomePrior: { samples: priorOriginals.length, mean: (2 + priorTotal) / (4 + priorOriginals.length) },
    totalPulls,
    successThreshold,
    globalPriorWeight,
    localEvidenceWeight,
    formatArms,
    topicArms,
    lengthArms,
    hookArms,
    toneArms,
    specificityArms,
    structureArms, postureArms,
    summary,
    evidence: {
      performanceRows: collapsed.inputRows,
      uniquePerformancePosts: matureHistory.length,
      collapsedSnapshots: collapsed.collapsedSnapshots,
      operatorWrittenPosts: operatorHistory.length,
      systemWrittenPosts: autopilotHistory.length,
      qualityDiscountedSystemPosts: qualityDiscountedSystemHistory.length,
    },
  };
}
