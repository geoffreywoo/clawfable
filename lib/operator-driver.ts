import { matchedEditorialOutcomes } from './editorial-outcomes';
import { loadEditorialPerformance } from './editorial-performance';
import {
  EDITORIAL_STEERING_GUIDANCE_LIMIT,
  EDITORIAL_STEERING_MAX_CHARS,
  selectEditorialSteeringRows,
} from './editorial-steering-policy';
import { createHash, randomUUID } from 'node:crypto';
import { canAccessAgent, getPrimaryAgent } from './account-access';
import { getAccountPublishingPolicyIssue } from './account-publish-policy';
import { assessAccountTaste, isGeoffreyAccount } from './account-taste';
import { buildBanditPolicy, scoreTopicBanditSignal } from './bandit';
import { reconcileAiProviderAttempts, resolvePublishingV2ModelStacks } from './ai';
import { AiBudgetError, aiSpendContext, getAiBudgetSummary, resolveAccountDailyAiLimit } from './ai-budget';
import {
  ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT,
  ANTIFUND_PORTFOLIO_SNAPSHOT_VERSION,
  isAntiFundPortfolioSnapshotExpired,
  resolveAntiFundPortfolioContext,
} from './antifund-portfolio';
import { assertAgentAutomationEntitlement, getAgentAutomationEntitlement } from './automation-entitlement';
import { refillQueue } from './autopilot';
import {
  buildProductionVoiceStylePreferences,
  formatBlogWritingGuideForPrompt,
  refreshGeoffreyBlogWritingGuide,
  resolveAgentBlogWritingGuide,
} from './blog-writing-guide';
import { assessClaimEvidence } from './claim-evidence';
import { ALL_FORMATS } from './content-style';
import { buildAgentDetail, getAgentLearningSnapshot, getAgentQueueFeed, getProtocolSnapshot } from './dashboard-data';
import { withDecisionProvenanceSummary } from './decision-provenance';
import {
  EditorialSteeringError,
  getEditorialSteering,
  getEditorialSteeringRequest,
  parseEditorialSteeringInput,
  revokeEditorialSteering,
  saveEditorialSteering,
} from './editorial-steering';
import { EditorialComparisonError, getEditorialBenchmark, recordEditorialPreferences, nextEditorialComparison, voteEditorialComparison } from './editorial-comparison';
import { getEditorialLearningStatus } from './editorial-learning-status';
import { buildEditorialTopicOutcomeLearning } from './editorial-topic-learning';
import { getCuratedEntityMentionPolicyIssue } from './entity-mentions';
import { getFrontierIdeaSeeds } from './frontier-idea-seeds';
import { buildGenerationContext } from './generation-context';
import { lastReturnLanePauseAt, nextBriefFailures } from './original-subject-rotation';
import { durableGenerationEnabled, getGenerationJob, jobFingerprint } from './generation-job';
import { buildGenerationQualityAudit } from './generation-quality-audit';
import {
  buildGenerationBriefsV2,
  getStoryGenerationPlanningRejectionCodesV2,
  isStoryEditoriallyQualifiedV2,
  rankOriginalSubjects,
} from './generation-v2';
import { getGeoffreyContentMixDecision } from './geoffrey-content-mix';
import {
  acquireAutopilotLock,
  getAgentOwnerId,
  getAnalysis,
  getDraftCandidates,
  getDynamicIdeaSeeds,
  getFeedback,
  getIdeaCandidates,
  getLearnings,
  getLearningSignals,
  getPerformanceHistory,
  getProtocolSettings,
  getQueuedTweets,
  getResearchRefreshState,
  getSemanticBlocks,
  getSourceDocuments,
  getStoryClusters,
  getTopicIntelligenceState,
  getTrendingCacheSnapshot,
  getTweet,
  getTweets,
  getUser,
  getUserByUsername,
  getVoiceDirectiveRules,
  inspectRawLegacyVoiceDirectives,
  pushSoulVersion,
  releaseAutopilotLock,
  replayDerivedExperimentRewards,
  resetReadCache,
  retireVoiceDirectiveRules,
  saveBaseline,
  saveLearnings,
  updateAgent,
  updateProtocolSettings,
} from './kv-storage';
import { readLearnedSoul } from './learned-soul-section';
import { buildOriginalEditorialContext, originalAuthorIdentity } from './original-editorial-context';
import { originalModelContext } from './original-prompts';
import { buildLearnings, checkPerformance } from './performance';
import { buildOriginalRepetitionContext } from './original-repetition';
import { getPrimaryOwnerHandles, isPrimaryAgent } from './primary-account';
import { publishAgentPost } from './publish-agent-post';
import { generatePublishingBatchV2 } from './publishing-v2';
import {
  QueueMutationError,
  deleteAgentQueuedTweet,
  enqueueOperatorTweet,
  mutateAgentQueuedTweet,
} from './queue-mutations';
import { getReliableGenerationStatus } from './reliable-generation-status';
import {
  applyResearchAgendaDeltas,
  getAgentResearchAgenda,
  type ResearchAgendaDeltaInput,
  updateAgentResearchAgenda,
} from './research-agenda-service';
import { refreshAgentResearch } from './research-pipeline';
import {
  readJsonObjectBody,
  validateProtocolSettingsPatch,
  validateQueueCreateRequest,
  validateQueueDeleteRequest,
  validateQueueUpdateRequest,
} from './request-validation';
import { refreshDynamicIdeaSeeds, rankActiveDynamicSeeds } from './seed-synthesis';
import { parseSoulMd, parseSoulMdWithAudit } from './soul-parser';
import { getSoulEvolutionState, resolvePendingSoulProposal, type SoulProposalDecision } from './soul-evolution';
import { enrichTrendingTopics } from './source-planner';
import { isCurrentSourceEvidence } from './source-validity';
import { assessTemporalGrounding, auditRuleTimeliness, type RuleTimelinessWarning } from './temporal-grounding';
import { buildTopicEngagementBoard } from './topic-engagement-board';
import { extractCandidateFeatureTags } from './tweet-features';
import {
  getAutopostPolicyIssue,
  getTweetCompletenessIssue,
  getTweetLengthIssue,
  isNearDuplicate,
} from './survivability';
import type { TrendingTopic } from './trending';
import { getSanitizedTweetTextIssue } from './twitter-client';
import type {
  AccountAnalysis,
  Agent,
  GenerationModelStackId,
  SourceDocument,
  StoryCluster,
  Tweet,
  User,
} from './types';
import {
  assessTasteRisk,
  getAuthorityProofIssue,
  scoreSlopRisk,
  scoreViralityUpside,
} from './virality-signals';
import { getActiveVoiceDirectiveRules } from './voice-directives';
import { assessGeneratedWritingPatterns, scoreWritingPatternReuse } from './writing-patterns';

export const OPERATOR_READ_ACTIONS = [
  'briefing',
  'topics',
  'check',
  'queue.list',
  'learn',
  'directives.list',
  'rules.audit',
  'compare.next',
  'compare.benchmark',
  'queue.regeneration',
  'steer.list',
  'agenda.get',
  'settings.get',
  'soul.get',
  'soul.guide',
] as const;

export const OPERATOR_MUTATION_ACTIONS = [
  'preview',
  'queue.add',
  'queue.edit',
  'queue.delete',
  'queue.refill',
  'queue.post',
  'directives.retire',
  'compare.vote',
  'compare.record',
  'queue.regenerate',
  'queue.advance',
  'steer.add',
  'steer.revoke',
  'agenda.update',
  'settings.update',
  'soul.approve',
  'soul.dismiss',
  'soul.update',
] as const;

export type OperatorReadAction = (typeof OPERATOR_READ_ACTIONS)[number];
export type OperatorMutationAction = (typeof OPERATOR_MUTATION_ACTIONS)[number];
export type OperatorAction = OperatorReadAction | OperatorMutationAction;

export class OperatorDriverError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'OperatorDriverError';
  }
}

export interface PreflightFinding {
  code: string;
  message: string;
  hard: boolean;
}

