import { buildHumanBaseline, measuredSpreadLift, reachesBreakoutPercentile, type HumanSpreadBaseline } from './human-spread';
import type {
  CandidateFeatureTags,
  LearningSignal,
  OutcomeEpisode,
  RewardBreakdown,
  Tweet,
  TweetPerformance,
} from './types';
import { extractCandidateFeatureTags } from './tweet-features';
import { percentileOutcomeScore } from './outcome-calibrator';
import { endorsementGatedSpreadEngagement, isMaturePerformance } from './performance-signals';
import { deriveMaturePerformanceReward } from './performance-rewards';
import { isEditorialLearningSignal } from './learning-evidence';
import { assessAccountTaste, assessTechnicalCredibility } from './account-taste';
import { NAME_EDIT_LESSON, proposedNameEdit } from './concrete-choice';
import { productNameAssertions } from './claim-evidence';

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

function classifyLengthDirection(original: string, edited: string): 'shorter' | 'longer' | null {
  if (edited.length < original.length * 0.85) return 'shorter';
  if (edited.length > original.length * 1.15) return 'longer';
  return null;
}

export function summarizeEditDelta(original: string, edited: string): EditDeltaSummary {
  const originalTags = extractCandidateFeatureTags(productNameAssertions(original));
  const editedTags = extractCandidateFeatureTags(productNameAssertions(edited));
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

  const nameEdit = proposedNameEdit(original, edited);
  if (nameEdit) {
    preferenceHints.push(NAME_EDIT_LESSON);
    metadata.editTransformation = 'proposed_name';
  }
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

  if (!nameEdit && editedTechnical.score > originalTechnical.score + 0.12) {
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
      return { deletionPenalty: -0.78 };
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

function explorationAdjustedLift(performance: TweetPerformance, lift: number, now = Date.now()): number {
  const shield = performance.experimentHoldout && lift < 0 && now - Date.parse(performance.postedAt) <= 30 * 86400_000;
  return round(shield ? lift * .5 : lift);
}

export function computePerformanceLiftReward(
  performance: TweetPerformance | undefined,
  baseline?: { avgLikes: number; avgRetweets: number } | null,
  history: TweetPerformance[] = [],
  collapsedMatureHistory?: TweetPerformance[],
): number {
  if (!performance || !isMaturePerformance(performance)) return 0;
  const reference = buildHumanBaseline((collapsedMatureHistory ?? history).filter(row => row.xTweetId !== performance.xTweetId),
    Date.parse(performance.checkedAt), baseline);
  return explorationAdjustedLift(performance, measuredSpreadLift(performance, reference));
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
  rewardBaseline, now = Date.now(),
}: {
  agentId: string;
  tweet: Tweet;
  signals: LearningSignal[];
  performance?: TweetPerformance;
  performanceHistory?: TweetPerformance[];
  collapsedMatureHistory?: TweetPerformance[];
  baseline?: { avgLikes: number; avgRetweets: number } | null;
  rewardBaseline?: HumanSpreadBaseline;
  now?: number;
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
    computedAt: new Date(now).toISOString(),
    notes: [],
  };

  const seenSignalIds = new Set<string>();
  const uniqueSignals = signals.filter((signal) => {
    if (!isEditorialLearningSignal(signal)) return false;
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

  const maturePerformance = performance && isMaturePerformance(performance);
  if (maturePerformance) {
    const measuredBaseline = rewardBaseline || buildHumanBaseline((collapsedMatureHistory ?? performanceHistory)
      .filter(row => row.xTweetId !== performance.xTweetId), Date.parse(performance.checkedAt), baseline);
    const lift = measuredSpreadLift(performance, measuredBaseline);
    breakdown.observedSpreadLift = lift;
    const calibration = tweet.scoreProvenance?.calibration;
    if (calibration && measuredBaseline.sampleCount) {
      const spread = endorsementGatedSpreadEngagement(performance, measuredBaseline);
      const hitP50 = Number(tweet.scoreProvenance.predictionVersion === 'ridge-logistic-spread-1'
        ? spread > measuredBaseline.p50 : spread >= measuredBaseline.p50);
      const hitP90 = Number(reachesBreakoutPercentile(spread, measuredBaseline.p90));
      breakdown.observedPercentileTarget = calibration.p90Active === false ? hitP50 : calibration.p50Active === false
        ? hitP90 : percentileOutcomeScore(hitP50, hitP90);
    }
    breakdown.engagementLift = explorationAdjustedLift(performance, lift, now);
    breakdown.notes.push(`Measured spread lift ${lift.toFixed(2)} against the human baseline.`);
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
  const delayed = breakdown.engagementLift + (breakdown.actionRewards?.total || 0) * .35;
  breakdown.delayedTotal = Math.tanh(delayed);
  breakdown.total = maturePerformance ? Math.tanh(breakdown.immediateTotal + delayed) : breakdown.immediateTotal;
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
  baseline, now = Date.now(),
}: {
  agentId: string;
  tweets: Tweet[];
  signals: LearningSignal[];
  performanceHistory: TweetPerformance[];
  baseline?: { avgLikes: number; avgRetweets: number } | null;
  now?: number;
}): OutcomeEpisode[] {
  const rewardBaseline = buildHumanBaseline(performanceHistory, now, baseline);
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
      baseline,
      rewardBaseline, now,
    }))
    .filter((episode) => episode.signals.length > 0 || episode.stage === 'final');
}
