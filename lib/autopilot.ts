import { liveRepetitionHistory } from './original-publishing-history';
import { isCurrentSourceEvidence } from './source-validity';
import { repairTweetIndexes } from './kv-storage';
import { durableGenerationEnabled, acknowledgeGenerationQueue, recordGenerationCanary, getGenerationCanary, getGenerationJob } from './generation-job';
import { originalQueueBlockerReason, generationFailureDiagnostics } from './original-queue-blocker';
import { recordEmptyQueueRun } from './generation-efficiency';
import { checkManualOriginalDispatch,dispatchOriginalPost,reconcileOriginalPostDispatch,OriginalDispatchPendingError } from './original-post-dispatch';
export { forecastUpcomingPostingSlots } from './original-post-cadence';
import { originalPostingCadence, forecastUpcomingPostingSlots, queuedDraftExpiresAt, isSuccessfulOriginalPostLogEntry } from './original-post-cadence';
import { recordAutopostReadyOutput } from './ai-budget';
/**
 * Autopilot engine.
 * Manages automated tweet posting and mention replies for agents.
 *
 * On each run:
 * 1. Auto-post: generate content if queue is low, pick best tweet, post it
 * 2. Auto-reply: fetch new mentions, generate replies, post them
 */

import type { Agent, GenerationEvidenceReference, GenerationRunTrace, PostLogEntry, ProtocolSettings, Tweet } from './types';
import {
  addLearningSignal,
  getProtocolSettings,
  getPersistedGenerationCandidate,
  getAgent,
  updateProtocolSettings,
  getQueuedTweets,
  getQueueVersion,
  getTweet,
  getSourceDocuments,
  getStoryClusters,
  getTweets,
  resetReadCache,
  getAnalysis,
  updateTweet,
  addPostLogEntry,
  getPostLog,
  getTrendingCache,
  getTrendingCacheSnapshot,
  getTopicIntelligenceState,
  getPerformanceHistory,
  getGenerationRuns,
  getDraftCandidates,
  invalidateAgentConnection,
  saveGenerationRun,
} from './kv-storage';
import { generatePublishingBatchV2 } from './publishing-v2';
import { getCommittedTweetCopyMemoryV2 } from './generation-v2';
import { getGeneratedPublishIssue } from './generation-origin';
import { EXPIRED_ORIGINAL_RECEIPT_MESSAGE } from './source-validity';
import { hasCurrentOriginalAssessmentReceipt, hasCurrentProductionEditorialReceipt } from './original-assessment-receipt';
import { getOriginalRepetitionPublishIssue, isValidOriginalRepetitionProof } from './original-repetition';
import { editorialHash } from './editorial-contract';
import { retainQualifiedTopicPackets } from './topic-intelligence-refresh';
import { buildGenerationContext } from './generation-context';
import { buildLearnings } from './performance';
import { postTweet, decodeKeys, getSanitizedTweetTextIssue, type TwitterKeys } from './twitter-client';
import {
  formatActionError,
  getActionErrorStatusCode,
  getTwitterRateLimitResetAt,
  isInvalidTwitterCredentialError,
  isRateLimitTwitterError,
  isTwitterActionError,
  isTransientTwitterError,
} from './twitter-debug';
import { getTrendingTopicStableId, type TrendingTopic } from './trending';
import {
  jitterInterval,
  isDailyCapReached,
  countPostsInLast24h,
  isNearDuplicate,
  pickDiverseTweet,
  clampPostsPerDay,
  effectivePostsPerDay,
  MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY,
  getRecentPostDuplicateIssue,
  getTweetCompletenessIssue,
  getTweetLengthIssue,
  getAutopostPolicyIssue,
  extractMentionHandles,
} from './survivability';
import { getAutonomyConfidenceThreshold } from './autonomy-policy';
import type { RankedPublishingCandidate as RankedProtocolTweet } from './publishing-candidate';
import { resolveQueuedTweetFailure } from './queue-healing';
import { resolvePublishingV2ModelStacks } from './ai';
import { getPublishingV2AutopostQualityMargin } from './publishing-quality-policy';
import { getAuthorityProofIssue } from './virality-signals';
import { assessClaimEvidence } from './claim-evidence';
import { semanticIdeaSimilarity } from './tweet-features';
import {
  getTrustedClaimSourceTexts,
  isFollowedNetworkSource,
} from './source-trust';
import { buildGenerationLearningMetadata } from './learning-loop';
import { isGeoffreyAccount } from './account-taste';
import { assertAgentAutomationEntitlement } from './automation-entitlement';
import { createTweetFromGeneratedCandidate } from './tweet-persistence';
import { ACCOUNT_TOPIC_POLICY_VERSION, getAccountTopicPolicyIssue } from './account-topic-policy';
import {
  GEOFFREY_COMPANY_AMPLIFICATION_POLICY_VERSION,
  getGeoffreyCompanyAmplificationIssue,
} from './geoffrey-company-amplification';
import {
  GEOFFREY_CONTENT_MIX_POLICY_VERSION,
  evaluateGeoffreyQueueContentMix,
  getGeoffreyContentMixDecision,
  isGeoffreyContentMixQueueSlotReserved,
} from './geoffrey-content-mix';
import {
  ANTIFUND_PORTFOLIO_POLICY_VERSION,
  ANTIFUND_PORTFOLIO_PROMOTION_POLICY_VERSION,
  getAntiFundAutonomousPromotionPolicyIssue,
  getAntiFundPortfolioPolicyIssue,
} from './antifund-portfolio';
import {
  ENTITY_MENTION_POLICY_VERSION,
  getCuratedEntityMentionPolicyIssue,
  usedCuratedVerifiedMentionHandles,
} from './entity-mentions';

export interface AutopilotResult {
  agentId: string;
  action: 'posted' | 'skipped' | 'error';
  reason: string;
  tweetId?: string;
  xTweetId?: string;
  content?: string;
  format?: string;
  topic?: string;
}

export interface AutopilotQueueHealth {
  coveredSlots: number;
  uncoveredSlots: number;
  refillableSlots: number;
  beyondFreshHorizonUncoveredSlots: number;
  expiringBeforeSlotIds: string[];
  queueDepth: number;
  activeQueueDepth: number;
  postableQueueDepth: number;
  lowConfidenceDepth: number;
  staleLowConfidenceDepth: number;
  threshold: number;
  mode: ProtocolSettings['autonomyMode'];
  maxConfidence: number | null;
}

export interface AutopilotQueueSelfHealResult {
  archived: number;
  generated: number;
  before: AutopilotQueueHealth;
  after: AutopilotQueueHealth;
  action: string;
}

export interface QueuePolicyRefreshResult {
  before: number;
  after: number;
  certified: number;
  quarantined: number;
  /** Queued drafts held out of this pass by a content-mix window; they stay queued. */
  deferred: number;
}

/**
 * Post-log entries the posting tick reads. The cron writes at least one entry
 * per 10-minute tick, so a 50-entry window covered under 8 hours and the 24h
 * cap and the recent-post diversity gate never saw a full day.
 */
const AUTOPILOT_POST_LOG_WINDOW = 400;
/**
 * Shared by the autopost-time semantic gate and the queue-insert gate. When
 * the two drifted (0.48 vs 0.52) drafts queued in the gap were deterministically
 * quarantined at post time with a spurious negative learning signal.
 */
export const QUEUE_SEMANTIC_DUPLICATE_THRESHOLD = 0.48;
const CONTENT_MIX_DEFERRAL_LOG_PREFIX = 'content_mix_deferred:';

const POSTED_AUTO_REPLY_FORMATS = new Set([
  'auto_reply',
  'auto_reply_high_value',
]);

function coerceConfidenceValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const CONFIDENCE_THRESHOLD_EPSILON = 0.005;
const STALE_LOW_CONFIDENCE_QUEUE_MS = 24 * 60 * 60 * 1000;
const STALE_NETWORK_TOPIC_QUEUE_MS = 18 * 60 * 60 * 1000;
const MAX_NETWORK_TOPIC_QUEUE_MS = 48 * 60 * 60 * 1000;
const CURRENT_NETWORK_TOPIC_READ_MS = 5 * 60 * 60 * 1000;

function effectiveConfidence(tweet: { confidenceScore?: number | string | null; candidateScore?: number | string | null }): number {
  const confidenceScore = coerceConfidenceValue(tweet.confidenceScore);
  if (confidenceScore !== null) return confidenceScore;
  const candidateScore = coerceConfidenceValue(tweet.candidateScore);
  return candidateScore !== null ? candidateScore / 100 : 0.67;
}

function effectiveAutopostThreshold(tweet: Tweet, mode: ProtocolSettings['autonomyMode'], threshold: number): number {
  if (mode === 'explore' && tweet.generationMode !== 'explore') {
    return getAutonomyConfidenceThreshold('balanced');
  }
  return threshold;
}

function clearsAutonomyThreshold(tweet: Tweet, mode: ProtocolSettings['autonomyMode'], threshold: number): boolean {
  return effectiveConfidence(tweet) + CONFIDENCE_THRESHOLD_EPSILON >= effectiveAutopostThreshold(tweet, mode, threshold);
}

/**
 * The legacy confidence gate applies only to drafts that carry a model
 * confidence. V2 drafts were already judged by the final critic, and a post
 * the operator wrote is operator intent, not a model guess: neither is gated
 * or archived by the stale/low-confidence sweep. The posting tick, the queue
 * health inspection, and the watchdog sweep must all agree on this rule.
 */
function isConfidenceEligibleForAutopost(tweet: Tweet, mode: ProtocolSettings['autonomyMode'], threshold: number): boolean {
  return tweet.contentProvenance === 'operator_written'
    || tweet.pipelineVersion === 'v2'
    || clearsAutonomyThreshold(tweet, mode, threshold);
}

function isAutopostableQueuedTweet(tweet: Tweet): boolean {
  return !tweet.quarantinedAt && tweet.type !== 'reply' && !tweet.followupForTweetId;
}

function isAutopostableQueuedTweetForAgent(agent: Agent | null, tweet: Tweet): boolean {
  const portfolioCompanyIssue = isGeoffreyAccount(agent?.handle) || tweet.portfolioCompanyContext
    ? getAntiFundPortfolioPolicyIssue(tweet.content, tweet.portfolioCompanyContext)
    : null;
  const companyAmplificationIssue = getGeoffreyCompanyAmplificationIssue(
    agent?.handle,
    `${tweet.topic || ''} ${tweet.content}`,
  );
  const autonomousPromotionIssue = isGeoffreyAccount(agent?.handle)
    ? getAntiFundAutonomousPromotionPolicyIssue(tweet.portfolioCompanyContext)
    : null;
  return isAutopostableQueuedTweet(tweet)
    && !getGeneratedPublishIssue(tweet, { accountHandle: agent?.handle })
    && !getAccountTopicPolicyIssue(
      agent?.handle,
      `${tweet.topic || ''} ${tweet.content}`,
      null,
      tweet.portfolioCompanyContext,
    )
    && !companyAmplificationIssue
    && !portfolioCompanyIssue
    && !autonomousPromotionIssue
    && !getQueuedEntityMentionPolicyIssue(tweet);
}

function latestSuccessfulOriginalPostAt(postLog: PostLogEntry[]): string | null {
  return postLog.find(isSuccessfulOriginalPostLogEntry)?.postedAt || null;
}

function getQueuedEntityMentionPolicyIssue(tweet: Tweet): string | null {
  return getCuratedEntityMentionPolicyIssue(tweet.content);
}

function getQueuedAutopostPolicyIssue(agent: Agent, tweet: Tweet): string | null {
  return getAccountTopicPolicyIssue(
    agent.handle,
    `${tweet.topic || ''} ${tweet.content}`,
    null,
    tweet.portfolioCompanyContext,
  )
    || getGeoffreyCompanyAmplificationIssue(
      agent.handle,
      `${tweet.topic || ''} ${tweet.content}`,
    )
    || (isGeoffreyAccount(agent.handle) || tweet.portfolioCompanyContext
      ? getAntiFundPortfolioPolicyIssue(tweet.content, tweet.portfolioCompanyContext)
      : null)
    || (isGeoffreyAccount(agent.handle)
      ? getAntiFundAutonomousPromotionPolicyIssue(tweet.portfolioCompanyContext)
      : null)
    || getQueuedEntityMentionPolicyIssue(tweet)
    || getAutopostPolicyIssue(tweet.content, {
    allowedMentions: [
      agent.handle,
      ...(tweet.allowedMentionHandles || []),
      ...usedCuratedVerifiedMentionHandles(tweet.content),
      ...(tweet.relationshipTargetHandle ? [tweet.relationshipTargetHandle] : []),
    ],
  });
}