const HARD_PREFLIGHT_CODES = new Set([
  'sanitized',
  'length',
  'completeness',
  'account_publish_policy',
  'autopost_policy',
  'entity_mention',
  'taste_block',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asOptionalString(value: unknown, maxLength = 4000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function asStringArray(value: unknown, limit = 50): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, limit);
}

function asInteger(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function buildFallbackUserForPrimaryAgent(agent: Agent): User {
  return {
    id: agent.xUserId || 'primary-owner',
    username: agent.handle.replace(/^@/, ''),
    name: agent.name || agent.handle,
    createdAt: agent.createdAt,
  };
}

function buildFallbackAnalysis(agentId: string): AccountAnalysis {
  return {
    agentId,
    analyzedAt: '',
    tweetCount: 0,
    viralTweets: [],
    engagementPatterns: {
      avgLikes: 0,
      avgRetweets: 0,
      avgReplies: 0,
      avgImpressions: 0,
      topHours: [],
      topFormats: [],
      topTopics: [],
      viralThreshold: 0,
    },
    followingProfile: {
      totalFollowing: 0,
      topAccounts: [],
      categories: [],
    },
    contentFingerprint: '',
    warnings: ['No saved account analysis was available; using baseline defaults.'],
  };
}

export async function resolvePrimaryOperatorContext(): Promise<{ agent: Agent; user: User }> {
  const agent = await getPrimaryAgent();
  if (!agent) {
    throw new OperatorDriverError('Primary @geoffwoo agent not found.', 404, 'primary_agent_missing');
  }

  const ownerId = await getAgentOwnerId(agent.id).catch(() => null);
  const candidateLookups: Array<() => Promise<User | null>> = [];
  if (ownerId) candidateLookups.push(() => getUser(ownerId));
  if (agent.xUserId && agent.xUserId !== ownerId) candidateLookups.push(() => getUser(agent.xUserId!));
  candidateLookups.push(() => getUserByUsername(agent.handle));
  for (const handle of getPrimaryOwnerHandles()) {
    candidateLookups.push(() => getUserByUsername(handle));
  }

  for (const loadUser of candidateLookups) {
    const found = await loadUser().catch(() => null);
    if (found) {
      return { agent, user: found };
    }
  }

  if (isPrimaryAgent(agent)) {
    return { agent, user: buildFallbackUserForPrimaryAgent(agent) };
  }

  throw new OperatorDriverError('Primary owner account could not be resolved.', 404, 'primary_owner_missing');
}

function compactTweetRow(tweet: Tweet) {
  const enriched = withDecisionProvenanceSummary(tweet);
  return {
    id: enriched.id,
    content: enriched.content,
    type: enriched.type,
    status: enriched.status,
    topic: enriched.topic,
    format: enriched.format,
    createdAt: enriched.createdAt,
    postedAt: enriched.postedAt || null,
    scheduledAt: enriched.scheduledAt || null,
    xTweetId: enriched.xTweetId,
    contentProvenance: enriched.contentProvenance || null,
    candidateScore: enriched.candidateScore ?? null,
    confidenceScore: enriched.confidenceScore ?? null,
    slopScore: enriched.slopScore ?? null,
    voiceScore: enriched.voiceScore ?? null,
    storyClusterId: enriched.storyClusterId || null,
    quarantinedAt: enriched.quarantinedAt || null,
    quarantineReason: enriched.quarantineReason || null,
    deletionReason: enriched.deletionReason || null,
    decisionSummary: enriched.decisionSummary,
    learningAdjustmentSummary: enriched.learningAdjustmentSummary,
  };
}

export async function getOperatorBriefing() {
  const { agent } = await resolvePrimaryOperatorContext();
  const [
    detail,
    protocol,
    budget,
    queueFeed,
    allTweets,
    steering,
    performance,
    stories,
    trendingSnapshot,
    dynamicSeeds,
    researchState,
    feedback,
    learningSignals,
    learnings,
    voiceDirectiveRules,
    legacyRawDirectives,
    activeGenerationJob,
  ] = await Promise.all([
    buildAgentDetail(agent),
    getProtocolSnapshot(agent),
    getAiBudgetSummary(agent.id).catch(() => ({
      available: false,
      dailyLimitUsd: resolveAccountDailyAiLimit(agent.handle),
      remainingUsd: null,
      committedUsd: 0,
      observedUsd: 0,
      unresolvedUsd: 0,
    })),
    getAgentQueueFeed(agent.id),
    getTweets(agent.id),
    getEditorialSteering(agent.id),
    loadEditorialPerformance(agent.id),
    getStoryClusters(agent.id, 60),
    getTrendingCacheSnapshot(agent.id),
    getDynamicIdeaSeeds(agent.id),
    getResearchRefreshState(agent.id),
    getFeedback(agent.id).catch(() => []),
    getLearningSignals(agent.id).catch(() => []),
    getLearnings(agent.id).catch(() => null),
    getVoiceDirectiveRules(agent.id).catch(() => []),
    inspectRawLegacyVoiceDirectives(agent.id).catch(() => []),
    getGenerationJob(agent.id).catch(() => null),
  ]);

  const latestMetricByXId = new Map<string, typeof performance[number]>();
  for (const row of performance) {
    if (!row.xTweetId) continue;
    const prev = latestMetricByXId.get(row.xTweetId);
    if (!prev || Date.parse(row.checkedAt) > Date.parse(prev.checkedAt)) {
      latestMetricByXId.set(row.xTweetId, row);
    }
  }

  const queuedItems = queueFeed.filter((t) => t.status === 'queued').map(compactTweetRow);
  const quarantinedItems = queueFeed.filter((t) => t.status === 'quarantined').map(compactTweetRow);
  const deletedNeedingReason = queueFeed.filter((t) => t.status === 'deleted_from_x').map(compactTweetRow);
  const postedOriginals = allTweets
    .filter((t) => t.status === 'posted' && t.type === 'original')
    .slice(0, 10)
    .map((tweet) => {
      const perf = tweet.xTweetId ? latestMetricByXId.get(tweet.xTweetId) : undefined;
      return {
        id: tweet.id,
        xTweetId: tweet.xTweetId,
        content: tweet.content,
        topic: tweet.topic,
        postedAt: tweet.postedAt || tweet.createdAt,
        metrics: perf
          ? {
              likes: perf.likes,
              retweets: perf.retweets,
              replies: perf.replies,
              impressions: perf.impressions,
              checkedAt: perf.checkedAt,
            }
          : null,
      };
    });

  const activeSteering = steering.filter((record) => record.status === 'active');
  const pendingSteering = steering.filter((record) => record.status === 'pending');
  const trendingList = Array.isArray(trendingSnapshot?.data) ? (trendingSnapshot.data as TrendingTopic[]) : [];
  const qualifiedStories = stories.filter((story) =>
    isStoryEditoriallyQualifiedV2(story, { minConsequence: isGeoffreyAccount(agent.handle) ? 0.55 : undefined }),
  );
  const { profile: voiceProfile, audit: soulAudit } = parseSoulMdWithAudit(
    agent.name || agent.handle,
    agent.soulMd || '',
    agent.handle,
  );
  const activeDirectives = getActiveVoiceDirectiveRules(voiceDirectiveRules);
  const retiredDirectivesCount = voiceDirectiveRules.filter((rule) => rule.status === 'retired').length;
  const staleRuleWarningsCount =
    soulAudit.temporalWarnings.length
    + activeDirectives.reduce((sum, rule) => sum + auditRuleTimeliness(rule.rawDirective, { createdAt: rule.createdAt }).length, 0)
    + activeSteering.reduce(
        (sum, row) => sum + auditRuleTimeliness(row.instruction, { createdAt: row.createdAt, expiresAt: row.expiresAt ?? null }).length,
        0,
      );
  const banditPolicy = buildBanditPolicy({
    seed: `${agent.id}:${new Date().toISOString().slice(0, 10)}`,
    performanceHistory: performance,
    feedback,
    signals: learningSignals,
    allTweets,
    allowedFormats: protocol.settings?.enabledFormats?.length ? protocol.settings.enabledFormats : ALL_FORMATS,
    candidateTopics: [...new Set([
      ...voiceProfile.topics,
      ...(learnings?.topicRankings?.map((entry) => entry.topic) || []),
      ...performance.map((entry) => entry.topic).filter(Boolean),
    ])],
    baseline: null,
    globalPrior: null,
  });
  const enrichedTrending = enrichTrendingTopics(
    trendingList,
    voiceProfile,
    learnings,
    protocol.settings?.trendTolerance ?? 'moderate',
    banditPolicy,
  );
  const engagementBoard = buildTopicEngagementBoard({
    performance,
    banditPolicy,
    trending: enrichedTrending,
    stories,
  });

  return {
    generatedAt: new Date().toISOString(),
    agent: detail,
    autopilot: {
      settings: protocol.settings,
      autopilotHealth: protocol.autopilotHealth,
      generation: protocol.generation || null,
      recentPostLog: protocol.postLog.slice(0, 5),
    },
    budget,
    portfolioSnapshot: {
      version: ANTIFUND_PORTFOLIO_SNAPSHOT_VERSION,
      expiresAt: ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT,
      expired: isAntiFundPortfolioSnapshotExpired(),
    },
    queue: {
      counts: {
        queued: queuedItems.length,
        quarantined: quarantinedItems.length,
        deletedNeedingReason: deletedNeedingReason.length,
        posted: allTweets.filter((t) => t.status === 'posted').length,
        draft: allTweets.filter((t) => t.status === 'draft').length,
      },
      queued: queuedItems,
      quarantined: quarantinedItems,
      deletedNeedingReason,
    },
    steering: {
      activeCount: activeSteering.length,
      pendingCount: pendingSteering.length,
      records: [...activeSteering, ...pendingSteering].slice(0, 20),
    },
    ownerRules: {
      activeDirectivesCount: activeDirectives.length,
      retiredDirectivesCount,
      legacyRawDirectivesCount: legacyRawDirectives.length,
      activeSteeringCount: activeSteering.length,
      soulIgnoredSectionsCount: soulAudit.ignoredSections.length,
      staleRuleWarningsCount,
      authorIdentityFingerprint: jobFingerprint(originalAuthorIdentity(voiceProfile)),
      activeJobId: activeGenerationJob?.id || null,
      activeJobStatus: activeGenerationJob?.status || null,
    },
    recentPosts: postedOriginals,
    topicPulse: {
      storyClusterCount: stories.length,
      qualifiedStoryCount: qualifiedStories.length,
      trendingTopicCount: trendingList.length,
      trendingIsFresh: Boolean(trendingSnapshot?.isFresh),
      trendingUpdatedAt: trendingSnapshot?.cachedAt || null,
      dynamicSeedCount: Array.isArray(dynamicSeeds) ? dynamicSeeds.length : 0,
      lastResearchCompletedAt: researchState?.lastCompletedAt || null,
    },
    engagementBoardSummary: {
      maturePostCount: engagementBoard.maturePostCount,
      baselineAvgLikes: engagementBoard.baselineAvgLikes,
      baselineAvgRetweets: engagementBoard.baselineAvgRetweets,
      topWinners: engagementBoard.provenWinners.slice(0, 3).map((entry) => ({
        topic: entry.topic,
        avgLikes: entry.avgLikes,
        avgRetweets: entry.avgRetweets,
        sampleCount: entry.sampleCount,
        engagementScore: entry.engagementScore,
      })),
      topExplorationBets: engagementBoard.explorationBets.slice(0, 3).map((bet) => ({
        topic: bet.topic,
        source: bet.source,
        explorationBonus: bet.explorationBonus,
        headline: bet.headline,
      })),
      topUnderperformers: engagementBoard.underperformers.slice(0, 3).map((entry) => ({
        topic: entry.topic,
        avgLikes: entry.avgLikes,
        avgRetweets: entry.avgRetweets,
        ratioedCount: entry.ratioedCount,
        sampleCount: entry.sampleCount,
      })),
    },
  };
}

export interface OperatorTopicsParams {
  refresh?: boolean;
  force?: boolean;
  count?: number;
  topic?: string;
  includeBlocked?: boolean;
}

export async function getOperatorTopics(params: OperatorTopicsParams = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  let refreshSummary: Record<string, unknown> | null = null;

  if (params.refresh) {
    const force = params.force === true;
    const researchRefresh = await refreshAgentResearch(agent, { force }).catch((err) => ({
      error: err instanceof Error ? err.message : 'research_refresh_failed',
    }));
    resetReadCache();
    const seedRefresh = await refreshDynamicIdeaSeeds(agent).catch((err) => ({
      error: err instanceof Error ? err.message : 'seed_synthesis_failed',
    }));
    refreshSummary = {
      research: researchRefresh,
      dynamicSeeds: seedRefresh,
    };
    resetReadCache();
  }

  const count = asInteger(params.count, 4, 1, 10);
  const requestedTopic = asOptionalString(params.topic, 280) || null;
  const includeBlocked = params.includeBlocked === true;

  const [
    context,
    analysis,
    documents,
    stories,
    rawDynamicSeeds,
    blocks,
    recentIdeas,
    trendingSnapshot,
    topicIntelligence,
    performance,
    agenda,
    steering,
  ] = await Promise.all([
    buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 }),
    getAnalysis(agent.id),
    getSourceDocuments(agent.id, 300),
    getStoryClusters(agent.id, 200),
    getDynamicIdeaSeeds(agent.id),
    getSemanticBlocks(agent.id),
    getIdeaCandidates(agent.id, 300),
    getTrendingCacheSnapshot(agent.id),
    getTopicIntelligenceState(agent.id),
    loadEditorialPerformance(agent.id),
    getAgentResearchAgenda(agent),
    getEditorialSteering(agent.id),
  ]);

  const dynamicIdeaSeeds = rankActiveDynamicSeeds(rawDynamicSeeds || [], Date.now(), context.voiceProfile, agenda?.blockedTopics);
  const rawTrending = Array.isArray(trendingSnapshot?.data) ? (trendingSnapshot.data as TrendingTopic[]) : [];
  const enrichedTrending = enrichTrendingTopics(
    rawTrending,
    context.voiceProfile,
    context.learnings,
    context.settings.trendTolerance ?? context.style.trendTolerance,
    context.style.banditPolicy,
  );
  const topicOutcomeLearning = buildEditorialTopicOutcomeLearning({
    tweets: context.allTweets,
    performance,
  });

  const durable = durableGenerationEnabled(agent.id, context.settings);
  const priorJob = durable && !requestedTopic ? await getGenerationJob(agent.id).catch(() => null) : null;
  const priorBriefFailures = nextBriefFailures(priorJob, Date.now());
  const priorReturnLanePauseAt = lastReturnLanePauseAt(priorJob, Date.now());
  const effectiveAnalysis = analysis || buildFallbackAnalysis(agent.id);
  const runId = `codex-topics:${agent.id}:${new Date().toISOString().slice(0, 13)}`;
  const build = (requestedTopic?: string | null) => buildGenerationBriefsV2({
    count,
    requestedTopic,
    stories,
    documents,
    voiceProfile: context.voiceProfile,
    analysis: effectiveAnalysis,
    learnings: context.learnings,
    style: context.style,
    trending: rawTrending,
    allTweets: context.allTweets,
    signals: context.signals,
    blocks,
    recentIdeas,
    dynamicIdeaSeeds,
    durable,
    topicOutcomeLearning,
    seedRotationKey: runId, performance, agentId: agent.id, priorBriefFailures, priorReturnLanePauseAt,
  });
  const plannedBriefs = rankOriginalSubjects(build, { runId, requestedTopic, durable, style: context.style,
    steering: selectEditorialSteeringRows(steering, runId).selected, voiceProfile: context.voiceProfile });

  const documentById = new Map<string, SourceDocument>(documents.map((doc) => [doc.id, doc]));
  const committedTweets = context.allTweets.filter(
    (t) => !t.quarantinedAt && ['queued', 'posted', 'deleted_from_x'].includes(t.status),
  );
  const minConsequence = isGeoffreyAccount(agent.handle) ? 0.55 : undefined;
  const now = new Date();
  const engagementTopicBoard = buildTopicEngagementBoard({
    performance,
    banditPolicy: context.style.banditPolicy,
    trending: enrichedTrending,
    stories,
    now,
  });
  const rejectionReasonCounts = new Map<string, number>();

  const evaluatedStories = [...stories]
    .sort((a, b) => b.scores.total - a.scores.total)
    .map((story) => {
      const editoriallyQualified = isStoryEditoriallyQualifiedV2(story, { minConsequence });
      const planningRejectionCodes = getStoryGenerationPlanningRejectionCodesV2(story, {
        minConsequence,
        blocks,
        committedTweets,
        recentIdeas,
        now,
      });
      for (const code of planningRejectionCodes) {
        rejectionReasonCounts.set(code, (rejectionReasonCounts.get(code) || 0) + 1);
      }
      const sources = story.sourceDocumentIds
        .map((id) => documentById.get(id))
        .filter((doc): doc is SourceDocument => Boolean(doc))
        .map((doc) => ({
          id: doc.id,
          sourceType: doc.sourceType,
          publisher: doc.publisher,
          title: doc.title,
          url: doc.canonicalUrl,
          publishedAt: doc.publishedAt,
          trustTier: doc.trustTier,
          isPrimary: doc.isPrimary,
          claims: doc.claims.slice(0, 4).map((claim) => ({
            id: claim.id,
            text: claim.text,
            kind: claim.kind,
            confidence: claim.confidence,
            entities: claim.entities,
          })),
        }));
      return {
        id: story.id,
        semanticKey: story.semanticKey,
        topic: story.topic,
        title: story.title,
        summary: story.summary,
        entities: story.entities,
        evidenceQualified: story.evidenceQualified,
        editoriallyQualified,
        planningRejectionCodes,
        eligibleForGeneration: planningRejectionCodes.length === 0,
        scores: story.scores,
        lastSeenAt: story.lastSeenAt,
        sources,
      };
    });

  const filteredStories = includeBlocked
    ? evaluatedStories
    : evaluatedStories.filter((story) => story.eligibleForGeneration);

  const curatedSeeds = getFrontierIdeaSeeds(context.voiceProfile);

  return {
    generatedAt: now.toISOString(),
    refresh: refreshSummary,
    requestedTopic,
    plannedBriefs: plannedBriefs.map((brief) => ({
      id: brief.id,
      topic: brief.topic,
      sourceLane: brief.sourceLane,
      evidenceMode: brief.evidenceMode,
      storyClusterId: brief.storyClusterId, networkTopicId: brief.networkTopicId, trendTopicId: brief.trendTopicId,
      ownerSteeringId: brief.ownerSteeringId, priorWinningPostId: brief.priorWinningPostId, experimentHoldout: brief.experimentHoldout,
      frontierChallenger: brief.frontierChallenger, styleMode: brief.styleMode,
      title: brief.title,
      summary: brief.summary,
      authorOpportunity: brief.authorOpportunity,
      identityScore: brief.identityScore,
      evidenceScore: brief.evidenceScore,
      freshnessScore: brief.freshnessScore,
      portfolioCompanyContext: brief.portfolioCompanyContext || null,
      creativeSeed: brief.creativeSeed || null,
      topicOutcomeLearning: brief.topicOutcomeLearning || null,
      evidence: brief.evidence.slice(0, 5),
    })),
    stories: {
      totalCount: evaluatedStories.length,
      eligibleCount: evaluatedStories.filter((s) => s.eligibleForGeneration).length,
      filteredOutCount: evaluatedStories.filter((s) => !s.eligibleForGeneration).length,
      topRejectionReasons: [...rejectionReasonCounts.entries()]
        .map(([code, countValue]) => ({ code, count: countValue }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      items: filteredStories.slice(0, 20),
    },
    trending: {
      isFresh: Boolean(trendingSnapshot?.isFresh),
      cachedAt: trendingSnapshot?.cachedAt || null,
      networkObservedAt: topicIntelligence?.observedAt || null,
      items: enrichedTrending.slice(0, 20),
    },
    seeds: {
      dynamic: dynamicIdeaSeeds.slice(0, 20),
      curatedCount: curatedSeeds.length,
      curatedPreview: curatedSeeds.slice(0, 8).map((seed) => ({
        id: seed.id,
        kind: seed.kind,
        topic: seed.topic,
        technicalObject: seed.technicalObject,
        hiddenConstraint: seed.hiddenConstraint,
        nonConsensusImplication: seed.nonConsensusImplication,
      })),
    },
    topicOutcomeLearning,
    engagementTopicBoard,
    agenda,
    activeSteering: steering.filter((record) => record.status === 'active' || record.status === 'pending'),
  };
}

export interface PreflightDraftParams {
  content: string;
  topic?: string;
  storyClusterId?: string;
  evidenceTexts?: string[];
  allowLeadingMention?: boolean;
  allowedMentions?: string[];
  excludeTweetId?: string;
}

function collectStorySupportTexts(
  storyClusterId: string | undefined,
  stories: StoryCluster[],
  documents: SourceDocument[],
): string[] {
  if (!storyClusterId) return [];
  const story = stories.find((entry) => entry.id === storyClusterId);
  if (!story || !story.evidenceQualified || story.blockReason) return [];
  const docById = new Map(documents.map((doc) => [doc.id, doc]));
  const storyDocs = story.sourceDocumentIds
    .map((docId) => docById.get(docId))
    .filter((doc): doc is SourceDocument => Boolean(doc))
    .filter((doc) => isCurrentSourceEvidence(doc));
  if (storyDocs.length === 0) return [];
  const qualifiedClaimIds = story.qualifiedClaimIds?.length
    ? new Set(story.qualifiedClaimIds)
    : new Set(
        storyDocs.flatMap((doc) => (
          doc.isPrimary || (story.primarySourceCount === 0 && story.independentSourceCount >= 2)
            ? doc.claims.filter((claim) => claim.kind !== 'opinion').map((claim) => claim.id)
            : []
        )),
      );
  return storyDocs
    .flatMap((doc) => doc.claims.filter((claim) => qualifiedClaimIds.has(claim.id)).map((claim) => claim.text))
    .filter(Boolean);
}

export async function preflightOperatorDraft(params: PreflightDraftParams) {
  const content = typeof params.content === 'string' ? params.content.trim() : '';
  if (!content) {
    throw new OperatorDriverError('Draft content is required.', 400, 'content_required');
  }

  const { agent } = await resolvePrimaryOperatorContext();
  const cleanTopic = asOptionalString(params.topic, 120);
  const [allTweets, performance, learnings, feedback, learningSignals, stories, documents, steeringRows] = await Promise.all([
    getTweets(agent.id),
    loadEditorialPerformance(agent.id),
    getLearnings(agent.id).catch(() => null),
    cleanTopic ? getFeedback(agent.id).catch(() => []) : Promise.resolve([]),
    cleanTopic ? getLearningSignals(agent.id).catch(() => []) : Promise.resolve([]),
    params.storyClusterId ? getStoryClusters(agent.id, 200) : Promise.resolve([] as StoryCluster[]),
    params.storyClusterId ? getSourceDocuments(agent.id, 300) : Promise.resolve([] as SourceDocument[]),
    getEditorialSteering(agent.id).catch(() => []),
  ]);

  const selectedStory = params.storyClusterId
    ? stories.find((story) => story.id === params.storyClusterId) || null
    : null;
  if (params.storyClusterId && !selectedStory) {
    throw new OperatorDriverError(`Story cluster "${params.storyClusterId}" not found.`, 404, 'story_not_found');
  }

  const supportTexts = [
    ...(asStringArray(params.evidenceTexts, 30) || []),
    ...collectStorySupportTexts(params.storyClusterId, stories, documents),
  ];

  const blockers: PreflightFinding[] = [];
  const warnings: PreflightFinding[] = [];

  if (selectedStory && (!selectedStory.evidenceQualified || Boolean(selectedStory.blockReason))) {
    blockers.push({
      code: 'story_unqualified',
      message: selectedStory.blockReason || 'Selected story cluster is not evidence-qualified for original drafting.',
      hard: false,
    });
  }

  const sanitizedIssue = getSanitizedTweetTextIssue(content, 'post');
  if (sanitizedIssue) blockers.push({ code: 'sanitized', message: sanitizedIssue, hard: true });

  const lengthIssue = getTweetLengthIssue(content, 'post');
  if (lengthIssue) blockers.push({ code: 'length', message: lengthIssue, hard: true });

  const completenessIssue = getTweetCompletenessIssue(content);
  if (completenessIssue) blockers.push({ code: 'completeness', message: completenessIssue, hard: true });

  const portfolioCompanyContext = resolveAntiFundPortfolioContext(
    content,
    null,
    'constructive_conviction',
  );

  const policyIssue = getAccountPublishingPolicyIssue({
    handle: agent.handle,
    content,
    topic: params.topic,
    portfolioCompanyContext,
  });
  if (policyIssue) blockers.push({ code: 'account_publish_policy', message: policyIssue, hard: true });

  const autopostIssue = getAutopostPolicyIssue(content, {
    allowLeadingMention: params.allowLeadingMention,
    allowedMentions: params.allowedMentions,
  });
  if (autopostIssue) blockers.push({ code: 'autopost_policy', message: autopostIssue, hard: true });

  const entityMentionIssue = getCuratedEntityMentionPolicyIssue(content);
  if (entityMentionIssue) blockers.push({ code: 'entity_mention', message: entityMentionIssue, hard: true });

  const claimEvidence = assessClaimEvidence(content, supportTexts, {
    lockEvidenceConcepts: supportTexts.length > 0,
  });
  if (claimEvidence.issue) {
    if (supportTexts.length > 0) {
      blockers.push({ code: 'claim_evidence', message: claimEvidence.issue, hard: false });
    } else {
      warnings.push({
        code: 'unverified_without_evidence',
        message: `${claimEvidence.issue} (Confirm firsthand accuracy or attach --evidence.)`,
        hard: false,
      });
    }
  }

  const activeSteeringTexts = steeringRows
    .filter((row) => row.status === 'active' || row.status === 'pending')
    .map((row) => row.instruction);
  const temporalGrounding = assessTemporalGrounding(content, {
    asOfDate: new Date().toISOString().slice(0, 10),
    supportTexts,
    activeSteeringTexts,
  });
  if (!temporalGrounding.ok && temporalGrounding.issue) {
    blockers.push({
      code: temporalGrounding.code || 'unsourced_model_reference',
      message: temporalGrounding.issue,
      hard: false,
    });
  }

  const recentOriginals = allTweets.filter((tweet) => (
    tweet.type !== 'reply'
    && (!params.excludeTweetId || String(tweet.id) !== String(params.excludeTweetId))
    && ['queued', 'posted', 'deleted_from_x'].includes(tweet.status)
  ));
  const recentOriginalContents = recentOriginals.map((tweet) => tweet.content);

  const writingPatterns = assessGeneratedWritingPatterns(content);
  const writingPatternReuse = scoreWritingPatternReuse(content, recentOriginalContents.slice(0, 30));
  if (writingPatterns.score >= 0.7) {
    blockers.push({
      code: 'writing_pattern',
      message: `Strong AI-cadence template match (${writingPatterns.hits.join(', ')}). Rewrite in a plain, specific voice.`,
      hard: false,
    });
  } else if (writingPatterns.hits.length > 0 || writingPatternReuse >= 0.42) {
    warnings.push({
      code: 'writing_pattern',
      message: `Template cadence detected (${[...writingPatterns.hits, writingPatternReuse >= 0.42 ? `reuse=${writingPatternReuse}` : null].filter(Boolean).join(', ')}).`,
      hard: false,
    });
  }

  const voiceProfile = parseSoulMd(agent.name || agent.handle, agent.soulMd || '', agent.handle);
  const featureTags = extractCandidateFeatureTags(content, { topic: cleanTopic });
  const slopScore = scoreSlopRisk(content, featureTags);
  const tasteAssessment = assessAccountTaste(content, {
    voiceProfile,
    learnings,
    featureTags,
    sourceTexts: supportTexts,
  });
  const authorityIssue = getAuthorityProofIssue(content);
  const viralityUpside = scoreViralityUpside(content, featureTags);
  const topicSignal = cleanTopic
    ? scoreTopicBanditSignal(
        buildBanditPolicy({
          seed: `${agent.id}:${new Date().toISOString().slice(0, 10)}`,
          performanceHistory: performance,
          feedback,
          signals: learningSignals,
          allTweets,
          allowedFormats: [],
          candidateTopics: [cleanTopic],
        }),
        cleanTopic,
      )
    : null;

  if (authorityIssue) {
    warnings.push({
      code: 'authority_proof',
      message: authorityIssue,
      hard: false,
    });
  }

  const tasteRisk = assessTasteRisk(content, {
    surface: 'post',
    slopScore,
    voiceScore: tasteAssessment.nativeVoiceScore,
  });
  if (tasteRisk.action === 'block') {
    blockers.push({
      code: 'taste_block',
      message: `Taste gate blocked draft: ${tasteRisk.reasons.join(', ') || 'quality risk'}.`,
      hard: true,
    });
  } else if (tasteRisk.action === 'review' || tasteRisk.reasons.length > 0) {
    warnings.push({
      code: 'taste_warn',
      message: `Taste check flagged: ${tasteRisk.reasons.join(', ')}.`,
      hard: false,
    });
  }

  const duplicateCheck = isNearDuplicate(content, recentOriginalContents, 0.6);
  if (duplicateCheck.isDuplicate) {
    blockers.push({
      code: 'near_duplicate',
      message: `Too similar to existing post (${Math.round((duplicateCheck.similarity ?? 0) * 100)}% similarity): "${(duplicateCheck.matchedContent || '').slice(0, 120)}"`,
      hard: false,
    });
  }

  const contentMix = isGeoffreyAccount(agent.handle)
    ? getGeoffreyContentMixDecision(
        {
          id: params.excludeTweetId,
          content,
          topic: params.topic || null,
          portfolioCompanyContext,
        },
        allTweets,
      )
    : null;
  if (contentMix && !contentMix.allowed && contentMix.issue) {
    blockers.push({
      code: 'content_mix',
      message: contentMix.issue,
      hard: false,
    });
  }

  const repetitionContext = buildOriginalRepetitionContext({
    tweets: allTweets,
    performance,
    query: content,
  });

  const verdict = blockers.length > 0 ? 'block' : warnings.length > 0 ? 'warn' : 'pass';
  return {
    verdict,
    characterCount: content.length,
    blockers,
    warnings,
    portfolioCompanyContext,
    claimEvidence,
    writingPatterns: {
      ...writingPatterns,
      reuseScore: writingPatternReuse,
    },
    tasteRisk,
    duplicateCheck,
    contentMix,
    repetitionSummary: {
      originalCount: repetitionContext.history.originalCount,
      queuedCount: repetitionContext.history.queuedCount,
      viralLikesThreshold: repetitionContext.history.viralLikesThreshold,
    },
    repetitionComparators: repetitionContext.comparators.slice(0, 5).map((item) => ({
      tweetId: item.tweetId,
      status: item.status,
      postedAt: item.postedAt,
      reuseEligible: item.reuseEligible,
      eligibilityReasons: item.eligibilityReasons,
      content: item.content,
    })),
    qualitySignals: {
      slopScore: Number(slopScore.toFixed(3)),
      voiceScore: tasteAssessment.nativeVoiceScore,
      nativeStyleScore: tasteAssessment.nativeStyleScore,
      casualStartupScore: tasteAssessment.casualStartupScore,
      tasteAction: tasteAssessment.action,
      tasteNotes: tasteAssessment.notes,
      authorityIssue,
      viralityUpside,
      featureTags,
      topicSignal,
    },
    supportTexts,
  };
}

const PREVIEW_MODEL_STACKS = new Set<GenerationModelStackId>([
  'publishing_v2_quality',
  'publishing_v2_fable_control',
  'publishing_v2_gpt_control',
  'publishing_v2_astra',
]);

export async function previewOperatorGeneration(params: {
  topic?: string;
  count?: number;
  modelStack?: string;
} = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const requestedCount = asInteger(params.count, 2, 1, 5);
  const requestedTopic = asOptionalString(params.topic, 280) || null;
  const defaultStack = resolvePublishingV2ModelStacks(agent.handle).activeStack;
  const requestedStack = (asOptionalString(params.modelStack, 80) || defaultStack) as GenerationModelStackId;

  if (!PREVIEW_MODEL_STACKS.has(requestedStack)) {
    throw new OperatorDriverError(
      `modelStack must be one of: ${[...PREVIEW_MODEL_STACKS].join(', ')}`,
      400,
      'invalid_model_stack',
    );
  }

  const owner = `operator-preview:${Date.now()}:${agent.id}`;
  const lock = await acquireAutopilotLock(agent.id, owner, 15 * 60, 'manual');
  if (!lock.acquired) {
    throw new OperatorDriverError(
      'Autopilot lock is held by another run.',
      409,
      'lock_held',
      { lock: lock.lock },
    );
  }

  try {
    const [analysis, context, trendingSnapshot, entitlement] = await Promise.all([
      getAnalysis(agent.id),
      buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 }),
      getTrendingCacheSnapshot(agent.id),
      getAgentAutomationEntitlement(agent.id, { agent }),
    ]);

    const rawTrending = Array.isArray(trendingSnapshot?.data) ? (trendingSnapshot.data as TrendingTopic[]) : [];
    const runId = `operator-preview:${agent.id}:${Date.now()}`;
    let generationTrace = null;
    let previewArtifacts = null as { ideas: any[]; drafts: any[] } | null;

    const drafts = await generatePublishingBatchV2({
      spendContext: aiSpendContext(agent.id, 'generation', runId, 3),
      agentId: agent.id,
      count: requestedCount,
      request: {
        surface: 'original',
        triggerId: runId,
        requestedTopic,
      },
      voiceProfile: context.voiceProfile,
      analysis: analysis || buildFallbackAnalysis(agent.id),
      learnings: context.learnings,
      style: context.style,
      recentPosts: context.recentPosts,
      allTweets: context.allTweets,
      memory: context.memory,
      signals: context.signals,
      trending: rawTrending,
      modelStack: requestedStack,
      mode: 'preview',
      requireAutopostQuality: true,
      persistArtifacts: false,
      entitlement,
      onTrace: (trace) => {
        generationTrace = trace;
      },
      onArtifacts: (artifacts) => {
        previewArtifacts = artifacts;
      },
    });

    return {
      agentId: agent.id,
      modelStack: requestedStack,
      requested: requestedCount,
      topic: requestedTopic,
      generated: drafts.length,
      drafts,
      generationTrace,
      candidateDiagnostics: previewArtifacts
        ? {
            ideas: previewArtifacts.ideas.map((idea) => ({
              id: idea.id,
              briefId: idea.briefId,
              storyClusterId: idea.storyClusterId,
              topic: idea.topic,
              claim: idea.claim,
              tension: idea.tension,
              implication: idea.implication,
              status: idea.status,
              rejectionCodes: idea.rejectionCodes,
              judgeScore: idea.judgeScore,
            })),
            drafts: previewArtifacts.drafts.map((draft) => ({
              id: draft.id,
              ideaId: draft.ideaId,
              storyClusterId: draft.storyClusterId,
              topic: draft.topic,
              content: draft.content,
              status: draft.status,
              rejectionCodes: draft.rejectionCodes,
              judgeScore: draft.judgeScore,
              slopScore: draft.slopScore,
              voiceScore: draft.voiceScore,
            })),
          }
        : null,
    };
  } catch (error) {
    if (error instanceof AiBudgetError) {
      throw new OperatorDriverError(error.message, 409, error.code, { scope: error.scope });
    }
    throw error;
  } finally {
    await releaseAutopilotLock(agent.id, lock.owner).catch(() => false);
  }
}

