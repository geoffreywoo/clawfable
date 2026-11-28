import { normalizeSourceBrief } from './source-brief';
import { normalizeCandidateDisposition } from './candidate-disposition';
import type {
  Agent,
  Tweet,
  Mention,
  Metric,
  CreateAgentInput,
  UpdateAgentInput,
  CreateTweetInput,
  UpdateTweetInput,
  CreateMentionInput,
  MetricInput,
  AccountAnalysis,
  User,
  Session,
  ProtocolSettings,
  PostLogEntry,
  TweetJob,
  CreateTweetJobInput,
  UpdateTweetJobInput,
  TweetPerformance,
  AgentLearnings,
  WizardData,
  StyleSignals,
  FeedbackEntry,
  FunnelEvent,
  SoulVersion,
  VoiceDirective,
  LearningSignal,
  VoiceDirectiveRule,
  BrowserCompanionPairing,
  EngagementSession,
  ManualExampleCuration,
  AutopilotHealthSnapshot,
  DraftExperiment,
  TrendOpportunity,
  RelationshipOpportunity,
  ViralityPostmortem,
  OutcomeEvent,
  MetricAvailability,
  RelationshipProfile,
  IdeaAtom,
  CriticVerdict,
  VoiceCorpusSnapshot,
  AudienceVoiceComplaint,
  ResearchAgenda,
  SourceDocument,
  StoryCluster,
  IdeaCandidate,
  DraftCandidate,
  GenerationRunTrace,
  GenerationOutcomeEvent,
  SemanticBlock,
  ResearchRefreshState,
  ProductFact,
} from './types';
import { classifyAudienceVoiceComplaint } from './audience-feedback';
import { normalizeUsername } from './internal-accounts';
import { buildVoiceDirectiveRule, getActiveVoiceDirectiveRules, mergeVoiceDirectiveRule } from './voice-directives';
import { computeActionRewards, computeEarlyVelocityScore } from './virality-signals';
import { assessTasteRisk } from './virality-signals';
import type { NetworkTopicIntelligenceState } from './network-topic-intelligence';
import { mutateRemoteValue, type CasMutation } from './kv-atomic';
import { createSpendLedgerClient, mutateSpendLedger, readSpendLedger } from './spend-ledger-storage';
import { isMaturePerformance } from './performance-signals';
import { deriveMaturePerformanceRewards } from './performance-rewards';

// ─── In-memory fallback store ─────────────────────────────────────────────────
// Used when Vercel KV env vars are not set (local dev). Next compiles API routes
// and server components into separate module instances, so keep the fallback on
// globalThis instead of per-module state.
const LOCAL_KV_SYMBOL = Symbol.for('clawfable.localKvFallback');

type LocalKvFallback = {
  memStore: Map<string, unknown>;
  memExpiry: Map<string, number>;
  writeLocks?: Map<string, Promise<void>>;
};

const localKvFallbackGlobal = globalThis as typeof globalThis & {
  [LOCAL_KV_SYMBOL]?: LocalKvFallback;
};

const localKvFallback = localKvFallbackGlobal[LOCAL_KV_SYMBOL] ??= {
  memStore: new Map<string, unknown>(),
  memExpiry: new Map<string, number>(),
};

const { memStore, memExpiry } = localKvFallback;

// ─── KV client accessor ───────────────────────────────────────────────────────
// Returns the kv client if Vercel KV is available and configured, else null.
// Using 'any' here to avoid depending on specific @vercel/kv internal types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _kvClient: any = undefined;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getKvClient(): Promise<any> {
  if (_kvClient !== undefined) return _kvClient;
  try {
    // Check required env vars exist first
    if (!process.env.KV_REST_API_URL && !process.env.KV_URL) {
      _kvClient = null;
      return null;
    }
    const mod = await import('@vercel/kv');
    _kvClient = mod.kv;
    return _kvClient;
  } catch {
    _kvClient = null;
    return null;
  }
}

// ─── Request-scoped read cache ────────────────────────────────────────────────
// Memoizes KV reads within a single function invocation to dramatically cut
// command counts on hot paths (cron). Writes invalidate the entry.
// The cache is keyed by KV key string. Reset between requests via resetReadCache().
// Entries also carry a short TTL so invocations that never call requireUser
// (public routes, webhooks, billing cron) cannot serve indefinitely stale reads
// from a warm instance.
const READ_CACHE_TTL_MS = 2000;

type ReadCacheEntry = { value: unknown; expiresAt: number };

const readCache = new Map<string, ReadCacheEntry>();

export function resetReadCache(): void {
  readCache.clear();
}

function getCached<T>(key: string): { hit: boolean; value: T | null } {
  const entry = readCache.get(key);
  if (!entry) return { hit: false, value: null };
  if (Date.now() >= entry.expiresAt) {
    readCache.delete(key);
    return { hit: false, value: null };
  }
  return { hit: true, value: entry.value as T | null };
}

function setCached(key: string, value: unknown): void {
  readCache.set(key, { value, expiresAt: Date.now() + READ_CACHE_TTL_MS });
}

function invalidateCached(key: string): void {
  readCache.delete(key);
}

function deleteMemKey(key: string): void {
  memStore.delete(key);
  memExpiry.delete(key);
}

function isMemExpired(key: string): boolean {
  const expiresAt = memExpiry.get(key);
  if (!expiresAt) return false;
  if (Date.now() < expiresAt) return false;
  deleteMemKey(key);
  invalidateAllNamespaces(key);
  return true;
}

// kvDel can target any value type (string/hash/list/set), so it must clear
// every namespaced cache entry for that raw key. Otherwise a stale cached
// hash/list/set survives a delete and `getX` returns the old value.
function invalidateAllNamespaces(key: string): void {
  readCache.delete(key);
  readCache.delete(`hash:${key}`);
  readCache.delete(`list:${key}`);
  readCache.delete(`set:${key}`);
}

function normalizeAgentHandle(handle: string | null | undefined): string {
  return normalizeUsername(handle);
}

// ─── Per-key write serialization ─────────────────────────────────────────────
// JSON-array ledgers are read-modify-write. Concurrent writers (Promise.all
// fan-outs in setup-launch, autopilot quarantines, batch tweet creation) must
// not read the same pre-image, so every ledger mutation runs under a per-key
// promise chain. The map lives on globalThis next to the fallback store so
// separately compiled module instances share it in local dev.
const writeLocks = localKvFallback.writeLocks ??= new Map<string, Promise<void>>();

async function withKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  writeLocks.set(key, chained);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (writeLocks.get(key) === chained) writeLocks.delete(key);
  }
}

async function mutateStoredValue<T, R>(
  key: string,
  update: (current: T | null) => CasMutation<T, R>,
  kind: 'json' | 'hash' = 'json',
): Promise<R> {
  const client = await getKvClient();
  try {
    if (client) return await mutateRemoteValue(client, key, kind, update);
    return await withKeyLock(key, async () => {
      isMemExpired(key);
      const current = memStore.has(key) ? structuredClone(memStore.get(key)) as T : null;
      const mutation = update(current);
      if (mutation.skip) return mutation.result;
      memStore.set(key, structuredClone(mutation.value));
      memExpiry.delete(key);
      return mutation.result;
    });
  } finally {
    invalidateAllNamespaces(key);
  }
}

let spendLedgerClient: ReturnType<typeof createSpendLedgerClient>;
function remoteSpendLedger(namespace: string) {
  if (namespace === 'spend' && process.env.KV_REST_API_URL) {
    return spendLedgerClient ??= createSpendLedgerClient();
  }
  return null;
}

/** Account-owned durable operational state. Never silently use local memory in production. */

export async function mutateAiOperationalState<T, R>(agentId: string, namespace: string,
  update: (current: T | null) => CasMutation<T, R>): Promise<R> {
  const ledger = remoteSpendLedger(namespace);
  const key = `agent:${agentId}:ai:${namespace}`;
  if (ledger) {
    try { return await mutateSpendLedger(ledger, key, update); }
    finally { invalidateAllNamespaces(key); }
  }
  if (process.env.NODE_ENV === 'production' && !await getKvClient()) throw new Error('ai_budget_storage_unavailable');
  return mutateStoredValue(key, update);
}

export async function getAiOperationalState<T>(agentId: string, namespace: string): Promise<T | null> {
  const ledger = remoteSpendLedger(namespace);
  const key = `agent:${agentId}:ai:${namespace}`;
  if (ledger) return kvGet<T>(key, () => readSpendLedger<T>(ledger, key));
  if (process.env.NODE_ENV === 'production' && !await getKvClient()) throw new Error('ai_budget_storage_unavailable');
  return kvGet<T>(key);
}

// When a real client is configured, a failed command is retried once and then
// rethrown. Falling back to the process-local memStore would report success
// while KV truth stays unchanged, which callers cannot detect.
async function withClientRetry<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    return operation();
  }
}

async function kvGet<T>(key: string, remoteRead?: () => Promise<T | null>): Promise<T | null> {
  if (isMemExpired(key)) return null;
  const cached = getCached<T>(key);
  if (cached.hit) return cached.value;
  const client = remoteRead ? null : await getKvClient();
  const fetchRemote = remoteRead || (client ? () => client.get(key) as Promise<T | null> : null);
  const value = fetchRemote ? await withClientRetry(fetchRemote) : ((memStore.get(key) as T) ?? null);
  setCached(key, value);
  return value;
}

async function kvSet(key: string, value: unknown, options: { ex?: number; nx?: boolean } = {}): Promise<boolean> {
  invalidateCached(key);
  const client = await getKvClient();
  if (!client) {
    if (!isMemExpired(key) && options.nx && memStore.has(key)) {
      return false;
    }
    memStore.set(key, value);
    if (options.ex && options.ex > 0) {
      memExpiry.set(key, Date.now() + options.ex * 1000);
    } else {
      memExpiry.delete(key);
    }
    return true;
  }
  const result = await withClientRetry(() => (
    Object.keys(options).length > 0
      ? client.set(key, value, options)
      : client.set(key, value)
  ));
  return result !== null;
}

async function kvDel(key: string): Promise<void> {
  invalidateAllNamespaces(key);
  const client = await getKvClient();
  if (!client) { deleteMemKey(key); return; }
  await withClientRetry(() => client.del(key));
}

const COMPARE_OBJECT_FIELD_AND_DELETE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, value = pcall(cjson.decode, raw)
if not ok or type(value) ~= 'table' or tostring(value[ARGV[1]]) ~= ARGV[2] then
  return 0