function extractMentionSummary(content: string): string {
  return extractMentionHandles(content).map((handle) => `@${handle}`).join(', ').slice(0, 160);
}

function getTwitterBackoff(error: unknown): { kind: 'Rate limited' | 'API error'; pauseUntil: string; description: string } | null {
  const statusCode = getActionErrorStatusCode(error);
  const isRateLimit = isRateLimitTwitterError(error);
  const isServerError = isTransientTwitterError(error) && statusCode !== 429;
  if (!isRateLimit && !isServerError) return null;

  const fallbackBackoffMins = isRateLimit ? 60 : 15;
  const rateLimitResetAt = isRateLimit ? getTwitterRateLimitResetAt(error) : null;
  const resetAtMs = rateLimitResetAt ? Date.parse(rateLimitResetAt) : NaN;
  const hasFutureReset = Number.isFinite(resetAtMs) && resetAtMs > Date.now();
  const pauseUntil = hasFutureReset
    ? new Date(resetAtMs + 30 * 1000).toISOString()
    : new Date(Date.now() + fallbackBackoffMins * 60 * 1000).toISOString();

  return {
    kind: isRateLimit ? 'Rate limited' : 'API error',
    pauseUntil,
    description: hasFutureReset
      ? `until X resets the quota at ${pauseUntil}`
      : `${fallbackBackoffMins}m`,
  };
}

type QueuedNativeVoiceContext = Pick<
  Awaited<ReturnType<typeof buildGenerationContext>>,
  'voiceProfile' | 'learnings' | 'memory' | 'allTweets'
> & { recentOriginalLog?: PostLogEntry[]; repetitionHistory?: Tweet[] };

function queuedOperatorEvidence(context: QueuedNativeVoiceContext | null): string[] {
  return [
    ...(context?.learnings?.operatorVoiceReference?.pinnedExamples || []),
    ...(context?.learnings?.operatorVoiceReference?.startupRegisterExamples || []),
    ...(context?.learnings?.operatorVoiceReference?.bestPerformers || []),
  ].map((entry) => entry.content);
}

function getQueuedClaimEvidenceIssue(
  tweet: Tweet,
  operatorEvidence: string[] = [],
): string | null {
  if (tweet.contentProvenance !== 'generated_v2') return null;
  const currentIssue = assessClaimEvidence(
    tweet.content,
    getTrustedClaimSourceTexts(tweet, operatorEvidence),
    { allowForecastTimingNumbers: true },
  ).issue;
  if (currentIssue) return currentIssue;
  const scoredRisk = tweet.scoreProvenance?.truthfulnessRisk;
  if (typeof scoredRisk === 'number') {
    return scoredRisk <= -0.1
      ? 'Claim evidence gate: the generation-time evidence check found an unsupported personal or numeric claim.'
      : null;
  }
  return null;
}

export function getQueuedSourceCopyIssue(tweet: Tweet): string | null {
  if (tweet.contentProvenance !== 'generated_v2') return null;
  // The same immutable sources already received a semantic copy judgment.
  // Source freshness and recent-post duplicates are checked separately on this tick.
  if (hasCurrentOriginalAssessmentReceipt(tweet)) return null;
  const sourceTexts = [
    ...(tweet.sourceEvidenceTexts || []),
    ...(tweet.generationEvidenceReferences || []).map((entry) => entry.content),
  ].filter((value) => value.trim().length > 0);
  const maxSimilarity = sourceTexts.reduce((highest, sourceText) => Math.max(
    highest,
    semanticIdeaSimilarity({ content: tweet.content, topic: tweet.topic }, { content: sourceText }),
  ), 0);
  return maxSimilarity >= 0.72
    ? `Source-copy gate: draft is too close to evidence wording (${maxSimilarity.toFixed(2)} similarity).`
    : null;
}

/** Only the exact historical identities approved for a spaced return bypass fuzzy checks. */
function repetitionAwareFuzzyHistory(
  candidate: Pick<Tweet, 'content' | 'assessmentReceipt'> & { id?: string },
  contents: string[],
  history: Tweet[],
  recentOriginalLog: PostLogEntry[] = [],
): string[] {
  const proof = candidate.assessmentReceipt?.editorialDecision?.repetition;
  if (!isValidOriginalRepetitionProof(proof) || proof.assessment.verdict !== 'repeat'
    || getOriginalRepetitionPublishIssue(candidate, history)) return contents;
  const matchedIds = new Set(proof.matchedPosts.map(post => post.tweetId));
  const exempt = new Set(proof.matchedPosts.flatMap(post => {
    const original = history.find(tweet => tweet.id === post.tweetId);
    return original?.status === 'posted' && editorialHash(original.content) === post.contentHash
      ? [original.content] : [];
  }));
  // A matching string on an unapproved identity (especially a queued draft)
  // still blocks. Unknown log identities never inherit another post's proof.
  for (const tweet of history) {
    if (tweet.id !== candidate.id && ['queued', 'posted', 'deleted_from_x'].includes(tweet.status)
      && !tweet.quarantinedAt && (!matchedIds.has(tweet.id) || tweet.status !== 'posted')) exempt.delete(tweet.content);
  }
  for (const entry of recentOriginalLog) if (!matchedIds.has(entry.tweetId)) exempt.delete(entry.content);
  // Exact copy is never an allowed return, even if its family was approved.
  return contents.filter(content => content === candidate.content || !exempt.has(content));
}

function clearsQueuedPostPreflight(
  agent: Agent,
  tweet: Tweet,
  recentPostedContent: string[],
  nativeContext: QueuedNativeVoiceContext | null = null,
): boolean {
  const fuzzyHistory = repetitionAwareFuzzyHistory(tweet, recentPostedContent,
    nativeContext?.repetitionHistory || nativeContext?.allTweets || [], nativeContext?.recentOriginalLog);
  return (
    tweet.status === 'queued'
    && !tweet.quarantinedAt
    && !getSanitizedTweetTextIssue(tweet.content, 'post')
    && !getTweetLengthIssue(tweet.content, 'post')
    && !getTweetCompletenessIssue(tweet.content)
    && !getQueuedAutopostPolicyIssue(agent, tweet)
    && !(isGeoffreyAccount(agent.handle) && getGeoffreyContentMixDecision(
      tweet,
      nativeContext?.allTweets || [],
    ).issue)
    && (hasCurrentProductionEditorialReceipt(tweet) || !getAuthorityProofIssue(tweet.content))
    && !getQueuedClaimEvidenceIssue(tweet, queuedOperatorEvidence(nativeContext))
    && !getQueuedSourceCopyIssue(tweet)
    && !getOriginalRepetitionPublishIssue(tweet, nativeContext?.repetitionHistory || nativeContext?.allTweets || [])
    && !getRecentPostDuplicateIssue(tweet.content, fuzzyHistory)
    && !getSemanticHistoryIssue(agent, tweet, fuzzyHistory)
  );
}

function getSemanticHistoryIssue(
  _agent: Agent,
  tweet: Pick<Tweet, 'content' | 'topic'>,
  recentPostedContent: string[],
): string | null {
  const maxSimilarity = recentPostedContent.reduce((highest, content) => Math.max(
    highest,
    semanticIdeaSimilarity(
      { content: tweet.content, topic: tweet.topic },
      { content },
    ),
  ), 0);
  return maxSimilarity >= QUEUE_SEMANTIC_DUPLICATE_THRESHOLD
    ? `Semantic idea repeats a recent post (${maxSimilarity.toFixed(2)} similarity).`
    : null;
}

interface QueuePolicyRescoreOptions {
  readOnly?: boolean;
  /**
   * Recent post log (newest first) used to avoid re-logging an unchanged
   * content-mix deferral on every tick. Entries logged by this pass are
   * pushed onto it so a later pass in the same tick sees them.
   */
  recentLog?: PostLogEntry[];
}