export async function listOperatorQueue(params: {
  status?: 'feed' | 'queued' | 'posted' | 'deleted_from_x' | 'quarantined' | 'draft' | 'all';
  limit?: number;
} = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const status = params.status || 'feed';
  const limit = asInteger(params.limit, 50, 1, 200);

  if (status === 'feed') {
    const feed = await getAgentQueueFeed(agent.id);
    return { status, items: feed.slice(0, limit).map(compactTweetRow) };
  }

  const allTweets = await getTweets(agent.id);
  const validStatuses = new Set(['queued', 'posted', 'deleted_from_x', 'quarantined', 'draft', 'all']);
  if (!validStatuses.has(status)) {
    throw new OperatorDriverError(
      'Invalid queue status filter. Use feed, queued, posted, deleted_from_x, quarantined, draft, or all.',
      400,
      'invalid_queue_status',
    );
  }

  const filtered = status === 'all' ? allTweets : allTweets.filter((t) => t.status === status);
  return {
    status,
    totalCount: filtered.length,
    items: filtered.slice(0, limit).map(compactTweetRow),
  };
}

export async function addOperatorQueueDraft(params: {
  content: string;
  topic?: string;
  storyClusterId?: string;
  evidenceTexts?: string[];
  force?: boolean;
  authoredByOwner?: boolean;
}) {
  const { agent, user } = await resolvePrimaryOperatorContext();
  const validated = validateQueueCreateRequest({
    content: params.content,
    topic: params.topic,
    type: 'original',
  });
  if (!validated.ok || !validated.value) {
    throw new OperatorDriverError(validated.error || 'Invalid queue request', 400, 'invalid_queue_create');
  }

  const preflight = await preflightOperatorDraft({
    content: validated.value.content,
    topic: validated.value.topic || undefined,
    storyClusterId: asOptionalString(params.storyClusterId, 160),
    evidenceTexts: params.evidenceTexts,
  });

  const hardBlockers = preflight.blockers.filter((entry) => HARD_PREFLIGHT_CODES.has(entry.code));
  if (hardBlockers.length > 0) {
    throw new OperatorDriverError(
      hardBlockers.map((entry) => entry.message).join(' '),
      422,
      hardBlockers[0].code,
      { preflight },
    );
  }

  if (preflight.blockers.length > 0 && params.force !== true) {
    throw new OperatorDriverError(
      preflight.blockers.map((entry) => entry.message).join(' '),
      422,
      preflight.blockers[0].code,
      { preflight, canForce: true },
    );
  }

  const tweet = await enqueueOperatorTweet(
    { agent, user },
    {
      ...validated.value,
      portfolioCompanyContext: preflight.portfolioCompanyContext,
      storyClusterId: asOptionalString(params.storyClusterId, 160) || null,
      authorshipOrigin: params.authoredByOwner === true ? 'owner' : 'codex_assisted',
      sourceEvidenceTexts: preflight.supportTexts.length > 0 ? preflight.supportTexts.slice(0, 20) : null,
    },
  );

  return {
    tweet: compactTweetRow(tweet),
    preflight,
  };
}