end
return redis.call('DEL', KEYS[1])
`;

async function kvCompareObjectFieldAndDelete(
  key: string,
  field: string,
  expectedValue: string,
): Promise<boolean> {
  invalidateAllNamespaces(key);
  const client = await getKvClient();
  if (!client) {
    if (isMemExpired(key)) return false;
    const current = memStore.get(key);
    if (!current || typeof current !== 'object') return false;
    if (String((current as Record<string, unknown>)[field] || '') !== expectedValue) return false;
    deleteMemKey(key);
    return true;
  }

  try {
    const result = await client.eval(
      COMPARE_OBJECT_FIELD_AND_DELETE_SCRIPT,
      [key],
      [field, expectedValue],
    );
    return Number(result) === 1;
  } catch {
    // A failed compare must leave the lock intact. Falling back to GET+DEL
    // would let an expired owner delete a successor's lease.
    return false;
  }
}

async function kvSadd(key: string, ...members: string[]): Promise<void> {
  invalidateCached(`set:${key}`);
  const client = await getKvClient();
  if (!client) {
    const existing = (memStore.get(key) as Set<string>) ?? new Set<string>();
    for (const m of members) existing.add(m);
    memStore.set(key, existing);
    return;
  }
  await withClientRetry(() => client.sadd(key, ...members));
}

async function kvSmembers(key: string): Promise<string[]> {
  const cacheKey = `set:${key}`;
  const cached = getCached<string[]>(cacheKey);
  if (cached.hit && cached.value) return cached.value;
  const client = await getKvClient();
  if (!client) {
    const s = memStore.get(key) as Set<string> | undefined;
    const value = s ? Array.from(s) : [];
    setCached(cacheKey, value);
    return value;
  }
  const value = (await withClientRetry(() => client.smembers(key))) as string[];
  setCached(cacheKey, value);
  return value;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

async function kvScanKeys(match: string): Promise<string[]> {
  const cacheKey = `scan:${match}`;
  const cached = getCached<string[]>(cacheKey);
  if (cached.hit && cached.value) return cached.value;
  const client = await getKvClient();
  if (!client) {
    const regex = globToRegExp(match);
    const value = Array.from(memStore.keys()).filter((key) => regex.test(key));
    setCached(cacheKey, value);
    return value;
  }

  const keys = await withClientRetry(async () => {
    let cursor = '0';
    const found: string[] = [];
    do {
      const result = await client.scan(cursor, { match, count: 200 }) as [string, string[]];
      cursor = String(result?.[0] ?? '0');
      found.push(...(result?.[1] ?? []).map(String));
    } while (cursor !== '0');
    return found;
  });

  setCached(cacheKey, keys);
  return keys;
}

async function kvSrem(key: string, member: string): Promise<void> {
  invalidateCached(`set:${key}`);
  const client = await getKvClient();
  if (!client) {
    const s = memStore.get(key) as Set<string> | undefined;
    if (s) s.delete(member);
    return;
  }
  await withClientRetry(() => client.srem(key, member));
}

async function kvIncr(key: string): Promise<number> {
  invalidateCached(key);
  const client = await getKvClient();
  if (!client) {
    const n = ((memStore.get(key) as number) ?? 0) + 1;
    memStore.set(key, n);
    return n;
  }
  return withClientRetry(() => client.incr(key));
}

async function kvLpush(key: string, ...values: string[]): Promise<void> {
  invalidateCached(`list:${key}`);
  const client = await getKvClient();
  if (!client) {
    const list = (memStore.get(key) as string[]) ?? [];
    list.unshift(...values);
    memStore.set(key, list);
    return;
  }
  await withClientRetry(() => client.lpush(key, ...values));
}

async function kvLtrim(key: string, start: number, stop: number): Promise<void> {
  invalidateCached(`list:${key}`);
  const client = await getKvClient();
  if (!client) {
    const list = (memStore.get(key) as string[]) ?? [];
    memStore.set(key, stop === -1 ? list.slice(start) : list.slice(start, stop + 1));
    return;
  }
  await withClientRetry(() => client.ltrim(key, start, stop));
}

// Lists are cached per request as the longest prefix fetched so far. A read
// only goes to KV when the cached prefix cannot satisfy the requested range,
// and it fetches just that range instead of the whole list.
type ListCacheEntry = { items: string[]; complete: boolean };

function sliceListRange(items: string[], start: number, stop: number): string[] {
  return stop === -1 ? items.slice(start) : items.slice(start, stop + 1);
}

function listCacheCovers(entry: ListCacheEntry, stop: number): boolean {
  return entry.complete || (stop !== -1 && stop < entry.items.length);
}

async function kvLrange(key: string, start: number, stop: number): Promise<string[]> {
  const cacheKey = `list:${key}`;
  const cached = getCached<ListCacheEntry>(cacheKey);
  if (cached.hit && cached.value && listCacheCovers(cached.value, stop)) {
    return sliceListRange(cached.value.items, start, stop);
  }
  const client = await getKvClient();
  if (!client) {
    const list = (memStore.get(key) as string[]) ?? [];
    setCached(cacheKey, { items: list, complete: true });
    return sliceListRange(list, start, stop);
  }
  const fetched = (await withClientRetry(() => client.lrange(key, 0, stop))) as string[];
  const items = Array.isArray(fetched) ? fetched : [];
  setCached(cacheKey, { items, complete: stop === -1 || items.length < stop + 1 });
  return sliceListRange(items, start, stop);
}

async function kvLlen(key: string): Promise<number> {
  const cacheKey = `list:${key}`;
  const cached = getCached<ListCacheEntry>(cacheKey);
  if (cached.hit && cached.value?.complete) {
    return cached.value.items.length;
  }
  const client = await getKvClient();
  if (!client) {
    const list = (memStore.get(key) as string[]) ?? [];
    setCached(cacheKey, { items: list, complete: true });
    return list.length;
  }
  if (typeof client.llen === 'function') {
    return Number(await withClientRetry(() => client.llen(key)));
  }
  const full = (await withClientRetry(() => client.lrange(key, 0, -1))) as string[];
  const items = Array.isArray(full) ? full : [];
  setCached(cacheKey, { items, complete: true });
  return items.length;
}

async function kvLrem(key: string, count: number, value: string): Promise<void> {
  invalidateCached(`list:${key}`);
  const client = await getKvClient();
  if (!client) {
    const list = (memStore.get(key) as string[]) ?? [];
    const idx = list.indexOf(value);
    if (idx !== -1) list.splice(idx, 1);
    memStore.set(key, list);
    return;
  }
  await withClientRetry(() => client.lrem(key, count, value));
}

async function kvHset(key: string, fields: Record<string, unknown>): Promise<void> {
  invalidateCached(`hash:${key}`);
  const client = await getKvClient();
  if (!client) {
    const existing = (memStore.get(key) as Record<string, unknown>) ?? {};
    memStore.set(key, { ...existing, ...fields });
    return;
  }
  await withClientRetry(() => client.hset(key, fields));
}

async function kvHgetall<T>(key: string): Promise<T | null> {
  const cacheKey = `hash:${key}`;
  const cached = getCached<T>(cacheKey);
  if (cached.hit) return cached.value;
  const client = await getKvClient();
  const value = client
    ? ((await withClientRetry(() => client.hgetall(key))) as T | null)
    : ((memStore.get(key) as T) ?? null);
  setCached(cacheKey, value);
  return value;
}

function unwrapPipelineResult(value: unknown): unknown {
  if (Array.isArray(value) && value.length === 2) {
    const [error, result] = value;
    if (error === null || error === undefined || error instanceof Error || typeof error === 'string') {
      return result;
    }
  }
  return value;
}

async function kvHgetallMany<T>(keys: string[]): Promise<Array<T | null>> {
  if (keys.length === 0) return [];

  const results = new Array<T | null>(keys.length).fill(null);
  const misses: Array<{ index: number; key: string; cacheKey: string }> = [];

  keys.forEach((key, index) => {
    const cacheKey = `hash:${key}`;
    const cached = getCached<T>(cacheKey);
    if (cached.hit) {
      results[index] = cached.value;
    } else {
      misses.push({ index, key, cacheKey });
    }
  });

  if (misses.length === 0) return results;

  const client = await getKvClient();
  if (!client) {
    for (const miss of misses) {
      const value = (memStore.get(miss.key) as T) ?? null;
      setCached(miss.cacheKey, value);
      results[miss.index] = value;
    }
    return results;
  }

  if (typeof client.pipeline === 'function') {
    const values = await withClientRetry(async () => {
      const pipeline = client.pipeline();
      for (const miss of misses) {
        pipeline.hgetall(miss.key);
      }
      return pipeline.exec() as Promise<unknown[]>;
    });
    values.forEach((raw: unknown, offset: number) => {
      const miss = misses[offset];
      const value = (unwrapPipelineResult(raw) as T | null) ?? null;
      setCached(miss.cacheKey, value);
      results[miss.index] = value;
    });
    return results;
  }

  const values = await Promise.all(misses.map((miss) => (
    withClientRetry(() => client.hgetall(miss.key) as Promise<T | null>)
  )));
  values.forEach((value, offset) => {
    const miss = misses[offset];
    const normalized = value ?? null;
    setCached(miss.cacheKey, normalized);
    results[miss.index] = normalized;
  });
  return results;
}

// ─── Key helpers ─────────────────────────────────────────────────────────────

const KEYS = {
  agentSet: () => 'agents',
  agent: (id: string) => `agent:${id}`,
  agentHandle: (handle: string) => `agent:handle:${normalizeAgentHandle(handle)}`,
  agentOwner: (id: string) => `agent:${id}:owner`,
  agentTweets: (id: string) => `agent:${id}:tweets`,
  agentQueue: (id: string) => `agent:${id}:queue`,
  agentQueueVersion: (id: string) => `agent:${id}:queue:version`,
  agentMentions: (id: string) => `agent:${id}:mentions`,
  agentMentionByTweet: (agentId: string, tweetId: string) => `agent:${agentId}:mention:tweet:${tweetId}`,
  agentMetrics: (id: string) => `agent:${id}:metrics`,
  agentAnalysis: (id: string) => `agent:${id}:analysis`,
  oauthTemp: (oauthToken: string) => `oauth:${oauthToken}`,
  agentProtocol: (id: string) => `agent:${id}:protocol`,
  agentPostLog: (id: string) => `agent:${id}:postlog`,
  agentFollowerSnapshots: (id: string) => `agent:${id}:follower-snapshots`,
  agentDynamicSeeds: (id: string) => `agent:${id}:dynamic-seeds`,
  agentPerformance: (id: string) => `agent:${id}:performance`,
  agentExperiments: (id: string) => `agent:${id}:experiments`,
  draftExperiment: (id: string) => `experiment:${id}`,
  agentLearnings: (id: string) => `agent:${id}:learnings`,
  agentTrendOpportunities: (id: string) => `agent:${id}:trend_opportunities`,
  agentRelationshipOpportunities: (id: string) => `agent:${id}:relationship_opportunities`,
  agentViralityPostmortems: (id: string) => `agent:${id}:virality_postmortems`,
  agentTrendingCache: (id: string) => `agent:${id}:trending_cache`,
  agentTopicIntelligence: (id: string) => `agent:${id}:topic_intelligence`,
  agentEngagementSessions: (id: string) => `agent:${id}:engage_sessions`,
  agentSoulVersions: (id: string) => `agent:${id}:soul_versions`,
  agentRemixMemory: (id: string) => `agent:${id}:remix_memory`,
  agentVoiceChat: (id: string) => `agent:${id}:voice_chat`,
  agentVoiceDirectives: (id: string) => `agent:${id}:voice_directives`,
  agentVoiceDirectiveRules: (id: string) => `agent:${id}:voice_directive_rules`,
  agentManualExamples: (id: string) => `agent:${id}:manual_examples`,
  agentVoiceCorpus: (id: string) => `agent:${id}:voice_corpus`,
  agentAudienceVoiceComplaints: (id: string) => `agent:${id}:audience_voice_complaints`,
  agentAudienceVoiceComplaintByMention: (agentId: string, mentionId: string) => `agent:${agentId}:audience_voice_complaint:mention:${mentionId}`,
  agentSignals: (id: string) => `agent:${id}:signals`,
  agentOutcomeEvents: (id: string) => `agent:${id}:outcome_events`,
  agentMetricAvailability: (id: string) => `agent:${id}:metric_availability`,
  agentRelationshipProfiles: (id: string) => `agent:${id}:relationship_profiles`,
  agentIdeaAtoms: (id: string) => `agent:${id}:idea_atoms`,
  agentResearchAgenda: (id: string) => `agent:${id}:research_agenda:v2`,
  agentSourceDocuments: (id: string) => `agent:${id}:source_documents:v2`,
  agentStoryClusters: (id: string) => `agent:${id}:story_clusters:v2`,
  agentIdeaCandidates: (id: string) => `agent:${id}:idea_candidates:v2`,
  agentDraftCandidates: (id: string) => `agent:${id}:draft_candidates:v2`,
  agentGenerationRuns: (id: string) => `agent:${id}:generation_runs:v2`,
  agentGenerationOutcomes: (id: string) => `agent:${id}:generation_outcomes:v2`,
  agentGenerationLock: (id: string, key: string) => `agent:${id}:generation_lock:v2:${key}`,
  agentSemanticBlocks: (id: string) => `agent:${id}:semantic_blocks:v2`,
  agentResearchRefresh: (id: string) => `agent:${id}:research_refresh:v2`,
  agentResearchLock: (id: string) => `agent:${id}:research_lock:v2`,
  agentCriticVerdicts: (id: string) => `agent:${id}:critic_verdicts`,
  agentAutopilotLock: (id: string) => `agent:${id}:autopilot_lock`,
  agentTopicIntelligenceLock: (id: string) => `agent:${id}:topic_intelligence_lock`,
  agentAutopilotHealth: (id: string) => `agent:${id}:autopilot_health`,
  browserPairing: (id: string) => `browser:pairing:${id}`,
  browserPairingByToken: (token: string) => `browser:pairing:token:${token}`,
  browserPairingChallenge: (challenge: string) => `browser:pairing:challenge:${challenge}`,
  userBrowserPairings: (userId: string) => `user:${userId}:browser_pairings`,
  engagementSession: (id: string) => `engage:session:${id}`,
  cronLog: () => 'cron:log',
  userSet: () => 'users',
  user: (xUserId: string) => `user:${xUserId}`,
  userAgents: (xUserId: string) => `user:${xUserId}:agents`,
  stripeCustomerUser: (customerId: string) => `stripe:customer:${customerId}:user`,
  stripeSubscriptionUser: (subscriptionId: string) => `stripe:subscription:${subscriptionId}:user`,
  stripeWebhookEvent: (eventId: string) => `stripe:webhook:event:${eventId}`,
  productFacts: () => 'product_facts:v2',
  session: (token: string) => `session:${token}`,
  userUsername: (username: string) => `user:username:${username}`,
  tweet: (id: string) => `tweet:${id}`,
  mention: (id: string) => `mention:${id}`,
  audienceVoiceComplaint: (id: string) => `audience_voice_complaint:${id}`,
  agentJobs: (id: string) => `agent:${id}:jobs`,
  job: (id: string) => `job:${id}`,
  counterAgent: () => 'counter:agent',
  counterTweet: () => 'counter:tweet',
  counterMention: () => 'counter:mention',
  counterAudienceVoiceComplaint: () => 'counter:audience_voice_complaint',
  counterJob: () => 'counter:job',
  counterEngagementSession: () => 'counter:engagement_session',
  counterBrowserPairing: () => 'counter:browser_pairing',
  agentWizard: (id: string) => `agent:${id}:wizard`,
  agentStyle: (id: string) => `agent:${id}:style`,
  agentFeedback: (id: string) => `agent:${id}:feedback`,
  agentEvents: (id: string) => `agent:${id}:events`,
  agentSoulBackup: (id: string) => `agent:${id}:soul_backup`,
  agentRateLimit: (id: string, action: string) => `ratelimit:${id}:${action}`,
  agentBaseline: (id: string) => `agent:${id}:baseline`,
  counterOutcomeEvent: () => 'counter:outcome_event',
  counterIdeaAtom: () => 'counter:idea_atom',
  counterProductFact: () => 'counter:product_fact',
};

export class AgentHandleConflictError extends Error {
  readonly handle: string;
  readonly existingAgentId: string | null;

  constructor(handle: string, existingAgentId?: string | null) {
    const normalizedHandle = normalizeAgentHandle(handle);
    super(`An agent for @${normalizedHandle} already exists.`);
    this.name = 'AgentHandleConflictError';
    this.handle = normalizedHandle;
    this.existingAgentId = existingAgentId ? String(existingAgentId) : null;
  }
}

function hasLiveAgentCredentials(agent: Pick<Agent, 'apiKey' | 'apiSecret' | 'accessToken' | 'accessSecret'>): boolean {
  return Boolean(agent.apiKey && agent.apiSecret && agent.accessToken && agent.accessSecret);
}

function compareCanonicalHandleAgents(a: Agent, b: Agent): number {
  const connectedDelta = Number(b.isConnected === 1) - Number(a.isConnected === 1);
  if (connectedDelta !== 0) return connectedDelta;

  const liveKeysDelta = Number(hasLiveAgentCredentials(b)) - Number(hasLiveAgentCredentials(a));
  if (liveKeysDelta !== 0) return liveKeysDelta;

  const xUserDelta = Number(Boolean(b.xUserId)) - Number(Boolean(a.xUserId));
  if (xUserDelta !== 0) return xUserDelta;

  const readyDelta = Number(b.setupStep === 'ready') - Number(a.setupStep === 'ready');
  if (readyDelta !== 0) return readyDelta;

  const createdAtDelta = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  if (createdAtDelta !== 0) return createdAtDelta;

  const aId = Number(a.id);
  const bId = Number(b.id);
  if (Number.isFinite(aId) && Number.isFinite(bId)) {
    return aId - bId;
  }

  return String(a.id).localeCompare(String(b.id));
}

async function getAgentsByHandleValue(handle: string): Promise<Agent[]> {
  const normalizedHandle = normalizeAgentHandle(handle);
  if (!normalizedHandle) return [];

  const agents = await getAgents();
  return agents
    .filter((agent) => normalizeAgentHandle(agent.handle) === normalizedHandle)
    .sort(compareCanonicalHandleAgents);
}

async function getHandleConflict(handle: string, excludeAgentId?: string | null): Promise<Agent | null> {
  const excludedId = excludeAgentId ? String(excludeAgentId) : null;
  const matches = await getAgentsByHandleValue(handle);
  return matches.find((agent) => !excludedId || String(agent.id) !== excludedId) ?? null;
}

async function syncCanonicalHandleIndex(handle: string): Promise<Agent | null> {
  const normalizedHandle = normalizeAgentHandle(handle);
  if (!normalizedHandle) return null;

  const canonical = (await getAgentsByHandleValue(normalizedHandle))[0] ?? null;
  if (!canonical) {
    await kvDel(KEYS.agentHandle(normalizedHandle));
    return null;
  }

  const currentId = await kvGet<string>(KEYS.agentHandle(normalizedHandle));
  if (String(currentId || '') !== String(canonical.id)) {
    await kvSet(KEYS.agentHandle(normalizedHandle), String(canonical.id));
  }

  return canonical;
}

// ─── Agent storage ────────────────────────────────────────────────────────────

export async function getAgents(): Promise<Agent[]> {
  const ids = await kvSmembers(KEYS.agentSet());
  if (ids.length === 0) return [];
  const agents = await Promise.all(ids.map((id) => kvHgetall<Agent>(KEYS.agent(String(id)))));
  return agents
    .filter((a): a is Agent => a !== null)
    .map(normalizeId)
    .sort(compareNewestRecordFirst);
}

export async function getAgent(id: string): Promise<Agent | null> {
  const agent = await kvHgetall<Agent>(KEYS.agent(String(id)));
  return agent ? normalizeId(agent) : null;
}

export async function getAgentByHandle(handle: string): Promise<Agent | null> {
  return syncCanonicalHandleIndex(handle);
}

export async function createAgent(data: Omit<CreateAgentInput, 'id'>): Promise<Agent> {
  const normalizedHandle = normalizeAgentHandle(data.handle);
  if (!normalizedHandle) {
    throw new Error('Agent handle is required');
  }

  const existing = await getHandleConflict(normalizedHandle);
  if (existing) {
    throw new AgentHandleConflictError(normalizedHandle, existing.id);
  }

  const counter = await kvIncr(KEYS.counterAgent());
  const id = String(counter);
  const agent: Agent = {
    id,
    handle: normalizedHandle,
    name: data.name,
    soulMd: data.soulMd,
    soulSummary: data.soulSummary ?? null,
    apiKey: data.apiKey ?? null,
    apiSecret: data.apiSecret ?? null,
    accessToken: data.accessToken ?? null,
    accessSecret: data.accessSecret ?? null,
    isConnected: data.isConnected ?? 0,
    xUserId: data.xUserId ?? null,
    xIdentityVerifiedAt: data.xIdentityVerifiedAt ?? null,
    xIdentityVerifiedHandle: data.xIdentityVerifiedHandle ?? null,
    xIdentityVerifiedUserId: data.xIdentityVerifiedUserId ?? null,
    xIdentityVerificationSource: data.xIdentityVerificationSource ?? null,
    soulPublic: data.soulPublic ?? 1,
    setupStep: data.setupStep ?? 'oauth',
    createdAt: new Date().toISOString(),
  };
  await kvHset(KEYS.agent(id), agent as unknown as Record<string, unknown>);
  await kvSadd(KEYS.agentSet(), id);
  await syncCanonicalHandleIndex(agent.handle);
  return agent;
}

export async function updateAgent(id: string, data: UpdateAgentInput): Promise<Agent> {
  const existing = await getAgent(id);
  if (!existing) throw new Error(`Agent ${id} not found`);

  const previousHandle = normalizeAgentHandle(existing.handle);
  const nextHandle = data.handle !== undefined
    ? normalizeAgentHandle(data.handle)
    : previousHandle;
  if (!nextHandle) throw new Error('Agent handle is required');

  const conflictingAgent = await getHandleConflict(nextHandle, id);
  if (conflictingAgent) {
    throw new AgentHandleConflictError(nextHandle, conflictingAgent.id);
  }

  const updated = { ...existing, ...data, handle: nextHandle };
  await kvHset(KEYS.agent(id), updated as unknown as Record<string, unknown>);

  if (previousHandle !== nextHandle) {
    await syncCanonicalHandleIndex(previousHandle);
  }
  await syncCanonicalHandleIndex(nextHandle);

  return updated;
}

export async function invalidateAgentConnection(id: string): Promise<Agent | null> {
  const existing = await getAgent(id);
  if (!existing) return null;

  const alreadyDisconnected = existing.isConnected !== 1
    && !existing.apiKey
    && !existing.apiSecret
    && !existing.accessToken
    && !existing.accessSecret;

  if (alreadyDisconnected) {
    return existing;
  }

  return updateAgent(id, {
    apiKey: null,
    apiSecret: null,
    accessToken: null,
    accessSecret: null,
    isConnected: 0,
  });
}

export async function deleteAgent(id: string): Promise<void> {
  const agent = await getAgent(id);
  if (!agent) return;

  // Cascade: delete tweets
  const tweetIds = await kvLrange(KEYS.agentTweets(id), 0, -1);
  await Promise.all(tweetIds.map((tid) => kvDel(KEYS.tweet(tid))));
  await kvDel(KEYS.agentTweets(id));

  // Cascade: delete queue refs
  await kvDel(KEYS.agentQueue(id));
  await kvDel(KEYS.agentQueueVersion(id));

  // Cascade: delete mentions and their per-X-tweet index keys
  const mentionIds = await kvLrange(KEYS.agentMentions(id), 0, -1);
  const mentionRecords = await kvHgetallMany<Mention>(mentionIds.map((mid) => KEYS.mention(String(mid))));
  const mentionTweetIds = mentionRecords.flatMap((record) => (record?.tweetId != null ? [String(record.tweetId)] : []));
  await Promise.all(mentionTweetIds.map((xTweetId) => kvDel(KEYS.agentMentionByTweet(id, xTweetId))));
  await Promise.all(mentionIds.map((mid) => kvDel(KEYS.mention(mid))));
  await kvDel(KEYS.agentMentions(id));
  const complaintIds = await kvLrange(KEYS.agentAudienceVoiceComplaints(id), 0, -1);
  await Promise.all(complaintIds.map((complaintId) => kvDel(KEYS.audienceVoiceComplaint(String(complaintId)))));
  await Promise.all(mentionIds.map((mentionId) => kvDel(KEYS.agentAudienceVoiceComplaintByMention(id, String(mentionId)))));
  await kvDel(KEYS.agentAudienceVoiceComplaints(id));

  // Cascade: delete metrics hash
  await kvDel(KEYS.agentMetrics(id));

  // Cascade: delete analysis
  await kvDel(KEYS.agentAnalysis(id));

  // Cascade: delete activation funnel data
  await kvDel(KEYS.agentWizard(id));
  await kvDel(KEYS.agentStyle(id));
  await kvDel(KEYS.agentFeedback(id));
  await kvDel(KEYS.agentEvents(id));
  await kvDel(KEYS.agentSoulBackup(id));
  await kvDel(KEYS.agentManualExamples(id));
  await kvDel(KEYS.agentVoiceCorpus(id));

  // Cascade: delete protocol, post log, learnings, performance, baseline, jobs
  await kvDel(KEYS.agentProtocol(id));
  await kvDel(KEYS.agentPostLog(id));
  await kvDel(KEYS.agentFollowerSnapshots(id));
  await kvDel(KEYS.agentDynamicSeeds(id));
  await kvDel(KEYS.agentLearnings(id));
  await kvDel(KEYS.agentPerformance(id));
  await kvDel(KEYS.agentTrendOpportunities(id));
  await kvDel(KEYS.agentRelationshipOpportunities(id));
  await kvDel(KEYS.agentViralityPostmortems(id));
  await kvDel(KEYS.agentTrendingCache(id));
  await kvDel(KEYS.agentTopicIntelligence(id));
  await kvDel(KEYS.agentTopicIntelligenceLock(id));
  await kvDel(KEYS.agentResearchAgenda(id));
  await kvDel(KEYS.agentSourceDocuments(id));
  await kvDel(KEYS.agentStoryClusters(id));
  await kvDel(KEYS.agentIdeaCandidates(id));
  await kvDel(KEYS.agentDraftCandidates(id));
  await kvDel(KEYS.agentGenerationRuns(id));
  await kvDel(KEYS.agentSemanticBlocks(id));
  await kvDel(KEYS.agentResearchRefresh(id));
  await kvDel(KEYS.agentResearchLock(id));

  // Cascade: learning ledgers, voice coaching, and autopilot state
  await kvDel(KEYS.agentSignals(id));
  await kvDel(KEYS.agentOutcomeEvents(id));
  await kvDel(KEYS.agentGenerationOutcomes(id));
  await kvDel(KEYS.agentCriticVerdicts(id));
  await kvDel(KEYS.agentRelationshipProfiles(id));
  await kvDel(KEYS.agentIdeaAtoms(id));
  await kvDel(KEYS.agentMetricAvailability(id));
  await kvDel(KEYS.agentSoulVersions(id));
  await kvDel(KEYS.agentRemixMemory(id));
  await kvDel(KEYS.agentVoiceChat(id));
  await kvDel(KEYS.agentVoiceDirectives(id));
  await kvDel(KEYS.agentVoiceDirectiveRules(id));
  await kvDel(KEYS.agentAutopilotHealth(id));
  await kvDel(KEYS.agentAutopilotLock(id));
  const experimentIds = await kvLrange(KEYS.agentExperiments(id), 0, -1);
  await Promise.all(experimentIds.flatMap((experimentId) => [
    kvDel(KEYS.draftExperiment(String(experimentId))),
    kvDel(`${KEYS.draftExperiment(String(experimentId))}:cas_revision`),
  ]));
  await kvDel(KEYS.agentExperiments(id));
  await kvDel(KEYS.agentBaseline(id));
  const engagementSessionIds = await kvLrange(KEYS.agentEngagementSessions(id), 0, -1);
  await Promise.all(engagementSessionIds.map((sessionId) => kvDel(KEYS.engagementSession(String(sessionId)))));
  await kvDel(KEYS.agentEngagementSessions(id));
  // Delete jobs
  const jobIds = await kvLrange(KEYS.agentJobs(id), 0, -1);
  await Promise.all(jobIds.map((jid) => kvDel(`job:${jid}`)));
  await kvDel(KEYS.agentJobs(id));

  // Remove agent
  await kvDel(KEYS.agent(id));
  await kvSrem(KEYS.agentSet(), id);
  await syncCanonicalHandleIndex(agent.handle);
  await removeAgentFromAllUsers(id);

  // Final sweep over the agent prefix (generation locks, per-mention indexes)
  // and rate-limit counters so a namespace added later cannot be orphaned.
  const [scopedKeys, rateLimitKeys] = await Promise.all([
    kvScanKeys(`agent:${id}:*`),
    kvScanKeys(`ratelimit:${id}:*`),
  ]);
  await Promise.all([...scopedKeys, ...rateLimitKeys].map((key) => kvDel(key)));
}

// ─── Tweet storage ────────────────────────────────────────────────────────────

// Vercel KV (Upstash) auto-deserializes numeric strings as numbers.
// IDs are always strings internally, so coerce on read.
function normalizeId<T extends { id: unknown }>(obj: T): T & { id: string } {
  return { ...obj, id: String(obj.id) };
}

function compareNewestRecordFirst<T extends { createdAt: string; id?: unknown }>(a: T, b: T): number {
  const createdAtDelta = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  if (createdAtDelta !== 0) return createdAtDelta;

  const aId = Number(a.id);
  const bId = Number(b.id);
  if (Number.isFinite(aId) && Number.isFinite(bId)) {
    return bId - aId;
  }

  return String(b.id ?? '').localeCompare(String(a.id ?? ''));
}

function normalizeUser(user: User): User {
  return {
    ...user,
    id: String(user.id),
    stripeCustomerId: user.stripeCustomerId ?? null,
    stripeSubscriptionId: user.stripeSubscriptionId ?? null,
    billingEmail: user.billingEmail ?? null,
    billingStatus: user.billingStatus ?? 'free',
    plan: user.plan ?? 'free',
    currentPeriodEnd: user.currentPeriodEnd ?? null,
    billingVerifiedAt: user.billingVerifiedAt ?? null,
    paidThrough: user.paidThrough ?? null,
    lastPaidInvoiceId: user.lastPaidInvoiceId ?? null,
    lastPaidInvoiceSubscriptionId: user.lastPaidInvoiceSubscriptionId ?? null,
    lastPaidInvoiceAt: user.lastPaidInvoiceAt ?? null,
    lastPaidAmountCents: user.lastPaidAmountCents ?? null,
    lastPaidCurrency: user.lastPaidCurrency ?? null,
    lastRefundedInvoiceId: user.lastRefundedInvoiceId ?? null,
    lastRefundedAt: user.lastRefundedAt ?? null,
  };
}

async function setUserUsernameIndex(user: Pick<User, 'id' | 'username'>): Promise<void> {
  const normalized = normalizeUsername(user.username);
  if (!normalized) return;
  await kvSet(KEYS.userUsername(normalized), String(user.id));
}

function normalizeTweetRecord(tweet: Tweet): Tweet {
  const coerceNullableNumber = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };

  const coerceNullableJson = <T>(value: unknown): T | null => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'object') return value as T;
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as T;
      } catch {
        return null;
      }
    }
    return null;
  };
  const coerceNullableBoolean = (value: unknown): boolean | null => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      if (value === 'true') return true;
      if (value === 'false') return false;
    }
    return null;
  };

  return {
    ...tweet,
    id: String(tweet.id),
    agentId: String(tweet.agentId),
    originalContent: tweet.originalContent ?? tweet.content,
    editCount: tweet.editCount ?? 0,
    lastEditedAt: tweet.lastEditedAt ?? null,
    approvedAt: tweet.approvedAt ?? null,
    postedAt: tweet.postedAt ?? null,
    rationale: tweet.rationale ?? null,
    generationModelStack: tweet.generationModelStack ?? null,
    generationSelection: coerceNullableJson<Tweet['generationSelection']>(tweet.generationSelection),
    generationProvider: tweet.generationProvider ?? null,
    generationModel: tweet.generationModel ?? null,
    judgeProvider: tweet.judgeProvider ?? null,
    judgeModel: tweet.judgeModel ?? null,
    qualityPolicyVersion: tweet.qualityPolicyVersion ?? null,
    voiceCorpusVersion: tweet.voiceCorpusVersion ?? null,
    finalCriticProvider: tweet.finalCriticProvider ?? null,
    finalCriticModel: tweet.finalCriticModel ?? null,
    finalCriticVerdict: tweet.finalCriticVerdict ?? null,
    finalCriticScores: coerceNullableJson(tweet.finalCriticScores),
    assessmentReceipt: coerceNullableJson(tweet.assessmentReceipt),
    finalCriticVersion: tweet.finalCriticVersion ?? null,
    sourceBrief: normalizeSourceBrief(tweet.sourceBrief),
    sourceEvidenceTexts: coerceNullableJson<string[]>(tweet.sourceEvidenceTexts),
    pipelineVersion: tweet.pipelineVersion ?? null,
    generationSurface: tweet.generationSurface ?? (tweet.pipelineVersion === 'v2' ? 'original' : null),
    generationTriggerId: tweet.generationTriggerId ?? null,
    generationIdempotencyKey: tweet.generationIdempotencyKey ?? null,
    contentProvenance: tweet.contentProvenance ?? (tweet.pipelineVersion === 'v2' ? 'generated_v2' : tweet.pipelineVersion === 'v1' ? 'historical_v1' : null),
    generationRunId: tweet.generationRunId ?? null,
    storyClusterId: tweet.storyClusterId ?? null,
    ideaId: tweet.ideaId ?? null,
    draftCandidateId: tweet.draftCandidateId ?? null,
    parentTweetId: tweet.parentTweetId ?? null,
    parentIdeaId: tweet.parentIdeaId ?? null,
    parentDraftCandidateId: tweet.parentDraftCandidateId ?? null,
    evidenceReferences: coerceNullableJson(tweet.evidenceReferences),
    generationEvidenceReferences: coerceNullableJson(tweet.generationEvidenceReferences),
    portfolioCompanyContext: coerceNullableJson(tweet.portfolioCompanyContext),
    allowedMentionHandles: coerceNullableJson<string[]>(tweet.allowedMentionHandles),
    generationMode: tweet.generationMode ?? null,
    candidateScore: coerceNullableNumber(tweet.candidateScore),
    confidenceScore: coerceNullableNumber(tweet.confidenceScore),
    voiceScore: coerceNullableNumber(tweet.voiceScore),
    noveltyScore: coerceNullableNumber(tweet.noveltyScore),
    predictedEngagementScore: coerceNullableNumber(tweet.predictedEngagementScore),
    freshnessScore: coerceNullableNumber(tweet.freshnessScore),
    repetitionRiskScore: coerceNullableNumber(tweet.repetitionRiskScore),
    policyRiskScore: coerceNullableNumber(tweet.policyRiskScore),
    surpriseScore: coerceNullableNumber(tweet.surpriseScore),
    creativeRiskScore: coerceNullableNumber(tweet.creativeRiskScore),
    slopScore: coerceNullableNumber(tweet.slopScore),
    replyBaitScore: coerceNullableNumber(tweet.replyBaitScore),
    hookType: tweet.hookType ?? null,
    toneType: tweet.toneType ?? null,
    specificityType: tweet.specificityType ?? null,
    structureType: tweet.structureType ?? null,
    thesis: tweet.thesis ?? null,
    coverageCluster: tweet.coverageCluster ?? null,
    featureTags: coerceNullableJson(tweet.featureTags),
    judgeScore: coerceNullableNumber(tweet.judgeScore),
    judgeBreakdown: coerceNullableJson(tweet.judgeBreakdown),
    judgeNotes: tweet.judgeNotes ?? null,
    mutationRound: coerceNullableNumber(tweet.mutationRound),
    rewardPrediction: coerceNullableNumber(tweet.rewardPrediction),
    globalPriorWeight: coerceNullableNumber(tweet.globalPriorWeight),
    localPriorWeight: coerceNullableNumber(tweet.localPriorWeight),
    scoreProvenance: coerceNullableJson(tweet.scoreProvenance),
    rewardBreakdown: coerceNullableJson(tweet.rewardBreakdown),
    sourceLane: tweet.sourceLane ?? null,
    styleMode: tweet.styleMode === 'shitpoast' ? 'shitpoast' : 'standard',
    creativeLane: tweet.creativeLane ?? null,
    targetAudienceSegment: tweet.targetAudienceSegment ?? null,
    segmentHypothesis: tweet.segmentHypothesis ?? null,
    promptStrategy: tweet.promptStrategy ?? null,
    mediaExperimentType: tweet.mediaExperimentType ?? null,
    mediaBrief: tweet.mediaBrief ?? null,
    portfolioRole: tweet.portfolioRole ?? null,
    relationshipTargetHandle: tweet.relationshipTargetHandle ?? null,
    followupForTweetId: tweet.followupForTweetId ?? null,
    replyConversationId: tweet.replyConversationId ?? null,
    followupTrigger: tweet.followupTrigger ?? null,
    trendFitScore: coerceNullableNumber(tweet.trendFitScore),
    criticScores: coerceNullableJson(tweet.criticScores),
    actionRewardPrediction: coerceNullableJson(tweet.actionRewardPrediction),
    draftExperimentId: tweet.draftExperimentId ?? null,
    experimentBatchId: tweet.experimentBatchId ?? null,
    experimentHypothesis: tweet.experimentHypothesis ?? null,
    experimentHoldout: coerceNullableBoolean(tweet.experimentHoldout),
    promptVariant: tweet.promptVariant ?? null,
    trendTopicId: tweet.trendTopicId ?? null,
    trendHeadline: tweet.trendHeadline ?? null,
    quarantineReason: tweet.quarantineReason ?? null,
    quarantinedAt: tweet.quarantinedAt ?? null,
    preQuarantineStatus: tweet.preQuarantineStatus ?? null,
  };
}

function serializeTweetRecord(tweet: Tweet): Record<string, unknown> {
  return {
    ...tweet,
    featureTags: tweet.featureTags ? JSON.stringify(tweet.featureTags) : null,
    generationSelection: tweet.generationSelection ? JSON.stringify(tweet.generationSelection) : null,
    judgeBreakdown: tweet.judgeBreakdown ? JSON.stringify(tweet.judgeBreakdown) : null,
    finalCriticScores: tweet.finalCriticScores ? JSON.stringify(tweet.finalCriticScores) : null,
    assessmentReceipt: tweet.assessmentReceipt ? JSON.stringify(tweet.assessmentReceipt) : null,
    scoreProvenance: tweet.scoreProvenance ? JSON.stringify(tweet.scoreProvenance) : null,
    sourceEvidenceTexts: tweet.sourceEvidenceTexts ? JSON.stringify(tweet.sourceEvidenceTexts) : null,
    evidenceReferences: tweet.evidenceReferences ? JSON.stringify(tweet.evidenceReferences) : null,
    generationEvidenceReferences: tweet.generationEvidenceReferences ? JSON.stringify(tweet.generationEvidenceReferences) : null,
    portfolioCompanyContext: tweet.portfolioCompanyContext ? JSON.stringify(tweet.portfolioCompanyContext) : null,
    allowedMentionHandles: tweet.allowedMentionHandles ? JSON.stringify(tweet.allowedMentionHandles) : null,
    rewardBreakdown: tweet.rewardBreakdown ? JSON.stringify(tweet.rewardBreakdown) : null,
    criticScores: tweet.criticScores ? JSON.stringify(tweet.criticScores) : null,
    actionRewardPrediction: tweet.actionRewardPrediction ? JSON.stringify(tweet.actionRewardPrediction) : null,
  };
}

// Upstash auto-deserializes JSON list entries into objects.
// Local dev (in-memory) stores them as strings. Handle both.
function parseListEntry<T>(entry: unknown): T | null {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'object') return entry as T;
  if (typeof entry === 'string') {
    try { return JSON.parse(entry) as T; }
    catch { return null; }
  }
  return null;
}

export async function getTweets(agentId: string): Promise<Tweet[]> {
  const ids = await kvLrange(KEYS.agentTweets(agentId), 0, -1);
  const tweets = await kvHgetallMany<Tweet>(ids.map((id) => KEYS.tweet(String(id))));
  return tweets.filter((t): t is Tweet => t !== null).map(normalizeTweetRecord);
}

export async function getTweetCount(agentId: string): Promise<number> {
  return kvLlen(KEYS.agentTweets(agentId));
}

export async function getTweet(id: string, options: { fresh?: boolean } = {}): Promise<Tweet | null> {
  if (options.fresh) invalidateAllNamespaces(KEYS.tweet(String(id)));
  const tweet = await kvHgetall<Tweet>(KEYS.tweet(String(id)));
  return tweet ? normalizeTweetRecord(tweet) : null;
}

export async function getPreviewTweets(agentId: string): Promise<Tweet[]> {
  const tweets = await getTweets(agentId);
  return tweets.filter((tweet) => tweet.status === 'preview');
}

/**
 * Monotonic version for an agent's queue. Every write that adds, removes, or
 * rewrites a queued draft bumps it, which lets the autopilot tick detect an
 * operator delete/edit/refresh that landed after it re-read its pick and abort
 * the post instead of publishing something the operator already cancelled.
 * The bump runs under the version key's write lock, matching the per-key
 * serialization every other read-modify-write ledger uses.
 */
export async function bumpQueueVersion(agentId: string): Promise<number> {
  const key = KEYS.agentQueueVersion(String(agentId));
  return withKeyLock(key, () => kvIncr(key));
}

/**
 * Always reads through to KV. The tick captures this value and re-reads it
 * seconds later to catch a write made by another process, so the
 * request-scoped read cache would hide exactly the mutation it is looking for.
 */
export async function getQueueVersion(agentId: string): Promise<number> {
  const key = KEYS.agentQueueVersion(String(agentId));
  invalidateCached(key);
  const raw = await kvGet<number | string>(key);
  const parsed = typeof raw === 'string' ? Number(raw) : raw;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
}

export async function getQueuedTweets(agentId: string): Promise<Tweet[]> {
  const ids = await kvLrange(KEYS.agentQueue(agentId), 0, -1);
  const tweets = await kvHgetallMany<Tweet>(ids.map((id) => KEYS.tweet(String(id))));
  return tweets.filter((t): t is Tweet => t !== null && t.status === 'queued').map(normalizeTweetRecord);
}

export async function getPersistedGenerationCandidate(
  agentId: string,
  candidate: Pick<Tweet, 'content' | 'generationRunId' | 'ideaId' | 'draftCandidateId'>,
  indexed?: Tweet | null,
): Promise<Tweet | null> {
  if (!candidate.generationRunId?.startsWith('generation-job-') || !candidate.draftCandidateId || !candidate.ideaId) return null;
  const namespace = `candidate-tweet:${candidate.draftCandidateId}`;
  invalidateAllNamespaces(`agent:${agentId}:ai:${namespace}`);
  const pointer = await getAiOperationalState<{ id: string }>(agentId, namespace);
  if (pointer !== null && (typeof pointer.id !== 'string' || !pointer.id || (indexed && indexed.id !== pointer.id))) {
    throw new Error('candidate_persistence_mismatch');
  }
  // Older indexed records may predate the per-candidate reservation. A pointer
  // is authoritative for interrupted writes even when the list is incomplete.
  const legacy = !pointer && indexed === undefined
    ? (await getTweets(agentId)).find(tweet => tweet.draftCandidateId === candidate.draftCandidateId) : indexed;
  const id = pointer?.id || legacy?.id;
  if (!id) return null;
  const row = await getTweet(id, { fresh: true });
  if (!row) return null;
  if (row.agentId !== agentId || row.id !== id || row.type !== 'original'
    || row.generationRunId !== candidate.generationRunId || row.ideaId !== candidate.ideaId
    || row.draftCandidateId !== candidate.draftCandidateId
    || (row.content !== candidate.content && row.originalContent !== candidate.content)) {
    throw new Error('candidate_persistence_mismatch');
  }
  return row;
}

export async function repairTweetIndexes(tweet: Tweet): Promise<void> {
  const ids = await kvLrange(KEYS.agentTweets(tweet.agentId),0,-1);
  if (!ids.map(String).includes(tweet.id)) await kvLpush(KEYS.agentTweets(tweet.agentId),tweet.id);
  if (tweet.status === 'queued') {
    const queued = await kvLrange(KEYS.agentQueue(tweet.agentId),0,-1);
    if (!queued.map(String).includes(tweet.id)) { await kvLpush(KEYS.agentQueue(tweet.agentId),tweet.id); await bumpQueueVersion(tweet.agentId); }
  }
}

export async function createTweet(data: CreateTweetInput): Promise<Tweet> {
  if (!data.generationRunId?.startsWith('generation-job-') || !data.draftCandidateId) return createTweetRecord(data);
  const key = `persist:${data.draftCandidateId}`;
  const lease = await acquireGenerationRequestLock(data.agentId,key);
  if (!lease.acquired) throw new Error('candidate_persistence_busy');
  try { return await createTweetRecord(data); }
  finally { await releaseGenerationRequestLock(data.agentId,key,lease.owner); }
}

async function createTweetRecord(data: CreateTweetInput): Promise<Tweet> {
  const counter = await kvIncr(KEYS.counterTweet());
  let id = String(counter);
  if (data.generationRunId?.startsWith('generation-job-') && data.draftCandidateId) {
    id = await mutateAiOperationalState<{id:string},string>(data.agentId,`candidate-tweet:${data.draftCandidateId}`,stored=>({value:stored || {id},result:stored?.id || id}));
    const existing = await kvHgetall<Tweet>(KEYS.tweet(id));
    if (existing) { await repairTweetIndexes(normalizeTweetRecord(existing)); return normalizeTweetRecord(existing); }
  }
  const tweet: Tweet = {
    id,
    agentId: data.agentId,
    content: data.content,
    originalContent: data.content,
    type: data.type ?? 'original',
    status: data.status ?? 'draft',
    format: data.format ?? null,
    topic: data.topic ?? null,
    xTweetId: data.xTweetId ?? null,
    quoteTweetId: data.quoteTweetId ?? null,
    quoteTweetAuthor: data.quoteTweetAuthor ?? null,
    scheduledAt: data.scheduledAt ?? null,
    deletionReason: null,
    editCount: 0,
    lastEditedAt: null,
    approvedAt: data.status === 'queued' ? new Date().toISOString() : null,
    postedAt: data.status === 'posted' ? new Date().toISOString() : null,
    rationale: data.rationale ?? null,
    generationModelStack: data.generationModelStack ?? null,
    generationSelection: data.generationSelection ?? null,
    generationProvider: data.generationProvider ?? null,
    generationModel: data.generationModel ?? null,
    judgeProvider: data.judgeProvider ?? null,
    judgeModel: data.judgeModel ?? null,
    qualityPolicyVersion: data.qualityPolicyVersion ?? null,
    voiceCorpusVersion: data.voiceCorpusVersion ?? null,
    finalCriticProvider: data.finalCriticProvider ?? null,
    finalCriticModel: data.finalCriticModel ?? null,
    finalCriticVerdict: data.finalCriticVerdict ?? null,
    finalCriticScores: data.finalCriticScores ?? null,
    assessmentReceipt: data.assessmentReceipt ?? null,
    finalCriticVersion: data.finalCriticVersion ?? null,
    sourceBrief: data.sourceBrief ?? null,
    sourceEvidenceTexts: data.sourceEvidenceTexts ?? null,
    pipelineVersion: data.pipelineVersion ?? null,
    generationSurface: data.generationSurface ?? (data.pipelineVersion === 'v2' ? 'original' : null),
    generationTriggerId: data.generationTriggerId ?? null,
    generationIdempotencyKey: data.generationIdempotencyKey ?? null,
    contentProvenance: data.contentProvenance ?? (data.pipelineVersion === 'v2' ? 'generated_v2' : data.pipelineVersion === 'v1' ? 'historical_v1' : 'operator_written'),
    generationRunId: data.generationRunId ?? null,
    storyClusterId: data.storyClusterId ?? null,
    ideaId: data.ideaId ?? null,
    draftCandidateId: data.draftCandidateId ?? null,
    parentTweetId: data.parentTweetId ?? null,
    parentIdeaId: data.parentIdeaId ?? null,
    parentDraftCandidateId: data.parentDraftCandidateId ?? null,
    evidenceReferences: data.evidenceReferences ?? null,
    generationEvidenceReferences: data.generationEvidenceReferences ?? null,
    portfolioCompanyContext: data.portfolioCompanyContext ?? null,
    allowedMentionHandles: data.allowedMentionHandles ?? null,
    generationMode: data.generationMode ?? null,
    candidateScore: data.candidateScore ?? null,
    confidenceScore: data.confidenceScore ?? null,
    voiceScore: data.voiceScore ?? null,
    noveltyScore: data.noveltyScore ?? null,
    predictedEngagementScore: data.predictedEngagementScore ?? null,
    freshnessScore: data.freshnessScore ?? null,
    repetitionRiskScore: data.repetitionRiskScore ?? null,
    policyRiskScore: data.policyRiskScore ?? null,
    surpriseScore: data.surpriseScore ?? null,
    creativeRiskScore: data.creativeRiskScore ?? null,
    slopScore: data.slopScore ?? null,
    replyBaitScore: data.replyBaitScore ?? null,
    hookType: data.hookType ?? null,
    toneType: data.toneType ?? null,
    specificityType: data.specificityType ?? null,
    structureType: data.structureType ?? null,
    thesis: data.thesis ?? null,
    coverageCluster: data.coverageCluster ?? null,
    featureTags: data.featureTags ?? null,
    judgeScore: data.judgeScore ?? null,
    judgeBreakdown: data.judgeBreakdown ?? null,
    judgeNotes: data.judgeNotes ?? null,
    mutationRound: data.mutationRound ?? null,
    rewardPrediction: data.rewardPrediction ?? null,
    globalPriorWeight: data.globalPriorWeight ?? null,
    localPriorWeight: data.localPriorWeight ?? null,
    scoreProvenance: data.scoreProvenance ?? null,
    rewardBreakdown: data.rewardBreakdown ?? null,
    sourceLane: data.sourceLane ?? null,
    styleMode: data.styleMode ?? 'standard',
    creativeLane: data.creativeLane ?? null,
    targetAudienceSegment: data.targetAudienceSegment ?? null,
    segmentHypothesis: data.segmentHypothesis ?? null,
    promptStrategy: data.promptStrategy ?? null,
    mediaExperimentType: data.mediaExperimentType ?? null,
    mediaBrief: data.mediaBrief ?? null,
    portfolioRole: data.portfolioRole ?? null,
    relationshipTargetHandle: data.relationshipTargetHandle ?? null,
    followupForTweetId: data.followupForTweetId ?? null,
    replyConversationId: data.replyConversationId ?? null,
    followupTrigger: data.followupTrigger ?? null,
    trendFitScore: data.trendFitScore ?? null,
    criticScores: data.criticScores ?? null,
    actionRewardPrediction: data.actionRewardPrediction ?? null,
    draftExperimentId: data.draftExperimentId ?? null,
    experimentBatchId: data.experimentBatchId ?? null,
    experimentHypothesis: data.experimentHypothesis ?? null,
    experimentHoldout: data.experimentHoldout ?? null,
    promptVariant: data.promptVariant ?? null,
    trendTopicId: data.trendTopicId ?? null,
    trendHeadline: data.trendHeadline ?? null,
    quarantineReason: data.quarantineReason ?? null,
    quarantinedAt: data.quarantinedAt ?? null,
    preQuarantineStatus: data.preQuarantineStatus ?? null,
    createdAt: new Date().toISOString(),
  };
  await kvHset(KEYS.tweet(id), serializeTweetRecord(tweet));
  await kvLpush(KEYS.agentTweets(data.agentId), id);
  if (tweet.status === 'queued') {
    await kvLpush(KEYS.agentQueue(data.agentId), id);
    await bumpQueueVersion(data.agentId);
  }
  if (tweet.draftExperimentId) {
    await createDraftExperiment(data.agentId, {
      id: tweet.draftExperimentId,
      tweetId: tweet.id,
      xTweetId: tweet.xTweetId,
      batchId: tweet.experimentBatchId ?? null,
      slot: null,
      creativeLane: tweet.creativeLane || 'operator_take',
      sourceLane: tweet.sourceLane ?? null,
      styleMode: tweet.styleMode ?? 'standard',
      generationMode: tweet.generationMode ?? 'balanced',
      format: tweet.format,
      topic: tweet.topic,
      hook: tweet.hookType ?? null,
      tone: tweet.toneType ?? null,
      specificity: tweet.specificityType ?? null,
      structure: tweet.structureType ?? null,
      coverageCluster: tweet.coverageCluster ?? null,
      hypothesis: tweet.experimentHypothesis || tweet.rationale || 'Test whether this draft earns approval and engagement.',
      promptVariant: tweet.promptVariant || 'default',
      holdout: tweet.experimentHoldout === true,
      predictedReward: tweet.rewardPrediction ?? null,
      predictedConfidence: tweet.confidenceScore ?? null,
      candidateScore: tweet.candidateScore ?? null,
      voiceScore: tweet.voiceScore ?? null,
      noveltyScore: tweet.noveltyScore ?? null,
      surpriseScore: tweet.surpriseScore ?? null,
      creativeRiskScore: tweet.creativeRiskScore ?? null,
      slopScore: tweet.slopScore ?? null,
      replyBaitScore: tweet.replyBaitScore ?? null,
      policyRiskScore: tweet.policyRiskScore ?? null,
      targetAudienceSegment: tweet.targetAudienceSegment ?? null,
      segmentHypothesis: tweet.segmentHypothesis ?? null,
      promptStrategy: tweet.promptStrategy ?? null,
      mediaExperimentType: tweet.mediaExperimentType ?? null,
      mediaBrief: tweet.mediaBrief ?? null,
      portfolioRole: tweet.portfolioRole ?? null,
      relationshipTargetHandle: tweet.relationshipTargetHandle ?? null,
      criticScores: tweet.criticScores ?? null,
      actionRewardPrediction: tweet.actionRewardPrediction ?? null,
    });
  }
  await Promise.all([
    addOutcomeEvent(data.agentId, {
      eventType: tweet.status === 'queued' ? 'queued' : tweet.status === 'posted' ? 'posted' : 'generated',
      source: 'tweet',
      tweetId: tweet.id,
      xTweetId: tweet.xTweetId || undefined,
      idempotencyKey: `tweet:${tweet.id}:created:${tweet.status}`,
      metadata: {
        status: tweet.status,
        type: tweet.type,
        format: tweet.format,
        topic: tweet.topic,
        generationModelStack: tweet.generationModelStack,
        generationProvider: tweet.generationProvider,
        generationModel: tweet.generationModel,
        pipelineVersion: tweet.pipelineVersion,
        generationRunId: tweet.generationRunId,
        storyClusterId: tweet.storyClusterId,
        ideaId: tweet.ideaId,
        draftCandidateId: tweet.draftCandidateId,
        candidateScore: tweet.candidateScore,
        confidenceScore: tweet.confidenceScore,
        sourceLane: tweet.sourceLane,
        creativeLane: tweet.creativeLane,
        portfolioRole: tweet.portfolioRole,
      },
    }).catch(() => null),
    addCriticVerdictForTweet(tweet).catch(() => null),
    recordV2CandidateOutcomeForTweet(
      tweet,
      tweet.status === 'queued'
        ? 'queued'
        : tweet.status === 'posted'
          ? 'posted'
          : tweet.draftCandidateId
            ? 'selected'
            : 'generated',
    ).catch(() => null),
  ]);
  return tweet;
}

export async function updateTweet(id: string, data: UpdateTweetInput): Promise<Tweet> {
  const existing = await getTweet(id);
  if (!existing) throw new Error(`Tweet ${id} not found`);

  const prevStatus = existing.status;
  const nextData = { ...data };

  if (data.content !== undefined && data.content !== existing.content) {
    nextData.originalContent = existing.originalContent ?? existing.content;
    nextData.editCount = (existing.editCount ?? 0) + 1;
    nextData.lastEditedAt = new Date().toISOString();
    if (data.finalCriticVersion === undefined) {
      nextData.qualityPolicyVersion = null;
      nextData.voiceCorpusVersion = null;
      nextData.judgeProvider = null;
      nextData.judgeModel = null;
      nextData.finalCriticProvider = null;
      nextData.finalCriticModel = null;
      nextData.finalCriticVerdict = null;
      nextData.finalCriticScores = null;
      nextData.finalCriticVersion = null;
    }
    if (existing.quarantinedAt && data.quarantinedAt === undefined && data.quarantineReason === undefined) {
      nextData.quarantinedAt = null;
      nextData.quarantineReason = null;
    }
  }

  if (data.status === 'queued' && prevStatus !== 'queued' && !existing.approvedAt) {
    nextData.approvedAt = new Date().toISOString();
  }

  if (data.status === 'posted' && prevStatus !== 'posted') {
    nextData.postedAt = typeof data.postedAt === 'string' ? data.postedAt : new Date().toISOString();
    if (!existing.approvedAt) {
      nextData.approvedAt = new Date().toISOString();
    }
  }

  const updated = normalizeTweetRecord({ ...existing, ...nextData });
  await kvHset(KEYS.tweet(id), serializeTweetRecord(updated));

  // Sync queue list
  if (data.status !== undefined && data.status !== prevStatus) {
    if (data.status === 'queued' && prevStatus !== 'queued') {
      await kvLpush(KEYS.agentQueue(existing.agentId), id);
    } else if (data.status !== 'queued' && prevStatus === 'queued') {
      await kvLrem(KEYS.agentQueue(existing.agentId), 0, id);
    }
  }

  // Anything that changes what the queue holds — a draft leaving or entering
  // it, or the copy of a draft still in it — moves the queue version so an
  // in-flight autopilot tick can see the change before it posts.
  if (prevStatus === 'queued' || updated.status === 'queued') {
    await bumpQueueVersion(existing.agentId);
  }

  await Promise.all([
    data.content !== undefined && data.content !== existing.content
      ? addOutcomeEvent(existing.agentId, {
          eventType: 'edited',
          source: 'tweet',
          tweetId: updated.id,
          xTweetId: updated.xTweetId || undefined,
          idempotencyKey: `tweet:${updated.id}:edited:${updated.editCount}`,
          metadata: {
            editCount: updated.editCount ?? 0,
            status: updated.status,
            format: updated.format,
            topic: updated.topic,
          },
        }).catch(() => null)
      : Promise.resolve(null),
    data.status !== undefined && data.status !== prevStatus
      ? addOutcomeEvent(existing.agentId, {
          eventType: data.status === 'deleted_from_x' ? 'deleted' : data.status === 'posted' ? 'posted' : data.status === 'queued' ? 'queued' : data.status === 'quarantined' ? 'quarantined' : 'generated',
          source: 'tweet',
          tweetId: updated.id,
          xTweetId: updated.xTweetId || undefined,
          idempotencyKey: `tweet:${updated.id}:status:${data.status}`,
          metadata: {
            fromStatus: prevStatus,
            toStatus: data.status,
            format: updated.format,
            topic: updated.topic,
            candidateScore: updated.candidateScore,
            confidenceScore: updated.confidenceScore,
          },
        }).catch(() => null)
      : Promise.resolve(null),
    addCriticVerdictForTweet(updated).catch(() => null),
    data.content !== undefined && data.content !== existing.content
      ? recordV2CandidateOutcomeForTweet(updated, 'edited', [], { updateIdea: false }).catch(() => null)
      : data.status !== undefined && data.status !== prevStatus
        ? recordV2CandidateOutcomeForTweet(
            updated,
            data.status === 'queued'
              ? 'queued'
              : data.status === 'posted'
                ? 'posted'
                : data.status === 'deleted_from_x'
                  ? 'deleted'
                  : data.status === 'quarantined'
                    ? 'quarantined'
                  : updated.draftCandidateId
                    ? 'selected'
                    : 'generated',
            [],
            { updateIdea: data.status !== 'deleted_from_x' },
          ).catch(() => null)
        : Promise.resolve(null),
  ]);

  return updated;
}

export async function deleteTweet(id: string): Promise<void> {
  const tweet = await getTweet(id);
  if (!tweet) return;
  await kvDel(KEYS.tweet(id));
  await kvLrem(KEYS.agentTweets(tweet.agentId), 0, id);
  await kvLrem(KEYS.agentQueue(tweet.agentId), 0, id);
  if (tweet.status === 'queued') await bumpQueueVersion(tweet.agentId);
}

function hasGeneratedTweetProvenance(tweet: Tweet): boolean {
  return Boolean(
    tweet.contentProvenance === 'generated_v2'
    || tweet.contentProvenance === 'historical_v1'
    || tweet.pipelineVersion
    || tweet.generationRunId
    || tweet.ideaId
    || tweet.draftCandidateId
    || tweet.generationProvider
    || tweet.generationModel
    || tweet.generationModelStack
    || tweet.draftExperimentId,
  );
}

export async function quarantineAgentAutomation(
  agentId: string,
  reason: string,
): Promise<{ generatedQuarantined: number; operatorDraftsReturned: number }> {
  await updateProtocolSettings(agentId, {
    enabled: false,
    autoReply: false,
    proactiveReplies: false,
    proactiveLikes: false,
    autoFollow: false,
    agentShoutouts: false,
    earlyVelocityFollowups: false,
    supervisedTrendDesk: false,
    relationshipQueueEnabled: false,
    portfolioOptimizerEnabled: false,
    marketingEnabled: false,
  });

  const queued = await getQueuedTweets(agentId);
  const quarantinedAt = new Date().toISOString();
  let generatedQuarantined = 0;
  let operatorDraftsReturned = 0;
  for (const tweet of queued) {
    if (hasGeneratedTweetProvenance(tweet) || tweet.contentProvenance !== 'operator_written') {
      await updateTweet(tweet.id, {
        status: 'quarantined',
        scheduledAt: null,
        quarantinedAt,
        quarantineReason: reason,
        preQuarantineStatus: 'queued',
      });
      generatedQuarantined += 1;
    } else {
      await updateTweet(tweet.id, {
        status: 'draft',
        scheduledAt: null,
        quarantinedAt: null,
        quarantineReason: null,
        preQuarantineStatus: 'queued',
      });
      operatorDraftsReturned += 1;
    }
  }

  return { generatedQuarantined, operatorDraftsReturned };
}

// ─── Mention storage ──────────────────────────────────────────────────────────

async function getMentionsRange(agentId: string, start: number, stop: number): Promise<Mention[]> {
  const ids = await kvLrange(KEYS.agentMentions(agentId), start, stop);
  const mentions = await kvHgetallMany<Mention>(ids.map((id) => KEYS.mention(String(id))));
  return mentions
    .filter((m): m is Mention => m !== null)
    .map(normalizeMentionRecord)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

function normalizeMentionRecord(mention: Mention): Mention {
  return normalizeId({
    ...mention,
    id: String(mention.id),
    tweetId: mention.tweetId != null ? String(mention.tweetId) : null,
    author: String(mention.author || ''),
    authorHandle: String(mention.authorHandle || ''),
  });
}

function normalizeAudienceVoiceComplaint(complaint: AudienceVoiceComplaint): AudienceVoiceComplaint {
  return {
    ...complaint,
    id: String(complaint.id),
    agentId: String(complaint.agentId),
    mentionId: String(complaint.mentionId),
    mentionTweetId: complaint.mentionTweetId != null ? String(complaint.mentionTweetId) : null,
    parentXTweetId: String(complaint.parentXTweetId),
    parentTweetId: complaint.parentTweetId != null ? String(complaint.parentTweetId) : null,
    tags: Array.isArray(complaint.tags) ? complaint.tags : [],
  };
}

async function maybeStoreAudienceVoiceComplaint(mention: Mention): Promise<AudienceVoiceComplaint | null> {
  const classification = classifyAudienceVoiceComplaint(mention.content);
  const parentXTweetId = String(mention.inReplyToTweetId || '');
  if (!classification.isComplaint || classification.confidence < 0.9 || !parentXTweetId) return null;

  const indexKey = KEYS.agentAudienceVoiceComplaintByMention(mention.agentId, mention.id);
  const existingId = await kvGet<string>(indexKey);
  if (existingId) {
    const existing = await kvHgetall<AudienceVoiceComplaint>(KEYS.audienceVoiceComplaint(String(existingId)));
    if (existing) return normalizeAudienceVoiceComplaint(existing);
  }

  const parentTweet = (await getTweets(mention.agentId))
    .find((tweet) => String(tweet.xTweetId || '') === parentXTweetId) || null;
  const counter = await kvIncr(KEYS.counterAudienceVoiceComplaint());
  const complaint: AudienceVoiceComplaint = {
    id: String(counter),
    agentId: mention.agentId,
    mentionId: mention.id,
    mentionTweetId: mention.tweetId,
    parentXTweetId,
    parentTweetId: parentTweet?.id || null,
    authorHandle: mention.authorHandle,
    content: mention.content,
    tags: classification.tags,
    confidence: classification.confidence,
    generationProvider: parentTweet?.generationProvider ?? null,
    generationModel: parentTweet?.generationModel ?? null,
    sourceLane: parentTweet?.sourceLane ?? null,
    qualityPolicyVersion: parentTweet?.qualityPolicyVersion ?? null,
    createdAt: mention.createdAt,
  };
  await kvHset(KEYS.audienceVoiceComplaint(complaint.id), complaint as unknown as Record<string, unknown>);
  await kvLpush(KEYS.agentAudienceVoiceComplaints(mention.agentId), complaint.id);
  await kvSet(indexKey, complaint.id);
  return complaint;
}

export async function getRecentMentions(agentId: string, limit = 100): Promise<Mention[]> {
  const safeLimit = Math.max(0, Math.min(1000, Math.floor(limit)));
  if (safeLimit === 0) return [];
  return getMentionsRange(agentId, 0, safeLimit - 1);
}

export async function getMentions(agentId: string): Promise<Mention[]> {
  return getMentionsRange(agentId, 0, -1);
}

export async function getMentionCount(agentId: string): Promise<number> {
  return kvLlen(KEYS.agentMentions(agentId));
}

export async function getAudienceVoiceComplaints(agentId: string, limit = 100): Promise<AudienceVoiceComplaint[]> {
  const safeLimit = Math.max(0, Math.min(1000, Math.floor(limit)));
  if (safeLimit === 0) return [];
  const ids = await kvLrange(KEYS.agentAudienceVoiceComplaints(agentId), 0, safeLimit - 1);
  const complaints = await kvHgetallMany<AudienceVoiceComplaint>(
    ids.map((id) => KEYS.audienceVoiceComplaint(String(id))),
  );
  return complaints
    .filter((complaint): complaint is AudienceVoiceComplaint => complaint !== null)
    .map(normalizeAudienceVoiceComplaint)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function getAudienceVoiceComplaintCount(agentId: string): Promise<number> {
  return kvLlen(KEYS.agentAudienceVoiceComplaints(agentId));
}

export async function backfillAudienceVoiceComplaints(
  agentId: string,
  limit = 1000,
): Promise<{ scanned: number; matched: number; added: number; total: number }> {
  const before = await getAudienceVoiceComplaintCount(agentId);
  const mentions = await getRecentMentions(agentId, limit);
  const results = await Promise.all(mentions.map(maybeStoreAudienceVoiceComplaint));
  const total = await getAudienceVoiceComplaintCount(agentId);
  return {
    scanned: mentions.length,
    matched: results.filter(Boolean).length,
    added: Math.max(0, total - before),
    total,
  };
}

export async function createMention(data: CreateMentionInput): Promise<Mention> {
  const counter = await kvIncr(KEYS.counterMention());
  const id = String(counter);
  const tweetId = data.tweetId != null ? String(data.tweetId) : null;
  const tweetIndexKey = tweetId ? KEYS.agentMentionByTweet(data.agentId, tweetId) : null;

  if (tweetIndexKey) {
    const claimed = await kvSet(tweetIndexKey, id, { nx: true });
    if (!claimed) {
      const existingId = await kvGet<string>(tweetIndexKey);
      const existing = existingId ? await kvHgetall<Mention>(KEYS.mention(String(existingId))) : null;
      if (existing) {
        const normalized = normalizeMentionRecord(existing);
        await maybeStoreAudienceVoiceComplaint(normalized);
        return normalized;
      }
    }
  }

  const mention: Mention = {
    id,
    agentId: data.agentId,
    author: data.author,
    authorHandle: data.authorHandle,
    content: data.content,
    tweetId,
    conversationId: data.conversationId ?? null,
    inReplyToTweetId: data.inReplyToTweetId ?? null,
    engagementLikes: data.engagementLikes ?? 0,
    engagementRetweets: data.engagementRetweets ?? 0,
    authorFollowers: data.authorFollowers ?? null,
    createdAt: data.createdAt || new Date().toISOString(),
  };
  await kvHset(KEYS.mention(id), mention as unknown as Record<string, unknown>);
  await kvLpush(KEYS.agentMentions(data.agentId), id);
  if (tweetIndexKey) {
    await kvSet(tweetIndexKey, id);
  }
  await maybeStoreAudienceVoiceComplaint(mention);
  return mention;
}

// ─── Metrics storage ──────────────────────────────────────────────────────────

export async function getMetrics(agentId: string): Promise<Record<string, number>> {
  const hash = await kvHgetall<Record<string, number>>(KEYS.agentMetrics(agentId));
  return hash ?? {};
}

export async function setMetric(agentId: string, name: string, value: number): Promise<void> {
  await kvHset(KEYS.agentMetrics(agentId), { [name]: value });
}

// ─── Convenience: get metrics as flat Metric array ───────────────────────────

export async function getMetricsArray(agentId: string): Promise<Metric[]> {
  const hash = await getMetrics(agentId);
  return Object.entries(hash).map(([metricName, value], i) => ({
    id: `${agentId}:${metricName}`,
    agentId,
    metricName,
    value: Number(value),
    date: new Date().toISOString(),
  }));
}

// ─── Analysis storage ────────────────────────────────────────────────────────

export async function getAnalysis(agentId: string): Promise<AccountAnalysis | null> {
  return kvGet<AccountAnalysis>(KEYS.agentAnalysis(agentId));
}

export async function saveAnalysis(agentId: string, analysis: AccountAnalysis): Promise<void> {
  await kvSet(KEYS.agentAnalysis(agentId), analysis);
}

// ─── OAuth temp storage ──────────────────────────────────────────────────────

export interface OAuthTempData {
  oauthTokenSecret: string;
  agentId: string | null;
  purpose: 'login' | 'connect';
  forkHandle?: string; // handle of agent whose SOUL to fork on signup
  createdAt?: string;
}

// Request tokens are consumed by the callback within minutes; abandoned
// logins must not accumulate forever.
const OAUTH_TEMP_TTL_SECONDS = 15 * 60;

export async function saveOAuthTemp(oauthToken: string, data: OAuthTempData): Promise<void> {
  await kvSet(KEYS.oauthTemp(oauthToken), data, { ex: OAUTH_TEMP_TTL_SECONDS });
}

export async function getOAuthTemp(oauthToken: string): Promise<OAuthTempData | null> {
  return kvGet<OAuthTempData>(KEYS.oauthTemp(oauthToken));
}

export async function deleteOAuthTemp(oauthToken: string): Promise<void> {
  await kvDel(KEYS.oauthTemp(oauthToken));
}

// ─── Protocol settings storage ────────────────────────────────────────────────

const DEFAULT_PROTOCOL: ProtocolSettings = {
  enabled: false,
  postsPerDay: 3,
  activeHoursStart: 0,
  activeHoursEnd: 0,
  minQueueSize: 5,
  autoReply: false,
  highValueReplyMode: false,
  minReplyValueScore: 0.58,
  earlyVelocityFollowups: true,
  supervisedTrendDesk: true,
  relationshipQueueEnabled: true,
  portfolioOptimizerEnabled: true,
  mediaExperimentRate: 15,
  maxRepliesPerRun: 3,
  replyIntervalMins: 30,
  lastPostedAt: null,
  postCooldownUntil: null,
  lastRepliedAt: null,
  lastReplyCheckedAt: null,
  totalAutoPosted: 0,
  totalAutoReplied: 0,
  lengthMix: { short: 30, medium: 30, long: 40 },
  autonomyMode: 'balanced',
  explorationRate: 35,
  trendMixTarget: 35,
  trendTolerance: 'moderate',
  shitpoastEnabled: false,
  enabledFormats: [],  // empty = all formats
  qtRatio: 0,
  marketingEnabled: false,
  marketingMix: 0,
  marketingRole: '',
  soulEvolutionMode: 'auto',
  lastEvolvedAt: null,
  proactiveReplies: false,
  proactiveLikes: false,
  autoFollow: false,
  agentShoutouts: false,
  peakHours: [],
  contentCalendar: {},
};

export async function getProtocolSettings(agentId: string): Promise<ProtocolSettings> {
  const stored = await kvGet<ProtocolSettings>(KEYS.agentProtocol(agentId));
  const settings = stored ? { ...DEFAULT_PROTOCOL, ...stored } : { ...DEFAULT_PROTOCOL };
  return {
    ...settings,
    proactiveReplies: false,
    proactiveLikes: false,
  };
}

export async function updateProtocolSettings(agentId: string, updates: Partial<ProtocolSettings>): Promise<ProtocolSettings> {
  return withKeyLock(KEYS.agentProtocol(agentId), async () => {
    const current = await getProtocolSettings(agentId);
    const merged = { ...current, ...updates, proactiveReplies: false, proactiveLikes: false };
    await kvSet(KEYS.agentProtocol(agentId), merged);
    return merged;
  });
}

const DEFAULT_MANUAL_EXAMPLE_CURATION: ManualExampleCuration = {
  pinnedXTweetIds: [],
  blockedXTweetIds: [],
  updatedAt: new Date(0).toISOString(),
};

function normalizeManualExampleCuration(value: ManualExampleCuration | null | undefined): ManualExampleCuration {
  const blockedXTweetIds = [...new Set((value?.blockedXTweetIds || []).map((id) => String(id)))];
  const blocked = new Set(blockedXTweetIds);
  return {
    pinnedXTweetIds: [...new Set((value?.pinnedXTweetIds || []).map((id) => String(id)))]
      .filter((id) => !blocked.has(id)),
    blockedXTweetIds,
    updatedAt: value?.updatedAt || DEFAULT_MANUAL_EXAMPLE_CURATION.updatedAt,
  };
}

export async function getManualExampleCuration(agentId: string): Promise<ManualExampleCuration> {
  const stored = await kvGet<ManualExampleCuration>(KEYS.agentManualExamples(agentId));
  return normalizeManualExampleCuration(stored);
}

export async function updateManualExampleCuration(
  agentId: string,
  updates: Partial<ManualExampleCuration>,
): Promise<ManualExampleCuration> {
  return withKeyLock(KEYS.agentManualExamples(agentId), async () => {
    const current = await getManualExampleCuration(agentId);
    const next = normalizeManualExampleCuration({
      ...current,
      ...updates,
      updatedAt: new Date().toISOString(),
    });
    await kvSet(KEYS.agentManualExamples(agentId), next);
    return next;
  });
}

export async function getVoiceCorpusSnapshot(agentId: string): Promise<VoiceCorpusSnapshot | null> {
  return kvGet<VoiceCorpusSnapshot>(KEYS.agentVoiceCorpus(agentId));
}

export async function saveVoiceCorpusSnapshot(
  agentId: string,
  snapshot: VoiceCorpusSnapshot,
): Promise<VoiceCorpusSnapshot> {
  await kvSet(KEYS.agentVoiceCorpus(agentId), snapshot);
  return snapshot;
}

// ─── Autopilot health storage ────────────────────────────────────────────────

export async function getAutopilotHealth(agentId: string): Promise<AutopilotHealthSnapshot | null> {
  return kvGet<AutopilotHealthSnapshot>(KEYS.agentAutopilotHealth(agentId));
}

export async function setAutopilotHealth(snapshot: AutopilotHealthSnapshot): Promise<AutopilotHealthSnapshot> {
  await kvSet(KEYS.agentAutopilotHealth(snapshot.agentId), snapshot);
  return snapshot;
}

// ─── Post log storage ────────────────────────────────────────────────────────

const MAX_POST_LOG_ENTRIES = 2000;

export async function addPostLogEntry(agentId: string, entry: Omit<PostLogEntry, 'id'>): Promise<PostLogEntry> {
  const id = `${agentId}:${Date.now()}`;
  const full: PostLogEntry = { ...entry, id };
  await kvLpush(KEYS.agentPostLog(agentId), JSON.stringify(full));
  await kvLtrim(KEYS.agentPostLog(agentId), 0, MAX_POST_LOG_ENTRIES - 1);
  return full;
}

export async function getPostLog(agentId: string, limit = 20): Promise<PostLogEntry[]> {
  const raw = await kvLrange(KEYS.agentPostLog(agentId), 0, limit - 1);
  return raw.map((s) => parseListEntry<PostLogEntry>(s)).filter((e): e is PostLogEntry => e !== null);
}

// ─── Follower snapshots ──────────────────────────────────────────────────────
// Account-level follower time series so the learning loop can see growth, the
// outcome the product actually optimizes for. Newest first; capped.

export interface FollowerSnapshot {
  capturedAt: string;
  followersCount: number;
  followingCount: number;
  tweetCount: number;
}

const MAX_FOLLOWER_SNAPSHOTS = 500;

export async function addFollowerSnapshot(agentId: string, snapshot: FollowerSnapshot): Promise<void> {
  await withKeyLock(KEYS.agentFollowerSnapshots(agentId), async () => {
    await kvLpush(KEYS.agentFollowerSnapshots(agentId), JSON.stringify(snapshot));
    await kvLtrim(KEYS.agentFollowerSnapshots(agentId), 0, MAX_FOLLOWER_SNAPSHOTS - 1);
  });
}

export async function getFollowerSnapshots(agentId: string, limit = 100): Promise<FollowerSnapshot[]> {
  const raw = await kvLrange(KEYS.agentFollowerSnapshots(agentId), 0, limit - 1);
  return raw.map((s) => parseListEntry<FollowerSnapshot>(s)).filter((e): e is FollowerSnapshot => e !== null);
}

// ─── Dynamic idea seeds ──────────────────────────────────────────────────────
// Research-synthesized premises for generation, replacing the ceiling of a
// purely hand-written seed pool. Type lives in seed-synthesis.ts (type-only
// import; no runtime cycle).

export async function getDynamicIdeaSeeds(agentId: string): Promise<import('./seed-synthesis').DynamicIdeaSeed[]> {
  const stored = await kvGet<import('./seed-synthesis').DynamicIdeaSeed[]>(KEYS.agentDynamicSeeds(agentId));
  return Array.isArray(stored) ? stored : [];
}

export async function saveDynamicIdeaSeeds(
  agentId: string,
  seeds: import('./seed-synthesis').DynamicIdeaSeed[],
): Promise<void> {
  await kvSet(KEYS.agentDynamicSeeds(agentId), seeds);
}

// ─── Cron log storage ─────────────────────────────────────────────────────────

export interface CronLogEntry {
  id: string;
  timestamp: string;
  mentionsRefreshed: number;
  performanceTracked?: number;
  autopilotProcessed: number;
  results: Array<{ agentId: string; action: string; reason: string; content?: string; repliesSent?: number; runId?: string }>;
}

const MAX_CRON_LOG_ENTRIES = 2000;

export async function addCronLogEntry(entry: Omit<CronLogEntry, 'id'>): Promise<void> {
  const id = `cron:${Date.now()}`;
  await kvLpush(KEYS.cronLog(), JSON.stringify({ ...entry, id }));
  await kvLtrim(KEYS.cronLog(), 0, MAX_CRON_LOG_ENTRIES - 1);
}

export async function getCronLog(limit = 30): Promise<CronLogEntry[]> {
  const raw = await kvLrange(KEYS.cronLog(), 0, limit - 1);
  return raw.map((s) => parseListEntry<CronLogEntry>(s)).filter((e): e is CronLogEntry => e !== null);
}

// ─── Draft experiment ledger ─────────────────────────────────────────────────

function normalizeDraftExperiment(experiment: DraftExperiment): DraftExperiment {
  const numberOrNull = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };
  const booleanOrFalse = (value: unknown): boolean => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') return value === 'true';
    return false;
  };
  const jsonArray = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.map(String);
    if (typeof value === 'string' && value.trim()) {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.map(String) : [value];
      } catch {
        return [value];
      }
    }
    return [];
  };
  const jsonObject = <T>(value: unknown): T | null => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'object') return value as T;
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as T;
      } catch {
        return null;
      }
    }
    return null;
  };

  return {
    ...experiment,
    id: String(experiment.id),
    agentId: String(experiment.agentId),
    tweetId: experiment.tweetId ? String(experiment.tweetId) : null,
    xTweetId: experiment.xTweetId ? String(experiment.xTweetId) : null,
    batchId: experiment.batchId ? String(experiment.batchId) : null,
    slot: numberOrNull(experiment.slot),
    status: experiment.status || 'generated',
    creativeLane: experiment.creativeLane || 'operator_take',
    sourceLane: experiment.sourceLane ?? null,
    styleMode: experiment.styleMode === 'shitpoast' ? 'shitpoast' : 'standard',
    generationMode: experiment.generationMode || 'balanced',
    format: experiment.format ?? null,
    topic: experiment.topic ?? null,
    hook: experiment.hook ?? null,
    tone: experiment.tone ?? null,
    specificity: experiment.specificity ?? null,
    structure: experiment.structure ?? null,
    coverageCluster: experiment.coverageCluster ?? null,
    hypothesis: experiment.hypothesis || 'Test whether this draft earns approval and engagement.',
    promptVariant: experiment.promptVariant || 'default',
    holdout: booleanOrFalse(experiment.holdout),
    predictedReward: numberOrNull(experiment.predictedReward),
    predictedConfidence: numberOrNull(experiment.predictedConfidence),
    candidateScore: numberOrNull(experiment.candidateScore),
    voiceScore: numberOrNull(experiment.voiceScore),
    noveltyScore: numberOrNull(experiment.noveltyScore),
    surpriseScore: numberOrNull(experiment.surpriseScore),
    creativeRiskScore: numberOrNull(experiment.creativeRiskScore),
    slopScore: numberOrNull(experiment.slopScore),
    replyBaitScore: numberOrNull(experiment.replyBaitScore),
    policyRiskScore: numberOrNull(experiment.policyRiskScore),
    targetAudienceSegment: experiment.targetAudienceSegment ?? null,
    segmentHypothesis: experiment.segmentHypothesis ?? null,
    promptStrategy: experiment.promptStrategy ?? null,
    mediaExperimentType: experiment.mediaExperimentType ?? null,
    mediaBrief: experiment.mediaBrief ?? null,
    portfolioRole: experiment.portfolioRole ?? null,
    relationshipTargetHandle: experiment.relationshipTargetHandle ?? null,
    criticScores: jsonObject(experiment.criticScores),
    actionRewardPrediction: jsonObject(experiment.actionRewardPrediction),
    immediateReward: numberOrNull(experiment.immediateReward),
    finalReward: numberOrNull(experiment.finalReward),
    totalReward: numberOrNull(experiment.totalReward),
    actionRewards: jsonObject(experiment.actionRewards),
    earlyVelocityScore: numberOrNull(experiment.earlyVelocityScore),
    actualEngagement: numberOrNull(experiment.actualEngagement),
    engagementRate: numberOrNull(experiment.engagementRate),
    performanceLift: numberOrNull(experiment.performanceLift),
    lastSignalType: experiment.lastSignalType ?? null,
    outcomeNotes: jsonArray(experiment.outcomeNotes),
    createdAt: experiment.createdAt || new Date().toISOString(),
    updatedAt: experiment.updatedAt || new Date().toISOString(),
    completedAt: experiment.completedAt ?? null,
  };
}

function serializeDraftExperiment(experiment: DraftExperiment): Record<string, unknown> {
  return {
    ...experiment,
    outcomeNotes: JSON.stringify(experiment.outcomeNotes || []),
    criticScores: experiment.criticScores ? JSON.stringify(experiment.criticScores) : null,
    actionRewardPrediction: experiment.actionRewardPrediction ? JSON.stringify(experiment.actionRewardPrediction) : null,
    actionRewards: experiment.actionRewards ? JSON.stringify(experiment.actionRewards) : null,
  };
}

export async function createDraftExperiment(
  agentId: string,
  data: Omit<DraftExperiment, 'agentId' | 'createdAt' | 'updatedAt' | 'completedAt' | 'status' | 'immediateReward' | 'finalReward' | 'totalReward' | 'actionRewards' | 'earlyVelocityScore' | 'actualEngagement' | 'engagementRate' | 'performanceLift' | 'lastSignalType' | 'outcomeNotes'> & Partial<Pick<DraftExperiment, 'status' | 'immediateReward' | 'finalReward' | 'totalReward' | 'actionRewards' | 'earlyVelocityScore' | 'actualEngagement' | 'engagementRate' | 'performanceLift' | 'lastSignalType' | 'outcomeNotes' | 'completedAt'>>
): Promise<DraftExperiment> {
  const now = new Date().toISOString();
  const experiment = normalizeDraftExperiment({
    agentId,
    status: 'generated',
    immediateReward: null,
    finalReward: null,
    totalReward: null,
    actionRewards: null,
    earlyVelocityScore: null,
    actualEngagement: null,
    engagementRate: null,
    performanceLift: null,
    lastSignalType: null,
    outcomeNotes: [],
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    ...data,
  } as DraftExperiment);

  await kvHset(KEYS.draftExperiment(experiment.id), serializeDraftExperiment(experiment));
  await kvLpush(KEYS.agentExperiments(agentId), experiment.id);
  return experiment;
}

export async function getDraftExperiment(id: string): Promise<DraftExperiment | null> {
  const experiment = await kvHgetall<DraftExperiment>(KEYS.draftExperiment(String(id)));
  return experiment ? normalizeDraftExperiment(experiment) : null;
}

export async function getDraftExperiments(agentId: string, limit = 100): Promise<DraftExperiment[]> {
  const ids = await kvLrange(KEYS.agentExperiments(agentId), 0, limit - 1);
  const experiments = await Promise.all(ids.map((id) => getDraftExperiment(String(id))));
  return experiments.filter((experiment): experiment is DraftExperiment => experiment !== null);
}

export async function updateDraftExperiment(
  id: string,
  updates: Partial<Omit<DraftExperiment, 'id' | 'agentId' | 'createdAt'>>
): Promise<DraftExperiment | null> {
  const updatedAt = new Date().toISOString();
  return mutateStoredValue<Record<string, unknown>, DraftExperiment | null>(KEYS.draftExperiment(id), (raw) => {
    if (!raw) return { value: {}, result: null, skip: true };
    const updated = normalizeDraftExperiment({ ...normalizeDraftExperiment(raw as unknown as DraftExperiment), ...updates, updatedAt });
    return { value: { ...raw, ...serializeDraftExperiment(updated) }, result: updated };
  }, 'hash');
}

function rewardEligibleSignal(signal: LearningSignal): boolean {
  return Number.isFinite(signal.rewardDelta)
    && !(signal.signalType === 'deleted_from_x' && signal.inferred === true && signal.metadata?.verifiedRemoval !== true);
}

function experimentStatusFromSignal(signal: LearningSignal): DraftExperiment['status'] | undefined {
  return signal.signalType === 'approved_without_edit' || signal.signalType === 'taste_more_like_this' ? 'approved'
    : ['edited_before_queue', 'edited_before_post', 'taste_calibration_edit'].includes(signal.signalType) ? 'edited'
    : signal.signalType === 'x_post_succeeded' || signal.signalType === 'reply_posted' ? 'posted'
    : ['deleted_from_queue', 'x_post_rejected', 'reply_rejected', 'taste_less_like_this'].includes(signal.signalType) ? 'rejected'
    : signal.signalType === 'deleted_from_x' ? 'deleted' : undefined;
}

function normalizeRewardSignals(signals: LearningSignal[]): LearningSignal[] {
  const unique = new Map<string, LearningSignal>();
  for (const signal of signals.filter(rewardEligibleSignal)) {
    const key = UNIQUE_SIGNAL_TYPES.has(signal.signalType) && signal.tweetId ? `${signal.signalType}:${signal.tweetId}` : signal.id;
    const prior = unique.get(key);
    if (!prior || signal.createdAt > prior.createdAt || (signal.createdAt === prior.createdAt
      && Number(signal.storageRevision || 0) >= Number(prior.storageRevision || 0))) {
      // Projection receipts need identity/reward, not another copy of full edit
      // pairs and generation metadata. Those remain in the canonical ledger.
      unique.set(key, {
        id: signal.id, agentId: signal.agentId, tweetId: signal.tweetId, xTweetId: signal.xTweetId,
        signalType: signal.signalType, surface: signal.surface, rewardDelta: signal.rewardDelta,
        createdAt: signal.createdAt, storageRevision: signal.storageRevision, inferred: signal.inferred,
        reason: signal.reason?.slice(0, 500),
        metadata: { verifiedRemoval: signal.metadata?.verifiedRemoval ?? null,
          preferenceHint: typeof signal.metadata?.preferenceHint === 'string' ? signal.metadata.preferenceHint.slice(0, 500) : null },
      });
    }
  }
  return [...unique.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt)
    || Number(right.storageRevision || 0) - Number(left.storageRevision || 0)).slice(0, 250);
}

function signalRewardUpdates(existing: DraftExperiment, signals: LearningSignal[]): Partial<DraftExperiment> {
  const immediate = Math.max(-1, Math.min(1, signals.reduce((sum, entry) => sum + entry.rewardDelta, 0)));
  const latest = signals.find((entry) => experimentStatusFromSignal(entry));
  const signalStatus = latest ? experimentStatusFromSignal(latest) : undefined;
  const terminal = signalStatus === 'rejected' || signalStatus === 'deleted';
  return {
    immediateReward: Number(immediate.toFixed(3)),
    totalReward: Number(((existing.finalReward || 0) + immediate).toFixed(3)),
    status: terminal ? signalStatus : existing.finalReward !== null ? 'measured' : signalStatus || existing.status,
    lastSignalType: latest?.signalType || existing.lastSignalType,
    completedAt: terminal ? latest!.createdAt : existing.completedAt,
    outcomeNotes: [...new Set([
      ...(existing.outcomeNotes || []),
      ...signals.slice(0, 8).reverse().map((entry) => entry.reason || String(entry.metadata?.preferenceHint || '')).filter(Boolean),
    ])].slice(-8),
  };
}

async function updateDraftExperimentFromSignal(
  agentId: string,
  signal: LearningSignal,
): Promise<void> {
  if (!signal.tweetId || !rewardEligibleSignal(signal)) return;
  const tweet = await getTweet(String(signal.tweetId));
  if (!tweet?.draftExperimentId) return;
  const seeds = (await getLearningSignals(agentId, 250)).filter((entry) => entry.tweetId === tweet.id);
  const updatedAt = new Date().toISOString();
  await mutateStoredValue<Record<string, unknown>, void>(KEYS.draftExperiment(tweet.draftExperimentId), (raw) => {
    if (!raw) return { value: {}, result: undefined, skip: true };
    const existing = normalizeDraftExperiment(raw as unknown as DraftExperiment);
    const storedSignals = typeof raw._rewardSignals === 'string'
      ? JSON.parse(raw._rewardSignals) as LearningSignal[] : raw._rewardSignals as LearningSignal[] | undefined;
    const signals = normalizeRewardSignals([...(storedSignals || seeds), signal]);
    const updated = normalizeDraftExperiment({
      ...existing, ...signalRewardUpdates(existing, signals), tweetId: tweet.id,
      xTweetId: signal.xTweetId || tweet.xTweetId || existing.xTweetId, updatedAt,
    });
    return { value: { ...raw, ...serializeDraftExperiment(updated), _rewardSignals: JSON.stringify(signals) }, result: undefined };
  }, 'hash');
}

async function updateDraftExperimentFromPerformance(agentId: string, entry: TweetPerformance): Promise<void> {
  const experimentId = entry.draftExperimentId;
  if (!experimentId || !isMaturePerformance(entry)) return;
  const engagement = entry.likes + (entry.retweets * 2) + (entry.replies * 1.5);
  const actionRewards = entry.actionRewards || computeActionRewards(entry);
  const qualityLift = actionRewards.qualityAdjustedGrowthReward ?? actionRewards.total;
  if (!Number.isFinite(qualityLift)) return;
  const earlyVelocityScore = entry.earlyVelocityScore ?? computeEarlyVelocityScore(entry);
  const updatedAt = new Date().toISOString();
  await mutateStoredValue<Record<string, unknown>, void>(KEYS.draftExperiment(experimentId), (raw) => {
    if (!raw || (typeof raw._performanceCheckedAt === 'string' && raw._performanceCheckedAt >= entry.checkedAt)) {
      return { value: raw || {}, result: undefined, skip: true };
    }
    const experiment = normalizeDraftExperiment(raw as unknown as DraftExperiment);
    const terminal = experiment.status === 'deleted' || experiment.status === 'rejected';
    const updated = normalizeDraftExperiment({
      ...experiment, xTweetId: entry.xTweetId || experiment.xTweetId,
      status: terminal ? experiment.status : 'measured',
      finalReward: Number(qualityLift.toFixed(3)), actionRewards, earlyVelocityScore,
      actualEngagement: Number(engagement.toFixed(3)), engagementRate: entry.engagementRate,
      performanceLift: Number(qualityLift.toFixed(3)),
      totalReward: Number(((experiment.immediateReward || 0) + qualityLift).toFixed(3)),
      lastSignalType: terminal ? experiment.lastSignalType : 'x_post_succeeded',
      outcomeNotes: [...(experiment.outcomeNotes || []), `Live performance: ${entry.likes} likes, ${entry.retweets} reposts, ${entry.replies} replies. Quality growth ${actionRewards.qualityAdjustedGrowthScore ?? 'n/a'}/100; reward ${qualityLift >= 0 ? '+' : ''}${qualityLift}.`].slice(-8),
      completedAt: terminal ? experiment.completedAt : entry.checkedAt, updatedAt,
    });
    return { value: { ...raw, ...serializeDraftExperiment(updated), _performanceCheckedAt: entry.checkedAt }, result: undefined };
  }, 'hash');
}

/** Rebuild projections from retained evidence without editing raw history. */
export async function replayDerivedExperimentRewards(agentId: string): Promise<{ experimentsUpdated: number }> {
  const replayStartedAt = new Date().toISOString();
  resetReadCache();
  // Read projections first: any later projection commit can then be detected
  // even when the source event carries an older timestamp.
  const experiments = await getDraftExperiments(agentId, 5000);
  const [signals, rawHistory] = await Promise.all([
    getLearningSignals(agentId, 250), getPerformanceHistory(agentId, 5000),
  ]);
  // Stored rewards may reflect an older formula or an immature baseline.
  // Rebuild the projection from raw mature measurements; retain raw history.
  const history = deriveMaturePerformanceRewards(rawHistory);
  const snapshotSignalRevision = Math.max(0, ...signals.map((entry) => Number(entry.storageRevision) || 0));
  let experimentsUpdated = 0;
  for (const experiment of experiments) {
    const relatedSignals = signals.filter((entry) => entry.tweetId === experiment.tweetId
      || entry.metadata?.draftExperimentId === experiment.id);
    const mature = history.filter((entry) => isMaturePerformance(entry) && (
      entry.draftExperimentId === experiment.id
      || Boolean(experiment.tweetId && entry.tweetId === experiment.tweetId)
      || Boolean(experiment.xTweetId && entry.xTweetId === experiment.xTweetId)
    )).sort((left, right) => right.checkedAt.localeCompare(left.checkedAt))[0];
    await mutateStoredValue<Record<string, unknown>, void>(KEYS.draftExperiment(experiment.id), (raw) => {
      if (!raw) return { value: {}, result: undefined, skip: true };
      const existing = normalizeDraftExperiment(raw as unknown as DraftExperiment);
      const storedSignals = typeof raw._rewardSignals === 'string'
        ? JSON.parse(raw._rewardSignals) as LearningSignal[] : raw._rewardSignals as LearningSignal[] | undefined;
      // Preserve live evidence arriving while replay was reading its inputs.
      const retained = normalizeRewardSignals([...relatedSignals, ...(storedSignals || []).filter((entry) => (
        Number(entry.storageRevision || 0) > snapshotSignalRevision
        || (!entry.storageRevision && entry.createdAt >= replayStartedAt)
      ))]);
      const hasUnverifiedRemoval = relatedSignals.some((entry) => entry.signalType === 'deleted_from_x' && !rewardEligibleSignal(entry));
      const hasVerifiedRemoval = retained.some((entry) => entry.signalType === 'deleted_from_x');
      const preserveTerminal = ['rejected', 'deleted'].includes(existing.status)
        && !(existing.status === 'deleted' && hasUnverifiedRemoval && !hasVerifiedRemoval);
      const newerLiveMeasurement = Boolean(raw._performanceCheckedAt)
        && raw._performanceCheckedAt !== (experiment as unknown as Record<string, unknown>)._performanceCheckedAt;
      const rewards = mature ? mature.actionRewards || computeActionRewards(mature) : null;
      const lift = rewards ? rewards.qualityAdjustedGrowthReward ?? rewards.total : null;
      const finalReward = newerLiveMeasurement ? existing.finalReward : typeof lift === 'number' && Number.isFinite(lift) ? Number(lift.toFixed(3)) : null;
      const base = normalizeDraftExperiment({
        ...existing, finalReward, performanceLift: finalReward,
        completedAt: preserveTerminal ? existing.completedAt : newerLiveMeasurement ? existing.completedAt : finalReward !== null ? mature?.checkedAt || null : null,
        status: preserveTerminal ? existing.status : finalReward !== null ? 'measured' : existing.xTweetId ? 'posted' : 'generated',
      });
      const projected = signalRewardUpdates(base, retained);
      const updated = normalizeDraftExperiment({
        ...base, ...projected,
        ...(preserveTerminal ? { status: existing.status, completedAt: existing.completedAt } : {}),
        ...(!newerLiveMeasurement ? {
          actionRewards: rewards, earlyVelocityScore: mature ? mature.earlyVelocityScore ?? computeEarlyVelocityScore(mature) : null,
          actualEngagement: mature ? mature.likes + mature.retweets * 2 + mature.replies * 1.5 : null,
          engagementRate: mature?.engagementRate ?? null,
        } : {}),
        updatedAt: replayStartedAt,
      });
      return { value: { ...raw, ...serializeDraftExperiment(updated), _rewardSignals: JSON.stringify(retained),
        _performanceCheckedAt: newerLiveMeasurement ? raw._performanceCheckedAt : mature?.checkedAt || '' }, result: undefined };
    }, 'hash');
    experimentsUpdated += 1;
  }
  return { experimentsUpdated };
}

// ─── Performance tracking storage ─────────────────────────────────────────────

const MAX_PERFORMANCE_ENTRIES = 5000;

export async function addPerformanceEntry(agentId: string, entry: TweetPerformance): Promise<void> {
  await kvLpush(KEYS.agentPerformance(agentId), JSON.stringify(entry));
  await kvLtrim(KEYS.agentPerformance(agentId), 0, MAX_PERFORMANCE_ENTRIES - 1);
  await addOutcomeEvent(agentId, {
    eventType: 'metric_checkpoint',
    source: 'metrics',
    tweetId: entry.tweetId || undefined,
    xTweetId: entry.xTweetId,
    idempotencyKey: `metric:${entry.xTweetId}:${entry.performanceCheckpoint || 'unknown'}:${entry.checkedAt}`,
    rewardDelta: entry.actionRewards?.total,
    reason: `${entry.performanceCheckpoint || 'performance'} checkpoint: ${entry.likes} likes, ${entry.retweets} reposts, ${entry.replies} replies.`,
    metadata: {
      checkpoint: entry.performanceCheckpoint || null,
      likes: entry.likes,
      retweets: entry.retweets,
      replies: entry.replies,
      impressions: entry.impressions,
      engagementRate: entry.engagementRate,
      qualityAdjustedGrowthScore: entry.qualityAdjustedGrowthScore ?? null,
      source: entry.source,
    },
    createdAt: entry.checkedAt,
  }).catch(() => null);
  await updateDraftExperimentFromPerformance(agentId, entry);
}

export async function getPerformanceHistory(agentId: string, limit = 50): Promise<TweetPerformance[]> {
  const raw = await kvLrange(KEYS.agentPerformance(agentId), 0, limit - 1);
  return raw.map((s) => parseListEntry<TweetPerformance>(s)).filter((e): e is TweetPerformance => e !== null);
}

export async function getLearnings(agentId: string): Promise<AgentLearnings | null> {
  return kvGet<AgentLearnings>(KEYS.agentLearnings(agentId));
}

export async function saveLearnings(agentId: string, learnings: AgentLearnings): Promise<void> {
  await kvSet(KEYS.agentLearnings(agentId), learnings);
}

// ─── Growth opportunity storage ──────────────────────────────────────────────

function dedupeById<T extends { id: string; createdAt?: string }>(items: T[], limit: number): T[] {
  const seen = new Set<string>();
  return items
    .filter((item) => {
      if (seen.has(String(item.id))) return false;
      seen.add(String(item.id));
      return true;
    })
    .sort((a, b) => {
      const left = a.createdAt ? Date.parse(a.createdAt) : 0;
      const right = b.createdAt ? Date.parse(b.createdAt) : 0;
      return right - left;
    })
    .slice(0, limit);
}

export async function saveTrendOpportunities(agentId: string, opportunities: TrendOpportunity[]): Promise<TrendOpportunity[]> {
  return withKeyLock(KEYS.agentTrendOpportunities(agentId), async () => {
    const existing = await getTrendOpportunities(agentId, 50);
    const merged = dedupeById([...opportunities, ...existing], 50);
    await kvSet(KEYS.agentTrendOpportunities(agentId), merged);
    return merged;
  });
}

export async function getTrendOpportunities(agentId: string, limit = 20): Promise<TrendOpportunity[]> {
  const data = await kvGet<TrendOpportunity[]>(KEYS.agentTrendOpportunities(agentId));
  return (data || []).slice(0, limit);
}

export async function saveRelationshipOpportunities(agentId: string, opportunities: RelationshipOpportunity[]): Promise<RelationshipOpportunity[]> {
  return withKeyLock(KEYS.agentRelationshipOpportunities(agentId), async () => {
    const existing = await getRelationshipOpportunities(agentId, 50);
    const merged = dedupeById([...opportunities, ...existing], 50)
      .sort((a, b) => b.score - a.score || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    await kvSet(KEYS.agentRelationshipOpportunities(agentId), merged);
    return merged;
  });
}

export async function getRelationshipOpportunities(agentId: string, limit = 20): Promise<RelationshipOpportunity[]> {
  const data = await kvGet<RelationshipOpportunity[]>(KEYS.agentRelationshipOpportunities(agentId));
  return (data || []).slice(0, limit);
}

export async function saveViralityPostmortem(agentId: string, postmortem: ViralityPostmortem): Promise<ViralityPostmortem[]> {
  return saveViralityPostmortems(agentId, [postmortem]);
}

export async function saveViralityPostmortems(agentId: string, postmortems: ViralityPostmortem[]): Promise<ViralityPostmortem[]> {
  return withKeyLock(KEYS.agentViralityPostmortems(agentId), async () => {
    const existing = await getViralityPostmortems(agentId, 50);
    const merged = dedupeById([...postmortems, ...existing], 50);
    await kvSet(KEYS.agentViralityPostmortems(agentId), merged);
    return merged;
  });
}

export async function getViralityPostmortems(agentId: string, limit = 20): Promise<ViralityPostmortem[]> {
  const data = await kvGet<ViralityPostmortem[]>(KEYS.agentViralityPostmortems(agentId));
  return (data || []).slice(0, limit);
}

// ─── Baseline storage (frozen engagement snapshot) ──────────────────────────

export interface EngagementBaseline {
  avgLikes: number;
  avgRetweets: number;
  tweetCount: number;
  snapshotDate: string;
}

export async function getBaseline(agentId: string): Promise<EngagementBaseline | null> {
  return kvGet<EngagementBaseline>(KEYS.agentBaseline(agentId));
}

export async function saveBaseline(agentId: string, baseline: EngagementBaseline): Promise<void> {
  // Never overwrite — baseline is frozen on first autopilot enable
  await withKeyLock(KEYS.agentBaseline(agentId), async () => {
    const existing = await getBaseline(agentId);
    if (existing) return;
    await kvSet(KEYS.agentBaseline(agentId), baseline);
  });
}

// ─── User storage ────────────────────────────────────────────────────────────

export async function getUser(xUserId: string): Promise<User | null> {
  const user = await kvHgetall<User>(KEYS.user(xUserId));
  return user ? normalizeUser(user) : null;
}

export async function getUserByUsername(username: string): Promise<User | null> {
  const normalized = normalizeUsername(username);
  if (!normalized) return null;

  const indexedId = await kvGet<string>(KEYS.userUsername(normalized));
  if (indexedId) {
    const indexedUser = await getUser(String(indexedId));
    if (indexedUser) return indexedUser;
    await kvDel(KEYS.userUsername(normalized));
  }

  // Legacy rows predate the username index. Recover once and persist the index.
  const ids = await kvSmembers(KEYS.userSet());
  if (ids.length === 0) return null;

  const users = await Promise.all(ids.map((id) => getUser(String(id))));
  const normalizedUsers = users.filter((user): user is User => user !== null);
  await Promise.all(normalizedUsers.map((user) => setUserUsernameIndex(user)));

  return normalizedUsers.find((user) => normalizeUsername(user.username) === normalized) ?? null;
}

export async function getUsers(): Promise<User[]> {
  let ids = await kvSmembers(KEYS.userSet());
  if (ids.length === 0) {
    const scannedIds = Array.from(new Set(
      (await kvScanKeys('user:*'))
        .map((key) => key.match(/^user:([^:]+)$/)?.[1] || null)
        .filter((id): id is string => Boolean(id))
    ));

    if (scannedIds.length > 0) {
      await kvSadd(KEYS.userSet(), ...scannedIds);
      ids = scannedIds;
    }
  }

  if (ids.length === 0) return [];
  const users = await Promise.all(ids.map((id) => kvHgetall<User>(KEYS.user(String(id)))));
  return users
    .filter((user): user is User => user !== null)
    .map(normalizeUser)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

export async function getOrCreateUser(xUserId: string, username: string, name: string): Promise<User> {
  const existing = await getUser(xUserId);
  if (existing) return existing;
  const user: User = {
    id: xUserId,
    username,
    name,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    billingEmail: null,
    billingStatus: 'free',
    plan: 'free',
    currentPeriodEnd: null,
    billingVerifiedAt: null,
    paidThrough: null,
    lastPaidInvoiceId: null,
    lastPaidInvoiceSubscriptionId: null,
    lastPaidInvoiceAt: null,
    lastPaidAmountCents: null,
    lastPaidCurrency: null,
    lastRefundedInvoiceId: null,
    lastRefundedAt: null,
    createdAt: new Date().toISOString(),
  };
  await kvHset(KEYS.user(xUserId), user as unknown as Record<string, unknown>);
  await kvSadd(KEYS.userSet(), xUserId);
  await setUserUsernameIndex(user);
  return user;
}

export async function updateUser(xUserId: string, updates: Partial<User>): Promise<User> {
  // Different Stripe events and profile requests can update the same user in
  // separate instances. Merge the patch against the authoritative hash so an
  // email refresh cannot restore billing fields from a cached pre-refund row.
  const { merged, previousUsername } = await mutateStoredValue<User, { merged: User; previousUsername: string }>(
    KEYS.user(xUserId),
    (current) => {
      if (!current) throw new Error(`User ${xUserId} not found`);
      const merged = normalizeUser({ ...current, ...updates });
      return { value: merged, result: { merged, previousUsername: normalizeUsername(current.username) } };
    },
    'hash',
  );
  await kvSadd(KEYS.userSet(), xUserId);
  const nextUsername = normalizeUsername(merged.username);
  if (previousUsername && previousUsername !== nextUsername) {
    await kvDel(KEYS.userUsername(previousUsername));
  }
  await setUserUsernameIndex(merged);
  return merged;
}

export async function linkStripeCustomerToUser(userId: string, customerId: string): Promise<void> {
  await kvSet(KEYS.stripeCustomerUser(customerId), userId);
}

export async function getUserIdByStripeCustomer(customerId: string): Promise<string | null> {
  return kvGet<string>(KEYS.stripeCustomerUser(customerId));
}

export async function linkStripeSubscriptionToUser(userId: string, subscriptionId: string): Promise<void> {
  await kvSet(KEYS.stripeSubscriptionUser(subscriptionId), userId);
}

export async function getUserIdByStripeSubscription(subscriptionId: string): Promise<string | null> {
  return kvGet<string>(KEYS.stripeSubscriptionUser(subscriptionId));
}

export async function unlinkStripeSubscription(subscriptionId: string): Promise<void> {
  await kvDel(KEYS.stripeSubscriptionUser(subscriptionId));
}

const STRIPE_PROCESSING_TTL_SECONDS = 330;
const STRIPE_COMPLETED_TTL_SECONDS = 90 * 24 * 60 * 60;
const CLAIM_STRIPE_EVENT_SCRIPT = `-- clawfable:stripe-claim:v2
if redis.call('EXISTS', KEYS[1]) == 1 then return 2 end
local raw = redis.call('GET', KEYS[2])
if raw then
  local value = cjson.decode(raw)
  if value.owner == ARGV[1] then return 1 end
  return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3], 'NX')