async function rescoreQueuedTweetsForCurrentPolicy(
  agent: Agent,
  queuedTweets: Tweet[],
  context: Awaited<ReturnType<typeof buildGenerationContext>> | null,
  options: QueuePolicyRescoreOptions = {},
): Promise<{ valid: Tweet[]; deferred: Tweet[] }> {
  let valid: Tweet[] = [];
  const deferred: Tweet[] = [];
  const invalid: Array<{
    tweet: Tweet;
    issue: string;
    policyGate: 'account_topic_policy' | 'company_amplification_policy' | 'company_content_mix_policy' | 'portfolio_company_policy' | 'portfolio_promotion_priority_policy' | 'entity_mention_policy' | 'generation_origin' | 'original_repetition' | 'autopost_quality_margin';
  }> = [];
  const requiredAutopostMargin = getPublishingV2AutopostQualityMargin(agent.handle);
  const currentVoiceCorpusVersion = context?.learnings?.voiceCorpus?.snapshotId || null;
  const repetitionHistory = (context as QueuedNativeVoiceContext)?.repetitionHistory || await liveRepetitionHistory(agent.id,
    context?.allTweets || (queuedTweets.some(tweet => tweet.generationSurface === 'original' || tweet.assessmentReceipt?.editorialDecision?.repetition) ? await getTweets(agent.id) : []), queuedTweets);
  const needsEvidence = queuedTweets.some(t=>t.assessmentReceipt?.evidence?.length);
  const [currentSources,currentStories] = needsEvidence ? await Promise.all([getSourceDocuments(agent.id),getStoryClusters(agent.id)]) : [[],[]];
  for (const tweet of queuedTweets) {
    if (queuedDraftExpiresAt(tweet) <= Date.now()) {
      // Expiry invalidates a scheduling/evidence receipt. It says nothing about the owner's taste.
      invalid.push({ tweet, issue: EXPIRED_ORIGINAL_RECEIPT_MESSAGE, policyGate: 'generation_origin' });
      continue;
    }
    if (tweet.assessmentReceipt?.evidence?.some(ref => !currentSources.some(source =>
      source.id === ref.sourceDocumentId && source.contentHash === ref.contentHash && isCurrentSourceEvidence(source)))
      || tweet.storyClusterId && tweet.assessmentReceipt?.evidence?.length
        && !currentStories.some(story => story.id === tweet.storyClusterId && story.evidenceQualified && !story.blockReason)) {
      invalid.push({ tweet, issue: 'Subject evidence changed or was withdrawn; reassessment is required.', policyGate: 'generation_origin' });
      continue;
    }
    const accountTopicIssue = getAccountTopicPolicyIssue(
      agent.handle,
      `${tweet.topic || ''} ${tweet.content}`,
      null,
      tweet.portfolioCompanyContext,
    );
    const companyAmplificationIssue = getGeoffreyCompanyAmplificationIssue(
      agent.handle,
      `${tweet.topic || ''} ${tweet.content}`,
    );
    const originIssue = getGeneratedPublishIssue(tweet, { currentVoiceCorpusVersion, accountHandle: agent.handle });
    const portfolioCompanyIssue = isGeoffreyAccount(agent.handle) || tweet.portfolioCompanyContext
      ? getAntiFundPortfolioPolicyIssue(tweet.content, tweet.portfolioCompanyContext)
      : null;
    const autonomousPromotionIssue = isGeoffreyAccount(agent.handle)
      ? getAntiFundAutonomousPromotionPolicyIssue(tweet.portfolioCompanyContext)
      : null;
    const entityMentionIssue = !accountTopicIssue
      && !companyAmplificationIssue
      && !portfolioCompanyIssue
      && !autonomousPromotionIssue
      ? getQueuedEntityMentionPolicyIssue(tweet)
      : null;
    const accountMarginIssue = (
      !originIssue
      && !hasCurrentProductionEditorialReceipt(tweet)
      && tweet.pipelineVersion === 'v2'
      && tweet.generationSurface === 'original'
      && typeof tweet.finalCriticScores?.qualityMargin === 'number'
      && tweet.finalCriticScores.qualityMargin < requiredAutopostMargin
    )
      ? `V2-generated originals for @${agent.handle.replace(/^@/, '')} require autonomous quality margin at least ${requiredAutopostMargin.toFixed(2)}.`
      : null;
    const repetitionIssue = getOriginalRepetitionPublishIssue(tweet, repetitionHistory);
    const issue = accountTopicIssue
      || companyAmplificationIssue
      || portfolioCompanyIssue
      || autonomousPromotionIssue
      || entityMentionIssue
      || originIssue
      || repetitionIssue
      || accountMarginIssue;
    if (issue) invalid.push({
      tweet,
      issue,
      policyGate: accountTopicIssue
        ? 'account_topic_policy'
        : companyAmplificationIssue
          ? 'company_amplification_policy'
          : portfolioCompanyIssue
            ? 'portfolio_company_policy'
            : autonomousPromotionIssue
              ? 'portfolio_promotion_priority_policy'
              : entityMentionIssue
                ? 'entity_mention_policy'
                : originIssue
                  ? 'generation_origin'
                  : repetitionIssue
                    ? 'original_repetition'
                    : 'autopost_quality_margin',
    });
    else valid.push(tweet);
  }
  if (isGeoffreyAccount(agent.handle) && valid.length > 0) {
    const contentMixDecisions = evaluateGeoffreyQueueContentMix(
      valid,
      context?.allTweets || [],
    );
    // Every content-mix reason code is a transient scheduling constraint (a
    // recent-post window or a queue-slot reservation), not a content defect:
    // the same draft is postable again once the window clears. Defer it -
    // hold it out of this tick's postable set - instead of quarantining it
    // and punishing its arms.
    const contentMixDeferred = valid.flatMap((tweet) => {
      const decision = contentMixDecisions.get(String(tweet.id));
      return decision?.issue ? [{ tweet, issue: decision.issue }] : [];
    });
    if (contentMixDeferred.length > 0) {
      const deferredIds = new Set(contentMixDeferred.map(({ tweet }) => tweet.id));
      valid = valid.filter((tweet) => !deferredIds.has(tweet.id));
      deferred.push(...contentMixDeferred.map(({ tweet }) => tweet));
      // Log once per deferred set, not once per tick: a steady-state hold
      // would otherwise write an entry every 10 minutes and crowd the window
      // the daily cap and diversity gate read.
      const deferralKey = `${CONTENT_MIX_DEFERRAL_LOG_PREFIX}${[...deferredIds].map(String).sort().join(',')}`;
      const lastDeferralEntry = (options.recentLog || []).find((entry) => (
        entry.format === 'queue_refresh' && entry.topic === 'content_mix'
      ));
      if (!options.readOnly && lastDeferralEntry?.skipReason !== deferralKey) {
        const entry: Omit<PostLogEntry, 'id'> = {
          agentId: agent.id,
          tweetId: '',
          xTweetId: '',
          content: '',
          format: 'queue_refresh',
          topic: 'content_mix',
          postedAt: new Date().toISOString(),
          source: 'autopilot',
          action: 'skipped',
          reason: `Deferred ${contentMixDeferred.length} queued draft${contentMixDeferred.length === 1 ? '' : 's'} for the company content-mix window; they stay queued and become postable when the window clears.`,
          skipReason: deferralKey,
        };
        await addPostLogEntry(agent.id, entry).catch(() => null);
        options.recentLog?.unshift({ ...entry, id: `pending:${entry.postedAt}` });
      }
    }
  }
  if (options.readOnly) return {valid, deferred};
  await Promise.all(invalid.map(({ tweet, issue }) => updateTweet(tweet.id, {
    status: 'quarantined',
    preQuarantineStatus: 'queued',
    quarantinedAt: new Date().toISOString(),
    quarantineReason: issue,
  })));
  const learningInvalid = invalid.filter(({ policyGate }) => (
    policyGate === 'account_topic_policy'
    || policyGate === 'company_amplification_policy'
    || policyGate === 'portfolio_company_policy'
    || policyGate === 'entity_mention_policy'
    || policyGate === 'autopost_quality_margin'
  ));
  for (const { tweet, issue, policyGate } of learningInvalid) {
    await addLearningSignal(agent.id, {
      tweetId: tweet.id,
      xTweetId: tweet.xTweetId || undefined,
      signalType: 'x_post_rejected',
      surface: 'queue',
      rewardDelta: policyGate === 'company_amplification_policy'
        ? -0.95
        : policyGate === 'account_topic_policy'
          ? -0.9
          : policyGate === 'portfolio_company_policy'
            ? -0.85
            : -0.7,
      reason: issue,
      inferred: true,
      metadata: {
        pipelineVersion: tweet.pipelineVersion || null,
        qualityPolicyVersion: tweet.qualityPolicyVersion || null,
        accountTopicPolicyVersion: ACCOUNT_TOPIC_POLICY_VERSION,
        companyAmplificationPolicyVersion: GEOFFREY_COMPANY_AMPLIFICATION_POLICY_VERSION,
        contentMixPolicyVersion: GEOFFREY_CONTENT_MIX_POLICY_VERSION,
        portfolioCompanyPolicyVersion: ANTIFUND_PORTFOLIO_POLICY_VERSION,
        portfolioCompanyPromotionPolicyVersion: ANTIFUND_PORTFOLIO_PROMOTION_POLICY_VERSION,
        entityMentionPolicyVersion: ENTITY_MENTION_POLICY_VERSION,
        feedbackReasonCode: policyGate === 'account_topic_policy'
          ? 'bad_source_topic'
          : policyGate === 'company_amplification_policy'
            ? 'bad_source_topic'
          : policyGate === 'portfolio_company_policy'
            ? 'bad_premise'
            : 'bad_writing',
        policyGate,
        blockedDomain: policyGate === 'account_topic_policy' ? 'sports_competition' : null,
        blockedEntity: policyGate === 'company_amplification_policy' ? 'cursor' : null,
        operatorDirective: policyGate === 'account_topic_policy'
          ? 'stop_posting_sports'
          : policyGate === 'company_amplification_policy'
            ? 'stop_pumping_cursor_prefer_cognition_openai'
            : null,
        portfolioCompanyId: tweet.portfolioCompanyContext?.companyId || null,
        qualityMargin: tweet.finalCriticScores?.qualityMargin ?? null,
      },
    });
  }
  if (invalid.length > 0) {
    await addPostLogEntry(agent.id, {
      agentId: agent.id,
      tweetId: '',
      xTweetId: '',
      content: '',
      format: 'generation_origin_gate',
      topic: 'generation',
      postedAt: new Date().toISOString(),
      source: 'autopilot',
      action: 'skipped',
      reason: `Quarantined ${invalid.length} queued artifact${invalid.length === 1 ? '' : 's'} that failed current generation, quality, or account-topic policy.`,
    });
  }
  return { valid, deferred };
}

/** The same deterministic checks as posting, without repairs, writes or AI calls. */
export async function inspectPublishableOriginalQueue(agent: Agent): Promise<Tweet[]> {
  const context = await buildGenerationContext(agent, {negativeLimit:10,directiveLimit:10});
  const queue = context.allTweets.filter(tweet => tweet.status === 'queued' && isAutopostableQueuedTweet(tweet));
  const repetitionHistory = await liveRepetitionHistory(agent.id, context.allTweets, queue);
  const nativeContext = { ...context, repetitionHistory };
  const {valid} = await rescoreQueuedTweetsForCurrentPolicy(agent,queue,nativeContext,{readOnly:true});
  const history = context.allTweets.filter(tweet => tweet.xTweetId && ['posted','deleted_from_x'].includes(tweet.status)).slice(0,50).map(tweet => tweet.content);
  // Rescoring already assigned the company slot. Deferred queued rivals cannot
  // reserve it again during inspection; retain every published history row.
  const validIds = new Set(valid.map(tweet => tweet.id));
  const postableContext = {
    ...nativeContext,
    allTweets: context.allTweets.filter(tweet => (
      tweet.status !== 'queued' || validIds.has(tweet.id)
    )),
    repetitionHistory: repetitionHistory.filter(tweet => (
      tweet.status !== 'queued' || validIds.has(tweet.id)
    )),
  };
  return valid.filter(tweet => clearsQueuedPostPreflight(agent,tweet,history,postableContext));
}

export async function refreshQueuedTweetsForCurrentQualityPolicy(
  agent: Agent,
): Promise<QueuePolicyRefreshResult> {
  const before = await getQueuedTweets(agent.id);
  const context = await buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 });
  const { valid, deferred } = await rescoreQueuedTweetsForCurrentPolicy(agent, before, context);
  return {
    before: before.length,
    after: valid.length,
    certified: valid.length,
    quarantined: before.length - valid.length - deferred.length,
    deferred: deferred.length,
  };
}

// Virtual replacement uses the same posting gates as a real queued draft.
// Ignore only the displaced draft. All other topics, evidence and holds apply.
export async function replacementClearsPostingGates(agent: Agent, before: Tweet, replacement: Tweet): Promise<boolean> {
  const context = await buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 });
  const history = context.allTweets.filter(t => t.id !== before.id && t.id !== replacement.id);
  const candidate: Tweet = { ...replacement, status: 'queued' };
  const repetitionHistory = await liveRepetitionHistory(agent.id, history, [candidate]);
  const projected = { ...context, allTweets: history, repetitionHistory };
  const { valid } = await rescoreQueuedTweetsForCurrentPolicy(agent, [candidate], projected, { readOnly: true });
  const prior = getCommittedTweetCopyMemoryV2(history, { limit: 50 });
  const fuzzy = repetitionAwareFuzzyHistory(candidate, prior, repetitionHistory);
  return valid.length === 1 && isAutopostableQueuedTweetForAgent(agent, candidate)
    && !isNearDuplicate(candidate.content, fuzzy, 0.55).isDuplicate
    && clearsQueuedPostPreflight(agent, candidate, prior, projected);
}

export interface QueueRegenerationResult {
  regeneration?: import('./queue-regeneration').RegenerationBatch;
  archived: number;
  generatedNow: number;
  postsPerDay: number;
  minQueueSize: number;
}

/** Durable originals compete for their existing slot. Legacy queues use the old refill path. */
export async function regenerateAgentQueue(
  agent: Agent,
  options: { postsPerDay?: number } = {},
): Promise<QueueRegenerationResult> {
  const now = new Date().toISOString();
  const queued = await getQueuedTweets(agent.id);
  if (String(agent.id) === '13') {
    const { requestQueueRegeneration } = await import('./queue-regeneration');
    const regeneration = queued.length ? await requestQueueRegeneration(agent) : undefined;
    const settings = typeof options.postsPerDay === 'number' && Number.isFinite(options.postsPerDay)
      ? await updateProtocolSettings(agent.id, { postsPerDay: clampPostsPerDay(options.postsPerDay) })
      : await getProtocolSettings(agent.id);
    return { archived: 0, generatedNow: 0, postsPerDay: settings.postsPerDay, minQueueSize: settings.minQueueSize, regeneration };
  }

  await Promise.all(queued.map((tweet) => updateTweet(tweet.id, {
    status: 'quarantined',
    preQuarantineStatus: tweet.status === 'quarantined'
      ? (tweet.preQuarantineStatus || 'queued')
      : tweet.status,
    quarantinedAt: now,
    quarantineReason: 'Operator queue refresh: archived so autopilot can regenerate the queue with current ranking rules.',
  })));
  // Sequential on purpose: signal storage is a read-modify-write list, so
  // concurrent appends can drop entries.
  for (const tweet of queued) {
    await addLearningSignal(agent.id, {
      tweetId: tweet.id,
      signalType: 'deleted_from_queue',
      surface: 'queue',
      rewardDelta: 0,
      reason: 'Archived for a queue refresh without editorial rejection.',
      metadata: { softArchive: true },
    });
  }

  let settings = await getProtocolSettings(agent.id);
  if (typeof options.postsPerDay === 'number' && Number.isFinite(options.postsPerDay)) {
    settings = await updateProtocolSettings(agent.id, {
      postsPerDay: clampPostsPerDay(options.postsPerDay),
    });
  }

  if (queued.length > 0) {
    await addPostLogEntry(agent.id, {
      agentId: agent.id,
      tweetId: '',
      xTweetId: '',
      content: '',
      format: 'queue_refresh',
      topic: 'generation',
      postedAt: now,
      source: 'manual',
      action: 'skipped',
      reason: `Operator refresh archived ${queued.length} queued draft${queued.length === 1 ? '' : 's'}; regenerating fresh at ${settings.postsPerDay}/day.`,
    });
  }

  const generatedNow = await refillQueue(agent, Math.max(settings.minQueueSize, 2));
  return {
    archived: queued.length,
    generatedNow,
    postsPerDay: settings.postsPerDay,
    minQueueSize: settings.minQueueSize,
  };
}
function getStaleSelectionReason(candidate: Tweet, live: Tweet | null, agent: Agent): string | null {
  if (!live) return `Stale selection gate: draft ${candidate.id} no longer exists in storage (deleted before posting).`;
  if (String(live.agentId) !== String(agent.id)) return `Stale selection gate: draft ${candidate.id} no longer belongs to this account.`;
  if (live.quarantinedAt) return `Stale selection gate: draft ${candidate.id} was quarantined before posting (${live.quarantineReason || 'no reason recorded'}).`;
  if (live.xTweetId) return `Stale selection gate: draft ${candidate.id} already has an X post receipt.`;
  if (live.status !== 'queued') return `Stale selection gate: draft ${candidate.id} is now ${live.status}, not queued.`;
  if (live.content !== candidate.content) return `Stale selection gate: draft ${candidate.id} was edited after it was ranked; the new copy will be re-validated next tick.`;
  if (live.type !== candidate.type || live.followupForTweetId !== candidate.followupForTweetId
    || live.quoteTweetId !== candidate.quoteTweetId || live.replyConversationId !== candidate.replyConversationId
    || live.parentTweetId !== candidate.parentTweetId || live.parentIdeaId !== candidate.parentIdeaId
    || live.parentDraftCandidateId !== candidate.parentDraftCandidateId) {
    return `Stale selection gate: draft ${candidate.id} changed its publishing target or lineage after ranking.`;
  }
  if (!isAutopostableQueuedTweetForAgent(agent, live)) return `Stale selection gate: draft ${candidate.id} no longer clears the account's publishing eligibility checks.`;
  return null;
}