export async function editOperatorQueueDraft(params: {
  tweetId: string;
  content?: string;
  status?: 'draft' | 'queued' | 'posted';
  scheduledAt?: string | null;
  deletionReason?: string;
  topic?: string | null;
}) {
  const tweetId = asOptionalString(params.tweetId, 160);
  if (!tweetId) {
    throw new OperatorDriverError('tweetId is required.', 400, 'tweet_id_required');
  }
  const { agent, user } = await resolvePrimaryOperatorContext();
  const parsed = validateQueueUpdateRequest({
    content: params.content,
    status: params.status,
    scheduledAt: params.scheduledAt,
    deletionReason: params.deletionReason,
    topic: params.topic,
  });
  if (!parsed.ok || !parsed.value) {
    throw new OperatorDriverError(parsed.error || 'Invalid queue update', 400, 'invalid_queue_update');
  }
  const updated = await mutateAgentQueuedTweet({ agent, user }, tweetId, parsed.value);
  return {
    tweet: compactTweetRow(updated),
    ...(updated.immutableParentId ? { immutableParentId: updated.immutableParentId } : {}),
  };
}

export async function deleteOperatorQueueDraft(params: {
  tweetId: string;
  reason?: string;
  reasonCode?: string;
  blockScope?: string;
  permanent?: boolean;
  softArchive?: boolean;
}) {
  const tweetId = asOptionalString(params.tweetId, 160);
  if (!tweetId) {
    throw new OperatorDriverError('tweetId is required.', 400, 'tweet_id_required');
  }
  const { agent } = await resolvePrimaryOperatorContext();
  const parsed = validateQueueDeleteRequest({
    reason: params.reason,
    reasonCode: params.reasonCode,
    blockScope: params.blockScope,
    permanent: params.permanent,
    softArchive: params.softArchive,
  });
  if (!parsed.ok || !parsed.value) {
    throw new OperatorDriverError(parsed.error || 'Invalid delete feedback', 400, 'invalid_queue_delete');
  }
  return deleteAgentQueuedTweet({ agent }, tweetId, parsed.value);
}

