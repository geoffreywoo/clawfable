import { buildResearchAgenda } from './research-pipeline';
import { getResearchFeedUrlIssue } from './research-adapters';
import {
  getFeedback,
  getLearnings,
  getPerformanceHistory,
  getResearchAgenda,
  getTweets,
  saveResearchAgenda,
} from './kv-storage';
import type { Agent, ResearchAgenda, ResearchFeedConfig } from './types';

export class ResearchAgendaError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'ResearchAgendaError';
  }
}

export interface ResearchAgendaDeltaInput {
  addTopics?: string[];
  removeTopics?: string[];
  pinQuestions?: string[];
  unpinQuestions?: string[];
  blockTopics?: string[];
  unblockTopics?: string[];
  blockStoryKeys?: string[];
  unblockStoryKeys?: string[];
  addRepositories?: string[];
  removeRepositories?: string[];
}

function strings(value: unknown, limit: number, maxLength = 220): string[] | null {
  if (!Array.isArray(value)) return null;
  return [...new Set(value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.replace(/\s+/g, ' ').trim().slice(0, maxLength))
    .filter((entry) => entry.length >= 3))].slice(0, limit);
}

function feeds(value: unknown): { feeds: ResearchFeedConfig[]; error: string | null } {
  if (!Array.isArray(value)) return { feeds: [], error: 'rssFeeds must be an array' };
  const parsed: ResearchFeedConfig[] = [];
  for (const entry of value.slice(0, 20)) {
    if (!entry || typeof entry !== 'object') return { feeds: [], error: 'Invalid RSS feed entry' };
    const raw = entry as Record<string, unknown>;
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    const publisher = typeof raw.publisher === 'string' ? raw.publisher.trim().slice(0, 120) : '';
    const sourceType = raw.sourceType === 'official' ? 'official' as const : 'rss_atom' as const;
    const trustTier = sourceType === 'official' ? 'primary' as const : 'trusted' as const;
    const config: ResearchFeedConfig = {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : `feed-${parsed.length + 1}`,
      url,
      publisher,
      trustTier,
      topics: strings(raw.topics, 12, 80) || [],
      sourceType,
    };
    if (!url || !publisher) return { feeds: [], error: 'Each RSS feed requires url and publisher' };
    const issue = getResearchFeedUrlIssue(config);
    if (issue) return { feeds: [], error: `${config.id}: ${issue}` };
    parsed.push(config);
  }
  return { feeds: parsed, error: null };
}

function mergeDeltaList(
  current: string[] | undefined,
  add?: string[],
  remove?: string[],
): string[] | undefined {
  if (!add?.length && !remove?.length) return undefined;
  const removeKeys = new Set((remove || []).map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  const kept = (current || []).filter((entry) => !removeKeys.has(entry.trim().toLowerCase()));
  const seen = new Set(kept.map((entry) => entry.trim().toLowerCase()));
  const next = [...kept];
  for (const entry of add || []) {
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    next.push(trimmed);
  }
  return next;
}

export function applyResearchAgendaDeltas(
  current: ResearchAgenda,
  delta: ResearchAgendaDeltaInput,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const operatorTopics = mergeDeltaList(current.operatorTopics, delta.addTopics, delta.removeTopics);
  if (operatorTopics !== undefined) patch.operatorTopics = operatorTopics;
  const pinnedQuestions = mergeDeltaList(current.pinnedQuestions, delta.pinQuestions, delta.unpinQuestions);
  if (pinnedQuestions !== undefined) patch.pinnedQuestions = pinnedQuestions;
  const blockedTopics = mergeDeltaList(current.blockedTopics, delta.blockTopics, delta.unblockTopics);
  if (blockedTopics !== undefined) patch.blockedTopics = blockedTopics;
  const blockedStoryKeys = mergeDeltaList(current.blockedStoryKeys, delta.blockStoryKeys, delta.unblockStoryKeys);
  if (blockedStoryKeys !== undefined) patch.blockedStoryKeys = blockedStoryKeys;
  const normalizeRepo = (repo: string) => repo.replace(/^https?:\/\/github\.com\//i, '').replace(/\/$/, '').trim();
  const githubRepositories = mergeDeltaList(
    current.githubRepositories,
    delta.addRepositories?.map(normalizeRepo),
    delta.removeRepositories?.map(normalizeRepo),
  );
  if (githubRepositories !== undefined) patch.githubRepositories = githubRepositories;
  return patch;
}

async function loadAgendaWithContext(agent: Agent) {
  const [current, learnings, performance, feedback, tweets] = await Promise.all([
    getResearchAgenda(agent.id),
    getLearnings(agent.id),
    getPerformanceHistory(agent.id, 250),
    getFeedback(agent.id),
    getTweets(agent.id),
  ]);
  return {
    agenda: buildResearchAgenda({ agent, learnings, performance, feedback, tweets, current }),
    learnings,
    performance,
    feedback,
    tweets,
  };
}

export async function getAgentResearchAgenda(agent: Agent): Promise<ResearchAgenda> {
  const { agenda } = await loadAgendaWithContext(agent);
  return agenda;
}

export async function updateAgentResearchAgenda(
  agent: Agent,
  updates: Record<string, unknown>,
): Promise<ResearchAgenda> {
  const { agenda, learnings, performance, feedback, tweets } = await loadAgendaWithContext(agent);
  const operatorTopics = updates.operatorTopics === undefined ? agenda.operatorTopics || [] : strings(updates.operatorTopics, 30);
  const pinnedQuestions = updates.pinnedQuestions === undefined ? agenda.pinnedQuestions : strings(updates.pinnedQuestions, 30);
  const blockedTopics = updates.blockedTopics === undefined ? agenda.blockedTopics : strings(updates.blockedTopics, 40);
  const blockedStoryKeys = updates.blockedStoryKeys === undefined ? agenda.blockedStoryKeys : strings(updates.blockedStoryKeys, 80);
  const githubRepositories = updates.githubRepositories === undefined
    ? agenda.githubRepositories
    : strings(updates.githubRepositories, 20, 120)?.map((repository) => repository
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/\/$/, '')) || null;
  if (!operatorTopics || !pinnedQuestions || !blockedTopics || !blockedStoryKeys || !githubRepositories) {
    throw new ResearchAgendaError('Agenda list fields must be arrays of strings', 400);
  }
  if (githubRepositories.some((repository) => !/^[\w.-]+\/[\w.-]+$/.test(repository))) {
    throw new ResearchAgendaError('GitHub repositories must use owner/repository format', 400);
  }
  let rssFeeds = agenda.rssFeeds;
  if (updates.rssFeeds !== undefined) {
    const parsedFeeds = feeds(updates.rssFeeds);
    if (parsedFeeds.error) throw new ResearchAgendaError(parsedFeeds.error, 400);
    rssFeeds = parsedFeeds.feeds;
  }
  const updated = buildResearchAgenda({
    agent,
    learnings,
    performance,
    feedback,
    tweets,
    operatorTopicSignals: updates.operatorTopics !== undefined ? operatorTopics : [],
    current: {
      ...agenda,
      operatorTopics,
      pinnedQuestions,
      blockedTopics,
      blockedStoryKeys,
      rssFeeds,
      githubRepositories,
    },
  });
  await saveResearchAgenda(agent.id, updated);
  return updated;
}