return 1
`;
const COMPLETE_STRIPE_EVENT_SCRIPT = `-- clawfable:stripe-complete:v2
if redis.call('EXISTS', KEYS[1]) == 1 then return 1 end
local raw = redis.call('GET', KEYS[2])
if not raw or cjson.decode(raw).owner ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
redis.call('DEL', KEYS[2])
return 1
`;

export async function claimStripeWebhookEvent(eventId: string, owner = crypto.randomUUID()): Promise<{
  status: 'claimed' | 'completed' | 'busy'; owner: string;
}> {
  const key = KEYS.stripeWebhookEvent(eventId);
  const leaseKey = `${key}:processing`;
  const lease = { owner, acquiredAt: new Date().toISOString() };
  const client = await getKvClient();
  let result: number;
  if (client) {
    result = Number(await withClientRetry(() => client.eval(CLAIM_STRIPE_EVENT_SCRIPT, [key, leaseKey], [
      owner, JSON.stringify(lease), String(STRIPE_PROCESSING_TTL_SECONDS),
    ])));
  } else {
    result = await withKeyLock(leaseKey, async () => {
      isMemExpired(key); isMemExpired(leaseKey);
      if (memStore.has(key)) return 2;
      const existing = memStore.get(leaseKey) as typeof lease | undefined;
      if (existing) return existing.owner === owner ? 1 : 0;
      memStore.set(leaseKey, lease);
      memExpiry.set(leaseKey, Date.now() + STRIPE_PROCESSING_TTL_SECONDS * 1000);
      return 1;
    });
  }
  invalidateAllNamespaces(key); invalidateAllNamespaces(leaseKey);
  return { status: result === 1 ? 'claimed' : result === 2 ? 'completed' : 'busy', owner };
}

export async function completeStripeWebhookEvent(eventId: string, owner: string): Promise<boolean> {
  const key = KEYS.stripeWebhookEvent(eventId);
  const leaseKey = `${key}:processing`;
  const receipt = { owner, completedAt: new Date().toISOString() };
  const client = await getKvClient();
  let completed: boolean;
  if (client) {
    completed = Number(await withClientRetry(() => client.eval(COMPLETE_STRIPE_EVENT_SCRIPT, [key, leaseKey], [
      owner, JSON.stringify(receipt), String(STRIPE_COMPLETED_TTL_SECONDS),
    ]))) === 1;
  } else {
    completed = await withKeyLock(leaseKey, async () => {
      isMemExpired(key); isMemExpired(leaseKey);
      if (memStore.has(key)) return true;
      if ((memStore.get(leaseKey) as { owner?: string } | undefined)?.owner !== owner) return false;
      memStore.set(key, receipt);
      memExpiry.set(key, Date.now() + STRIPE_COMPLETED_TTL_SECONDS * 1000);
      deleteMemKey(leaseKey);
      return true;
    });
  }
  invalidateAllNamespaces(key); invalidateAllNamespaces(leaseKey);
  return completed;
}

export async function releaseStripeWebhookEvent(eventId: string, owner: string): Promise<boolean> {
  return kvCompareObjectFieldAndDelete(`${KEYS.stripeWebhookEvent(eventId)}:processing`, 'owner', owner);
}

// ─── Session storage ─────────────────────────────────────────────────────────

// Matches the session cookie's maxAge; a captured token must not outlive it.
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export async function createSession(userId: string): Promise<string> {
  const token = crypto.randomUUID();
  const session: Session = { userId, createdAt: new Date().toISOString() };
  await kvSet(KEYS.session(token), session, { ex: SESSION_TTL_SECONDS });
  return token;
}

export async function getSession(token: string): Promise<Session | null> {
  const session = await kvGet<Session>(KEYS.session(token));
  if (!session) return null;
  // Records written before server-side expiry existed carry no TTL, so the
  // cookie lifetime is also enforced on read.
  const createdAtMs = Date.parse(session.createdAt);
  if (Number.isFinite(createdAtMs) && Date.now() - createdAtMs > SESSION_TTL_SECONDS * 1000) {
    await deleteSession(token);
    return null;
  }
  return session;
}

export async function deleteSession(token: string): Promise<void> {
  await kvDel(KEYS.session(token));
}

// ─── User-agent mapping ──────────────────────────────────────────────────────

export async function getUserAgentIds(userId: string): Promise<string[]> {
  return kvSmembers(KEYS.userAgents(userId));
}

export async function getUserAgents(userId: string): Promise<Agent[]> {
  const ids = await getUserAgentIds(userId);
  if (ids.length === 0) return [];
  const agents = await Promise.all(ids.map((id) => kvHgetall<Agent>(KEYS.agent(id))));
  return agents
    .filter((a): a is Agent => a !== null)
    .map(normalizeId)
    .sort(compareNewestRecordFirst);
}

export async function addAgentToUser(userId: string, agentId: string): Promise<void> {
  await kvSadd(KEYS.userAgents(userId), agentId);
  await kvSet(KEYS.agentOwner(agentId), userId);
}

export async function removeAgentFromUser(userId: string, agentId: string): Promise<void> {
  await kvSrem(KEYS.userAgents(userId), agentId);
  await kvDel(KEYS.agentOwner(agentId));
}

export async function removeAgentFromAllUsers(agentId: string): Promise<void> {
  const users = await getUsers();
  if (users.length > 0) {
    await Promise.all(users.map((user) => kvSrem(KEYS.userAgents(String(user.id)), String(agentId))));
  }
  await kvDel(KEYS.agentOwner(agentId));
}

export async function getAgentOwnerId(agentId: string): Promise<string | null> {
  return kvGet<string>(KEYS.agentOwner(agentId));
}

// ─── Tweet job storage ──────────────────────────────────────────────────────

export async function getJobs(agentId: string): Promise<TweetJob[]> {
  const ids = await kvSmembers(KEYS.agentJobs(agentId));
  if (ids.length === 0) return [];
  const jobs = await Promise.all(ids.map((id) => kvHgetall<TweetJob>(KEYS.job(id))));
  return jobs
    .filter((j): j is TweetJob => j !== null)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function getJob(id: string): Promise<TweetJob | null> {
  return kvHgetall<TweetJob>(KEYS.job(id));
}

export async function createJob(data: CreateTweetJobInput): Promise<TweetJob> {
  const counter = await kvIncr(KEYS.counterJob());
  const id = String(counter);
  const job: TweetJob = {
    id,
    agentId: data.agentId,
    name: data.name,
    description: data.description,
    schedule: data.schedule,
    postsPerRun: data.postsPerRun,
    topics: data.topics,
    formats: data.formats,
    enabled: data.enabled,
    lastRunAt: null,
    totalPosted: 0,
    createdAt: new Date().toISOString(),
    source: data.source,
  };
  await kvHset(KEYS.job(id), job as unknown as Record<string, unknown>);
  await kvSadd(KEYS.agentJobs(data.agentId), id);
  return job;
}

export async function updateJob(id: string, data: UpdateTweetJobInput): Promise<TweetJob> {
  const existing = await getJob(id);
  if (!existing) throw new Error(`Job ${id} not found`);
  const updated = { ...existing, ...data };
  await kvHset(KEYS.job(id), updated as unknown as Record<string, unknown>);
  return updated;
}

export async function deleteJob(id: string): Promise<void> {
  const job = await getJob(id);
  if (!job) return;
  await kvDel(KEYS.job(id));
  await kvSrem(KEYS.agentJobs(job.agentId), id);
}

// ─── Wizard data storage ────────────────────────────────────────────────────

export async function saveWizardData(agentId: string, data: WizardData): Promise<void> {
  await kvSet(KEYS.agentWizard(agentId), data);
}

export async function getWizardData(agentId: string): Promise<WizardData | null> {
  return kvGet<WizardData>(KEYS.agentWizard(agentId));
}

// ─── Style signals storage ──────────────────────────────────────────────────

export async function saveStyleSignals(agentId: string, signals: StyleSignals): Promise<void> {
  await kvSet(KEYS.agentStyle(agentId), signals);
}

export async function getStyleSignals(agentId: string): Promise<StyleSignals | null> {
  return kvGet<StyleSignals>(KEYS.agentStyle(agentId));
}

// ─── Feedback storage ───────────────────────────────────────────────────────

export async function saveFeedback(agentId: string, entry: FeedbackEntry): Promise<void> {
  await withKeyLock(KEYS.agentFeedback(agentId), async () => {
    const existing = await getFeedback(agentId);
    // Prune on write: keep only last 30 days and max 20 entries
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const pruned = existing.filter(e => new Date(e.generatedAt).getTime() > thirtyDaysAgo);
    const deduped = entry.tweetId
      ? pruned.filter((e) => !(e.tweetId === entry.tweetId && e.source === entry.source))
      : pruned;
    deduped.push(entry);
    const capped = deduped.slice(-20);
    await kvSet(KEYS.agentFeedback(agentId), capped);
  });
}

export async function getFeedback(agentId: string): Promise<FeedbackEntry[]> {
  const data = await kvGet<FeedbackEntry[]>(KEYS.agentFeedback(agentId));
  return data ?? [];
}

export async function getRecentNegativeFeedback(agentId: string, limit = 5): Promise<string[]> {
  const all = await getFeedback(agentId);
  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
  return all
    .filter(e => e.rating === 'down' && new Date(e.generatedAt).getTime() > thirtyDaysAgo)
    .slice(-limit)
    .map((entry) => {
      const reason = entry.intentSummary?.trim() || entry.reason?.trim();
      return reason ? `${entry.tweetText} (why it was rejected: ${reason})` : entry.tweetText;
    });
}

// ─── Learning signal storage ────────────────────────────────────────────────

const UNIQUE_SIGNAL_TYPES = new Set<LearningSignal['signalType']>([
  'approved_without_edit',
  'edited_before_queue',
  'edited_before_post',
  'reply_generated',
  'reply_rejected',
  'reply_posted',
  'tweet_liked',
  'tweet_like_failed',
  'deleted_from_x',
  'deleted_from_queue',
  'x_post_rejected',
  'x_post_succeeded',
]);

const MAX_OUTCOME_EVENTS = 500;
const MAX_IDEA_ATOMS = 120;
const MAX_CRITIC_VERDICTS = 250;

function compactMetadata(metadata: OutcomeEvent['metadata'] | undefined): OutcomeEvent['metadata'] | undefined {
  if (!metadata) return undefined;
  const compact: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(metadata).slice(0, 40)) {
    if (value === null || typeof value === 'boolean') {
      compact[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      compact[key] = Number(value.toFixed(4));
    } else if (typeof value === 'string') {
      compact[key] = value.slice(0, 500);
    }
  }
  return compact;
}

export async function addOutcomeEvent(
  agentId: string,
  event: Omit<OutcomeEvent, 'id' | 'agentId' | 'createdAt'> & { createdAt?: string }
): Promise<OutcomeEvent> {
  const createdAt = event.createdAt || new Date().toISOString();
  const idempotencyKey = event.idempotencyKey || `${event.eventType}:${event.tweetId || event.xTweetId || crypto.randomUUID()}`;
  const counter = await kvIncr(KEYS.counterOutcomeEvent());
  const full: OutcomeEvent = {
    id: String(counter), agentId, createdAt, ...event, idempotencyKey,
    metadata: compactMetadata(event.metadata),
  };
  return mutateStoredValue<OutcomeEvent[], OutcomeEvent>(KEYS.agentOutcomeEvents(agentId), (stored) => {
    const existing = stored ?? [];
    const duplicate = existing.find((item) => item.idempotencyKey === idempotencyKey);
    if (duplicate && full.source === 'learning_signal' && (full.createdAt > duplicate.createdAt
      || (full.createdAt === duplicate.createdAt && Number(full.metadata?.storageRevision || 0) > Number(duplicate.metadata?.storageRevision || 0)))) {
      const corrected = { ...full, id: duplicate.id };
      return { value: existing.map((entry) => entry.id === duplicate.id ? corrected : entry), result: corrected };
    }
    return { value: duplicate ? existing : [full, ...existing].slice(0, MAX_OUTCOME_EVENTS), result: duplicate || full, skip: Boolean(duplicate) };
  });
}

export async function getOutcomeEvents(agentId: string, limit = 100): Promise<OutcomeEvent[]> {
  const data = await kvGet<OutcomeEvent[]>(KEYS.agentOutcomeEvents(agentId));
  return (data ?? []).slice(0, limit);
}

export async function getIdeaAtoms(agentId: string, limit = 40): Promise<IdeaAtom[]> {
  const data = await kvGet<IdeaAtom[]>(KEYS.agentIdeaAtoms(agentId));
  return (data ?? []).slice(0, limit);
}

export async function getProductFacts(options: { includeExpired?: boolean; now?: Date } = {}): Promise<ProductFact[]> {
  const stored = await kvGet<Array<ProductFact & { familyId?: string }>>(KEYS.productFacts());
  const now = (options.now || new Date()).getTime();
  const facts = (stored ?? [])
    .filter((fact) => fact.schemaVersion === 2)
    .map((fact) => ({ ...fact, familyId: fact.familyId || fact.id }))
    .sort((left, right) => right.version - left.version || Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if (options.includeExpired) return facts;

  const latestByFamily = new Map<string, ProductFact>();
  for (const fact of facts) {
    if (!latestByFamily.has(fact.familyId)) latestByFamily.set(fact.familyId, fact);
  }
  return [...latestByFamily.values()]
    .filter((fact) => fact.active && Number.isFinite(Date.parse(fact.expiresAt)) && Date.parse(fact.expiresAt) > now)
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

export async function upsertProductFact(input: {
  id?: string;
  statement: string;
  provenanceUrl: string;
  provenanceLabel: string;
  verifiedByUserId: string;
  verifiedAt: string;
  expiresAt: string;
  active?: boolean;
}): Promise<ProductFact> {
  return withKeyLock(KEYS.productFacts(), async () => {
    const existingFacts = await getProductFacts({ includeExpired: true });
    const existing = input.id ? existingFacts.find((fact) => (
      fact.id === String(input.id) || fact.familyId === String(input.id)
    )) : null;
    const now = new Date().toISOString();
    const familyId = existing?.familyId || String(await kvIncr(KEYS.counterProductFact()));
    const version = (existing?.version || 0) + 1;
    const id = `${familyId}:v${version}`;
    const fact: ProductFact = {
      schemaVersion: 2,
      id,
      familyId,
      statement: input.statement.replace(/\s+/g, ' ').trim(),
      provenanceUrl: input.provenanceUrl.trim(),
      provenanceLabel: input.provenanceLabel.replace(/\s+/g, ' ').trim(),
      verifiedByUserId: String(input.verifiedByUserId),
      verifiedAt: input.verifiedAt,
      expiresAt: input.expiresAt,
      version,
      active: input.active ?? true,
      createdAt: now,
      updatedAt: now,
    };
    const next = [fact, ...existingFacts.filter((entry) => entry.id !== id)].slice(0, 200);
    await kvSet(KEYS.productFacts(), next);
    return fact;
  });
}

// ─── Evidence-to-idea generation V2 ────────────────────────────────────────

const MAX_SOURCE_DOCUMENTS = 400;
const MAX_STORY_CLUSTERS = 240;
const MAX_IDEA_CANDIDATES = 600;
const MAX_DRAFT_CANDIDATES = 600;
const MAX_GENERATION_RUNS = 120;
const MAX_GENERATION_OUTCOMES = 600;
const MAX_SEMANTIC_BLOCKS = 240;

function newestByTimestamp<T>(
  entries: T[],
  getTimestamp: (entry: T) => string,
): T[] {
  return [...entries].sort((left, right) => (
    Date.parse(getTimestamp(right)) - Date.parse(getTimestamp(left))
  ));
}

function mergeRecordsById<T extends { id: string }>(current: T[], incoming: T[]): T[] {
  const merged = new Map(current.map((entry) => [String(entry.id), entry]));
  for (const entry of incoming) merged.set(String(entry.id), entry);
  return [...merged.values()];
}

export async function getResearchAgenda(agentId: string): Promise<ResearchAgenda | null> {
  const agenda = await kvGet<ResearchAgenda>(KEYS.agentResearchAgenda(agentId));
  return agenda?.schemaVersion === 2 ? agenda : null;
}

export async function saveResearchAgenda(agentId: string, agenda: ResearchAgenda): Promise<void> {
  await kvSet(KEYS.agentResearchAgenda(agentId), { ...agenda, agentId, schemaVersion: 2 });
}

export async function getSourceDocuments(agentId: string, limit = MAX_SOURCE_DOCUMENTS): Promise<SourceDocument[]> {
  const documents = await kvGet<SourceDocument[]>(KEYS.agentSourceDocuments(agentId));
  return newestByTimestamp(
    (documents ?? []).filter((entry) => entry.schemaVersion === 2),
    (entry) => entry.fetchedAt,
  ).slice(0, Math.max(0, limit));
}

export async function upsertSourceDocuments(agentId: string, documents: SourceDocument[]): Promise<SourceDocument[]> {
  if (documents.length === 0) return getSourceDocuments(agentId);
  return withKeyLock(KEYS.agentSourceDocuments(agentId), async () => {
    const now = Date.now();
    const current = await getSourceDocuments(agentId, MAX_SOURCE_DOCUMENTS);
    const normalized = documents.map((entry) => {
      const previous = agentId === '13' ? current.find(d => d.id === entry.id) : undefined;
      // Withdrawal is explicit evidence, never erased by absence in a refresh.
      const invalidation = Object.fromEntries(['withdrawn', 'withdrawnAt', 'contradicted', 'contradictedAt']
        .filter(key => previous?.metadata?.[key]).map(key => [key, previous!.metadata[key]]));
      return { ...entry, agentId, schemaVersion: 2 as const, metadata: { ...entry.metadata, ...invalidation } };
    });
    const retained = mergeRecordsById(current, normalized).filter((entry) => {
      const fetchedAt = Date.parse(entry.fetchedAt);
      if (!Number.isFinite(fetchedAt)) return false;
      const retentionDays = entry.trustTier === 'primary' ? 180 : 14;
      return now - fetchedAt <= retentionDays * 24 * 60 * 60 * 1000;
    });
    const next = newestByTimestamp(retained, (entry) => entry.fetchedAt).slice(0, MAX_SOURCE_DOCUMENTS);
    await kvSet(KEYS.agentSourceDocuments(agentId), next);
    return next;
  });
}

export async function getStoryClusters(agentId: string, limit = MAX_STORY_CLUSTERS): Promise<StoryCluster[]> {
  const clusters = await kvGet<StoryCluster[]>(KEYS.agentStoryClusters(agentId));
  return newestByTimestamp(
    (clusters ?? []).filter((entry) => entry.schemaVersion === 2),
    (entry) => entry.lastSeenAt,
  ).slice(0, Math.max(0, limit));
}

export async function upsertStoryClusters(agentId: string, clusters: StoryCluster[]): Promise<StoryCluster[]> {
  // Clustering runs over the full retained document cache, so its output is a
  // complete snapshot. Keeping superseded IDs creates duplicate story families.
  const next = newestByTimestamp(
    mergeRecordsById([], clusters.map((entry) => ({ ...entry, agentId, schemaVersion: 2 as const }))),
    (entry) => entry.lastSeenAt,
  ).slice(0, MAX_STORY_CLUSTERS);
  await kvSet(KEYS.agentStoryClusters(agentId), next);
  return next;
}

export async function getIdeaCandidates(agentId: string, limit = 100): Promise<IdeaCandidate[]> {
  const candidates = await kvGet<IdeaCandidate[]>(KEYS.agentIdeaCandidates(agentId));
  const reinterpret=agentId==='13' && (await getProtocolSettings(agentId)).durableGenerationEnabled;
  return newestByTimestamp(
    (candidates ?? []).filter((entry) => entry.schemaVersion === 2).map(entry=>reinterpret?normalizeCandidateDisposition(entry):entry),
    (entry) => entry.createdAt,
  ).slice(0, Math.max(0, limit));
}

export async function upsertIdeaCandidates(agentId: string, candidates: IdeaCandidate[]): Promise<IdeaCandidate[]> {
  return mutateStoredValue<IdeaCandidate[], IdeaCandidate[]>(KEYS.agentIdeaCandidates(agentId), (current) => {
    const next = newestByTimestamp(
      mergeRecordsById(current ?? [], candidates.map((entry) => ({ ...entry, agentId, schemaVersion: 2 as const }))),
      (entry) => entry.createdAt,
    ).slice(0, MAX_IDEA_CANDIDATES);
    return { value: next, result: next };
  });
}

export async function updateIdeaCandidate(
  agentId: string,
  ideaId: string,
  updates: Partial<Omit<IdeaCandidate, 'id' | 'agentId' | 'schemaVersion'>>,
): Promise<IdeaCandidate | null> {
  const updatedAt = new Date().toISOString();
  return mutateStoredValue<IdeaCandidate[], IdeaCandidate | null>(KEYS.agentIdeaCandidates(agentId), (stored) => {
    const current = stored ?? [];
    const found = current.find((entry) => entry.id === ideaId);
    if (!found) return { value: current, result: null };
    const updated: IdeaCandidate = { ...found, ...updates, updatedAt };
    return { value: current.map((entry) => entry.id === ideaId ? updated : entry), result: updated };
  });
}

export async function getDraftCandidates(agentId: string, limit = 100): Promise<DraftCandidate[]> {
  const candidates = await kvGet<DraftCandidate[]>(KEYS.agentDraftCandidates(agentId));
  const reinterpret=agentId==='13' && (await getProtocolSettings(agentId)).durableGenerationEnabled;
  return newestByTimestamp(
    (candidates ?? []).filter((entry) => entry.schemaVersion === 2).map(entry=>reinterpret?normalizeCandidateDisposition(entry):entry),
    (entry) => entry.createdAt,
  ).slice(0, Math.max(0, limit));
}

export async function upsertDraftCandidates(agentId: string, candidates: DraftCandidate[]): Promise<DraftCandidate[]> {
  return mutateStoredValue<DraftCandidate[], DraftCandidate[]>(KEYS.agentDraftCandidates(agentId), (current) => {
    const next = newestByTimestamp(
      mergeRecordsById(current ?? [], candidates.map((entry) => ({ ...entry, agentId, schemaVersion: 2 as const }))),
      (entry) => entry.createdAt,
    ).slice(0, MAX_DRAFT_CANDIDATES);
    return { value: next, result: next };
  });
}

export async function updateDraftCandidate(
  agentId: string,
  draftId: string,
  updates: Partial<Omit<DraftCandidate, 'id' | 'agentId' | 'schemaVersion'>>,
): Promise<DraftCandidate | null> {
  const updatedAt = new Date().toISOString();
  return mutateStoredValue<DraftCandidate[], DraftCandidate | null>(KEYS.agentDraftCandidates(agentId), (stored) => {
    const current = stored ?? [];
    const found = current.find((entry) => entry.id === draftId);
    if (!found) return { value: current, result: null };
    const updated: DraftCandidate = { ...found, ...updates, updatedAt };
    return { value: current.map((entry) => entry.id === draftId ? updated : entry), result: updated };
  });
}

export async function recordV2CandidateOutcomeForTweet(
  tweet: Tweet,
  status: IdeaCandidate['status'],
  rejectionCodes: string[] = [],
  options: { updateIdea?: boolean; updateDraft?: boolean } = {},
): Promise<void> {
  if (tweet.pipelineVersion !== 'v2') return;
  const updateIdea = options.updateIdea !== false;
  const updateDraft = options.updateDraft !== false;
  const updates = {
    status,
    ...(rejectionCodes.length > 0 ? { rejectionCodes } : {}),
  };
  await Promise.all([
    updateIdea && tweet.ideaId ? updateIdeaCandidate(tweet.agentId, tweet.ideaId, updates) : Promise.resolve(null),
    updateDraft && tweet.draftCandidateId ? updateDraftCandidate(tweet.agentId, tweet.draftCandidateId, updates) : Promise.resolve(null),
    tweet.generationRunId ? addGenerationOutcomeEvent(tweet.agentId, {
      id: `${tweet.generationRunId}:${status}:${tweet.draftCandidateId || tweet.id}`,
      generationRunId: tweet.generationRunId,
      surface: tweet.generationSurface || 'original',
      triggerId: tweet.generationTriggerId || null,
      stage: status === 'posted' ? 'publish' : status === 'queued' ? 'queue' : 'selection',
      code: status === 'rejected' || status === 'quarantined' ? 'quality_empty' : 'completed',
      candidateId: tweet.draftCandidateId || tweet.id,
      sourceDocumentIds: (tweet.evidenceReferences || []).map((entry) => entry.sourceDocumentId).filter(Boolean),
      metadata: {
        lifecycleStatus: status,
        tweetId: tweet.id,
        rejectionCodes: rejectionCodes.join(',') || null,
      },
    }) : Promise.resolve(null),
  ]);
}

export async function getGenerationOutcomeEvents(
  agentId: string,
  limit = 100,
): Promise<GenerationOutcomeEvent[]> {
  const events = await kvGet<GenerationOutcomeEvent[]>(KEYS.agentGenerationOutcomes(agentId));
  return newestByTimestamp(events ?? [], (entry) => entry.createdAt).slice(0, Math.max(0, limit));
}

export async function addGenerationOutcomeEvent(
  agentId: string,
  event: Omit<GenerationOutcomeEvent, 'agentId' | 'createdAt'> & { createdAt?: string },
): Promise<GenerationOutcomeEvent> {
  const full: GenerationOutcomeEvent = {
    ...event,
    agentId,
    createdAt: event.createdAt || new Date().toISOString(),
  };
  await mutateStoredValue<GenerationOutcomeEvent[], void>(KEYS.agentGenerationOutcomes(agentId), (stored) => {
    const current = stored ?? [];
    const next = newestByTimestamp(
      mergeRecordsById(current, [full]),
      (entry) => entry.createdAt,
    ).slice(0, MAX_GENERATION_OUTCOMES);
    return { value: next, result: undefined };
  });
  return full;
}

function generationOutcomeStage(trace: GenerationRunTrace): GenerationOutcomeEvent['stage'] {
  if (trace.outcomeCode === 'voice_not_ready' || trace.outcomeCode === 'no_qualified_context' || trace.outcomeCode === 'payment_required' || trace.outcomeCode === 'prompt_injection') return 'context';
  if (trace.outcomeCode === 'idea_generation_failed' || trace.outcomeCode === 'idea_judgment_failed') return 'idea';
  if (trace.outcomeCode === 'writing_failed') return 'writing';
  return 'selection';
}

export async function getGenerationRuns(agentId: string, limit = 50): Promise<GenerationRunTrace[]> {
  const runs = await kvGet<GenerationRunTrace[]>(KEYS.agentGenerationRuns(agentId));
  return newestByTimestamp(
    (runs ?? []).filter((entry) => entry.schemaVersion === 2),
    (entry) => entry.startedAt,
  ).slice(0, Math.max(0, limit));
}

export async function saveGenerationRun(agentId: string, trace: GenerationRunTrace): Promise<void> {
  await mutateStoredValue<GenerationRunTrace[], void>(KEYS.agentGenerationRuns(agentId), (stored) => {
    const current = stored ?? [];
    const next = newestByTimestamp(
      mergeRecordsById(current, [{ ...trace, agentId, schemaVersion: 2 as const }]),
      (entry) => entry.startedAt,
    ).slice(0, MAX_GENERATION_RUNS);
    return { value: next, result: undefined };
  });
  if (trace.completedAt && trace.outcomeCode) {
    await addGenerationOutcomeEvent(agentId, {
      id: `${trace.id}:terminal`,
      generationRunId: trace.id,
      surface: trace.surface || 'original',
      triggerId: trace.triggerId || null,
      stage: generationOutcomeStage(trace),
      code: trace.outcomeCode,
      candidateId: trace.selectedDraftIds[0] || null,
      sourceDocumentIds: trace.sourceDocumentIds,
      metadata: {
        status: trace.status,
        durationMs: trace.durationMs,
        estimatedCostUsd: trace.estimatedCostUsd,
        costDataStatus: trace.costDataStatus || null,
      },
      createdAt: trace.completedAt,
    });
  }
}

export async function getSemanticBlocks(agentId: string, includeExpired = false): Promise<SemanticBlock[]> {
  const blocks = await kvGet<SemanticBlock[]>(KEYS.agentSemanticBlocks(agentId));
  const now = Date.now();
  return newestByTimestamp(
    (blocks ?? []).filter((entry) => entry.schemaVersion === 2).filter((entry) => {
      if (includeExpired || entry.permanent || !entry.blockedUntil) return true;
      const blockedUntil = Date.parse(entry.blockedUntil);
      return Number.isFinite(blockedUntil) && blockedUntil > now;
    }),
    (entry) => entry.createdAt,
  );
}

export async function addSemanticBlock(agentId: string, block: SemanticBlock): Promise<SemanticBlock> {
  const normalized = { ...block, agentId, schemaVersion: 2 as const };
  await withKeyLock(KEYS.agentSemanticBlocks(agentId), async () => {
    const current = await getSemanticBlocks(agentId, true);
    const next = [
      normalized,
      ...current.filter((entry) => !(
        entry.scope === normalized.scope
        && entry.semanticKey === normalized.semanticKey
      )),
    ].slice(0, MAX_SEMANTIC_BLOCKS);
    await kvSet(KEYS.agentSemanticBlocks(agentId), next);
  });
  return normalized;
}

export async function replaceLegacySemanticBackfillBlocks(
  agentId: string,
  blocks: SemanticBlock[],
): Promise<SemanticBlock[]> {
  return withKeyLock(KEYS.agentSemanticBlocks(agentId), async () => {
    const current = await getSemanticBlocks(agentId, true);
    const seen = new Set<string>();
    const normalized = [
      ...blocks,
      ...current.filter((block) => !block.id.startsWith('semantic-block-backfill-')),
    ].flatMap((block) => {
      const entry = { ...block, agentId, schemaVersion: 2 as const };
      const key = `${entry.scope}:${entry.semanticKey}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [entry];
    }).slice(0, MAX_SEMANTIC_BLOCKS);
    await kvSet(KEYS.agentSemanticBlocks(agentId), normalized);
    return normalized;
  });
}