export async function refillOperatorQueue(params: { count?: number } = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  await assertAgentAutomationEntitlement(agent.id, { agent });
  const requestedCount = asInteger(params.count, 3, 1, 20);
  const settings = await getProtocolSettings(agent.id);
  const durable = durableGenerationEnabled(agent.id, settings);

  const owner = `operator-refill:${Date.now()}:${agent.id}`;
  const lock = await acquireAutopilotLock(agent.id, owner, 15 * 60, 'manual');
  if (!lock.acquired) {
    throw new OperatorDriverError(
      'Autopilot lock is held by another run.',
      409,
      'lock_held',
      { lock: lock.lock },
    );
  }

  try {
    const queueBefore = await getQueuedTweets(agent.id);
    if (durable) {
      await reconcileAiProviderAttempts(agent.id);
    }

    let added = 0;
    const attempts: Array<{ requested: number; added: number }> = [];
    const maxAttempts = isGeoffreyAccount(agent.handle) ? 1 : Math.min(10, Math.max(1, Math.ceil(requestedCount / 2) + 1));
    let consecutiveEmpty = 0;
    while (added < requestedCount && attempts.length < maxAttempts) {
      const remaining = requestedCount - added;
      const attemptAdded = await refillQueue(agent, remaining, {}, {
        attemptId: `${lock.owner}:${attempts.length + 1}`,
        ...(durable ? { generationWorker: true } : {}),
      });
      attempts.push({ requested: remaining, added: attemptAdded });
      added += attemptAdded;
      consecutiveEmpty = attemptAdded > 0 ? 0 : consecutiveEmpty + 1;
      if (consecutiveEmpty >= 2) break;
      if (added < requestedCount) resetReadCache();
    }

    const queueAfter = await getQueuedTweets(agent.id);
    return {
      agentId: agent.id,
      durableGeneration: durable,
      requested: requestedCount,
      added,
      attempts,
      queueDepthBefore: queueBefore.length,
      queueDepthAfter: queueAfter.length,
      queuedTweetIds: queueAfter.map((tweet) => tweet.id),
      ...(durable ? { generationStatus: await getReliableGenerationStatus(agent.id) } : {}),
    };
  } finally {
    await releaseAutopilotLock(agent.id, lock.owner).catch(() => false);
  }
}

export function computePostConfirmDigest(input: {
  tweetId: string | null;
  content: string;
  topic: string | null;
  replyToId: string | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      tweetId: input.tweetId,
      content: input.content.trim(),
      topic: input.topic || null,
      replyToId: input.replyToId || null,
    }))
    .digest('hex')
    .slice(0, 16);
}

