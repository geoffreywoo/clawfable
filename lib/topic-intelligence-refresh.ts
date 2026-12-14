import type { Agent } from './types';
import {
  acquireTopicIntelligenceLock,
  getTopicIntelligenceState,
  getTrendingCacheSnapshot,
  releaseTopicIntelligenceLock,
  saveTopicIntelligenceState,
  setTrendingCache,
} from './kv-storage';
import { discoverCurrentTrends, type TrendingTopic } from './trending';
import { decodeKeys } from './twitter-client';
import { NETWORK_TOPIC_RETENTION_CONFIDENCE } from './network-topic-intelligence';

export interface AgentTopicIntelligenceRefresh {
  topics: TrendingTopic[];
  attempted: boolean;
  refreshed: boolean;
  busy: boolean;
  sampledNetworkAccounts: number;
  networkCandidateTweets: number;
  networkPartialFailures: number;
  error: unknown | null;
}

function observedTime(topic: TrendingTopic): number {
  return Date.parse(topic.observedAt || topic.timestamp);
}

function currentObservation(topic: TrendingTopic, now: number): boolean {
  const observed = observedTime(topic);
  return Number.isFinite(observed) && observed <= now + 300_000 && now - observed < 24 * 3600_000;
}

export function retainQualifiedTopicPackets(previous: TrendingTopic[], fresh: TrendingTopic[], now = Date.now()): TrendingTopic[] {
  const networkPacket = (topic: TrendingTopic) => topic.discoveryMethod === 'followed_network'
    || (!topic.discoveryMethod && Boolean(topic.networkTopicId || topic.topicConfidence != null));
  const qualified = (topic: TrendingTopic) => (topic.topicConfidence || 0) >= NETWORK_TOPIC_RETENTION_CONFIDENCE
    && topic.topicUncertainty !== 'high';
  // Publisher feeds already apply their own freshness and deduplication rules.
  // A shared category is not evidence that two publisher stories are identical.
  const publishers = fresh.filter((topic) => !networkPacket(topic));
  const incoming = fresh.filter((topic) => networkPacket(topic) && currentObservation(topic, now));
  const retained = previous.filter((topic) => networkPacket(topic) && currentObservation(topic, now) && qualified(topic));
  const candidates = [...incoming, ...retained].sort((a, b) =>
    Number(qualified(b)) - Number(qualified(a))
    || (b.topicConfidence || 0) - (a.topicConfidence || 0)
    || observedTime(b) - observedTime(a));

  // Keep the whole winning observation, including its original freshness clock.
  // A renamed subject can still carry the same stable network identifier.
  const labels = new Set<string>();
  const ids = new Set<string>();
  const winners = candidates.filter((topic) => {
    const label = topic.category.trim().toLowerCase();
    if (labels.has(label) || (topic.networkTopicId && ids.has(topic.networkTopicId))) return false;
    labels.add(label);
    if (topic.networkTopicId) ids.add(topic.networkTopicId);
    return true;
  });
  return [...winners.filter(qualified), ...publishers, ...winners.filter((topic) => !qualified(topic))].slice(0, 20);
}

function hasConnection(agent: Agent): boolean {
  return Boolean(
    agent.isConnected
    && agent.apiKey
    && agent.apiSecret
    && agent.accessToken
    && agent.accessSecret
    && agent.xUserId,
  );
}

/**
 * Refreshes at most once per trend-cache window. Expired topics are never
 * promoted back to fresh merely because a partial refresh failed.
 */
export async function refreshAgentTopicIntelligence(
  agent: Agent,
  options: { force?: boolean } = {},
): Promise<AgentTopicIntelligenceRefresh> {
  const snapshot = await getTrendingCacheSnapshot(agent.id);
  const cachedTopics = Array.isArray(snapshot?.data) ? snapshot.data as TrendingTopic[] : [];
  if (!options.force && snapshot?.isFresh) {
    return {
      topics: retainQualifiedTopicPackets([], cachedTopics),
      attempted: false,
      refreshed: false,
      busy: false,
      sampledNetworkAccounts: 0,
      networkCandidateTweets: 0,
      networkPartialFailures: 0,
      error: null,
    };
  }

  if (!hasConnection(agent)) {
    return {
      topics: retainQualifiedTopicPackets(cachedTopics,[]),
      attempted: false,
      refreshed: false,
      busy: false,
      sampledNetworkAccounts: 0,
      networkCandidateTweets: 0,
      networkPartialFailures: 0,
      error: null,
    };
  }

  const lock = await acquireTopicIntelligenceLock(agent.id);
  if (!lock.acquired) {
    return {
      topics: retainQualifiedTopicPackets(cachedTopics,[]),
      attempted: false,
      refreshed: false,
      busy: true,
      sampledNetworkAccounts: 0,
      networkCandidateTweets: 0,
      networkPartialFailures: 0,
      error: null,
    };
  }

  try {
    const keys = decodeKeys({
      apiKey: agent.apiKey!,
      apiSecret: agent.apiSecret!,
      accessToken: agent.accessToken!,
      accessSecret: agent.accessSecret!,
    });
    const previousNetworkState = await getTopicIntelligenceState(agent.id);
    const discovery = await discoverCurrentTrends(keys, String(agent.xUserId), {
      network: { agentId: agent.id },
      previousNetworkState,
    });
    if (discovery.networkRefreshed && discovery.networkState) {
      await saveTopicIntelligenceState(agent.id, discovery.networkState);
    }
    const topics = retainQualifiedTopicPackets(cachedTopics,discovery.topics);
    if (!discovery.networkError) {
      await setTrendingCache(agent.id, topics);
    }
    return {
      topics,
      attempted: true,
      refreshed: discovery.networkRefreshed && !discovery.networkError,
      busy: false,
      sampledNetworkAccounts: discovery.sampledNetworkAccounts,
      networkCandidateTweets: discovery.networkCandidateTweets,
      networkPartialFailures: discovery.networkPartialFailures,
      error: discovery.networkError,
    };
  } catch (error) {
    return {
      topics: retainQualifiedTopicPackets(cachedTopics,[]),
      attempted: true,
      refreshed: false,
      busy: false,
      sampledNetworkAccounts: 0,
      networkCandidateTweets: 0,
      networkPartialFailures: 0,
      error,
    };
  } finally {
    await releaseTopicIntelligenceLock(agent.id, lock.owner).catch(() => false);
  }
}