/**
 * A successful X post whose status write failed leaves the tweet queued while
 * the post log already records its xTweetId. Without this, the next tick
 * sees its own live copy in recent posts, quarantines the draft as a
 * duplicate, and records a negative signal for a post that is live.
 */
async function reconcileQueuedTweetsAlreadyPosted(
  agentId: string,
  queue: Tweet[],
  postLog: PostLogEntry[],
): Promise<Tweet[]> {
  const remaining: Tweet[] = [];
  for (const queuedTweet of queue) {
    const liveEntry = postLog.find((entry) => (
      String(entry.tweetId) === String(queuedTweet.id)
      && Boolean(entry.xTweetId)
      && isSuccessfulOriginalPostLogEntry(entry)
    ));
    if (!liveEntry) {
      remaining.push(queuedTweet);
      continue;
    }
    await updateTweet(queuedTweet.id, {
      status: 'posted',
      xTweetId: liveEntry.xTweetId,
      postedAt: liveEntry.postedAt,
    });
    await addPostLogEntry(agentId, {
      agentId,
      tweetId: queuedTweet.id,
      xTweetId: liveEntry.xTweetId,
      content: queuedTweet.content,
      format: 'queue_reconcile',
      topic: queuedTweet.topic || 'general',
      postedAt: new Date().toISOString(),
      source: 'autopilot',
      action: 'skipped',
      reason: `Reconciled queued draft to posted: X already accepted it as ${liveEntry.xTweetId} at ${liveEntry.postedAt} and only the status write had failed.`,
    }).catch(() => null);
  }
  return remaining;
}

async function validateQueuedTweetsForPosting(
  agent: Agent,
  queuedTweets: Tweet[],
  recentPostedContent: string[] = [],
  recentLog: PostLogEntry[] = [],
  prebuiltContext?: Awaited<ReturnType<typeof buildGenerationContext>>,
): Promise<Tweet[]> {
  const baseContext = prebuiltContext ?? await buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 });
  const nativeContext = { ...baseContext, repetitionHistory: await liveRepetitionHistory(agent.id, baseContext.allTweets || await getTweets(agent.id), queuedTweets),
    recentOriginalLog: recentLog.filter(isSuccessfulOriginalPostLogEntry) };
  const semanticHistoryContent = [...new Set([
    ...recentPostedContent,
    ...(nativeContext?.allTweets || [])
      .filter((tweet) => Boolean(tweet.xTweetId) && ['posted', 'deleted_from_x'].includes(tweet.status))
      .slice(0, 50)
      .map((tweet) => tweet.content),
  ])];
  const { valid: policyCurrentQueue } = await rescoreQueuedTweetsForCurrentPolicy(agent, queuedTweets, nativeContext, { recentLog });
  const validationPassedQueue: Tweet[] = [];
  for (const queuedTweet of policyCurrentQueue) {
    const sanitizedIssue = getSanitizedTweetTextIssue(queuedTweet.content, 'post');
    if (sanitizedIssue) {
      const resolved = await resolveQueuedTweetFailure(agent, queuedTweet, sanitizedIssue);
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: queuedTweet.format || 'unknown',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: `${sanitizedIssue} ${resolved.detail}`,
      });

      if (
        resolved.tweet
        && clearsQueuedPostPreflight(agent, resolved.tweet, semanticHistoryContent, nativeContext)
      ) {
        validationPassedQueue.push(resolved.tweet);
      }
      continue;
    }

    const lengthIssue = getTweetLengthIssue(queuedTweet.content, 'post');
    if (lengthIssue) {
      const resolved = await resolveQueuedTweetFailure(agent, queuedTweet, lengthIssue);
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: queuedTweet.format || 'unknown',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: `${lengthIssue} ${resolved.detail}`,
      });

      if (resolved.tweet && clearsQueuedPostPreflight(agent, resolved.tweet, semanticHistoryContent, nativeContext)) {
        validationPassedQueue.push(resolved.tweet);
      }
      continue;
    }

    const completenessIssue = getTweetCompletenessIssue(queuedTweet.content);
    if (completenessIssue) {
      const resolved = await resolveQueuedTweetFailure(agent, queuedTweet, completenessIssue);
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: queuedTweet.format || 'unknown',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: `${completenessIssue} ${resolved.detail}`,
      });

      if (resolved.tweet && clearsQueuedPostPreflight(agent, resolved.tweet, semanticHistoryContent, nativeContext)) {
        validationPassedQueue.push(resolved.tweet);
      }
      continue;
    }

    const policyIssue = getQueuedAutopostPolicyIssue(agent, queuedTweet);
    if (policyIssue) {
      await updateTweet(queuedTweet.id, {
        status: 'quarantined',
        preQuarantineStatus: queuedTweet.status === 'quarantined'
          ? (queuedTweet.preQuarantineStatus || 'queued')
          : queuedTweet.status,
        quarantinedAt: new Date().toISOString(),
        quarantineReason: policyIssue,
      });
      await addLearningSignal(agent.id, {
        tweetId: queuedTweet.id,
        signalType: 'x_post_rejected',
        surface: 'autopilot',
        rewardDelta: -0.58,
        reason: policyIssue,
        inferred: true,
        metadata: {
          policyGate: 'unsolicited_mentions',
          mentionedHandles: extractMentionSummary(queuedTweet.content),
          confidenceScore: effectiveConfidence(queuedTweet),
          candidateScore: queuedTweet.candidateScore ?? null,
          generationMode: queuedTweet.generationMode ?? null,
          styleMode: queuedTweet.styleMode ?? 'standard',
          creativeLane: queuedTweet.creativeLane ?? null,
        },
      });
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: 'autopost_policy_gate',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: policyIssue,
      });
      continue;
    }

    const authorityIssue = hasCurrentProductionEditorialReceipt(queuedTweet) ? null : getAuthorityProofIssue(queuedTweet.content);
    if (authorityIssue) {
      await updateTweet(queuedTweet.id, {
        status: 'quarantined',
        preQuarantineStatus: queuedTweet.status === 'quarantined'
          ? (queuedTweet.preQuarantineStatus || 'queued')
          : queuedTweet.status,
        quarantinedAt: new Date().toISOString(),
        quarantineReason: authorityIssue,
      });
      await addLearningSignal(agent.id, {
        tweetId: queuedTweet.id,
        signalType: 'x_post_rejected',
        surface: 'autopilot',
        rewardDelta: -0.42,
        reason: authorityIssue,
        inferred: true,
        metadata: {
          qualityGate: 'authority_proof',
          confidenceScore: effectiveConfidence(queuedTweet),
          candidateScore: queuedTweet.candidateScore ?? null,
          generationMode: queuedTweet.generationMode ?? null,
          styleMode: queuedTweet.styleMode ?? 'standard',
          creativeLane: queuedTweet.creativeLane ?? null,
          topic: queuedTweet.topic ?? 'general',
        },
      });
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: 'authority_quality_gate',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: authorityIssue,
      });
      continue;
    }

    const claimEvidenceIssue = getQueuedClaimEvidenceIssue(queuedTweet, queuedOperatorEvidence(nativeContext));
    if (claimEvidenceIssue) {
      await updateTweet(queuedTweet.id, {
        status: 'quarantined',
        preQuarantineStatus: queuedTweet.status === 'quarantined'
          ? (queuedTweet.preQuarantineStatus || 'queued')
          : queuedTweet.status,
        quarantinedAt: new Date().toISOString(),
        quarantineReason: claimEvidenceIssue,
      });
      await addLearningSignal(agent.id, {
        tweetId: queuedTweet.id,
        signalType: 'x_post_rejected',
        surface: 'autopilot',
        rewardDelta: -0.72,
        reason: claimEvidenceIssue,
        inferred: true,
        metadata: {
          qualityGate: 'claim_evidence',
          generationProvider: queuedTweet.generationProvider ?? null,
          generationModel: queuedTweet.generationModel ?? null,
          sourceBrief: queuedTweet.sourceBrief?.slice(0, 500) ?? null,
        },
      });
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: 'claim_evidence_gate',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: claimEvidenceIssue,
      });
      continue;
    }

    const sourceCopyIssue = getQueuedSourceCopyIssue(queuedTweet);
    if (sourceCopyIssue) {
      const resolved = await resolveQueuedTweetFailure(agent, queuedTweet, sourceCopyIssue);
      await addLearningSignal(agent.id, {
        tweetId: queuedTweet.id,
        signalType: 'x_post_rejected',
        surface: 'autopilot',
        rewardDelta: -0.72,
        reason: sourceCopyIssue,
        inferred: true,
        metadata: { qualityGate: 'source_copy' },
      });
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: 'source_copy_gate',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: `${sourceCopyIssue} ${resolved.detail}`,
      });
      continue;
    }

    const fuzzyHistory = repetitionAwareFuzzyHistory(queuedTweet, semanticHistoryContent,
      nativeContext.repetitionHistory, nativeContext.recentOriginalLog);
    const duplicateIssue = getRecentPostDuplicateIssue(queuedTweet.content, fuzzyHistory)
      || getSemanticHistoryIssue(agent, queuedTweet, fuzzyHistory);
    if (duplicateIssue) {
      const resolved = await resolveQueuedTweetFailure(agent, queuedTweet, duplicateIssue);
      await addLearningSignal(agent.id, {
        tweetId: queuedTweet.id,
        signalType: 'x_post_rejected',
        surface: 'autopilot',
        rewardDelta: -0.38,
        reason: duplicateIssue,
        inferred: true,
        metadata: {
          qualityGate: 'recent_duplicate',
          confidenceScore: effectiveConfidence(queuedTweet),
          candidateScore: queuedTweet.candidateScore ?? null,
          generationMode: queuedTweet.generationMode ?? null,
          styleMode: queuedTweet.styleMode ?? 'standard',
          creativeLane: queuedTweet.creativeLane ?? null,
          topic: queuedTweet.topic ?? 'general',
        },
      });
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: queuedTweet.id,
        xTweetId: queuedTweet.xTweetId || '',
        content: queuedTweet.content,
        format: 'recent_duplicate_gate',
        topic: queuedTweet.topic || 'general',
        postedAt: new Date().toISOString(),
        source: 'autopilot',
        action: 'skipped',
        reason: `${duplicateIssue} ${resolved.detail}`,
      });

      if (resolved.tweet && clearsQueuedPostPreflight(agent, resolved.tweet, semanticHistoryContent, nativeContext)) {
        validationPassedQueue.push(resolved.tweet);
      }
      continue;
    }

    validationPassedQueue.push(queuedTweet);
  }
  return validationPassedQueue;
}