export async function postOperatorDraft(params: {
  tweetId?: string;
  content?: string;
  replyToId?: string;
  topic?: string;
  confirmPost?: boolean;
  confirmDigest?: string;
  force?: boolean;
  authoredByOwner?: boolean;
}) {
  const { agent, user } = await resolvePrimaryOperatorContext();
  const tweetId = asOptionalString(params.tweetId, 160);
  const replyToId = asOptionalString(params.replyToId, 160);
  const suppliedTopic = asOptionalString(params.topic, 120);
  const suppliedConfirmDigest = asOptionalString(params.confirmDigest, 64);
  const existingTweet = tweetId ? await getTweet(tweetId, { fresh: true }) : null;

  if (tweetId && (!existingTweet || String(existingTweet.agentId) !== String(agent.id))) {
    throw new OperatorDriverError('Tweet not found for this agent.', 404, 'tweet_not_found');
  }

  const suppliedContent = asOptionalString(params.content, 4000);
  if (existingTweet && suppliedContent && suppliedContent.trim() !== existingTweet.content.trim()) {
    throw new OperatorDriverError(
      'The supplied content does not match the persisted draft. Save the edit first so V2 can create immutable child lineage.',
      409,
      'immutable_draft_mismatch',
    );
  }
  const effectiveContent = existingTweet ? existingTweet.content : suppliedContent;
  if (!effectiveContent) {
    throw new OperatorDriverError('Pass tweetId or content.', 400, 'content_required');
  }

  const effectiveTopic = suppliedTopic || existingTweet?.topic || null;
  const confirmDigest = computePostConfirmDigest({
    tweetId: existingTweet?.id || null,
    content: effectiveContent,
    topic: effectiveTopic,
    replyToId: replyToId || null,
  });

  if (params.confirmPost !== true) {
    const preflight = await preflightOperatorDraft({
      content: effectiveContent,
      topic: effectiveTopic || undefined,
      storyClusterId: existingTweet?.storyClusterId || undefined,
      allowLeadingMention: Boolean(replyToId),
      excludeTweetId: existingTweet?.id,
    });
    return {
      dryRun: true,
      confirmed: false,
      confirmDigest,
      tweetId: existingTweet?.id || null,
      content: effectiveContent,
      replyToId: replyToId || null,
      preflight,
      nextStep: 'Re-run with confirmPost: true (--confirm-post) to publish live to X.',
    };
  }

  if (suppliedConfirmDigest && suppliedConfirmDigest !== confirmDigest) {
    throw new OperatorDriverError(
      'Draft or target changed since dry-run confirmation digest was generated. Re-run dry-run to review the current copy.',
      409,
      'confirm_digest_mismatch',
      { expectedConfirmDigest: confirmDigest, suppliedConfirmDigest },
    );
  }

  const preflight = await preflightOperatorDraft({
    content: effectiveContent,
    topic: effectiveTopic || undefined,
    storyClusterId: existingTweet?.storyClusterId || undefined,
    allowLeadingMention: Boolean(replyToId),
    excludeTweetId: existingTweet?.id,
  });
  const hardBlockers = preflight.blockers.filter((entry) => entry.hard || HARD_PREFLIGHT_CODES.has(entry.code));
  if (hardBlockers.length > 0) {
    throw new OperatorDriverError(
      hardBlockers.map((entry) => entry.message).join(' '),
      422,
      hardBlockers[0].code,
      { preflight },
    );
  }
  if (preflight.blockers.length > 0 && params.force !== true) {
    throw new OperatorDriverError(
      preflight.blockers.map((entry) => entry.message).join(' '),
      422,
      preflight.blockers[0].code,
      { preflight, canForce: true },
    );
  }

  const req = new Request('http://internal/operator/post', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(tweetId ? { tweetId } : {}),
      content: effectiveContent,
      ...(replyToId ? { replyToId } : {}),
      ...(suppliedTopic ? { topic: suppliedTopic } : {}),
      ...(!tweetId ? { authorshipOrigin: params.authoredByOwner === true ? 'owner' : 'codex_assisted' } : {}),
    }),
  });
  const response = await publishAgentPost(req, { agent, user });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new OperatorDriverError(
      typeof payload?.error === 'string' ? payload.error : 'Failed to publish post.',
      response.status,
      typeof payload?.code === 'string' ? payload.code : 'publish_failed',
      isRecord(payload) ? payload : undefined,
    );
  }
  return {
    dryRun: false,
    confirmed: true,
    ...payload,
  };
}

export async function getOperatorLearning(params: {
  refresh?: boolean;
  derivedOnly?: boolean;
  includeAudit?: boolean;
  jobId?: string;
} = {}) {
  const { agent, user } = await resolvePrimaryOperatorContext();
  let refreshed = false;
  let derivedOnly = false;
  let trackedCount: number | null = null;

  if (params.refresh === true) {
    trackedCount = await checkPerformance(agent);
    await buildLearnings(agent, { refreshBlogGuide: true });
    await replayDerivedExperimentRewards(agent.id);
    resetReadCache();
    refreshed = true;
  } else if (params.derivedOnly === true) {
    await replayDerivedExperimentRewards(agent.id);
    resetReadCache();
    derivedOnly = true;
  }

  const jobId = asOptionalString(params.jobId, 160);
  const [editorialLearning, learningSnapshot, context, stories, trendingSnapshot, allTweets, performance, feedback, semanticBlocks, allDirectiveRules, audit] = await Promise.all([
    getEditorialLearningStatus(agent.id, jobId ? { jobId } : {}),
    getAgentLearningSnapshot(agent),
    buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 }),
    getStoryClusters(agent.id, 100),
    getTrendingCacheSnapshot(agent.id),
    getTweets(agent.id),
    loadEditorialPerformance(agent.id),
    getFeedback(agent.id),
    getSemanticBlocks(agent.id),
    getVoiceDirectiveRules(agent.id).catch(() => []),
    params.includeAudit ? buildGenerationQualityAudit(agent) : Promise.resolve(null),
  ]);
  const activeDirectives = getActiveVoiceDirectiveRules(allDirectiveRules);
  const retiredDirectivesCount = allDirectiveRules.filter((rule) => rule.status === 'retired').length;
  const rawTrending = Array.isArray(trendingSnapshot?.data) ? (trendingSnapshot.data as TrendingTopic[]) : [];
  const enrichedTrending = enrichTrendingTopics(
    rawTrending,
    context.voiceProfile,
    context.learnings,
    context.settings.trendTolerance ?? context.style.trendTolerance,
    context.style.banditPolicy,
  );
  const engagementTopicBoard = buildTopicEngagementBoard({
    performance,
    banditPolicy: context.style.banditPolicy,
    trending: enrichedTrending,
    stories,
  });

  return {
    generatedAt: new Date().toISOString(),
    refreshed,
    derivedOnly,
    trackedPerformanceRows: trackedCount,
    matchedEditorialOutcomes: matchedEditorialOutcomes(allTweets, performance),
    editorialBenchmark: await getEditorialBenchmark(String(agent.id), String(user.id)).catch(() => null),
    editorialLearning,
    learningSnapshot,
    writingGuide: resolveAgentBlogWritingGuide(agent.handle, context.learnings),
    topicOutcomeLearning: buildEditorialTopicOutcomeLearning({ tweets: allTweets, performance }),
    engagementTopicBoard,
    recentFeedback: feedback.slice(0, 20),
    semanticBlocks: semanticBlocks.slice(0, 25),
    activeDirectives,
    retiredDirectivesCount,
    audit,
  };
}

export async function listOperatorSteering() {
  const { agent } = await resolvePrimaryOperatorContext();
  return { records: await getEditorialSteering(agent.id) };
}

export async function addOperatorSteering(params: Record<string, unknown>) {
  const { agent, user } = await resolvePrimaryOperatorContext();
  const payload = {
    requestId: asOptionalString(params.requestId, 160) || `codex:${randomUUID()}`,
    kind: params.kind,
    instruction: params.instruction,
    scope: params.scope,
    ...(params.topic !== undefined ? { topic: params.topic } : {}),
    ...(params.ideaId !== undefined ? { ideaId: params.ideaId } : {}),
    ...(params.draftId !== undefined ? { draftId: params.draftId } : {}),
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
  };

  const input = parseEditorialSteeringInput(payload, -Infinity);
  const existing = await getEditorialSteeringRequest(agent.id, String(user.id), input);
  if (existing) return { record: existing };

  if (input.ideaId) {
    const ideas = await getIdeaCandidates(agent.id, 1000);
    if (!ideas.some((idea) => idea.id === input.ideaId && String(idea.agentId) === String(agent.id))) {
      throw new EditorialSteeringError('Idea not found', 404);
    }
  }
  if (input.draftId) {
    const drafts = await getDraftCandidates(agent.id, 1000);
    const draft = drafts.find((row) => row.id === input.draftId && String(row.agentId) === String(agent.id));
    if (!draft || (input.ideaId && draft.ideaId !== input.ideaId)) {
      throw new EditorialSteeringError('Draft not found', 404);
    }
  }

  return { record: await saveEditorialSteering(agent.id, String(user.id), input) };
}

export async function revokeOperatorSteering(params: { id?: string; requestId?: string }) {
  const { agent, user } = await resolvePrimaryOperatorContext();
  const id = asOptionalString(params.id, 160);
  if (!id) {
    throw new EditorialSteeringError('Steering record id is required', 400);
  }
  const requestId = asOptionalString(params.requestId, 160) || `codex-revoke:${randomUUID()}`;
  const record = await revokeEditorialSteering(agent.id, String(user.id), id, requestId);
  return { record, effect: 'future_jobs', existingJobGuidanceUnchanged: true };
}

export async function getOperatorAgenda() {
  const { agent } = await resolvePrimaryOperatorContext();
  return getAgentResearchAgenda(agent);
}

export async function updateOperatorAgenda(params: Record<string, unknown>) {
  const { agent } = await resolvePrimaryOperatorContext();
  const current = await getAgentResearchAgenda(agent);
  const deltaKeys = [
    'addTopics', 'removeTopics', 'pinQuestions', 'unpinQuestions',
    'blockTopics', 'unblockTopics', 'blockStoryKeys', 'unblockStoryKeys',
    'addRepositories', 'removeRepositories',
  ] as const;

  const delta: ResearchAgendaDeltaInput = {};
  for (const key of deltaKeys) {
    if (params[key] !== undefined) {
      delta[key] = asStringArray(params[key], 40) || [];
    }
  }
  const deltaPatch = applyResearchAgendaDeltas(current, delta);

  const directPatch: Record<string, unknown> = {};
  for (const key of ['operatorTopics', 'pinnedQuestions', 'blockedTopics', 'blockedStoryKeys', 'githubRepositories', 'rssFeeds'] as const) {
    if (params[key] !== undefined) {
      directPatch[key] = params[key];
    }
  }

  return updateAgentResearchAgenda(agent, { ...deltaPatch, ...directPatch });
}