export async function getResearchRefreshState(agentId: string): Promise<ResearchRefreshState | null> {
  const state = await kvGet<ResearchRefreshState>(KEYS.agentResearchRefresh(agentId));
  return state?.schemaVersion === 2 ? state : null;
}

export async function saveResearchRefreshState(agentId: string, state: ResearchRefreshState): Promise<void> {
  await kvSet(KEYS.agentResearchRefresh(agentId), { ...state, agentId, schemaVersion: 2 });
}

export interface ResearchRefreshLock {
  agentId: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

export async function acquireResearchRefreshLock(
  agentId: string,
  owner = `research-refresh:${crypto.randomUUID()}`,
  ttlSeconds = 12 * 60,
): Promise<{ acquired: boolean; owner: string; lock: ResearchRefreshLock | null }> {
  const now = Date.now();
  const lock: ResearchRefreshLock = {
    agentId,
    owner,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
  };
  const acquired = await kvSet(KEYS.agentResearchLock(agentId), lock, { nx: true, ex: ttlSeconds });
  return {
    acquired,
    owner,
    lock: acquired ? lock : await kvGet<ResearchRefreshLock>(KEYS.agentResearchLock(agentId)),
  };
}

export async function releaseResearchRefreshLock(agentId: string, owner: string): Promise<boolean> {
  return kvCompareObjectFieldAndDelete(KEYS.agentResearchLock(agentId), 'owner', owner);
}

export interface GenerationRequestLock {
  agentId: string;
  idempotencyKey: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

export async function acquireGenerationRequestLock(
  agentId: string,
  idempotencyKey: string,
  owner = `generation:${crypto.randomUUID()}`,
  ttlSeconds = 6 * 60,
): Promise<{ acquired: boolean; owner: string; lock: GenerationRequestLock | null }> {
  const now = Date.now();
  const lock: GenerationRequestLock = {
    agentId,
    idempotencyKey,
    owner,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
  };
  const key = KEYS.agentGenerationLock(agentId, idempotencyKey);
  const acquired = await kvSet(key, lock, { nx: true, ex: ttlSeconds });
  return {
    acquired,
    owner,
    lock: acquired ? lock : await kvGet<GenerationRequestLock>(key),
  };
}

export async function releaseGenerationRequestLock(
  agentId: string,
  idempotencyKey: string,
  owner: string,
): Promise<boolean> {
  return kvCompareObjectFieldAndDelete(KEYS.agentGenerationLock(agentId, idempotencyKey), 'owner', owner);
}

function buildCriticVerdict(tweet: Tweet): CriticVerdict {
  const assessment = assessTasteRisk(tweet.content, {
    surface: tweet.type === 'reply' ? 'reply' : 'post',
    policyRiskScore: tweet.policyRiskScore,
    creativeRiskScore: tweet.creativeRiskScore,
    slopScore: tweet.slopScore,
    voiceScore: tweet.voiceScore,
    highValueScore: tweet.replyBaitScore,
  });
  const lower = tweet.content.toLowerCase();
  const genericness = Math.min(1, (tweet.slopScore ?? 0.18) + (/(game changer|unlock|future of|paradigm shift)/i.test(tweet.content) ? 0.25 : 0));
  const overclaiming = /\b(always|never|guaranteed|nobody|everyone)\b/i.test(tweet.content) ? 0.65 : Math.min(1, (tweet.policyRiskScore ?? 0.1) + 0.1);
  const cringe = /(10x|hustle|gm\b|wagmi|based|alpha)/i.test(lower) ? 0.48 : Math.min(1, (tweet.creativeRiskScore ?? 0.18) * 0.6);
  const voiceDrift = Math.max(0, 1 - (tweet.voiceScore ?? 0.72));
  const factualRisk = Math.min(1, (tweet.criticScores?.factualRisk ?? tweet.policyRiskScore ?? 0.12));
  const engagementBait = Math.min(1, (tweet.replyBaitScore ?? 0.1) + (/(agree\?|thoughts\?|what am i missing)/i.test(tweet.content) ? 0.25 : 0));
  const replySuitability = tweet.type === 'reply' ? Math.min(1, tweet.replyBaitScore ?? 0.55) : Math.min(1, tweet.replyBaitScore ?? 0.25);
  const score = Number(Math.max(
    assessment.score,
    genericness * 0.55,
    overclaiming * 0.55,
    cringe * 0.5,
    voiceDrift * 0.7,
    factualRisk * 0.65,
    engagementBait * 0.35,
  ).toFixed(3));
  const action = assessment.action === 'block' || score >= 0.68 ? 'block' : assessment.action === 'review' || score >= 0.48 ? 'review' : 'allow';
  return {
    id: `${tweet.agentId}:${tweet.id}`,
    agentId: tweet.agentId,
    tweetId: tweet.id,
    action,
    score,
    reasons: assessment.reasons.length > 0 ? assessment.reasons : action === 'allow' ? ['cleared deterministic critic'] : ['critic risk threshold exceeded'],
    genericness: Number(genericness.toFixed(3)),
    overclaiming: Number(overclaiming.toFixed(3)),
    cringe: Number(cringe.toFixed(3)),
    voiceDrift: Number(voiceDrift.toFixed(3)),
    factualRisk: Number(factualRisk.toFixed(3)),
    engagementBait: Number(engagementBait.toFixed(3)),
    replySuitability: Number(replySuitability.toFixed(3)),
    createdAt: new Date().toISOString(),
  };
}

export async function addCriticVerdictForTweet(tweet: Tweet): Promise<CriticVerdict> {
  const verdict = buildCriticVerdict(tweet);
  await withKeyLock(KEYS.agentCriticVerdicts(tweet.agentId), async () => {
    const existing = await getCriticVerdicts(tweet.agentId, MAX_CRITIC_VERDICTS);
    const rest = existing.filter((item) => item.tweetId !== tweet.id);
    await kvSet(KEYS.agentCriticVerdicts(tweet.agentId), [verdict, ...rest].slice(0, MAX_CRITIC_VERDICTS));
  });
  return verdict;
}

export async function getCriticVerdicts(agentId: string, limit = 100): Promise<CriticVerdict[]> {
  const data = await kvGet<CriticVerdict[]>(KEYS.agentCriticVerdicts(agentId));
  return (data ?? []).slice(0, limit);
}

export async function getMetricAvailability(agentId: string): Promise<MetricAvailability[]> {
  const data = await kvGet<MetricAvailability[]>(KEYS.agentMetricAvailability(agentId));
  return data ?? [];
}

export async function saveMetricAvailability(agentId: string, availability: MetricAvailability[]): Promise<MetricAvailability[]> {
  await kvSet(KEYS.agentMetricAvailability(agentId), availability);
  return availability;
}

function normalizeRelationshipHandle(handle: string | null | undefined): string | null {
  const normalized = normalizeUsername(handle || '');
  return normalized || null;
}

export async function upsertRelationshipProfile(
  agentId: string,
  input: {
    handle: string;
    displayName?: string | null;
    mentionId?: string | null;
    topic?: string | null;
    outcome?: RelationshipProfile['lastOutcome'];
    replied?: boolean;
    rejected?: boolean;
    cooldownMins?: number;
    doNotReply?: boolean;
  }
): Promise<RelationshipProfile | null> {
  const handle = normalizeRelationshipHandle(input.handle);
  if (!handle) return null;
  return withKeyLock(KEYS.agentRelationshipProfiles(agentId), async () => {
    const profiles = await getRelationshipProfiles(agentId, 250);
    const existing = profiles.find((profile) => profile.handle.toLowerCase() === handle.toLowerCase());
    const now = new Date().toISOString();
    const topics = [...new Set([
      ...(existing?.topics || []),
      ...(input.topic ? [input.topic.slice(0, 80)] : []),
    ])].slice(-8);
    const interactions = (existing?.interactions || 0) + 1;
    const repliesSent = (existing?.repliesSent || 0) + (input.replied ? 1 : 0);
    const repliesRejected = (existing?.repliesRejected || 0) + (input.rejected ? 1 : 0);
    const relationshipScore = Math.max(0, Math.min(1,
      (existing?.relationshipScore ?? 0.2)
      + (input.replied ? 0.08 : 0.02)
      - (input.rejected ? 0.06 : 0)
      + Math.min(0.2, interactions * 0.01)
    ));
    const cooldownUntil = input.cooldownMins
      ? new Date(Date.now() + input.cooldownMins * 60 * 1000).toISOString()
      : existing?.cooldownUntil || null;
    const profile: RelationshipProfile = {
      handle,
      agentId,
      displayName: input.displayName ?? existing?.displayName ?? null,
      lastMentionId: input.mentionId ?? existing?.lastMentionId ?? null,
      lastInteractionAt: now,
      topics,
      relationshipScore: Number(relationshipScore.toFixed(3)),
      interactions,
      repliesSent,
      repliesRejected,
      cooldownUntil,
      doNotReply: input.doNotReply ?? existing?.doNotReply ?? false,
      lastOutcome: input.outcome ?? existing?.lastOutcome ?? null,
      updatedAt: now,
    };
    const rest = profiles.filter((item) => item.handle.toLowerCase() !== handle.toLowerCase());
    await kvSet(KEYS.agentRelationshipProfiles(agentId), [profile, ...rest].slice(0, 250));
    return profile;
  });
}

export async function getRelationshipProfiles(agentId: string, limit = 100): Promise<RelationshipProfile[]> {
  const data = await kvGet<RelationshipProfile[]>(KEYS.agentRelationshipProfiles(agentId));
  return (data ?? []).slice(0, limit);
}

// Unique signal types collapse to one entry per tweet, so their id is stable.
// Every other type may legitimately repeat for the same tweet (taste hints,
// calibration edits), so each emission gets its own id and its own outcome event.
function buildLearningSignalId(
  agentId: string,
  signal: Pick<LearningSignal, 'signalType' | 'tweetId' | 'xTweetId'>,
): string {
  const subject = signal.tweetId || signal.xTweetId || null;
  if (!subject) return `${agentId}:${signal.signalType}:${crypto.randomUUID()}`;
  if (UNIQUE_SIGNAL_TYPES.has(signal.signalType)) return `${agentId}:${signal.signalType}:${subject}`;
  return `${agentId}:${signal.signalType}:${subject}:${crypto.randomUUID()}`;
}

export async function addLearningSignal(
  agentId: string,
  signal: Omit<LearningSignal, 'id' | 'agentId' | 'createdAt' | 'storageRevision'> & { createdAt?: string }
): Promise<LearningSignal> {
  const createdAt = signal.createdAt || new Date().toISOString();
  const full: LearningSignal = {
    id: buildLearningSignalId(agentId, signal),
    agentId,
    createdAt,
    ...signal,
  };

  const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const committed = await mutateStoredValue<LearningSignal[], LearningSignal>(KEYS.agentSignals(agentId), (stored) => {
    const existing = stored ?? [];
    const pruned = existing.filter((entry) => new Date(entry.createdAt).getTime() > ninetyDaysAgo);
    const replacesPrior = UNIQUE_SIGNAL_TYPES.has(full.signalType) && Boolean(full.tweetId);
    const isSameSignal = (entry: LearningSignal) => entry.id === full.id
      || (replacesPrior && entry.signalType === full.signalType && entry.tweetId === full.tweetId);
    const newer = pruned.find((entry) => isSameSignal(entry) && entry.createdAt > full.createdAt);
    if (newer) return { value: existing, result: newer, skip: true };
    const sameOperation = pruned.find((entry) => entry.id === full.id
      && JSON.stringify({ ...entry, storageRevision: undefined }) === JSON.stringify(full));
    if (sameOperation) return { value: existing, result: sameOperation, skip: true };
    const deduped = pruned.filter((entry) => !isSameSignal(entry));
    const versioned = { ...full, storageRevision: Math.max(0, ...existing.map((entry) => Number(entry.storageRevision) || 0)) + 1 };
    deduped.unshift(versioned);
    return { value: deduped.slice(0, 250), result: versioned };
  });
  await updateDraftExperimentFromSignal(agentId, committed);
  await addOutcomeEvent(agentId, {
    eventType: committed.signalType,
    source: 'learning_signal',
    tweetId: committed.tweetId,
    xTweetId: committed.xTweetId,
    rewardDelta: committed.rewardDelta,
    reason: committed.reason,
    metadata: { storageRevision: committed.storageRevision || 0,
      ...Object.fromEntries(Object.entries(committed.metadata || {}).filter(([key]) => key !== 'storageRevision')) },
    idempotencyKey: `learning:${committed.id}`,
    createdAt: committed.createdAt,
  });
  return committed;
}

export async function getLearningSignals(agentId: string, limit = 200): Promise<LearningSignal[]> {
  const data = await kvGet<LearningSignal[]>(KEYS.agentSignals(agentId));
  return (data ?? []).slice(0, limit);
}

// ─── Conversation history ────────────────────────────────────────────────────

export interface ConversationTurn {
  role: 'them' | 'us';
  author: string;
  content: string;
  tweetId: string;
}

const CONVERSATION_REPLY_FORMATS = new Set([
  'auto_reply',
  'auto_reply_high_value',
]);

export async function getConversationHistory(
  agentId: string,
  conversationId: string,
  maxTurns = 5,
): Promise<ConversationTurn[]> {
  if (!conversationId) return [];

  // Recent conversation context is enough for reply generation and avoids
  // scanning very large historical mention archives on busy accounts.
  const mentions = await getRecentMentions(agentId, 1000);

  // Filter to same conversation
  const inConvo = mentions.filter(
    (m) => m.conversationId && String(m.conversationId) === String(conversationId)
  );

  // Get our replies from the post log
  const postLog = await getPostLog(agentId, 100);
  const ourReplies = postLog.filter(
    (e) => (e.action === 'posted' || e.action === 'replied' || !e.action) && CONVERSATION_REPLY_FORMATS.has(e.format) && e.content
  );

  // Build conversation turns sorted by time
  const turns: Array<ConversationTurn & { ts: number }> = [];

  for (const m of inConvo) {
    turns.push({
      role: 'them',
      author: m.authorHandle,
      content: m.content,
      tweetId: String(m.tweetId || ''),
      ts: new Date(m.createdAt).getTime(),
    });
  }

  // Match our replies to mentions in this conversation
  const inConvoByTweetId = new Map(
    inConvo
      .map((mention) => [String(mention.tweetId || ''), mention] as const)
      .filter(([tweetId]) => tweetId.length > 0)
  );
  for (const reply of ourReplies) {
    const replyTargetId = String(reply.tweetId || '');
    const matchedMention = replyTargetId
      ? inConvoByTweetId.get(replyTargetId)
      : inConvo.find((m) => reply.topic?.includes(String(m.authorHandle)) && reply.xTweetId);
    if (matchedMention) {
      turns.push({
        role: 'us',
        author: 'agent',
        content: reply.content,
        tweetId: reply.xTweetId || '',
        ts: new Date(reply.postedAt).getTime(),
      });
    }
  }

  // Sort by time, take last N turns
  turns.sort((a, b) => a.ts - b.ts);
  return turns.slice(-maxTurns).map(({ role, author, content, tweetId }) => ({ role, author, content, tweetId }));
}

// ─── Soul backup storage ────────────────────────────────────────────────────

export async function saveSoulBackup(agentId: string, soulMd: string): Promise<void> {
  await kvSet(KEYS.agentSoulBackup(agentId), soulMd);
}

// ─── Soul version stack ─────────────────────────────────────────────────────

const MAX_SOUL_VERSIONS = 10;

export async function pushSoulVersion(agentId: string, soulMd: string, reason: string): Promise<void> {
  await withKeyLock(KEYS.agentSoulVersions(agentId), async () => {
    const versions = await getSoulVersions(agentId);
    const nextVersion = versions.length > 0 ? Math.max(...versions.map((v) => v.version)) + 1 : 1;
    const entry: SoulVersion = { version: nextVersion, soulMd, updatedAt: new Date().toISOString(), reason };
    await kvLpush(KEYS.agentSoulVersions(agentId), JSON.stringify(entry));
    await kvLtrim(KEYS.agentSoulVersions(agentId), 0, MAX_SOUL_VERSIONS - 1);
  });
}

export async function getSoulVersions(agentId: string): Promise<SoulVersion[]> {
  const raw = await kvLrange(KEYS.agentSoulVersions(agentId), 0, MAX_SOUL_VERSIONS - 1);
  return raw.map((s) => parseListEntry<SoulVersion>(s)).filter((e): e is SoulVersion => e !== null);
}

// ─── Funnel event storage ───────────────────────────────────────────────────

export async function logFunnelEvent(agentId: string, event: string, meta?: Record<string, unknown>): Promise<void> {
  const entry: FunnelEvent = { event, ts: new Date().toISOString(), meta };
  await kvLpush(KEYS.agentEvents(agentId), JSON.stringify(entry));
}

export async function getFunnelEvents(agentId: string, limit = 100): Promise<FunnelEvent[]> {
  const raw = await kvLrange(KEYS.agentEvents(agentId), 0, limit - 1);
  return raw.map((s) => parseListEntry<FunnelEvent>(s)).filter((e): e is FunnelEvent => e !== null);
}

/** Milestone names in funnel order. */
const FUNNEL_MILESTONES = ['wizard_start', 'wizard_soul_complete', 'preview_approve', 'first_post', 'tenth_post'] as const;

export interface FunnelSummary {
  milestones: Array<{ event: string; reached: boolean; ts: string | null }>;
  currentStage: string;
  completionPct: number;
}

export function computeFunnelSummary(events: FunnelEvent[]): FunnelSummary {
  const eventMap = new Map<string, string>(); // event -> earliest ts
  for (const e of events) {
    if (!eventMap.has(e.event)) {
      eventMap.set(e.event, e.ts);
    }
  }

  const milestones = FUNNEL_MILESTONES.map((event) => ({
    event,
    reached: eventMap.has(event),
    ts: eventMap.get(event) ?? null,
  }));

  // Current stage = last reached milestone, or 'not_started'
  let currentStage = 'not_started';
  let reached = 0;
  for (const m of milestones) {
    if (m.reached) {
      currentStage = m.event;
      reached++;
    }
  }

  return {
    milestones,
    currentStage,
    completionPct: Math.round((reached / FUNNEL_MILESTONES.length) * 100),
  };
}

// ─── Voice coaching chat + directives ────────────────────────────────────

export async function addVoiceChatMessage(agentId: string, message: VoiceDirective): Promise<void> {
  await kvLpush(KEYS.agentVoiceChat(agentId), JSON.stringify(message));
}

export async function getVoiceChat(agentId: string, limit = 50): Promise<VoiceDirective[]> {
  const raw = await kvLrange(KEYS.agentVoiceChat(agentId), 0, limit - 1);
  return raw.map((s) => parseListEntry<VoiceDirective>(s)).filter((e): e is VoiceDirective => e !== null).reverse();
}

async function saveVoiceDirectiveRules(agentId: string, rules: VoiceDirectiveRule[]): Promise<void> {
  await kvSet(KEYS.agentVoiceDirectiveRules(agentId), rules.slice(0, 50));
}

async function migrateLegacyVoiceDirectiveRules(agentId: string): Promise<VoiceDirectiveRule[]> {
  const raw = await kvLrange(KEYS.agentVoiceDirectives(agentId), 0, 19);
  const directives = raw
    .map((entry) => typeof entry === 'string' ? entry : String(entry))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (directives.length === 0) return [];

  const baseTime = Date.now() - (directives.length * 1000);
  const chronological = directives.reverse();
  let migratedRules: VoiceDirectiveRule[] = [];
  for (const [index, directive] of chronological.entries()) {
    const compiled = buildVoiceDirectiveRule(directive, {
      createdAt: new Date(baseTime + (index * 1000)).toISOString(),
      sourceMessage: 'Legacy directive import',
    });
    migratedRules = mergeVoiceDirectiveRule(migratedRules, compiled);
  }

  await saveVoiceDirectiveRules(agentId, migratedRules);
  return migratedRules;
}

export async function getVoiceDirectiveRules(agentId: string): Promise<VoiceDirectiveRule[]> {
  const stored = await kvGet<VoiceDirectiveRule[]>(KEYS.agentVoiceDirectiveRules(agentId));
  if (stored && stored.length > 0) {
    return stored
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  return migrateLegacyVoiceDirectiveRules(agentId);
}

/** Standing directives extracted from operator coaching. Fed into every generation. */
export async function addVoiceDirective(
  agentId: string,
  directive: string,
  options: { sourceMessage?: string | null; createdAt?: string } = {},
): Promise<VoiceDirectiveRule> {
  return withKeyLock(KEYS.agentVoiceDirectiveRules(agentId), async () => {
    const existing = await getVoiceDirectiveRules(agentId);
    const compiled = buildVoiceDirectiveRule(directive, options);
    const merged = mergeVoiceDirectiveRule(existing, compiled);
    await saveVoiceDirectiveRules(agentId, merged);
    return merged.find((rule) => rule.id === compiled.id) || compiled;
  });
}

export async function getVoiceDirectives(agentId: string): Promise<string[]> {
  const rules = await getVoiceDirectiveRules(agentId);
  return getActiveVoiceDirectiveRules(rules)
    .slice(0, 20)
    .map((rule) => rule.rawDirective);
}

// ─── Remix memory ───────────────────────────────────────────────────────────

export interface RemixEntry {
  direction: string;       // 'shorter' | 'spicier' | 'custom' etc
  customPrompt?: string;   // the actual instruction if custom
  originalContent: string;
  remixedContent: string;
  ts: string;
}

export async function addRemixEntry(agentId: string, entry: RemixEntry): Promise<void> {
  await kvLpush(KEYS.agentRemixMemory(agentId), JSON.stringify(entry));
}

export async function getRemixMemory(agentId: string, limit = 30): Promise<RemixEntry[]> {
  const raw = await kvLrange(KEYS.agentRemixMemory(agentId), 0, limit - 1);
  return raw.map((s) => parseListEntry<RemixEntry>(s)).filter((e): e is RemixEntry => e !== null);
}

/**
 * Analyze remix patterns: if the operator consistently uses the same direction
 * or similar custom prompts, extract them as standing rules.
 */
export async function getRemixPatterns(agentId: string): Promise<string[]> {
  const entries = await getRemixMemory(agentId, 30);
  if (entries.length < 3) return [];

  // Count direction frequency
  const dirCounts: Record<string, number> = {};
  const customPrompts: string[] = [];
  for (const e of entries) {
    dirCounts[e.direction] = (dirCounts[e.direction] || 0) + 1;
    if (e.customPrompt) customPrompts.push(e.customPrompt);
  }

  const patterns: string[] = [];

  // If a direction is used 3+ times, it's a standing preference
  for (const [dir, count] of Object.entries(dirCounts)) {
    if (count >= 3 && dir !== 'custom') {
      const labels: Record<string, string> = {
        shorter: 'Keep tweets short and punchy (under 200 chars)',
        longer: 'Prefer longer, detailed posts with analysis',
        spicier: 'Be more provocative and attention-grabbing',
        softer: 'Keep tone thoughtful and nuanced',
        funnier: 'Add more wit and humor',
        data: 'Include data, numbers, and concrete evidence',
        question: 'Frame more tweets as questions',
        contrarian: 'Take more contrarian angles',
      };
      if (labels[dir]) patterns.push(`Operator preference (${count}x): ${labels[dir]}`);
    }
  }

  // Extract REPEATED custom prompts (3+ similar uses = standing pattern, not one-offs)
  if (customPrompts.length >= 3) {
    // Group similar prompts by first 30 chars (catches "make it shorter" variants)
    const promptGroups: Record<string, string[]> = {};
    for (const p of customPrompts) {
      const key = p.slice(0, 30).toLowerCase();
      if (!promptGroups[key]) promptGroups[key] = [];
      promptGroups[key].push(p);
    }
    for (const [, group] of Object.entries(promptGroups)) {
      if (group.length >= 2) {
        patterns.push(`Operator custom direction (${group.length}x): "${group[0]}"`);
      }
    }
  }

  return patterns;
}

// ─── Trending cache ─────────────────────────────────────────────────────────

interface TrendingCacheEntry {
  data: unknown;
  cachedAt: string;
}

export interface TrendingCacheSnapshot {
  data: unknown;
  cachedAt: string;
  ageMs: number;
  isFresh: boolean;
}

interface BrowserPairingChallenge {
  challenge: string;
  ownerUserId: string;
  createdAt: string;
  expiresAt: string;
}

const TRENDING_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

export async function getTrendingCacheSnapshot(agentId: string): Promise<TrendingCacheSnapshot | null> {
  const entry = await kvGet<TrendingCacheEntry>(KEYS.agentTrendingCache(agentId));
  if (!entry) return null;
  const cachedAtMs = Date.parse(entry.cachedAt);
  const ageMs = Number.isFinite(cachedAtMs) ? Math.max(0, Date.now() - cachedAtMs) : Number.POSITIVE_INFINITY;
  return {
    data: entry.data,
    cachedAt: entry.cachedAt,
    ageMs,
    isFresh: ageMs <= TRENDING_CACHE_TTL_MS,
  };
}

export async function getTrendingCache(agentId: string): Promise<unknown | null> {
  const snapshot = await getTrendingCacheSnapshot(agentId);
  return snapshot?.isFresh ? snapshot.data : null;
}

export async function setTrendingCache(agentId: string, data: unknown): Promise<void> {
  await kvSet(KEYS.agentTrendingCache(agentId), { data, cachedAt: new Date().toISOString() });
}

export async function getTopicIntelligenceState(agentId: string): Promise<NetworkTopicIntelligenceState | null> {
  const state = await kvGet<NetworkTopicIntelligenceState>(KEYS.agentTopicIntelligence(agentId));
  return state?.version === 1 ? state : null;
}

export async function saveTopicIntelligenceState(
  agentId: string,
  state: NetworkTopicIntelligenceState,
): Promise<void> {
  await kvSet(KEYS.agentTopicIntelligence(agentId), state);
}

export interface TopicIntelligenceLock {
  agentId: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

export async function acquireTopicIntelligenceLock(
  agentId: string,
  owner = `topic-refresh:${crypto.randomUUID()}`,
  ttlSeconds = 10 * 60,
): Promise<{ acquired: boolean; owner: string; lock: TopicIntelligenceLock | null }> {
  const now = Date.now();
  const lock: TopicIntelligenceLock = {
    agentId,
    owner,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
  };
  const acquired = await kvSet(KEYS.agentTopicIntelligenceLock(agentId), lock, { nx: true, ex: ttlSeconds });
  if (acquired) return { acquired: true, owner, lock };
  return {
    acquired: false,
    owner,
    lock: await kvGet<TopicIntelligenceLock>(KEYS.agentTopicIntelligenceLock(agentId)),
  };
}

export async function releaseTopicIntelligenceLock(agentId: string, owner: string): Promise<boolean> {
  return kvCompareObjectFieldAndDelete(
    KEYS.agentTopicIntelligenceLock(agentId),
    'owner',
    owner,
  );
}

// ─── Engagement sessions ────────────────────────────────────────────────────

function normalizeEngagementSession(session: EngagementSession): EngagementSession {
  return {
    ...session,
    id: String(session.id),
    machineLabel: session.machineLabel ?? null,
    approvedAt: session.approvedAt ?? null,
    startedAt: session.startedAt ?? null,
    completedAt: session.completedAt ?? null,
    abortedAt: session.abortedAt ?? null,
    lastError: session.lastError ?? null,
    actions: Array.isArray(session.actions)
      ? session.actions.map((action) => ({
          ...action,
          id: String(action.id),
          draft: action.draft ? {
            ...action.draft,
            tweetId: String(action.draft.tweetId),
            updatedAt: action.draft.updatedAt,
          } : null,
          resultTweetId: action.resultTweetId ? String(action.resultTweetId) : null,
          resultTweetUrl: action.resultTweetUrl ?? null,
          proof: action.proof ? {
            ...action.proof,
            localPath: action.proof.localPath ?? null,
            note: action.proof.note ?? null,
          } : null,
          failureReason: action.failureReason ?? null,
          startedAt: action.startedAt ?? null,
          completedAt: action.completedAt ?? null,
          candidate: {
            ...action.candidate,
            id: String(action.candidate.id),
            agentId: String(action.candidate.agentId),
            tweetId: String(action.candidate.tweetId),
            tweetUrl: action.candidate.tweetUrl,
            authorId: action.candidate.authorId ? String(action.candidate.authorId) : null,
            authorName: action.candidate.authorName ?? null,
            topic: action.candidate.topic ?? null,
          },
        }))
      : [],
  };
}

export async function getEngagementSession(id: string): Promise<EngagementSession | null> {
  const session = await kvGet<EngagementSession>(KEYS.engagementSession(id));
  return session ? normalizeEngagementSession(session) : null;
}

export async function listEngagementSessions(agentId: string, limit = 10): Promise<EngagementSession[]> {
  const ids = await kvLrange(KEYS.agentEngagementSessions(agentId), 0, limit - 1);
  const sessions = await Promise.all(ids.map((id) => getEngagementSession(String(id))));
  return sessions
    .filter((session): session is EngagementSession => session !== null)
    .sort(compareNewestRecordFirst);
}

export async function getActiveEngagementSession(agentId: string): Promise<EngagementSession | null> {
  const sessions = await listEngagementSessions(agentId, 20);
  return sessions.find((session) => ['draft', 'approved', 'running'].includes(session.state)) ?? null;
}

export async function getDraftEngagementSession(agentId: string): Promise<EngagementSession | null> {
  const sessions = await listEngagementSessions(agentId, 20);
  return sessions.find((session) => session.state === 'draft') ?? null;
}

export async function saveEngagementSession(session: EngagementSession): Promise<EngagementSession> {
  const normalized = normalizeEngagementSession({
    ...session,
    updatedAt: new Date().toISOString(),
  });
  await kvSet(KEYS.engagementSession(normalized.id), normalized);
  return normalized;
}

export async function createEngagementSession(session: Omit<EngagementSession, 'id' | 'createdAt' | 'updatedAt'>): Promise<EngagementSession> {
  const counter = await kvIncr(KEYS.counterEngagementSession());
  const now = new Date().toISOString();
  const created = normalizeEngagementSession({
    ...session,
    id: `engage-${counter}`,
    createdAt: now,
    updatedAt: now,
  });
  await kvSet(KEYS.engagementSession(created.id), created);
  await kvLpush(KEYS.agentEngagementSessions(created.agentId), created.id);
  return created;
}

export async function updateEngagementSession(
  id: string,
  updates: Partial<Omit<EngagementSession, 'id' | 'agentId' | 'createdAt'>>
): Promise<EngagementSession> {
  const existing = await getEngagementSession(id);
  if (!existing) throw new Error(`Engagement session ${id} not found`);
  const updated = normalizeEngagementSession({
    ...existing,
    ...updates,
    id: existing.id,
    agentId: existing.agentId,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
  });
  await kvSet(KEYS.engagementSession(id), updated);
  return updated;
}

// ─── Browser companion pairings ─────────────────────────────────────────────

function normalizeBrowserCompanionPairing(pairing: BrowserCompanionPairing): BrowserCompanionPairing {
  return {
    ...pairing,
    id: String(pairing.id),
    ownerUserId: String(pairing.ownerUserId),
    token: String(pairing.token),
    machineLabel: pairing.machineLabel,
    currentAgentId: pairing.currentAgentId ? String(pairing.currentAgentId) : null,
    currentAgentHandle: pairing.currentAgentHandle ?? null,
    lastHeartbeatAt: pairing.lastHeartbeatAt ?? null,
    expiresAt: pairing.expiresAt ?? null,
  };
}

export async function createBrowserCompanionPairingChallenge(ownerUserId: string, ttlMinutes = 10): Promise<BrowserPairingChallenge> {
  const challenge = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  const record: BrowserPairingChallenge = {
    challenge,
    ownerUserId: String(ownerUserId),
    createdAt,
    expiresAt,
  };
  await kvSet(KEYS.browserPairingChallenge(challenge), record);
  return record;
}

export async function consumeBrowserCompanionPairingChallenge(challenge: string): Promise<BrowserPairingChallenge | null> {
  const record = await kvGet<BrowserPairingChallenge>(KEYS.browserPairingChallenge(challenge));
  if (!record) return null;
  await kvDel(KEYS.browserPairingChallenge(challenge));
  if (new Date(record.expiresAt).getTime() < Date.now()) return null;
  return record;
}

export async function getBrowserCompanionPairing(id: string): Promise<BrowserCompanionPairing | null> {
  const pairing = await kvGet<BrowserCompanionPairing>(KEYS.browserPairing(id));
  return pairing ? normalizeBrowserCompanionPairing(pairing) : null;
}

export async function getBrowserCompanionPairingByToken(token: string): Promise<BrowserCompanionPairing | null> {
  const pairingId = await kvGet<string>(KEYS.browserPairingByToken(token));
  if (!pairingId) return null;
  return getBrowserCompanionPairing(String(pairingId));
}

export async function listBrowserCompanionPairingsForUser(ownerUserId: string): Promise<BrowserCompanionPairing[]> {
  const ids = await kvSmembers(KEYS.userBrowserPairings(ownerUserId));
  const pairings = await Promise.all(ids.map((id) => getBrowserCompanionPairing(String(id))));
  return pairings
    .filter((pairing): pairing is BrowserCompanionPairing => pairing !== null)
    .sort(compareNewestRecordFirst);
}

export async function getLatestBrowserCompanionPairingForUser(ownerUserId: string): Promise<BrowserCompanionPairing | null> {
  const pairings = await listBrowserCompanionPairingsForUser(ownerUserId);
  return pairings[0] ?? null;
}

export async function createBrowserCompanionPairing(
  ownerUserId: string,
  machineLabel: string,
  ttlHours = 24 * 7
): Promise<BrowserCompanionPairing> {
  const counter = await kvIncr(KEYS.counterBrowserPairing());
  const id = `pair-${counter}`;
  const token = crypto.randomUUID();
  const now = new Date().toISOString();
  const pairing = normalizeBrowserCompanionPairing({
    id,
    ownerUserId: String(ownerUserId),
    machineLabel,
    token,
    status: 'active',
    currentAgentId: null,
    currentAgentHandle: null,
    createdAt: now,
    updatedAt: now,
    lastHeartbeatAt: now,
    expiresAt: new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString(),
  });
  await kvSet(KEYS.browserPairing(id), pairing);
  await kvSet(KEYS.browserPairingByToken(token), id);
  await kvSadd(KEYS.userBrowserPairings(ownerUserId), id);
  return pairing;
}

export async function updateBrowserCompanionPairing(
  id: string,
  updates: Partial<Omit<BrowserCompanionPairing, 'id' | 'ownerUserId' | 'createdAt' | 'token'>>
): Promise<BrowserCompanionPairing> {
  const existing = await getBrowserCompanionPairing(id);
  if (!existing) throw new Error(`Browser companion pairing ${id} not found`);
  const updated = normalizeBrowserCompanionPairing({
    ...existing,
    ...updates,
    id: existing.id,
    ownerUserId: existing.ownerUserId,
    createdAt: existing.createdAt,
    token: existing.token,
    updatedAt: new Date().toISOString(),
  });
  await kvSet(KEYS.browserPairing(id), updated);
  return updated;
}

// ─── Rate limiting ──────────────────────────────────────────────────────────

export async function checkRateLimit(agentId: string, action: string, maxPerHour: number, windowMs = 60 * 60 * 1000): Promise<boolean> {
  const key = KEYS.agentRateLimit(agentId, action);
  const current = await kvGet<{ count: number; resetAt: string }>(key);
  const resetAtMs = current?.resetAt ? Date.parse(current.resetAt) : 0;
  const active = current && Number.isFinite(resetAtMs) && resetAtMs > Date.now();
  const count = active ? current.count : 0;
  if (count >= maxPerHour) return false;
  const resetAt = active && current?.resetAt
    ? current.resetAt
    : new Date(Date.now() + windowMs).toISOString();
  const ttlSeconds = Math.max(1, Math.ceil((Date.parse(resetAt) - Date.now()) / 1000));
  await kvSet(key, { count: count + 1, resetAt }, { ex: ttlSeconds });
  return true;
}

export interface AutopilotLock {
  agentId: string;
  owner: string;
  purpose: 'cron' | 'manual' | 'autopilot';
  acquiredAt: string;
  expiresAt: string;
}

export async function acquireAutopilotLock(
  agentId: string,
  owner = `run:${crypto.randomUUID()}`,
  ttlSeconds = 8 * 60,
  purpose: AutopilotLock['purpose'] = 'autopilot',
): Promise<{ acquired: boolean; owner: string; lock: AutopilotLock | null }> {
  const now = Date.now();
  const lock: AutopilotLock = {
    agentId,
    owner,
    purpose,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
  };
  const acquired = await kvSet(KEYS.agentAutopilotLock(agentId), lock, { nx: true, ex: ttlSeconds });
  if (acquired) return { acquired: true, owner, lock };
  const existing = await kvGet<AutopilotLock>(KEYS.agentAutopilotLock(agentId));
  return { acquired: false, owner, lock: existing };
}

export async function releaseAutopilotLock(agentId: string, owner: string): Promise<boolean> {
  return kvCompareObjectFieldAndDelete(
    KEYS.agentAutopilotLock(agentId),
    'owner',
    owner,
  );
}

export async function getAutopilotLock(agentId: string): Promise<AutopilotLock | null> {
  return kvGet<AutopilotLock>(KEYS.agentAutopilotLock(agentId));
}