async function archiveStaleLowConfidenceQueue(
  agentId: string,
  tweets: Tweet[],
  threshold: number,
  mode: ProtocolSettings['autonomyMode'],
  now = Date.now(),
  force = false,
): Promise<number> {
  const staleLowConfidenceTweets = tweets.filter((tweet) => {
    const createdAt = new Date(tweet.createdAt).getTime();
    return (force || (Number.isFinite(createdAt) && now - createdAt >= STALE_LOW_CONFIDENCE_QUEUE_MS))
      && !isConfidenceEligibleForAutopost(tweet, mode, threshold);
  });

  if (staleLowConfidenceTweets.length === 0) return 0;

  await Promise.all(staleLowConfidenceTweets.map((tweet) => updateTweet(tweet.id, {
    status: 'quarantined',
    preQuarantineStatus: tweet.status === 'quarantined'
      ? (tweet.preQuarantineStatus || 'queued')
      : tweet.status,
    quarantinedAt: new Date(now).toISOString(),
    quarantineReason: `Auto-archived from autopost queue: confidence ${effectiveConfidence(tweet).toFixed(3)} stayed below the active threshold ${effectiveAutopostThreshold(tweet, mode, threshold).toFixed(2)}.`,
  })));

  await addPostLogEntry(agentId, {
    agentId,
    tweetId: '',
    xTweetId: '',
    content: '',
    format: 'queue_refresh',
    topic: 'generation',
    postedAt: new Date().toISOString(),
    source: 'autopilot',
    action: 'skipped',
    reason: `Moved ${staleLowConfidenceTweets.length} stale low-confidence draft${staleLowConfidenceTweets.length === 1 ? '' : 's'} out of the autopost queue so fresh candidates can be generated.`,
  });

  return staleLowConfidenceTweets.length;
}

export async function archiveStaleNetworkTopicQueue(
  agentId: string,
  tweets: Tweet[],
  currentTopics: TrendingTopic[],
  options: { currentReadComplete?: boolean; now?: number } = {},
): Promise<number> {
  const now = options.now ?? Date.now();
  const currentNetworkTopicIds = new Set(
    currentTopics
      .filter((topic) => topic.discoveryMethod === 'followed_network')
      .map(getTrendingTopicStableId),
  );
  const stale = tweets.filter((tweet) => {
    const topicId = String(tweet.trendTopicId || '');
    if (!isFollowedNetworkSource(tweet)) return false;
    const createdAt = Date.parse(tweet.createdAt);
    if (!Number.isFinite(createdAt)) return false;
    const age = now - createdAt;
    if (age >= MAX_NETWORK_TOPIC_QUEUE_MS) return true;
    return options.currentReadComplete === true
      && age >= STALE_NETWORK_TOPIC_QUEUE_MS
      && !currentNetworkTopicIds.has(topicId);
  });

  if (stale.length === 0) return 0;

  await Promise.all(stale.map((tweet) => updateTweet(tweet.id, {
    status: 'quarantined',
    preQuarantineStatus: tweet.status === 'quarantined'
      ? (tweet.preQuarantineStatus || 'queued')
      : tweet.status,
    quarantinedAt: new Date(now).toISOString(),
    quarantineReason: 'Auto-archived from autopost queue: its followed-network topic lost current momentum support.',
  })));
  await addPostLogEntry(agentId, {
    agentId,
    tweetId: '',
    xTweetId: '',
    content: '',
    format: 'queue_refresh',
    topic: 'network_topics',
    postedAt: new Date(now).toISOString(),
    source: 'autopilot',
    action: 'skipped',
    reason: `Moved ${stale.length} stale network-topic draft${stale.length === 1 ? '' : 's'} out of the autopost queue after refreshed follow-graph evidence no longer supported the subject.`,
  });
  return stale.length;
}

export async function inspectAutopilotQueue(
  agentId: string,
  settingsArg?: ProtocolSettings,
  postLogArg?: PostLogEntry[],
): Promise<AutopilotQueueHealth> {
  const settings = settingsArg || await getProtocolSettings(agentId);
  const threshold = getAutonomyConfidenceThreshold(settings.autonomyMode || 'balanced');
  const [queue, agent, postLog] = await Promise.all([getQueuedTweets(agentId), getAgent(agentId),
    postLogArg || getPostLog(agentId, AUTOPILOT_POST_LOG_WINDOW)]);
  const activeQueue = queue.filter((tweet) => isAutopostableQueuedTweetForAgent(agent, tweet));
  const completeQueue = activeQueue.filter((tweet) => !getTweetCompletenessIssue(tweet.content));
  const confidenceValues = completeQueue.map(effectiveConfidence);
  const staleCutoff = Date.now() - STALE_LOW_CONFIDENCE_QUEUE_MS;

  const postable = completeQueue.filter(tweet => isConfidenceEligibleForAutopost(tweet, settings.autonomyMode || 'balanced', threshold));
  const forecast = forecastUpcomingPostingSlots(agentId, postLog, postable, settings.minQueueSize, settings.postsPerDay);
  return {
    coveredSlots: forecast.coveredSlots, uncoveredSlots: forecast.uncoveredSlots,
    refillableSlots: forecast.refillableSlots, beyondFreshHorizonUncoveredSlots: forecast.beyondFreshHorizonUncoveredSlots,
    expiringBeforeSlotIds: forecast.expiringBeforeSlotIds,
    queueDepth: queue.length,
    activeQueueDepth: activeQueue.length,
    postableQueueDepth: postable.length,
    lowConfidenceDepth: completeQueue.filter((tweet) =>
      !isConfidenceEligibleForAutopost(tweet, settings.autonomyMode || 'balanced', threshold)
    ).length,
    staleLowConfidenceDepth: completeQueue.filter((tweet) =>
      !isConfidenceEligibleForAutopost(tweet, settings.autonomyMode || 'balanced', threshold)
      && new Date(tweet.createdAt).getTime() < staleCutoff
    ).length,
    threshold,
    mode: settings.autonomyMode || 'balanced',
    maxConfidence: confidenceValues.length > 0 ? Math.max(...confidenceValues) : null,
  };
}

export async function selfHealAutopilotQueue(
  agent: Agent,
  settingsArg?: ProtocolSettings,
  options: { forceArchiveLowConfidence?: boolean } = {},
): Promise<AutopilotQueueSelfHealResult> {
  const settings = settingsArg || await getProtocolSettings(agent.id);
  const before = await inspectAutopilotQueue(agent.id, settings);

  if (before.postableQueueDepth > 0) {
    if (before.refillableSlots > 0) {
      const generated = await refillQueue(agent, before.refillableSlots);
      return { archived: 0, generated, before, after: generated ? await inspectAutopilotQueue(agent.id, settings) : before,
        action: `${before.refillableSlots} upcoming slots need drafts; generated ${generated}` };
    }
    return {
      archived: 0,
      generated: 0,
      before,
      after: before,
      action: 'queue already has postable drafts',
    };
  }

  const queuedTweets = await getQueuedTweets(agent.id);
  const completeActiveQueue = queuedTweets
    .filter((tweet) => isAutopostableQueuedTweetForAgent(agent, tweet) && !getTweetCompletenessIssue(tweet.content));
  const archived = await archiveStaleLowConfidenceQueue(
    agent.id,
    completeActiveQueue,
    before.threshold,
    settings.autonomyMode || 'balanced',
    Date.now(),
    options.forceArchiveLowConfidence,
  );
  const generated = before.refillableSlots > 0 ? await refillQueue(agent, before.refillableSlots) : 0;
  const after = await inspectAutopilotQueue(agent.id, settings);

  return {
    archived,
    generated,
    before,
    after,
    action: `archived ${archived}, generated ${generated}`,
  };
}

export function autopilotQueueDispatchScore(tweet: Tweet, now = Date.now()): number {
  const baseScore = typeof tweet.rewardPrediction === 'number' && Number.isFinite(tweet.rewardPrediction)
    ? tweet.rewardPrediction
    : ((tweet.candidateScore ?? 0) / 100);
  const isSourcedNews = tweet.sourceLane !== 'banger_return' && Boolean(
    tweet.storyClusterId
    || tweet.evidenceReferences?.some((ref) => Boolean(ref.sourceDocumentId))
    || tweet.generationEvidenceReferences?.some((ref) => Boolean(ref.sourceDocumentId)),
  );
  if (!isSourcedNews) return baseScore;
  const expiresAt = queuedDraftExpiresAt(tweet);
  const urgentNewsBoost = Number.isFinite(expiresAt) && expiresAt - now <= 12 * 3600_000 ? 0.25 : 0;
  return baseScore + urgentNewsBoost;
}

/**
 * Run full autopilot for a single agent — posting + replies.
 */