export async function getOperatorSettings() {
  const { agent } = await resolvePrimaryOperatorContext();
  return getProtocolSnapshot(agent);
}

export async function updateOperatorSettings(params: Record<string, unknown>) {
  const { agent, user } = await resolvePrimaryOperatorContext();
  const parsed = validateProtocolSettingsPatch(params);
  if (!parsed.ok || !parsed.value) {
    throw new OperatorDriverError(parsed.error || 'Invalid settings update', 400, 'invalid_settings');
  }
  const updates = parsed.value;
  const enablingAutomation = updates.enabled === true;
  if (enablingAutomation) {
    await assertAgentAutomationEntitlement(agent.id, { agent, user });
  }
  if (updates.enabled === true) {
    const analysis = await getAnalysis(agent.id);
    if (analysis?.engagementPatterns) {
      await saveBaseline(agent.id, {
        avgLikes: analysis.engagementPatterns.avgLikes || 0,
        avgRetweets: analysis.engagementPatterns.avgRetweets || 0,
        tweetCount: analysis.tweetCount || 0,
        snapshotDate: new Date().toISOString(),
      });
    }
  }
  return updateProtocolSettings(agent.id, updates);
}

export async function listOperatorDirectives(params: { includeInactive?: boolean } = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const [rules, legacyRawDirectives] = await Promise.all([
    getVoiceDirectiveRules(agent.id),
    inspectRawLegacyVoiceDirectives(agent.id),
  ]);
  const includeInactive = params.includeInactive === true;
  const visible = includeInactive ? rules : getActiveVoiceDirectiveRules(rules);
  return {
    agentId: agent.id,
    handle: agent.handle,
    includeInactive,
    activeCount: rules.filter((rule) => rule.status === 'active').length,
    retiredCount: rules.filter((rule) => rule.status === 'retired').length,
    supersededCount: rules.filter((rule) => rule.status === 'superseded').length,
    totalCount: rules.length,
    legacyRawCount: legacyRawDirectives.length,
    legacyRawDirectives,
    directives: visible.map((rule) => ({
      ...rule,
      temporalWarnings: auditRuleTimeliness(rule.rawDirective, { createdAt: rule.createdAt }),
    })),
  };
}

export async function retireOperatorDirectives(params: {
  ids?: string[];
  allActive?: boolean;
  reason?: string;
  purgeLegacy?: boolean;
} = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const ids = Array.isArray(params.ids)
    ? params.ids.map((id) => String(id).trim()).filter(Boolean)
    : [];
  const allActive = params.allActive === true;
  if (ids.length === 0 && !allActive) {
    throw new OperatorDriverError(
      'Specify --id <ruleId> or --all-active to retire voice directives.',
      400,
      'invalid_directives_retire_target',
    );
  }
  const reason = asOptionalString(params.reason, 500) || 'Retired by operator';
  const result = await retireVoiceDirectiveRules(agent.id, {
    ids,
    allActive,
    reason,
    purgeLegacy: params.purgeLegacy !== false,
  });
  resetReadCache();
  return {
    agentId: agent.id,
    handle: agent.handle,
    reason,
    ...result,
  };
}

export async function auditOperatorOwnerRules(params: { jobId?: string } = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const [allDirectives, legacyRawDirectives, allSteering, activeJob, genContext] = await Promise.all([
    getVoiceDirectiveRules(agent.id),
    inspectRawLegacyVoiceDirectives(agent.id),
    getEditorialSteering(agent.id),
    getGenerationJob(agent.id).catch(() => null),
    buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 }),
  ]);

  const rawSoulMd = agent.soulMd || '';
  const { core: coreSoulMd, guidance: learnedAppendix } = readLearnedSoul(rawSoulMd);
  const { audit: soulParseAudit } = parseSoulMdWithAudit(agent.name || agent.handle, rawSoulMd, agent.handle);
  const activeDirectives = getActiveVoiceDirectiveRules(allDirectives);
  const targetJobId = asOptionalString(params.jobId, 160) || activeJob?.id || 'audit';
  const steeringSelection = selectEditorialSteeringRows(allSteering, targetJobId);
  const activeSteeringRows = allSteering.filter((row) => row.status === 'active' || row.status === 'pending');

  const learnedStylePreferences = buildProductionVoiceStylePreferences({
    styleFingerprint:
      genContext.learnings?.operatorVoiceReference?.styleFingerprint
      || genContext.learnings?.styleFingerprint,
    writingGuide: resolveAgentBlogWritingGuide(agent.handle, genContext.learnings),
  });

  const auditExamples = [0, 1, 2].map((index) => ({
    id: `audit:example:${index}`,
    content: `Audit voice anchor sample #${index + 1}.`,
    provenance: 'operator_composed' as const,
    dispositions: ['diction_anchor' as const],
  }));

  let editorialContext: ReturnType<typeof buildOriginalEditorialContext> | null = null;
  let editorialContextError: string | null = null;
  try {
    editorialContext = buildOriginalEditorialContext({
      editorialTopic: 'Audit',
      voiceProfile: genContext.voiceProfile,
      subject: {
        version: 'subject-packet-1',
        subject: 'Audit current owner rules',
        sourceIds: [],
        supportedFacts: ['Operator rule audit'],
        unverifiedContext: null,
        permittedModes: ['observation', 'opinion'],
        observedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        interest: { kind: 'durable_interest', relevance: 1 },
      },
      contentMode: 'opinion',
      ownerGuidance: learnedStylePreferences,
      voiceExamples: auditExamples,
      editorialSteering: steeringSelection.selected,
    });
  } catch (error) {
    editorialContextError = error instanceof Error ? error.message : String(error);
  }

  type AuditWarningEntry = RuleTimelinessWarning & {
    store: 'soulMd' | 'voice_directive' | 'editorial_steering';
    id: string;
    textPreview: string;
  };
  const stalenessWarnings: AuditWarningEntry[] = [
    ...soulParseAudit.temporalWarnings.map((warning) => ({
      ...warning,
      store: 'soulMd' as const,
      id: 'soul:md',
      textPreview: rawSoulMd.slice(0, 160),
    })),
    ...activeDirectives.flatMap((rule) =>
      auditRuleTimeliness(rule.rawDirective, { createdAt: rule.createdAt }).map((warning) => ({
        ...warning,
        store: 'voice_directive' as const,
        id: rule.id,
        textPreview: rule.rawDirective.slice(0, 160),
      })),
    ),
    ...activeSteeringRows.flatMap((row) =>
      auditRuleTimeliness(row.instruction, { createdAt: row.createdAt, expiresAt: row.expiresAt ?? null }).map((warning) => ({
        ...warning,
        store: 'editorial_steering' as const,
        id: row.id,
        textPreview: row.instruction.slice(0, 160),
      })),
    ),
  ];

  const authorIdentityFingerprint = jobFingerprint(originalAuthorIdentity(genContext.voiceProfile));
  const savedVoiceProfile = (activeJob?.input as { voiceProfile?: ReturnType<typeof parseSoulMd> } | undefined)?.voiceProfile;

  return {
    generatedAt: new Date().toISOString(),
    agentId: agent.id,
    handle: agent.handle,
    authorIdentityFingerprint,
    rawSoulBytes: rawSoulMd.length,
    coreSoulBytes: coreSoulMd.length,
    hasLearnedAppendix: Boolean(learnedAppendix.trim()),
    soulParseAudit,
    ownerRestrictions: editorialContext?.ownerRestrictions ?? [],
    stylePreferences: editorialContext?.stylePreferences ?? [],
    excludedApplicationSections: editorialContext?.excludedApplicationSections ?? [],
    modelAsOfDate: editorialContext ? (originalModelContext(editorialContext).asOfDate ?? null) : null,
    editorialContextError,
    directivesSummary: {
      total: allDirectives.length,
      activeCount: activeDirectives.length,
      retiredCount: allDirectives.filter((rule) => rule.status === 'retired').length,
      supersededCount: allDirectives.filter((rule) => rule.status === 'superseded').length,
      legacyRawCount: legacyRawDirectives.length,
      injectedIntoPromptCount: Math.min(activeDirectives.length, 10),
      truncatedByLimitCount: Math.max(0, activeDirectives.length - 10),
      active: activeDirectives.map((rule) => ({
        id: rule.id,
        text: rule.rawDirective,
        normalizedRule: rule.normalizedRule,
        scope: rule.scope,
        createdAt: rule.createdAt,
        temporalWarnings: auditRuleTimeliness(rule.rawDirective, { createdAt: rule.createdAt }),
      })),
    },
    editorialSteering: {
      total: allSteering.length,
      activeCount: activeSteeringRows.length,
      selectedCount: steeringSelection.selected.length,
      omittedCount: steeringSelection.omitted.length,
      maxCount: EDITORIAL_STEERING_GUIDANCE_LIMIT,
      charCount: steeringSelection.characters,
      maxChars: EDITORIAL_STEERING_MAX_CHARS,
      selected: steeringSelection.selected,
      omitted: steeringSelection.omitted,
    },
    stalenessWarnings,
    activeJob: activeJob
      ? {
          id: activeJob.id,
          status: activeJob.status,
          stage: activeJob.stage,
          policy: activeJob.policy,
          createdAt: new Date(activeJob.createdAt).toISOString(),
          expiresAt: new Date(activeJob.expiresAt).toISOString(),
          matchesCurrentAuthorIdentity: savedVoiceProfile
            ? jobFingerprint(originalAuthorIdentity(savedVoiceProfile)) === authorIdentityFingerprint
            : null,
        }
      : null,
  };
}

export async function getOperatorSoul() {
  const { agent } = await resolvePrimaryOperatorContext();
  const [evolution, learnings] = await Promise.all([
    getSoulEvolutionState(agent),
    getLearnings(agent.id),
  ]);
  const { profile: voiceProfile, audit: parseAudit } = parseSoulMdWithAudit(
    agent.name,
    agent.soulMd,
    agent.handle,
  );
  return {
    agentId: agent.id,
    handle: agent.handle,
    soulMd: agent.soulMd,
    soulSummary: agent.soulSummary,
    voiceProfile,
    parseAudit,
    writingGuide: resolveAgentBlogWritingGuide(agent.handle, learnings),
    evolution,
  };
}

