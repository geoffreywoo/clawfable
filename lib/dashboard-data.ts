import { withEditorialProvenance } from './editorial-performance';
import { humanBreakoutAnchorCounts } from './growth-calibration';
import { durableGenerationEnabled } from './generation-job';
import { getReliableGenerationStatus } from './reliable-generation-status';
import { withDecisionProvenanceSummary } from './decision-provenance';
import { buildGenerationContext } from './generation-context';
import { buildLearningSnapshot, type LearningSnapshot } from './learning-snapshot';
import { evaluateAutopilotHealth } from './autopilot-health';
import type { TrendingTopic } from './trending';
import { buildSourcePlannerPlan, enrichTrendingTopics } from './source-planner';
import {
  getAutopilotHealth,
  getAnalysis,
  getBaseline,
  getFeedback,
  getLearningSignals,
  getManualExampleCuration,
  getPerformanceHistory, getVoiceCorpusSnapshot,
  getPostLog,
  getProtocolSettings,
  getTrendingCache,
  getTweets,
} from './kv-storage';
import type {
  AccountAnalysis,
  Agent,
  AgentDetail,
  AutopilotHealthSnapshot,
  Metric,
  PostLogEntry,
  ProtocolSettings,
  Tweet,
} from './types';

export interface ProtocolSnapshot {
  generation?: Awaited<ReturnType<typeof getReliableGenerationStatus>>;
  settings: ProtocolSettings;
  postLog: PostLogEntry[];
  autopilotHealth: AutopilotHealthSnapshot | null;
}

export function serializeAgentDetail(agent: Agent): AgentDetail {
  return {
    id: agent.id,
    handle: agent.handle,
    name: agent.name,
    soulMd: agent.soulMd,
    soulSummary: agent.soulSummary,
    isConnected: agent.isConnected,
    xUserId: agent.xUserId,
    createdAt: agent.createdAt,
    hasKeys: !!(agent.apiKey && agent.apiSecret && agent.accessToken && agent.accessSecret),
    connectionStatusNote: null,
  };
}

function isConnectionStatusLog(entry: PostLogEntry): boolean {
  return [
    'x_auth_invalid',
    'x_auth_connected',
    'x_auth_connect_start',
    'x_auth_connect_start_error',
    'x_auth_denied',
    'x_auth_duplicate',
    'x_auth_callback_error',
    'x_auth_handle_released',
    'x_auth_session_mismatch',
  ].includes(entry.format) || /agent disconnected|connection preserved/i.test(entry.reason || '');
}

export async function buildAgentDetail(agent: Agent): Promise<AgentDetail> {
  const detail = serializeAgentDetail(agent);
  const entries = await getPostLog(agent.id, 20);
  const connectionEntry = entries.find(isConnectionStatusLog);
  if (!connectionEntry?.reason) {
    return detail;
  }

  return {
    ...detail,
    connectionStatusNote: {
      reason: connectionEntry.reason,
      occurredAt: connectionEntry.postedAt,
    },
  };
}

export async function getAgentQueueFeed(agentId: string): Promise<Tweet[]> {
  const allTweets = await getTweets(agentId);
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const queued = allTweets.filter((tweet) => tweet.status === 'queued');
  const deletedFromX = allTweets.filter((tweet) =>
    tweet.status === 'deleted_from_x'
    && !tweet.deletionReason
    && new Date(tweet.postedAt || tweet.createdAt).getTime() > sevenDaysAgo
  );
  const quarantined = allTweets.filter((tweet) => tweet.status === 'quarantined');

  return [...quarantined, ...deletedFromX, ...queued].map(withDecisionProvenanceSummary);
}

export async function getProtocolSnapshot(agentOrId: Agent | string): Promise<ProtocolSnapshot> {
  const agentId = typeof agentOrId === 'string' ? agentOrId : agentOrId.id;
  const [settings, healthPostLog, autopilotHealth] = await Promise.all([
    getProtocolSettings(agentId),
    getPostLog(agentId, 500),
    getAutopilotHealth(agentId),
  ]);
  const liveAutopilotHealth = typeof agentOrId === 'string'
    ? autopilotHealth
    : await evaluateAutopilotHealth(agentOrId, settings, healthPostLog);
  const mergedAutopilotHealth = autopilotHealth && liveAutopilotHealth
    ? {
        ...liveAutopilotHealth,
        details: [...new Set([...autopilotHealth.details, ...liveAutopilotHealth.details])],
        selfHealAttemptedAt: autopilotHealth.selfHealAttemptedAt,
        selfHealAction: autopilotHealth.selfHealAction,
      }
    : liveAutopilotHealth;

  return {
    settings,
    ...(durableGenerationEnabled(agentId, settings) ? { generation: await getReliableGenerationStatus(agentId) } : {}),
    postLog: healthPostLog.slice(0, 10),
    autopilotHealth: mergedAutopilotHealth,
  };
}

export async function getAgentLearningSnapshot(agent: Agent): Promise<LearningSnapshot> {
  const [context, signals, feedback, performanceHistory, baseline, trending, manualExampleCuration, corpus] = await Promise.all([
    buildGenerationContext(agent, { negativeLimit: 10, directiveLimit: 10 }),
    getLearningSignals(agent.id, 250),
    getFeedback(agent.id),
    getPerformanceHistory(agent.id, 5000),
    getBaseline(agent.id),
    getAgentTopics(agent),
    getManualExampleCuration(agent.id), getVoiceCorpusSnapshot(agent.id),
  ]);
  const enrichedTrending = enrichTrendingTopics(
    trending,
    context.voiceProfile,
    context.learnings,
    context.settings.trendTolerance ?? context.style.trendTolerance,
  );
  const sourcePlan = buildSourcePlannerPlan({
    count: 4,
    autonomyMode: context.settings.autonomyMode,
    trendMixTarget: context.settings.trendMixTarget ?? context.style.trendMixTarget,
    trendTolerance: context.settings.trendTolerance ?? context.style.trendTolerance,
    voiceProfile: context.voiceProfile,
    learnings: context.learnings,
    trending,
    fallbackTopics: context.style.exploration.underusedTopics,
  });

  return buildLearningSnapshot({
    settings: context.settings,
    learnings: context.learnings,
    memory: context.memory,
    banditPolicy: context.style.banditPolicy,
    signals,
    feedback,
    allTweets: context.allTweets,
    performanceHistory: performanceHistory.slice(0, 200),
    growthPerformanceHistory: withEditorialProvenance(agent.id, performanceHistory, corpus),
    p90HumanAnchorRecall: corpus ? humanBreakoutAnchorCounts(corpus.entries).p90HumanAnchorRecall : undefined,
    baseline,
    sourcePlan,
    manualExampleCuration,
    trending: enrichedTrending,
  });
}

export async function getAgentTopics(agent: Agent): Promise<TrendingTopic[]> {
  const cached = await getTrendingCache(agent.id);
  return Array.isArray(cached) ? cached as TrendingTopic[] : [];
}

export interface DashboardSections {
  agent?: AgentDetail;
  protocol?: ProtocolSnapshot;
  metrics?: Metric[];
  queue?: Tweet[];
  learning?: LearningSnapshot;
  analysis?: AccountAnalysis | null;
  topics?: TrendingTopic[];
}