export async function runAutopilot(agent: Agent): Promise<AutopilotResult> {
  const agentId = agent.id;

  const { getAgentAutomationEntitlement } = await import('./automation-entitlement');
  const entitlement = await getAgentAutomationEntitlement(agentId, { agent });
  if (!entitlement.eligible) {
    return { agentId, action: 'skipped', reason: entitlement.reason };
  }

  if (!agent.isConnected || !agent.apiKey || !agent.apiSecret || !agent.accessToken || !agent.accessSecret) {
    return { agentId, action: 'skipped', reason: 'X API not connected' };
  }

  const settings = await getProtocolSettings(agentId);

  const keys = decodeKeys({
    apiKey: agent.apiKey,
    apiSecret: agent.apiSecret,
    accessToken: agent.accessToken,
    accessSecret: agent.accessSecret,
  });

  if (durableGenerationEnabled(agent.id,settings)) {
    const pending = await reconcileOriginalPostDispatch(agent,keys);
    if (pending) return {agentId,action:'skipped',reason:pending};
  }

  // --- Auto-post from queue ---
  if (!settings.enabled) {
    // Supervised drafting: with auto-post off, keep reviewable drafts ready so
    // turning autopilot on (or approving manually) is never blocked on an empty
    // queue. Nothing is posted here; the refill caps to the queue deficit.
    let drafted = 0;
    if (isGeoffreyAccount(agent.handle)) {
      try {
        drafted = await refillQueue(agent, settings.minQueueSize + 3);
      } catch (err) {
        console.error('[autopilot] supervised refill failed', agentId, err instanceof Error ? err.message : err);
      }
    }
    const draftedNote = drafted > 0 ? `; drafted ${drafted} for review` : '';
    return {
      agentId,
      action: 'skipped',
      reason: 'Auto-post disabled' + draftedNote,
    };
  }

  const postLog = await getPostLog(agentId, AUTOPILOT_POST_LOG_WINDOW);

  // Content calendar: if today has a topic focus, pass it to generation
  const dayOfWeek = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date().getDay()];
  const todaysTopic = settings.contentCalendar?.[dayOfWeek] || null;

  // Fast feedback: check if any post from the last 2 hours is going viral (3x above average)
  let momentumTopic: string | null = null;
  const veryRecentPosts = postLog
    .filter((e) => isSuccessfulOriginalPostLogEntry(e) && new Date(e.postedAt).getTime() > Date.now() - 2 * 60 * 60 * 1000);

  if (veryRecentPosts.length > 0) {
    // We can't check engagement in real-time from post log (no likes stored there),
    // but we can check performance history for very recent tweets
    const perfHistory = await getPerformanceHistory(agentId, 20);
    const recentPerf = perfHistory.filter(
      (p) => new Date(p.checkedAt).getTime() > Date.now() - 2 * 60 * 60 * 1000
    );
    if (recentPerf.length > 0) {
      const avgLikes = perfHistory.length > 5
        ? perfHistory.reduce((s, p) => s + p.likes, 0) / perfHistory.length
        : 0;
      const hotTweet = recentPerf.find((p) => p.likes > avgLikes * 3 && p.likes >= 10);
      if (hotTweet) {
        momentumTopic = hotTweet.topic || hotTweet.format;
        console.log(`[autopilot] Momentum detected: "${hotTweet.content.slice(0, 50)}..." (${hotTweet.likes} likes, avg is ${Math.round(avgLikes)})`);
      }
    }
  }

  // Heal broken queued drafts before cooldown so the queue stays healthy even
  // during long off-peak pauses.
  let queue = await getQueuedTweets(agentId);
  queue = await reconcileQueuedTweetsAlreadyPosted(agentId, queue, postLog);
  queue = (await rescoreQueuedTweetsForCurrentPolicy(agent, queue, null, { recentLog: postLog })).valid;
  const healedQueue: typeof queue = [];
  for (const queuedTweet of queue) {
    const queueIssue = queuedTweet.quarantinedAt
      ? (queuedTweet.quarantineReason || 'Draft was previously quarantined after a posting failure.')
      : getTweetCompletenessIssue(queuedTweet.content);

    if (!queueIssue) {
      healedQueue.push(queuedTweet);
      continue;
    }

    const resolved = await resolveQueuedTweetFailure(agent, queuedTweet, queueIssue);
    if (resolved.tweet) {
      healedQueue.push(resolved.tweet);
    }

    await addPostLogEntry(agentId, {
      agentId,
      tweetId: queuedTweet.id,
      xTweetId: queuedTweet.xTweetId || '',
      content: queuedTweet.content,
      format: queuedTweet.format || 'unknown',
      topic: queuedTweet.topic || 'general',
      postedAt: new Date().toISOString(),
      source: 'autopilot',
      action: 'skipped',
      reason: `${queueIssue} ${resolved.detail}`,
    });
  }
  queue = healedQueue;
  if (queue.some(isFollowedNetworkSource)) {
    const [topicSnapshot, topicState] = await Promise.all([
      getTrendingCacheSnapshot(agentId),
      getTopicIntelligenceState(agentId),
    ]);
    const observedAt = Date.parse(topicState?.observedAt || '');
    const currentReadComplete = Boolean(
      topicSnapshot?.isFresh
      && topicState?.sourceComplete === true
      && Number.isFinite(observedAt)
      && Date.now() - observedAt <= CURRENT_NETWORK_TOPIC_READ_MS,
    );
    const archivedNetworkTopics = await archiveStaleNetworkTopicQueue(
      agentId,
      queue,
      Array.isArray(topicSnapshot?.data) ? topicSnapshot.data as TrendingTopic[] : [],
      { currentReadComplete },
    );
    if (archivedNetworkTopics > 0) {
      queue = await getQueuedTweets(agentId);
    }
  }
  let activeQueue = queue.filter((tweet) => isAutopostableQueuedTweetForAgent(agent, tweet));

  // Ensure queue has content
  const { refillableSlots } = forecastUpcomingPostingSlots(agentId, postLog, activeQueue, settings.minQueueSize, settings.postsPerDay);
  if (refillableSlots > 0) {
    const generated = await refillQueue(agent, refillableSlots, {
      scheduledTopic: todaysTopic,
      momentumTopic,
    });
    if (generated > 0) {
      queue = await getQueuedTweets(agentId);
      activeQueue = queue.filter((tweet) => isAutopostableQueuedTweetForAgent(agent, tweet));
    }
  }

  // Clamp postsPerDay to the shared automated maximum
  const safePostsPerDay = effectivePostsPerDay(settings.postsPerDay);
  const baseIntervalMs = (24 / safePostsPerDay) * 60 * 60 * 1000;

  // Peak hour clustering: during peak hours, use 40% of normal cooldown (post more often).
  // During off-peak, use 3x cooldown (post less often). This clusters posts into high-engagement windows.
  const currentHour = new Date().getUTCHours();
  const hasPeakHours = settings.peakHours && settings.peakHours.length > 0;
  const isPeakHour = hasPeakHours && settings.peakHours.includes(currentHour);
  const cooldownMultiplier = hasPeakHours ? (isPeakHour ? 0.4 : 3.0) : 1.0;

  if (settings.postCooldownUntil) {
    const cooldownUntilMs = new Date(settings.postCooldownUntil).getTime();
    if (Number.isFinite(cooldownUntilMs) && cooldownUntilMs > Date.now()) {
      const minsLeft = Math.max(1, Math.round((cooldownUntilMs - Date.now()) / 60000));
      return {
        agentId,
        action: 'skipped',
        reason: `X post API backoff: ${minsLeft}m until retry`,
      };
    }
    await updateProtocolSettings(agentId, { postCooldownUntil: null });
  }

  const latestLoggedPostAt = latestSuccessfulOriginalPostAt(postLog);
  const settingsLastPostedMs = settings.lastPostedAt ? new Date(settings.lastPostedAt).getTime() : NaN;
  const loggedLastPostedMs = latestLoggedPostAt ? new Date(latestLoggedPostAt).getTime() : NaN;
  const cadenceAnchor = Number.isFinite(loggedLastPostedMs) && (!Number.isFinite(settingsLastPostedMs) || loggedLastPostedMs > settingsLastPostedMs)
    ? latestLoggedPostAt
    : settings.lastPostedAt;
  // Seed the jitter with the slot anchor so every tick evaluates the same
  // sampled interval for this slot instead of re-rolling until a low draw wins.
  const minIntervalMs = jitterInterval(
    Math.round(baseIntervalMs * cooldownMultiplier),
    cadenceAnchor ? `${agentId}:${cadenceAnchor}` : null,
  );
  if (durableGenerationEnabled(agent.id,settings)) {
    const cadence=originalPostingCadence(agent.id,postLog.filter(isSuccessfulOriginalPostLogEntry),Date.now(),settings.postsPerDay);
    if(!cadence.due) return {agentId,action:'skipped',reason:cadence.nextAt
      ? `Next original slot: ${cadence.nextAt}. ${cadence.confirmedOriginals}/${cadence.dailyTarget} confirmed this Pacific day.`
      : `Daily original limit (${cadence.dailyTarget}) reached; next action is tomorrow’s first slot.`};
  } else if (cadenceAnchor) {
    const elapsed = Date.now() - new Date(cadenceAnchor).getTime();
    if (elapsed < minIntervalMs) {
      const minsLeft = Math.round((minIntervalMs - elapsed) / 60000);
      return {
        agentId,
        action: 'skipped',
        reason: `Cooldown: ${minsLeft}m until next post${isPeakHour ? ' (peak hour, faster)' : ''}`,
      };
    }
  }

  // Daily hard cap — stop posting if we've hit the absolute limit
  if (
    countPostsInLast24h(postLog) >= MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY
    || isDailyCapReached(postLog)
  ) {
    return {
      agentId,
      action: 'skipped',
      reason: 'Daily post cap reached — pausing until tomorrow',
    };
  }

  if (activeQueue.length === 0) {
    const durableState = durableGenerationEnabled(agentId, settings)
      ? await Promise.all([getGenerationJob(agentId), getGenerationCanary(agentId)]) : null;
    const recentGenerations = await getGenerationRuns(agentId, durableState ? 120 : 1);
    const latestGeneration = durableState
      ? recentGenerations.find(run => run.id === durableState[0]?.id)
      : recentGenerations[0];
    const failures = durableState ? generationFailureDiagnostics(durableState[0]?.id, await getDraftCandidates(agentId, 600), durableState[0]?.checkpoints?.selectedIdeas as string[] | undefined) : null;
    const emptyQueueReason = durableState
      ? originalQueueBlockerReason(durableState[0], durableState[1], failures?.assessedDrafts ? failures.assessedRejectionCounts : failures?.hasActiveSelection ? failures.currentPreflightRejectionCounts : latestGeneration?.rejectionCounts)
      : latestGeneration?.outcomeCode === 'budget_exhausted'
      ? 'AI generation budget limit reached. Queue refill is paused; existing spending limits remain in effect.'
      : 'Queue empty after auto-repair and generation attempts';
    return {
      agentId,
      action: 'skipped',
      reason: emptyQueueReason,
    };
  }

  // Pick tweet with diversity awareness (avoids consecutive same-format/topic + near-duplicates)
  const recentPostEntries = postLog
    .filter(isSuccessfulOriginalPostLogEntry)
    .slice(0, 10)
    .map((e) => ({ format: e.format, topic: e.topic, content: e.content }));
  const recentPostedContent = recentPostEntries.map((entry) => entry.content);
  const validationContext = await buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 });
  let validationPassedQueue = await validateQueuedTweetsForPosting(agent, activeQueue, recentPostedContent, postLog, validationContext);

  if (validationPassedQueue.length === 0) {
    return {
      agentId,
      action: 'skipped',
      reason: 'No queued tweets were salvageable after auto-repair.',
    };
  }

  const confidenceThreshold = getAutonomyConfidenceThreshold(settings.autonomyMode || 'balanced');
  let confidenceFiltered = validationPassedQueue.filter((tweet) => (
    isConfidenceEligibleForAutopost(tweet, settings.autonomyMode || 'balanced', confidenceThreshold)
  ));

  if (confidenceFiltered.length === 0) {
    const archived = await archiveStaleLowConfidenceQueue(agentId, validationPassedQueue, confidenceThreshold, settings.autonomyMode || 'balanced');
    if (archived > 0) {
      const generated = await refillQueue(agent, Math.max(settings.minQueueSize + 3, archived), {
        scheduledTopic: todaysTopic,
        momentumTopic,
      });

      if (generated > 0) {
        queue = await getQueuedTweets(agentId);
        activeQueue = queue.filter((tweet) => isAutopostableQueuedTweetForAgent(agent, tweet));
        validationPassedQueue = await validateQueuedTweetsForPosting(agent, activeQueue, recentPostedContent, postLog);
        confidenceFiltered = validationPassedQueue.filter((tweet) => (
          isConfidenceEligibleForAutopost(tweet, settings.autonomyMode || 'balanced', confidenceThreshold)
        ));
      }
    }
  }

  if (confidenceFiltered.length === 0) {
    return {
      agentId,
      action: 'skipped',
      reason: `No queued tweet cleared the ${settings.autonomyMode || 'balanced'} confidence threshold (${confidenceThreshold.toFixed(2)}).`,
    };
  }

  const dispatchNow = Date.now();
  const rankedQueue = [...confidenceFiltered].sort((a, b) =>
    autopilotQueueDispatchScore(b, dispatchNow) - autopilotQueueDispatchScore(a, dispatchNow) ||
    (b.candidateScore ?? 0) - (a.candidateScore ?? 0) ||
    (b.confidenceScore ?? 0) - (a.confidenceScore ?? 0) ||
    a.createdAt.localeCompare(b.createdAt)
  );
  // The queue snapshot can be minutes old by now (refill and validation run
  // in between), and operator delete/edit/refresh routes do not take the
  // autopilot lock. Re-read the pick from storage and skip it if it is no
  // longer the queued draft we ranked, falling through to the next candidate.
  // The re-read below still leaves a window: an operator delete or edit that
  // lands after it would otherwise be published anyway. Every queue write bumps
  // the agent's queue version, so capture it before the re-read and re-check it
  // as the last step before the X call.
  const queueVersionBeforeSelection = await getQueueVersion(agentId);
  // Reuse the paid editorial proof against the current committed history.
  // The queue-version check below still fences concurrent edits and posts.
  resetReadCache();
  const selectionHistory = await liveRepetitionHistory(agentId, await getTweets(agentId), rankedQueue);
  const selectionPool = [...rankedQueue];
  let tweet: Tweet | null = null;
  while (selectionPool.length > 0) {
    const candidate = pickDiverseTweet(selectionPool, recentPostEntries) || selectionPool[0];
    const staleReason = getStaleSelectionReason(candidate, await getTweet(candidate.id, { fresh: true }), agent)
      || getOriginalRepetitionPublishIssue(candidate, selectionHistory);
    if (!staleReason) {
      tweet = candidate;
      break;
    }
    selectionPool.splice(selectionPool.indexOf(candidate), 1);
    await addPostLogEntry(agentId, {
      agentId,
      tweetId: candidate.id,
      xTweetId: candidate.xTweetId || '',
      content: candidate.content,
      format: 'stale_selection_gate',
      topic: candidate.topic || 'general',
      postedAt: new Date().toISOString(),
      source: 'autopilot',
      action: 'skipped',
      reason: staleReason,
    }).catch(() => null);
  }
  if (!tweet) {
    return {
      agentId,
      action: 'skipped',
      reason: 'Every ranked draft changed in storage before posting; nothing was posted.',
    };
  }

  const queueVersionBeforePost = await getQueueVersion(agentId);
  if (queueVersionBeforePost !== queueVersionBeforeSelection) {
    const mutationReason = `Queue mutation gate: the queue changed (version ${queueVersionBeforeSelection} -> ${queueVersionBeforePost}) after draft ${tweet.id} was re-read, so the post was cancelled rather than racing an operator delete or edit. The queue is re-validated next tick.`;
    await addPostLogEntry(agentId, {
      agentId,
      tweetId: tweet.id,
      xTweetId: tweet.xTweetId || '',
      content: tweet.content,
      format: 'queue_mutation_gate',
      topic: tweet.topic || 'general',
      postedAt: new Date().toISOString(),
      source: 'autopilot',
      action: 'skipped',
      reason: mutationReason,
    }).catch(() => null);
    return {
      agentId,
      action: 'skipped',
      reason: mutationReason,
      tweetId: tweet.id,
      content: tweet.content,
      format: tweet.format || 'unknown',
      topic: tweet.topic || 'general',
    };
  }

  let result: Awaited<ReturnType<typeof postTweet>>;
  try {
    result = durableGenerationEnabled(agent.id,settings) ? await dispatchOriginalPost(agent,tweet,keys) : await postTweet(keys, tweet.content, { username: agent.handle });
  } catch (err) {
    if (err instanceof OriginalDispatchPendingError) return {agentId,action:'skipped',reason:err.message,tweetId:tweet.id};
    const message = formatActionError(err, 'post_tweet', {
      draftId: tweet.id,
      format: tweet.format || 'unknown',
      topic: tweet.topic || 'general',
    });

    const isInvalidCredentials = isInvalidTwitterCredentialError(err);
    if (isInvalidCredentials) {
      await invalidateAgentConnection(agentId);
      return {
        agentId,
        action: 'error',
        reason: `X credentials rejected by X. Agent disconnected, reconnect in Settings. ${message}`,
        tweetId: tweet.id,
        content: tweet.content,
        format: tweet.format || 'unknown',
        topic: tweet.topic || 'general',
      };
    }
    const backoff = getTwitterBackoff(err);
    if (backoff) {
      await updateProtocolSettings(agentId, { postCooldownUntil: backoff.pauseUntil });
      return {
        agentId,
        action: 'error',
        reason: `${backoff.kind} — pausing ${backoff.description}. ${message}`,
        tweetId: tweet.id,
        content: tweet.content,
        format: tweet.format || 'unknown',
        topic: tweet.topic || 'general',
      };
    }

    const resolved = await resolveQueuedTweetFailure(agent, tweet, message);
    await addLearningSignal(agentId, {
      tweetId: tweet.id,
      signalType: 'x_post_rejected',
      surface: 'autopilot',
      rewardDelta: -0.75,
      reason: message,
      metadata: {
        confidenceScore: effectiveConfidence(tweet),
        candidateScore: tweet.candidateScore ?? null,
        generationMode: tweet.generationMode ?? null,
        styleMode: tweet.styleMode ?? 'standard',
        draftExperimentId: tweet.draftExperimentId ?? null,
        creativeLane: tweet.creativeLane ?? null,
        experimentHoldout: tweet.experimentHoldout === true,
      },
    });

    return {
      agentId,
      action: 'error',
      reason: `${message} ${resolved.detail}`,
      tweetId: tweet.id,
      content: resolved.tweet?.content ?? tweet.content,
      format: (resolved.tweet?.format ?? tweet.format) || 'unknown',
      topic: (resolved.tweet?.topic ?? tweet.topic) || 'general',
    };
  }

  const postedAt = new Date().toISOString();
  const persistenceWarnings: string[] = [];
  const capturePersistence = async (label: string, write: Promise<unknown>) => {
    try {
      await write;
    } catch (err) {
      persistenceWarnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  await capturePersistence(
    'tweet_status',
    updateTweet(tweet.id, { status: 'posted', xTweetId: result.tweetId, postedAt }),
  );

  await capturePersistence(
    'protocol_settings',
    updateProtocolSettings(agentId, {
      lastPostedAt: postedAt,
      postCooldownUntil: null,
      totalAutoPosted: settings.totalAutoPosted + 1,
    }),
  );

  await capturePersistence(
    'learning_signal',
    addLearningSignal(agentId, {
      tweetId: tweet.id,
      xTweetId: result.tweetId,
      signalType: 'x_post_succeeded',
      surface: 'autopilot',
      rewardDelta: 0.65,
      metadata: {
        ...buildGenerationLearningMetadata(tweet),
        confidenceScore: effectiveConfidence(tweet),
        candidateScore: tweet.candidateScore ?? null,
        generationMode: tweet.generationMode ?? null,
        styleMode: tweet.styleMode ?? 'standard',
        draftExperimentId: tweet.draftExperimentId ?? null,
        creativeLane: tweet.creativeLane ?? null,
        experimentHoldout: tweet.experimentHoldout === true,
      },
    }),
  );

  await capturePersistence(
    'post_log',
    addPostLogEntry(agentId, {
      agentId,
      tweetId: tweet.id,
      xTweetId: result.tweetId,
      content: tweet.content,
      format: tweet.format || tweet.topic || 'unknown',
      topic: tweet.topic || 'general',
      postedAt,
      source: 'autopilot',
      reason: `Posted with confidence ${effectiveConfidence(tweet).toFixed(2)} in ${settings.autonomyMode || 'balanced'} mode.`
        + (persistenceWarnings.length ? ` Persistence warnings: ${persistenceWarnings.join('; ')}` : ''),
    }),
  );

  return {
    agentId,
    action: 'posted',
    reason: `Posted to X as @${result.username}`
      + (persistenceWarnings.length ? `; persistence warnings: ${persistenceWarnings.join('; ')}` : ''),
    tweetId: tweet.id,
    xTweetId: result.tweetId,
    content: tweet.content,
  };
}

// ─── Queue refill ────────────────────────────────────────────────────────────

export async function refillQueue(
  agent: Agent,
  count: number,
  bias: { scheduledTopic?: string | null; momentumTopic?: string | null } = {},
  options: { attemptId?: string | null; generationWorker?: boolean } = {},
): Promise<number> {
  try {
    const workerSettings = await getProtocolSettings(agent.id);
    if (durableGenerationEnabled(agent.id,workerSettings) && !options.generationWorker) return 0;
    const entitlement = await assertAgentAutomationEntitlement(agent.id, { agent });
    let refillCount = Math.min(2, Math.max(0, count));
    let dueWithEmptyQueue = false;
    if (refillCount <= 0) return 0;
    const analysis = await getAnalysis(agent.id);
    if (!analysis) return 0;

    const context = await buildGenerationContext(agent, {
      negativeLimit: 10,
      directiveLimit: 10,
    });
    if (isGeoffreyAccount(agent.handle)) {
      const settings = context.settings;
      const [currentQueue, postLog] = await Promise.all([getQueuedTweets(agent.id), getPostLog(agent.id, AUTOPILOT_POST_LOG_WINDOW)]);
      const valid = await validateQueuedTweetsForPosting(
        agent,
        currentQueue.filter(tweet => !tweet.quarantinedAt && tweet.type !== 'reply' && !tweet.followupForTweetId),
        [],
        postLog,
        context,
      );
      const forecast = forecastUpcomingPostingSlots(agent.id, postLog, valid, settings.minQueueSize, settings.postsPerDay);
      dueWithEmptyQueue = !!options.generationWorker && currentQueue.length === 0 && forecast.slots?.[0]?.tweetId === null
        && Date.parse(forecast.slots[0].slotAt) <= Date.now();
      refillCount = Math.min(refillCount, forecast.refillableSlots);
      if (process.env.NODE_ENV !== 'test') {
        console.info('[refill]', JSON.stringify({ agentId: agent.id, requested: count, queued: currentQueue.length, valid: valid.length, coveredSlots: forecast.coveredSlots, minQueueSize: settings.minQueueSize, refillCount }));
      }
      if (refillCount === 0) return 0;
    }
    if (context.learnings?.voiceCorpus?.active !== true) {
      context.learnings = await buildLearnings(agent);
    }
    const { voiceProfile, learnings, settings, style, recentPosts, allTweets, memory, signals = [] } = context;
    const publishingModelStack = resolvePublishingV2ModelStacks(agent.handle).activeStack;
    const trendingSnapshot = await getTrendingCacheSnapshot(agent.id).catch(() => null);
    const cachedTopics = Array.isArray(trendingSnapshot?.data) ? trendingSnapshot.data as TrendingTopic[] : [];
    const trending = durableGenerationEnabled(agent.id, settings)
      ? retainQualifiedTopicPackets(cachedTopics, [])
      : trendingSnapshot?.isFresh ? cachedTopics : null;

    // If momentum or calendar focus exists, pass those biases into generation
    // so the batch can explore timely angles instead of repeating evergreen takes.

    const generationStyle = {
      ...style,
      bias: {
        scheduledTopic: bias.scheduledTopic ?? style.bias.scheduledTopic,
        momentumTopic: bias.momentumTopic ?? style.bias.momentumTopic,
      },
    };

    const queueFingerprint = allTweets
      .filter((tweet) => tweet.status === 'queued' && !tweet.quarantinedAt)
      .map((tweet) => tweet.id)
      .sort()
      .join(',') || 'empty';
    const attemptId = String(options.attemptId || '').trim().slice(0, 160);
    const refillTrigger = `refill:${trendingSnapshot?.cachedAt || 'no-research'}:${Math.floor(Date.now() / (2 * 60 * 60 * 1000))}:queue:${queueFingerprint}${attemptId ? `:attempt:${attemptId}` : ''}`;
    const allBatch = refillCount <= 0
      ? []
      : await generatePublishingBatchV2({
          agentId: agent.id,
          count: refillCount,
          request: { surface: 'original', triggerId: refillTrigger },
          ...(dueWithEmptyQueue ? { dueWithEmptyQueue: true } : {}),
          durableGeneration: durableGenerationEnabled(agent.id,settings),
          voiceProfile,
          analysis,
          learnings,
          style: generationStyle,
          recentPosts,
          allTweets,
          memory,
          signals,
          trending,
          modelStack: publishingModelStack,
          mode: 'live',
          allowQualityRetry: Boolean(attemptId),
          entitlement,
        });

    // Generation can span several posting ticks. Admission must see copies
    // committed while the paid stages ran, including a crash-replayed result.
    resetReadCache();
    const admissionHistory = await getTweets(agent.id);
    // Only copy that reached a committed lifecycle state can block a refill.
    // Quarantined and unreviewed artifacts are failed attempts, not editorial memory.
    const recentContent = getCommittedTweetCopyMemoryV2(admissionHistory, { limit: 50 });
    const operatorEvidence = [
      ...(learnings?.operatorVoiceReference?.pinnedExamples || []),
      ...(learnings?.operatorVoiceReference?.startupRegisterExamples || []),
      ...(learnings?.operatorVoiceReference?.bestPerformers || []),
    ].map((entry) => entry.content);
    const contentMixHistory = [...admissionHistory];
    let repetitionHistory = [...admissionHistory];
    let includedTimeline = false;
    const refreshReturnHistory = async (candidate: Pick<Tweet, 'assessmentReceipt' | 'contentProvenance' | 'generationSurface'>) => {
      if (includedTimeline) return;
      const history = await liveRepetitionHistory(agent.id, repetitionHistory, [candidate, ...allBatch]);
      includedTimeline = history !== repetitionHistory;
      repetitionHistory = history;
    };

    const addBatchItems = async (items: typeof allBatch): Promise<number> => {
      let addedFromBatch = 0;
      const traceCache = new Map<string, GenerationRunTrace>();
      const recordQueueDecision = async (
        item: RankedProtocolTweet,
        outcome: 'persisted' | 'rejected' | 'deferred',
        rejectionCode: string | null = null,
        options: { persistedToQueue?: boolean } = {},
      ) => {
        const runId = item.generationRunId;
        if (!runId) return;
        let trace = traceCache.get(runId);
        if (!trace) {
          trace = (await getGenerationRuns(agent.id, 50)).find((run) => run.id === runId);
          if (!trace) return;
        }
        const persistedToQueue = outcome === 'persisted' || (outcome === 'deferred' && options.persistedToQueue === true);
        const stageCounts = {
          ...trace.stageCounts,
          queueCandidatesEvaluated: (trace.stageCounts.queueCandidatesEvaluated || 0) + 1,
          queueCandidatesPersisted: (trace.stageCounts.queueCandidatesPersisted || 0) + (persistedToQueue ? 1 : 0),
          queueCandidatesRejected: (trace.stageCounts.queueCandidatesRejected || 0) + (outcome === 'rejected' ? 1 : 0),
          queueCandidatesDeferred: (trace.stageCounts.queueCandidatesDeferred || 0) + (outcome === 'deferred' ? 1 : 0),
        };
        const rejectionCounts = { ...trace.rejectionCounts };
        if (outcome === 'rejected' && rejectionCode) {
          const key = `queue_${rejectionCode}`;
          rejectionCounts[key] = (rejectionCounts[key] || 0) + 1;
        }
        trace = { ...trace, stageCounts, rejectionCounts };
        traceCache.set(runId, trace);
        await saveGenerationRun(agent.id, trace);
      };
      const rejectCandidate = async (
        item: RankedProtocolTweet,
        code: string,
        detail: string | null = null,
      ) => {
        if (durableGenerationEnabled(agent.id,settings) && item.generationRunId) await acknowledgeGenerationQueue(agent.id,item.generationRunId,false);
        await Promise.allSettled([
          addPostLogEntry(agent.id, {
            agentId: agent.id,
            tweetId: '',
            xTweetId: '',
            content: item.content,
            format: 'refill_candidate_rejected',
            topic: item.targetTopic || 'generation',
            postedAt: new Date().toISOString(),
            source: 'autopilot',
            action: 'skipped',
            reason: detail ? `${code}: ${detail}` : code,
            runId: item.generationRunId || undefined,
            draftCandidateId: item.draftCandidateId || undefined,
            model: item.finalCriticModel || item.judgeModel || item.generationModel || undefined,
            qualityPolicyVersion: item.qualityPolicyVersion || undefined,
          }),
          recordQueueDecision(item, 'rejected', code),
        ]);
      };
      for (const item of items) {
        const durableOriginal = durableGenerationEnabled(agent.id, settings)
          && item.generationSurface === 'original' && item.generationRunId?.startsWith('generation-job-');
        const indexed = admissionHistory.find(tweet=>tweet.draftCandidateId && tweet.draftCandidateId === item.draftCandidateId);
        const committed = durableOriginal ? await getPersistedGenerationCandidate(agent.id, item, indexed || null) : indexed;
        if (committed) {
          const expiry = durableOriginal && !committed.xTweetId && committed.status !== 'posted'
            && committed.status !== 'deleted_from_x' && getGeneratedPublishIssue(committed, { agentId: agent.id, accountHandle: agent.handle }) === EXPIRED_ORIGINAL_RECEIPT_MESSAGE;
          if (expiry) {
            await repairTweetIndexes(committed);
            // A previously dispatched write must finish reconciliation before the worker advances.
            const dispatch = await checkManualOriginalDispatch(agent, committed.id, committed.content);
            if (dispatch && dispatch.kind !== 'confirmed') throw new OriginalDispatchPendingError();
            if (dispatch) await acknowledgeGenerationQueue(agent.id, item.generationRunId!, true);
            else await rejectCandidate(item, 'generated_publish_issue', EXPIRED_ORIGINAL_RECEIPT_MESSAGE);
            continue;
          }
          // A crash replay can find its own queued copy after another return
          // consumed the allowance. Preserve known X receipts for reconciliation.
          if (committed.status === 'queued' && !committed.xTweetId) await refreshReturnHistory(committed);
          const repetitionIssue = committed.status === 'queued' && !committed.xTweetId
            ? getOriginalRepetitionPublishIssue(committed, repetitionHistory) : null;
          if (repetitionIssue) {
            await updateTweet(committed.id, {
              status: 'quarantined', preQuarantineStatus: 'queued',
              quarantinedAt: new Date().toISOString(), quarantineReason: repetitionIssue,
            });
            await rejectCandidate(item, 'original_repetition', repetitionIssue);
            continue;
          }
          if (durableGenerationEnabled(agent.id,settings)) await repairTweetIndexes(committed);
          if (durableGenerationEnabled(agent.id,settings) && committed.status === 'queued' && !committed.xTweetId && !committed.quarantinedAt && !getGeneratedPublishIssue(committed,{accountHandle:agent.handle})) {
            await recordGenerationCanary(agent.id,{queuedId:committed.id});
            await recordAutopostReadyOutput(agent.id,committed);
          }
          if (durableGenerationEnabled(agent.id,settings) && item.generationRunId) await acknowledgeGenerationQueue(agent.id,item.generationRunId,true);
          continue;
        }
        if (item.pipelineVersion !== 'v2' || !item.generationRunId || !item.ideaId || !item.draftCandidateId) {
          await rejectCandidate(item, 'missing_v2_provenance');
          continue;
        }
        const originIssue = getGeneratedPublishIssue(item, { agentId: agent.id, accountHandle: agent.handle });
        if (originIssue) {
          await rejectCandidate(item, 'generated_publish_issue', originIssue);
          continue;
        }
        await refreshReturnHistory(item);
        const repetitionIssue = getOriginalRepetitionPublishIssue(item, repetitionHistory);
        if (repetitionIssue) {
          await rejectCandidate(item, 'original_repetition', repetitionIssue);
          continue;
        }
        const accountTopicIssue = getAccountTopicPolicyIssue(
          agent.handle,
          `${item.targetTopic || ''} ${item.content}`,
          null,
          item.portfolioCompanyContext,
        );
        if (accountTopicIssue) {
          await rejectCandidate(item, 'account_topic_blocked', accountTopicIssue);
          continue;
        }
        const companyAmplificationIssue = getGeoffreyCompanyAmplificationIssue(
          agent.handle,
          `${item.targetTopic || ''} ${item.content}`,
        );
        if (companyAmplificationIssue) {
          await rejectCandidate(item, 'company_amplification_policy', companyAmplificationIssue);
          continue;
        }
        const portfolioCompanyIssue = isGeoffreyAccount(agent.handle) || item.portfolioCompanyContext
          ? getAntiFundPortfolioPolicyIssue(item.content, item.portfolioCompanyContext)
          : null;
        if (portfolioCompanyIssue) {
          await rejectCandidate(item, 'portfolio_company_policy', portfolioCompanyIssue);
          continue;
        }
        const autonomousPromotionIssue = isGeoffreyAccount(agent.handle)
          ? getAntiFundAutonomousPromotionPolicyIssue(item.portfolioCompanyContext)
          : null;
        if (autonomousPromotionIssue) {
          await rejectCandidate(item, 'portfolio_promotion_priority_policy', autonomousPromotionIssue);
          continue;
        }
        const entityMentionIssue = getCuratedEntityMentionPolicyIssue(item.content);
        if (entityMentionIssue) {
          await rejectCandidate(item, 'entity_mention_policy', entityMentionIssue);
          continue;
        }
        const completenessIssue = getTweetCompletenessIssue(item.content);
        if (completenessIssue) {
          await rejectCandidate(item, 'incomplete_copy', completenessIssue);
          continue;
        }
        const policyIssue = getAutopostPolicyIssue(item.content, {
          allowedMentions: [
            agent.handle,
            ...(item.allowedMentionHandles || []),
            ...usedCuratedVerifiedMentionHandles(item.content),
          ],
        });
        if (policyIssue) {
          await rejectCandidate(item, 'autopost_policy', policyIssue);
          continue;
        }
        const authorityIssue = hasCurrentProductionEditorialReceipt(item, { agentId: agent.id }) ? null : getAuthorityProofIssue(item.content);
        if (authorityIssue) {
          await rejectCandidate(item, 'unearned_authority', authorityIssue);
          continue;
        }
        const claimEvidenceIssue = assessClaimEvidence(
          item.content,
          getTrustedClaimSourceTexts(item, operatorEvidence),
          { allowForecastTimingNumbers: true },
        ).issue;
        if (claimEvidenceIssue) {
          await rejectCandidate(item, 'claim_evidence', claimEvidenceIssue);
          continue;
        }
        const fuzzyHistory = repetitionAwareFuzzyHistory(item, recentContent, repetitionHistory);
        if (isNearDuplicate(item.content, fuzzyHistory, 0.55).isDuplicate) {
          await rejectCandidate(item, 'recent_copy_duplicate');
          continue;
        }
        if (fuzzyHistory.some((content) => semanticIdeaSimilarity(
          { content: item.content, topic: item.targetTopic },
          { content },
        ) >= QUEUE_SEMANTIC_DUPLICATE_THRESHOLD)) {
          await rejectCandidate(item, 'recent_semantic_duplicate');
          continue;
        }
        const contentMixDecision = isGeoffreyAccount(agent.handle)
          ? getGeoffreyContentMixDecision({
            content: item.content,
            targetTopic: item.targetTopic,
            portfolioCompanyContext: item.portfolioCompanyContext,
          }, contentMixHistory)
          : null;
        if (contentMixDecision?.issue) {
          // A content-mix block is a scheduling window, not a content defect,
          // so a critic-approved draft is held rather than discarded. When no
          // queued draft holds the slot yet it is queued as the slot-holder
          // and the tick defers it until the window clears; when another
          // queued draft already reserves the slot it is kept as a draft so
          // the queue never fills with company-led holds.
          const holdStatus = isGeoffreyContentMixQueueSlotReserved(contentMixDecision) ? 'draft' : 'queued';
          const heldTweet = await createTweetFromGeneratedCandidate(agent.id, item, {
            status: holdStatus,
            topic: item.targetTopic,
          });
          contentMixHistory.push(heldTweet); repetitionHistory.push(heldTweet);
          if (durableGenerationEnabled(agent.id,settings) && item.generationRunId) await acknowledgeGenerationQueue(agent.id,item.generationRunId,true);
          recentContent.unshift(item.content);
          await Promise.allSettled([
            addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: heldTweet.id,
              xTweetId: '',
              content: item.content,
              format: 'refill_candidate_deferred',
              topic: item.targetTopic || 'generation',
              postedAt: new Date().toISOString(),
              source: 'autopilot',
              action: 'skipped',
              reason: `company_content_mix_policy: ${contentMixDecision.issue} ${holdStatus === 'queued'
                ? 'Queued as the slot-holder; autopilot defers it until the window clears.'
                : 'Held as a draft because another queued draft already reserves the slot.'}`,
              runId: item.generationRunId || undefined,
              draftCandidateId: item.draftCandidateId || undefined,
              model: item.finalCriticModel || item.judgeModel || item.generationModel || undefined,
              qualityPolicyVersion: item.qualityPolicyVersion || undefined,
            }),
            recordQueueDecision(item, 'deferred', null, { persistedToQueue: holdStatus === 'queued' }),
          ]);
          if (holdStatus === 'queued') addedFromBatch++;
          continue;
        }
        recentContent.unshift(item.content);
        const persistedTweet = await createTweetFromGeneratedCandidate(agent.id, item, {
          status: 'queued',
          topic: item.targetTopic,
        });
        contentMixHistory.push(persistedTweet); repetitionHistory.push(persistedTweet);
        if (durableGenerationEnabled(agent.id,settings)) await recordGenerationCanary(agent.id,{queuedId:persistedTweet.id});
        if (durableGenerationEnabled(agent.id,settings) && item.generationRunId) await acknowledgeGenerationQueue(agent.id,item.generationRunId,true);
        if (isGeoffreyAccount(agent.handle)) await recordAutopostReadyOutput(agent.id, persistedTweet).catch(() => console.warn('[ai:yield] receipt pending', persistedTweet.id));
        await recordQueueDecision(item, 'persisted').catch(() => null);
        addedFromBatch++;
      }
      return addedFromBatch;
    };

    const added = await addBatchItems(allBatch);
    if (added === 0 && isGeoffreyAccount(agent.handle)) {
      for (const runId of new Set(allBatch.flatMap(item => item.generationRunId ? [item.generationRunId] : []))) {
        await recordEmptyQueueRun(agent.id, runId).catch(() => null);
      }
    }
    return added;
  } catch (err) {
    await addPostLogEntry(agent.id, {
      agentId: agent.id,
      tweetId: '',
      xTweetId: '',
      content: '',
      format: 'refill_queue_error',
      topic: 'generation',
      postedAt: new Date().toISOString(),
      source: 'autopilot',
      action: 'error',
      reason: formatActionError(err, 'refill_queue', {
        handle: `@${agent.handle}`,
      }),
    }).catch(() => null);
    return 0;
  }
}