export async function getOperatorWritingGuide(params: { refresh?: boolean } = {}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const existingLearnings = await getLearnings(agent.id);
  if (params.refresh === true) {
    const writingGuide = await refreshGeoffreyBlogWritingGuide({
      fallback: existingLearnings?.blogWritingGuide,
    });
    const latestLearnings = await getLearnings(agent.id);
    if (latestLearnings) {
      await saveLearnings(agent.id, {
        ...latestLearnings,
        blogWritingGuide: writingGuide,
        updatedAt: new Date().toISOString(),
      });
    } else {
      await buildLearnings(agent, { blogWritingGuide: writingGuide });
    }
    resetReadCache();
    return {
      agentId: agent.id,
      handle: agent.handle,
      refreshed: true,
      writingGuide,
      promptSection: formatBlogWritingGuideForPrompt(writingGuide),
    };
  }
  const writingGuide = resolveAgentBlogWritingGuide(agent.handle, existingLearnings);
  return {
    agentId: agent.id,
    handle: agent.handle,
    refreshed: false,
    writingGuide,
    promptSection: formatBlogWritingGuideForPrompt(writingGuide),
  };
}

export async function decideOperatorSoulProposal(
  decision: SoulProposalDecision,
  params: { reason?: string } = {},
) {
  const { agent } = await resolvePrimaryOperatorContext();
  const reason = asOptionalString(params.reason, 500);
  return resolvePendingSoulProposal(agent, decision, { reason });
}

export async function updateOperatorSoul(params: {
  soulMd?: string;
  reason?: string;
  stripLearned?: boolean;
}) {
  const { agent } = await resolvePrimaryOperatorContext();
  const rawSoulMd = typeof params.soulMd === 'string' ? params.soulMd.trim() : '';
  const soulMd = params.stripLearned === true ? readLearnedSoul(rawSoulMd).core.trim() : rawSoulMd;
  if (!soulMd) {
    throw new OperatorDriverError('soulMd must be a non-empty markdown string.', 400, 'invalid_soul_md');
  }
  const cleanReason = asOptionalString(params.reason, 500) || 'Manual operator soul update';
  const prevProfile = parseSoulMd(agent.name, agent.soulMd || '', agent.handle);
  if (agent.soulMd?.trim() && agent.soulMd !== soulMd) {
    await pushSoulVersion(agent.id, agent.soulMd, cleanReason);
  }
  const { profile, audit: parseAudit } = parseSoulMdWithAudit(agent.name, soulMd, agent.handle);
  const updated = await updateAgent(agent.id, {
    soulMd,
    soulSummary: profile.summary,
  });
  resetReadCache();
  const authorIdentityFingerprint = jobFingerprint(originalAuthorIdentity(profile));
  const authorIdentityChanged =
    jobFingerprint(originalAuthorIdentity(prevProfile)) !== authorIdentityFingerprint;
  return {
    agentId: updated.id,
    handle: updated.handle,
    soulMd: updated.soulMd,
    soulSummary: updated.soulSummary,
    voiceProfile: profile,
    parseAudit,
    authorIdentityChanged,
    authorIdentityFingerprint,
  };
}

export async function executeOperatorAction(
  action: string,
  rawParams: Record<string, unknown> = {},
): Promise<unknown> {
  const params = isRecord(rawParams) ? rawParams : {};
  switch (action) {
    case 'briefing':
      return getOperatorBriefing();
    case 'topics':
      return getOperatorTopics({
        refresh: params.refresh === true,
        force: params.force === true,
        count: typeof params.count === 'number' ? params.count : undefined,
        topic: asOptionalString(params.topic, 280),
        includeBlocked: params.includeBlocked === true,
      });
    case 'check':
      return preflightOperatorDraft({
        content: typeof params.content === 'string' ? params.content : '',
        topic: asOptionalString(params.topic, 160),
        storyClusterId: asOptionalString(params.storyClusterId, 160),
        evidenceTexts: asStringArray(params.evidenceTexts, 30),
        allowLeadingMention: params.allowLeadingMention === true,
        allowedMentions: asStringArray(params.allowedMentions, 20),
        excludeTweetId: asOptionalString(params.excludeTweetId, 160),
      });
    case 'preview':
      return previewOperatorGeneration({
        topic: asOptionalString(params.topic, 280),
        count: typeof params.count === 'number' ? params.count : undefined,
        modelStack: asOptionalString(params.modelStack, 80),
      });
    case 'queue.list':
      return listOperatorQueue({
        status: asOptionalString(params.status, 40) as Parameters<typeof listOperatorQueue>[0]['status'],
        limit: typeof params.limit === 'number' ? params.limit : undefined,
      });
    case 'queue.add':
      return addOperatorQueueDraft({
        content: typeof params.content === 'string' ? params.content : '',
        topic: asOptionalString(params.topic, 160),
        storyClusterId: asOptionalString(params.storyClusterId, 160),
        evidenceTexts: asStringArray(params.evidenceTexts, 30),
        force: params.force === true,
        authoredByOwner: params.authoredByOwner === true,
      });
    case 'queue.edit':
      return editOperatorQueueDraft({
        tweetId: typeof params.tweetId === 'string' ? params.tweetId : '',
        content: typeof params.content === 'string' ? params.content : undefined,
        status: asOptionalString(params.status, 20) as 'draft' | 'queued' | 'posted' | undefined,
        scheduledAt: params.scheduledAt === null ? null : asOptionalString(params.scheduledAt, 80),
        deletionReason: typeof params.deletionReason === 'string' ? params.deletionReason : undefined,
        topic: params.topic === null ? null : asOptionalString(params.topic, 120),
      });
    case 'queue.delete':
      return deleteOperatorQueueDraft({
        tweetId: typeof params.tweetId === 'string' ? params.tweetId : '',
        reason: asOptionalString(params.reason, 500),
        reasonCode: asOptionalString(params.reasonCode, 40),
        blockScope: asOptionalString(params.blockScope, 20),
        permanent: params.permanent === true,
        softArchive: params.softArchive === true,
      });
    case 'queue.refill':
      return refillOperatorQueue({
        count: typeof params.count === 'number' ? params.count : undefined,
      });
    case 'queue.post':
      return postOperatorDraft({
        tweetId: asOptionalString(params.tweetId, 160),
        content: typeof params.content === 'string' ? params.content : undefined,
        replyToId: asOptionalString(params.replyToId, 160),
        topic: asOptionalString(params.topic, 120),
        confirmPost: params.confirmPost === true,
        confirmDigest: asOptionalString(params.confirmDigest, 64),
        force: params.force === true,
        authoredByOwner: params.authoredByOwner === true,
      });
    case 'learn':
      return getOperatorLearning({
        refresh: params.refresh === true,
        derivedOnly: params.derivedOnly === true,
        includeAudit: params.includeAudit === true,
        jobId: asOptionalString(params.jobId, 160),
      });
    case 'directives.list':
      return listOperatorDirectives({
        includeInactive: params.includeInactive === true,
      });
    case 'directives.retire':
      return retireOperatorDirectives({
        ids: asStringArray(params.ids, 100),
        allActive: params.allActive === true,
        reason: asOptionalString(params.reason, 500),
        purgeLegacy: params.purgeLegacy !== false,
      });
    case 'rules.audit':
      return auditOperatorOwnerRules({
        jobId: asOptionalString(params.jobId, 160),
      });
    case 'queue.regenerate':
    case 'queue.advance':
    case 'queue.regeneration': {
      const { agent } = await resolvePrimaryOperatorContext();
      const { requestQueueRegeneration, advanceQueueRegeneration, queueRegenerationStatus } = await import('./queue-regeneration');
      if (action === 'queue.regeneration') return { batch: await queueRegenerationStatus(agent.id) };
      if (Object.keys(params).some(k => action !== 'queue.regenerate' || k !== 'tweetId')
        || ('tweetId' in params && (typeof params.tweetId !== 'string' || !/^[0-9]{1,25}$/.test(params.tweetId)))) {
        throw new QueueMutationError('Invalid regeneration parameters.', 400);
      }
      if (action === 'queue.advance') return { batch: await advanceQueueRegeneration(agent) };
      return { batch: await requestQueueRegeneration(agent, params.tweetId as string | undefined) };
    }
    case 'compare.benchmark':
    case 'compare.record':
    case 'compare.next':
    case 'compare.vote': {
      // Do not attribute human feedback to resolvePrimaryOperatorContext's synthetic fallback.
      const agent = await getPrimaryAgent();
      const ownerId = agent && String(await getAgentOwnerId(agent.id) || '');
      const user = ownerId && await getUser(ownerId);
      if (!agent || !ownerId || !user || String(user.id) !== ownerId || !await canAccessAgent(user, agent.id, agent)) {
        throw new EditorialComparisonError('Verified primary owner required', 403);
      }
      if (action === 'compare.benchmark') return getEditorialBenchmark(String(agent.id), ownerId, params);
      if (action === 'compare.record') return recordEditorialPreferences(String(agent.id), ownerId, params);
      return action === 'compare.next'
        ? nextEditorialComparison(String(agent.id), ownerId, params)
        : voteEditorialComparison(String(agent.id), ownerId, params);
    }
    case 'steer.list':
      return listOperatorSteering();
    case 'steer.add':
      return addOperatorSteering(params);
    case 'steer.revoke':
      return revokeOperatorSteering({
        id: asOptionalString(params.id, 160),
        requestId: asOptionalString(params.requestId, 160),
      });
    case 'agenda.get':
      return getOperatorAgenda();
    case 'agenda.update':
      return updateOperatorAgenda(params);
    case 'settings.get':
      return getOperatorSettings();
    case 'settings.update':
      return updateOperatorSettings(params);
    case 'soul.get':
      return getOperatorSoul();
    case 'soul.guide':
      return getOperatorWritingGuide({ refresh: params.refresh === true });
    case 'soul.approve':
      return decideOperatorSoulProposal('approve', { reason: asOptionalString(params.reason, 500) });
    case 'soul.dismiss':
      return decideOperatorSoulProposal('dismiss', { reason: asOptionalString(params.reason, 500) });
    case 'soul.update':
      return updateOperatorSoul({
        soulMd: typeof params.soulMd === 'string' ? params.soulMd : undefined,
        reason: asOptionalString(params.reason, 500),
        stripLearned: params.stripLearned === true,
      });
    default:
      throw new OperatorDriverError(`Unknown operator action: ${action}`, 400, 'unknown_action');
  }
}

export { isRecord, readJsonObjectBody };
