import type {
  CandidateFeatureTags,
  LearningSignal,
  OutcomeEpisode,
  RewardBreakdown,
  Tweet,
  TweetPerformance,
} from './types';
import { extractCandidateFeatureTags } from './tweet-features';
import { buildPerformanceSignalBaseline, computeEngagementQualitySignals, endorsementGatedSpreadEngagement, isMaturePerformance, type PerformanceSignalBaseline } from './performance-signals';
import { deriveMaturePerformanceReward } from './performance-rewards';
import { collapsePerformanceSnapshots } from './performance-history';
import { isUnverifiedRemovalSignal } from './learning-evidence';
import { assessAccountTaste, assessTechnicalCredibility } from './account-taste';

export interface EditDeltaSummary {
  summary: string;
  preferenceHints: string[];
  metadata: Record<string, string | number | boolean | null>;
  rewardDelta: number;
}

function clamp(value: number, min = -1, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

// Endorsement-gated spread engagement so lift rewards align with quality
// virality (likes/retweets/bookmarks/clean quotes) while down-weighting
// low-endorsement rage-bait replies on both sides of every comparison.
function weightedEngagement(
  entry: Pick<TweetPerformance, 'likes' | 'retweets' | 'replies' | 'quotes' | 'bookmarks' | 'impressions' | 'engagementRate'>,
  baseline?: { avgLikes?: number | null; avgRetweets?: number | null } | null,
): number {
  return endorsementGatedSpreadEngagement(entry, baseline);
}

function sameUtcHour(left: string, right: string): boolean {
  const leftDate = new Date(left);
  const rightDate = new Date(right);
  if (Number.isNaN(leftDate.getTime()) || Number.isNaN(rightDate.getTime())) return false;
  return leftDate.getUTCHours() === rightDate.getUTCHours();
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function cohortAverage(
  performance: TweetPerformance,
  history: TweetPerformance[],
  predicate: (entry: TweetPerformance) => boolean,
  baseline?: { avgLikes?: number | null; avgRetweets?: number | null } | null,
): number | null {
  const cohort = history
    .filter((entry) => entry.xTweetId !== performance.xTweetId && predicate(entry))
    .slice(0, 30)
    .map((entry) => weightedEngagement(entry, baseline));
  if (cohort.length < 3) return null;
  return Math.max(1, average(cohort));
}

function classifyLengthDirection(original: string, edited: string): 'shorter' | 'longer' | null {
  if (edited.length < original.length * 0.85) return 'shorter';
  if (edited.length > original.length * 1.15) return 'longer';
  return null;
}

export function summarizeEditDelta(original: string, edited: string): EditDeltaSummary {
  const originalTags = extractCandidateFeatureTags(original);
  const editedTags = extractCandidateFeatureTags(edited);
  const originalTaste = assessAccountTaste(original, { featureTags: originalTags });
  const editedTaste = assessAccountTaste(edited, { featureTags: editedTags });
  const originalTechnical = assessTechnicalCredibility(original);
  const editedTechnical = assessTechnicalCredibility(edited);
  const preferenceHints: string[] = [];
  const changedFeatures: string[] = [];
  const metadata: Record<string, string | number | boolean | null> = {
    originalLength: original.length,
    editedLength: edited.length,
    originalHook: originalTags.hook,
    editedHook: editedTags.hook,
    originalTone: originalTags.tone,
    editedTone: editedTags.tone,
    originalSpecificity: originalTags.specificity,
    editedSpecificity: editedTags.specificity,
    originalStructure: originalTags.structure,
    editedStructure: editedTags.structure,
    originalNativeVoiceScore: originalTaste.nativeVoiceScore,
    editedNativeVoiceScore: editedTaste.nativeVoiceScore,
    originalTechnicalCredibilityScore: originalTechnical.score,
    editedTechnicalCredibilityScore: editedTechnical.score,
    originalCringeRisk: originalTaste.cringeRisk,
    editedCringeRisk: editedTaste.cringeRisk,
    originalStatusTextureRisk: originalTaste.statusTextureRisk,
    editedStatusTextureRisk: editedTaste.statusTextureRisk,
  };

  const lengthDirection = classifyLengthDirection(original, edited);
  if (lengthDirection) {
    metadata.lengthDirection = lengthDirection;
    changedFeatures.push('length');
    preferenceHints.push(
      lengthDirection === 'shorter'
        ? 'Operators often tighten drafts before approving them.'
        : 'Operators sometimes want more developed arguments before approving.'
    );
  }

  if (originalTags.hook !== editedTags.hook) {
    metadata.hookChanged = true;
    changedFeatures.push('hook');
    preferenceHints.push(`Operators improve the opener by shifting the hook from ${originalTags.hook.replace(/_/g, ' ')} to ${editedTags.hook.replace(/_/g, ' ')}.`);
  }

  const specificityRank = { unknown: 0, abstract: 1, concrete: 2, tactical: 3, story_led: 3, data_driven: 4 } as const;
  if ((specificityRank[editedTags.specificity] || 0) > (specificityRank[originalTags.specificity] || 0)) {
    metadata.addedSpecificity = true;
    changedFeatures.push('specificity');
    preferenceHints.push('Operators add sharper specifics, evidence, or examples before approving.');
  }

  const softerTones = new Set(['earnest', 'analytical', 'casual', 'educational']);
  const sharperTones = new Set(['provocative', 'urgent', 'sarcastic']);
  if (sharperTones.has(originalTags.tone) && softerTones.has(editedTags.tone) && originalTags.tone !== editedTags.tone) {
    metadata.toneSoftened = true;
    changedFeatures.push('tone');
    preferenceHints.push('Operators soften the tone when a draft feels too performative or harsh.');
  }

  if (originalTags.structure !== editedTags.structure) {
    metadata.structureChanged = true;
    changedFeatures.push('structure');
    if (!original.includes('\n') && edited.includes('\n')) {
      metadata.addedStructure = true;
      preferenceHints.push('Line-break structure improves readability and approval odds.');
    } else {
      preferenceHints.push(`Operators reshape structure from ${originalTags.structure.replace(/_/g, ' ')} to ${editedTags.structure.replace(/_/g, ' ')} when a point needs a clearer build.`);
    }
  }

  if (originalTags.thesis !== editedTags.thesis) {
    metadata.claimSharpened = true;
    changedFeatures.push('thesis');
    preferenceHints.push('Operators sharpen the core claim when the original thesis feels fuzzy.');
  }

  if (editedTechnical.score > originalTechnical.score + 0.12) {
    metadata.addedTechnicalCredibility = true;
    changedFeatures.push('technical_credibility');
    preferenceHints.push('Operators add harder technical anchors, mechanisms, constraints, or process details before approval.');
  }

  if (editedTaste.cringeRisk < originalTaste.cringeRisk - 0.1) {
    metadata.reducedCringeRisk = true;
    changedFeatures.push('cringe_risk');
    preferenceHints.push('Operators remove generated-post cadence, generic hype, or socially unearned phrasing before approval.');
  }

  if (editedTaste.statusTextureRisk < originalTaste.statusTextureRisk - 0.08) {
    metadata.removedLowStatusTexture = true;
    changedFeatures.push('status_texture');
    preferenceHints.push('Operators replace Slack/support/workflow texture with higher-status technical or industrial proof.');
  }

  if (editedTaste.nativeVoiceScore > originalTaste.nativeVoiceScore + 0.1) {
    metadata.improvedNativeVoice = true;
    changedFeatures.push('native_voice');
    preferenceHints.push('Operators move drafts closer to native voice before approving them.');
  }

  const forbiddenPhrases = ['i think', 'in my opinion', 'here’s the thing', "here's the thing", 'the thing is'];
  if (forbiddenPhrases.some((phrase) => original.toLowerCase().includes(phrase) && !edited.toLowerCase().includes(phrase))) {
    metadata.forbiddenPhraseRemoved = true;
    changedFeatures.push('phrasing');
    preferenceHints.push('Operators strip weak throat-clearing phrases before approving.');
  }

  const ctaPattern = /\b(sign up|buy now|subscribe|dm me|join now)\b/i;
  if (ctaPattern.test(original) && !ctaPattern.test(edited)) {
    metadata.ctaRemoved = true;
    changedFeatures.push('cta');
    preferenceHints.push('Promotional CTA language lowers trust unless it is fully earned.');
  }

  metadata.changedFeatureCount = changedFeatures.length;
  metadata.changedFeatures = changedFeatures.join(',');
  metadata.preferredHook = editedTags.hook;
  metadata.preferredTone = editedTags.tone;
  metadata.preferredSpecificity = editedTags.specificity;
  metadata.preferredStructure = editedTags.structure;

  const editIntensity = Math.min(1, changedFeatures.length / 6);
  const rewardDelta = round(clamp(0.38 - (editIntensity * 0.18), 0.12, 0.38));
  const summary = preferenceHints[0] || 'Operator edited this draft before approving it.';

  return {
    summary,
    preferenceHints: preferenceHints.slice(0, 6),
    metadata,
    rewardDelta,
  };
}

function signalBaseReward(signal: LearningSignal): Partial<RewardBreakdown> {
  switch (signal.signalType) {
    case 'approved_without_edit':
      return { approval: 0.85 };
    case 'edited_before_queue':
    case 'edited_before_post': {
      const changedCount = Math.max(1, readNumber(signal.metadata?.changedFeatureCount) || 1);
      return {
        approval: 0.42,
        editBurden: -Math.min(0.24, changedCount * 0.04),
      };
    }
    case 'copied_to_clipboard':
    case 'copied_not_posted':
      return { copySignal: 0.18 };
    case 'deleted_from_queue':
      // A wholesale operator queue refresh is not a targeted editorial
      // rejection; honor the soft-archive marker so one bulk refresh does not
      // mass-punish every arm that happened to be queued.
      return { deletionPenalty: signal.metadata?.softArchive === true ? -0.2 : -0.78 };
    case 'deleted_from_x':
      return { deletionPenalty: -0.96 };
    case 'reply_generated':
      return { replyOutcome: 0.08 };
    case 'reply_rejected':
      return { replyOutcome: -0.55 };
    case 'reply_posted':
      return { replyOutcome: 0.34 };
    case 'tweet_liked':
      return {};
    case 'tweet_like_failed':
      return {};
    case 'x_post_rejected':
      return { postingOutcome: -0.72 };
    case 'x_post_succeeded':
      return { postingOutcome: 0.32 };
    case 'taste_more_like_this':
      return { approval: 0.46 };
    case 'taste_less_like_this':
      return { deletionPenalty: -0.52 };
    case 'taste_calibration_edit':
      return { approval: 0.22, editBurden: -0.08 };
    default:
      return {};
  }
}

// Fast approval is weak positive evidence of instant resonance; slow approval
// is not negative evidence of anything. The old negative tail (-0.06/-0.12
// past 4h/12h) taught the system to prefer instantly-familiar drafts over
// ones worth deliberating on — an approval after thought is still an approval.
function latencyReward(signal: LearningSignal): number {
  const mins = readNumber(signal.metadata?.timeToApprovalMins);
  if (mins === null || mins < 0) return 0;
  if (mins <= 15) return 0.12;
  if (mins <= 60) return 0.06;
  return 0;
}

export function computePerformanceLiftReward(
  performance: TweetPerformance | undefined,
  baseline?: { avgLikes: number; avgRetweets: number } | null,
  history: TweetPerformance[] = [],
  collapsedMatureHistory?: TweetPerformance[],
): number {
  if (!performance || !isMaturePerformance(performance)) return 0;
  history = collapsedMatureHistory ?? collapsePerformanceSnapshots(history).filter(isMaturePerformance);
  // The account baseline must live on the same spread-weighted scale as
  // weightedEngagement. With enough history, derive it directly from history
  // (identical function on both sides). Otherwise, uplift the like/retweet
  // baseline by a conservative factor standing in for the reply/quote/bookmark
  // terms it cannot see — without this, a median post reads as a large
  // positive lift and the bandit's failure signal goes dead.
  const historyBaselineSample = history
    .filter((entry) => entry.xTweetId !== performance.xTweetId)
    .slice(0, 40);
  const histAvgLikes = historyBaselineSample.length >= 3
    ? Math.max(1, average(historyBaselineSample.map((entry) => entry.likes)))
    : Math.max(1, baseline?.avgLikes ?? 10);
  const histAvgRetweets = historyBaselineSample.length >= 3
    ? Math.max(1, average(historyBaselineSample.map((entry) => entry.retweets)))
    : Math.max(1, baseline?.avgRetweets ?? 2);
  const qualityBaseline = {
    avgLikes: histAvgLikes,
    avgRetweets: histAvgRetweets,
  };
  const SPREAD_SCALE_UPLIFT = 1.35;
  const accountBaseline = historyBaselineSample.length >= 5
    ? Math.max(1, average(historyBaselineSample.map((entry) => weightedEngagement(entry, qualityBaseline))))
    : baseline
      ? Math.max(1, (baseline.avgLikes + (baseline.avgRetweets * 3)) * SPREAD_SCALE_UPLIFT)
      : 16;
  const topicBaseline = cohortAverage(
    performance,
    history,
    (entry) => entry.topic.toLowerCase() === performance.topic.toLowerCase(),
    qualityBaseline,
  );
  const formatBaseline = cohortAverage(
    performance,
    history,
    (entry) => entry.format.toLowerCase() === performance.format.toLowerCase(),
    qualityBaseline,
  );
  const sourceBaseline = cohortAverage(
    performance,
    history,
    (entry) => entry.source === performance.source,
    qualityBaseline,
  );
  const hourBaseline = cohortAverage(
    performance,
    history,
    (entry) => sameUtcHour(entry.postedAt, performance.postedAt),
    qualityBaseline,
  );
  const availableBaselines = [topicBaseline, formatBaseline, sourceBaseline, hourBaseline]
    .filter((value): value is number => typeof value === 'number');
  const contextualBaseline = availableBaselines.length > 0
    ? (accountBaseline * 0.4) + (average(availableBaselines) * 0.6)
    : accountBaseline;
  const engagement = weightedEngagement(performance, qualityBaseline);
  const rawEngagementLift = (engagement - contextualBaseline) / Math.max(1, contextualBaseline);
  // Compress upside and downside log-linearly so 2x vs 10x winners retain headroom below clamp.
  const engagementLift = rawEngagementLift >= 0
    ? Math.log2(1 + rawEngagementLift) * 0.62
    : -Math.log2(1 + Math.abs(rawEngagementLift)) * 0.62;

  const cohortRates = history
    .filter((entry) => entry.xTweetId !== performance.xTweetId && entry.impressions > 0)
    .slice(0, 50)
    .map((entry) => entry.engagementRate);
  const rateBaseline = cohortRates.length >= 5 ? average(cohortRates) : null;
  const quality = computeEngagementQualitySignals(performance, qualityBaseline);
  const rawRateLift = rateBaseline && performance.impressions > 0
    ? (performance.engagementRate - rateBaseline) / Math.max(0.1, rateBaseline)
    : 0;
  const boundedRateLift = clamp(rawRateLift, -1, 1.8);
  const rateLift = boundedRateLift >= 0
    ? boundedRateLift * quality.endorsementGate
    : boundedRateLift;
  const replyShare = performance.replies / Math.max(1, performance.likes + performance.retweets + performance.replies);
  const replyBonus = Math.min(0.14, replyShare * 0.4) * quality.endorsementGate;
  // Exploration holdouts are shielded, not just tipped: a deliberate bet on an
  // under-tested arm has its downside softened (negative lift halved) plus a
  // small bonus unless it flopped badly, so the learning loop can afford the
  // experiments it schedules. Real disasters still register. The protection
  // is scoped to the experiment's evaluation window: after 30 days the row
  // reads unshielded, so holdout-origin arms cannot keep a permanently
  // rosier record than straight-measured arms in future policies and the
  // cross-account global prior.
  const holdoutAgeMs = Date.now() - Date.parse(performance.postedAt);
  const holdoutActive = performance.experimentHoldout === true
    && Number.isFinite(holdoutAgeMs)
    && holdoutAgeMs <= 30 * 24 * 60 * 60 * 1000;

  // Low-reach and unmeasured (impressions === 0) posts carry higher variance.
  // Monotonic floor at 0.2 avoids a non-monotonic cliff where impressions=0 outranked impressions=150.
  const reachConfidence = performance.impressions > 0
    ? Math.max(0.2, Math.min(1, performance.impressions / 300))
    : 0.2;

  // The shield cancels half of the damped penalty, so it scales by the same
  // reach confidence as the lift terms; otherwise a low-reach flop on a
  // holdout would net positive and teach the bandit that under-tested arms
  // win by flopping quietly.
  const holdoutShield = holdoutActive && engagementLift < 0
    ? -engagementLift * reachConfidence * 0.5 * 0.45
    : 0;
  const holdoutBonus = holdoutActive && rawEngagementLift > -0.35 ? 0.06 : 0;
  const creativeReplyBonus = performance.creativeLane === 'weird_memetic' || performance.creativeLane === 'contrarian_angle'
    ? Math.min(0.08, replyBonus)
    : 0;
  const likeLiftTerm = Math.max(0, (performance.likes - histAvgLikes) / histAvgLikes);
  const rtLiftTerm = Math.max(0, (performance.retweets - histAvgRetweets) / histAvgRetweets);
  const likeRetweetResonanceBonus = (engagementLift > 0.08 && (likeLiftTerm > 0 || rtLiftTerm > 0))
    ? Math.min(0.16, ((rtLiftTerm * 0.05) + (likeLiftTerm * 0.03) + (quality.likeRetweetQualityBonus * 0.3)) * reachConfidence)
    : 0;
  const ratioPenalty = quality.ratioRisk * 1.05 * Math.max(0.55, reachConfidence);

  return round(clamp(((engagementLift * 0.45) + (rateLift * 0.18)) * reachConfidence + replyBonus + creativeReplyBonus + likeRetweetResonanceBonus + holdoutBonus + holdoutShield - ratioPenalty, -0.6, 0.8));
}

function addBreakdown(target: RewardBreakdown, delta: Partial<RewardBreakdown>) {
  target.approval += delta.approval || 0;
  target.editBurden += delta.editBurden || 0;
  target.deletionPenalty += delta.deletionPenalty || 0;
  target.postingOutcome += delta.postingOutcome || 0;
  target.copySignal += delta.copySignal || 0;
  target.replyOutcome += delta.replyOutcome || 0;
  target.timeToApproval += delta.timeToApproval || 0;
  target.engagementLift += delta.engagementLift || 0;
}

export function buildOutcomeEpisode({
  agentId,
  tweet,
  signals,
  performance,
  performanceHistory = [],
  collapsedMatureHistory,
  baseline,
  rewardBaseline,
}: {
  agentId: string;
  tweet: Tweet;
  signals: LearningSignal[];
  performance?: TweetPerformance;
  performanceHistory?: TweetPerformance[];
  collapsedMatureHistory?: TweetPerformance[];
  baseline?: { avgLikes: number; avgRetweets: number } | null;
  rewardBaseline?: PerformanceSignalBaseline;
}): OutcomeEpisode {
  const breakdown: RewardBreakdown = {
    approval: 0,
    editBurden: 0,
    deletionPenalty: 0,
    postingOutcome: 0,
    copySignal: 0,
    replyOutcome: 0,
    timeToApproval: 0,
    engagementLift: 0,
    immediateTotal: 0,
    delayedTotal: 0,
    total: 0,
    computedAt: new Date().toISOString(),
    notes: [],
  };

  const seenSignalIds = new Set<string>();
  const uniqueSignals = signals.filter((signal) => {
    if (isUnverifiedRemovalSignal(signal)) return false;
    if (!signal.id) return true;
    if (seenSignalIds.has(signal.id)) return false;
    seenSignalIds.add(signal.id);
    return true;
  });

  for (const signal of uniqueSignals) {
    addBreakdown(breakdown, signalBaseReward(signal));
    const latency = latencyReward(signal);
    if (latency !== 0) breakdown.timeToApproval += latency;
    if (signal.reason) breakdown.notes.push(signal.reason);
    if (typeof signal.metadata?.preferenceHint === 'string') breakdown.notes.push(String(signal.metadata.preferenceHint));
  }

  const performanceLift = computePerformanceLiftReward(performance, baseline, performanceHistory, collapsedMatureHistory);
  if (performanceLift !== 0) {
    breakdown.engagementLift += performanceLift;
    breakdown.notes.push(`Performance lift ${performanceLift >= 0 ? '+' : ''}${Math.round(performanceLift * 100)} vs baseline.`);
  }
  const maturePerformance = performance && isMaturePerformance(performance);
  if (maturePerformance) {
    const measuredBaseline = rewardBaseline || buildPerformanceSignalBaseline(collapsePerformanceSnapshots(
      [...(collapsedMatureHistory ?? performanceHistory), performance].filter(isMaturePerformance),
    ));
    breakdown.actionRewards = deriveMaturePerformanceReward(performance, measuredBaseline).actionRewards;
    breakdown.notes.push(`Quality growth ${breakdown.actionRewards.qualityAdjustedGrowthScore ?? 'n/a'}/100; action reward ${breakdown.actionRewards.total >= 0 ? '+' : ''}${Math.round(breakdown.actionRewards.total * 100)} from useful replies, target attention, reposts, impressions, and rate.`);
  }

  breakdown.immediateTotal = round(clamp(
    breakdown.approval +
    breakdown.editBurden +
    breakdown.deletionPenalty +
    breakdown.postingOutcome +
    breakdown.copySignal +
    breakdown.replyOutcome +
    breakdown.timeToApproval
  ));
  breakdown.delayedTotal = round(clamp(breakdown.engagementLift + ((breakdown.actionRewards?.total || 0) * 0.35)));
  breakdown.total = round(clamp(breakdown.immediateTotal + breakdown.delayedTotal));
  breakdown.notes = [...new Set(breakdown.notes)].slice(0, 8);

  const featureTags: CandidateFeatureTags = tweet.featureTags || extractCandidateFeatureTags(tweet.content, {
    topic: tweet.topic,
    thesisHint: tweet.thesis,
  });

  return {
    agentId,
    tweetId: String(tweet.id),
    xTweetId: tweet.xTweetId || undefined,
    format: tweet.format,
    topic: tweet.topic,
    featureTags,
    reward: breakdown,
    signals: [...new Set(uniqueSignals.map((signal) => signal.signalType))],
    stage: maturePerformance ? 'final' : 'immediate',
    observedAt: performance?.checkedAt || uniqueSignals[0]?.createdAt || tweet.postedAt || tweet.approvedAt || tweet.createdAt,
  };
}

export function buildOutcomeEpisodes({
  agentId,
  tweets,
  signals,
  performanceHistory,
  baseline,
}: {
  agentId: string;
  tweets: Tweet[];
  signals: LearningSignal[];
  performanceHistory: TweetPerformance[];
  baseline?: { avgLikes: number; avgRetweets: number } | null;
}): OutcomeEpisode[] {
  const collapsedMatureHistory = collapsePerformanceSnapshots(performanceHistory.filter(isMaturePerformance));
  const rewardBaseline = buildPerformanceSignalBaseline(collapsedMatureHistory);
  const signalsByTweetId = new Map<string, LearningSignal[]>();
  for (const signal of signals) {
    if (!signal.tweetId) continue;
    const key = String(signal.tweetId);
    const current = signalsByTweetId.get(key) || [];
    current.push(signal);
    signalsByTweetId.set(key, current);
  }

  // History arrives newest-first with one row per checkpoint; a tweet's episode
  // must use its latest read, not whichever row happens to be iterated last.
  const performanceByTweetId = new Map<string, TweetPerformance>();
  for (const entry of performanceHistory) {
    if (!entry.tweetId) continue;
    const key = String(entry.tweetId);
    const existing = performanceByTweetId.get(key);
    if (!existing || Date.parse(entry.checkedAt) >= Date.parse(existing.checkedAt)) {
      performanceByTweetId.set(key, entry);
    }
  }

  return tweets
    .map((tweet) => buildOutcomeEpisode({
      agentId,
      tweet,
      signals: signalsByTweetId.get(String(tweet.id)) || [],
      performance: performanceByTweetId.get(String(tweet.id)),
      performanceHistory,
      collapsedMatureHistory,
      baseline,
      rewardBaseline,
    }))
    .filter((episode) => episode.signals.length > 0 || episode.stage === 'final');
}
