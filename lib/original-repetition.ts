import { createHash } from 'node:crypto';
import type { Tweet, TweetPerformance, TweetStatus } from './types';
import { isNearDuplicate } from './survivability';
import type { EditorialSteeringGuidance } from './editorial-steering';
import { isNegativeSteeringInstruction } from './editorial-steering-policy';
import { significantResearchTokens } from './research-utils';
import { latestMatureMeasurements, verifiedHumanOriginal, buildHumanBaseline, reachesBreakoutPercentile } from './human-spread';
import { buildPerformanceSignalBaseline, endorsementGatedSpreadEngagement, computeRelativeSpreadSignal, isMaturePerformance } from './performance-signals';

export const ORIGINAL_REPETITION_POLICY_VERSION = 'original-repetition-2026-10-22-v1';

/** Product defaults, not a numeric instruction attributed to the owner. */
export interface OriginalRepetitionPolicy {
  version: typeof ORIGINAL_REPETITION_POLICY_VERSION;
  minimumDaysBetweenReturns: number;
  minimumInterveningOriginals: number;
  maximumReturnsPerPosts: number;
  minimumMatureHours: number;
  minimumMatureBaselinePosts: number;
  viralLikesMultiple: number;
  minimumViralLikes: number;
  fallbackViralLikesThreshold: number;
  minimumRelativeSpreadScore: number;
  maximumComparators: number;
  maximumPostCharacters: number;
  maximumContextCharacters: number;
}

const POLICY: OriginalRepetitionPolicy = Object.freeze({
  version: ORIGINAL_REPETITION_POLICY_VERSION,
  minimumDaysBetweenReturns: 14,
  minimumInterveningOriginals: 20,
  maximumReturnsPerPosts: 10,
  minimumMatureHours: 18,
  minimumMatureBaselinePosts: 5,
  viralLikesMultiple: 3,
  minimumViralLikes: 10,
  fallbackViralLikesThreshold: 30,
  minimumRelativeSpreadScore: 0.78,
  maximumComparators: 24,
  maximumPostCharacters: 1200,
  maximumContextCharacters: 20_000,
});
// Retrieval defaults do not change the stored proof or return-eligibility policy.
const RECENT_PUBLISHED_COMPARATOR_LIMIT = 9;
const STRONG_LEXICAL_COMPARATOR_LIMIT = 4;
const RETRIEVAL_RANK_OFFSET = 60;
// Two days at the normal cadence. A durable job can span multiple posting slots.
const RECENT_STORY_MS = 48 * 60 * 60 * 1000;

export interface OriginalViralEvidence {
  source: 'official_x_performance_history';
  snapshotId: string;
  xTweetId: string;
  postedAt: string;
  checkedAt: string;
  likes: number;
  retweets: number;
  replies: number;
  impressions: number;
  quotes?: number;
  bookmarks?: number;
  baselineLikes: number;
  baselinePosts: number;
  viralLikesThreshold: number;
  measuredRelativeSpread: number;
  metricCoverage: number;
  amplification?: number;
  humanP90?: number;
  criterion: 'mature_likes_breakout' | 'mature_relative_spread' | 'human_p90_breakout';
}

interface RepetitionFamily {
  tweetIds: string[];
  latestPostedAt: string | null;
  latestPostStatus: 'posted' | 'deleted_from_x' | null;
  interveningOriginals: number;
  queuedTweetIds: string[];
}

export type RepetitionComparatorAuthorship = 'owner_human' | 'bot_generated' | 'unknown';

export interface OriginalRepetitionComparator {
  tweetId: string;
  xTweetId?: string;
  storyClusterId?: string;
  networkTopicId?: string;
  topic?: string;
  sourceDocumentIds?: string[];
  content: string;
  contentHash: string;
  status: TweetStatus;
  postedAt: string | null;
  authorship?: RepetitionComparatorAuthorship;
  reuseEligible: boolean;
  eligibilityReasons: string[];
  family: RepetitionFamily;
  viralEvidence?: OriginalViralEvidence;
}

export type OriginalRepetitionComparedPost = Omit<OriginalRepetitionComparator, 'content'>;

interface OriginalRepetitionHistory {
  includesExternalOriginals?: true;
  viralLikesThreshold: number;
  originalCount: number;
  queuedCount: number;
  deletedCount: number;
  recentOriginals: Array<{ tweetId: string; postedAt: string; returning: boolean }>;
  queuedReturnIds: string[];
  omittedOversizePosts: number;
  omittedComparatorCount: number;
}

export interface OriginalRepetitionContext {
  version: typeof ORIGINAL_REPETITION_POLICY_VERSION;
  observedAt: string;
  queryHash: string;
  policy: OriginalRepetitionPolicy;
  history: OriginalRepetitionHistory;
  comparators: OriginalRepetitionComparator[];
}

/** Model comparison data; full proof metadata stays in the durable server context. */
export function compactOriginalRepetitionContext(context: OriginalRepetitionContext) {
  return {
    version: context.version,
    observedAt: context.observedAt,
    policy: context.policy,
    history: { viralLikesThreshold: context.history.viralLikesThreshold, originalCount: context.history.originalCount,
      queuedCount: context.history.queuedCount, deletedCount: context.history.deletedCount,
      omittedOversizePosts: context.history.omittedOversizePosts, omittedComparatorCount: context.history.omittedComparatorCount },
    comparators: context.comparators.map(post => ({ tweetId: post.tweetId, content: post.content, status: post.status,
      postedAt: post.postedAt, ...(post.authorship ? { authorship: post.authorship } : {}),
      reuseEligible: post.reuseEligible, eligibilityReasons: post.eligibilityReasons })),
  };
}

/** Slimmed writer/ideation projection: preserves pinned winner, queued takes, up to 2 reuseEligible winners, and topic-relevant priors up to 8 total. */
export function slimWriterRepetitionContext(
  context: OriginalRepetitionContext,
  options: { query?: string; priorWinningPostId?: string | null } = {},
) {
  const comparators = context.comparators;
  const selected: OriginalRepetitionComparator[] = [];
  const seen = new Set<string>();
  const add = (post: OriginalRepetitionComparator | undefined) => {
    if (!post || seen.has(post.tweetId) || selected.length >= 8) return false;
    seen.add(post.tweetId);
    selected.push(post);
    return true;
  };
  if (options.priorWinningPostId) {
    add(comparators.find(post => post.tweetId === options.priorWinningPostId));
  }
  let addedQueued = 0;
  for (const post of comparators) {
    if (addedQueued >= 2) break;
    if (post.status === 'queued' && add(post)) addedQueued += 1;
  }
  for (const post of comparators) {
    if (selected.filter(item => item.reuseEligible).length >= 4) break;
    if (post.reuseEligible) add(post);
  }
  const queryTerms = new Set(options.query?.trim() ? significantResearchTokens(options.query) : []);
  let relevantAdded = 0;
  if (queryTerms.size > 0) {
    const scored = comparators
      .map((post, index) => {
        const docTerms = new Set(significantResearchTokens(post.content));
        let overlap = 0;
        for (const term of queryTerms) if (docTerms.has(term)) overlap += 1;
        return { post, overlap, index };
      })
      .filter(item => !seen.has(item.post.tweetId) && item.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap || a.index - b.index);
    for (const item of scored) {
      if (relevantAdded >= 4 || !add(item.post)) continue;
      relevantAdded += 1;
    }
  } else {
    for (const post of comparators.slice(RECENT_PUBLISHED_COMPARATOR_LIMIT)) {
      if (relevantAdded >= 4) break;
      if (add(post)) relevantAdded += 1;
    }
  }
  for (const post of comparators) {
    add(post);
  }
  const truncateSnippet = (content: string) => content.length > 140 ? `${content.slice(0, 137)}...` : content;
  return {
    version: context.version,
    observedAt: context.observedAt,
    policy: context.policy,
    history: { viralLikesThreshold: context.history.viralLikesThreshold, originalCount: context.history.originalCount,
      queuedCount: context.history.queuedCount, deletedCount: context.history.deletedCount,
      omittedOversizePosts: context.history.omittedOversizePosts,
      omittedComparatorCount: context.history.omittedComparatorCount + Math.max(0, comparators.length - selected.length) },
    comparators: selected.map(post => ({ tweetId: post.tweetId,
      content: post.reuseEligible ? post.content : truncateSnippet(post.content),
      status: post.status, postedAt: post.postedAt,
      ...(post.authorship ? { authorship: post.authorship } : {}),
      reuseEligible: post.reuseEligible, eligibilityReasons: post.eligibilityReasons })),
  };
}

export interface OriginalRepetitionAssessment {
  verdict: 'fresh' | 'repeat' | 'uncertain';
  matchedTweetIds: string[];
  explanation: string;
}

export interface OriginalRepetitionProof {
  version: typeof ORIGINAL_REPETITION_POLICY_VERSION;
  observedAt: string;
  contentHash: string;
  contextHash: string;
  queryHash: string;
  policy: OriginalRepetitionPolicy;
  history: OriginalRepetitionHistory;
  assessment: OriginalRepetitionAssessment;
  comparedPosts: OriginalRepetitionComparedPost[];
  matchedPosts: OriginalRepetitionComparedPost[];
  directedRevisitIds?: string[];
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const date = (value: unknown): number => typeof value === 'string' ? Date.parse(value) : NaN;
const validId = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()) && value === value.trim() && value.length <= 200;
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => nonnegative(value) && Number.isInteger(value);
const unique = (values: string[]) => [...new Set(values)];
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const normalizedCopy = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

export function matchesOriginalCopy(context: OriginalRepetitionContext, content: string): boolean {
  const normalized = normalizedCopy(content);
  return context.comparators.some(post => normalizedCopy(post.content) === normalized);
}

type StoryCopy = Pick<Tweet, 'content' | 'storyClusterId' | 'networkTopicId' | 'ownerSteeringId'
  | 'generationEvidenceReferences' | 'assessmentReceipt'> & {
  topic?: string | null;
  targetTopic?: string | null;
  evidenceMode?: string;
  evidence?: Array<{ sourceDocumentId: string; publishedAt: string; claim: string }>;
  operatorTopicContext?: { ownerRequestedTopic?: string } | null;
  editorialContext?: { editorialSteering?: EditorialSteeringGuidance[] };
};

type PriorStory = StoryCopy & Pick<Tweet, 'status' | 'postedAt' | 'sourceEvidenceTexts'> & {
  xTweetId?: string | null;
  sourceDocumentIds?: string[];
};

// Shared categories or ordinary advice should never reserve a whole lane.
const BROAD_STORY_WORDS = new Set([
  'about', 'after', 'agent', 'artificial', 'before', 'build', 'building', 'company', 'could', 'every',
  'first', 'founder', 'frontier', 'general', 'intelligence', 'language', 'large', 'model', 'people',
  'should', 'startup', 'system', 'their', 'there', 'these', 'thing', 'think', 'those', 'where', 'which', 'would',
  'agi', 'technology', 'future', 'business', 'software', 'venture', 'capital', 'investor', 'customer',
  'market', 'product', 'robotics', 'robot', 'infrastructure', 'economics', 'pricing', 'better', 'still',
  'development', 'safety', 'human', 'work', 'research', 'governance', 'industry', 'policy', 'trend',
]);

function subjectWords(text: string): string[] {
  return unique(significantResearchTokens(text.replace(/https?:\/\/\S+/g, ' '))
    .map(word => word.replace(/^([a-z]{5,})ed$/, '$1'))
    .filter(word => word.length >= 4 && !BROAD_STORY_WORDS.has(word)));
}

function storyPhrases(row: StoryCopy): Set<string> {
  const content = normalizedCopy(row.content).replace(/https?:\/\/\S+/g, ' ');
  const words = (content.match(/[a-z0-9]+/g) || []).map(word => word.replace(/^([a-z]{5,})(?:ed|(?<!s)s)$/, '$1'));
  const phrases = new Set<string>();
  for (let i = 2; i < words.length; i++) {
    const phrase = words.slice(i - 2, i + 1);
    if (phrase.every(word => word.length >= 5 && !BROAD_STORY_WORDS.has(word)) && new Set(phrase).size === 3) {
      phrases.add(phrase.join(' '));
    }
  }
  // Older rows can lack a network ID, or the network can rename the subject.
  // Pair a named actor with a concrete transaction, never an actor alone.
  const names = row.content.match(/(?:@\w+|\b[A-Z][a-zA-Z]{4,}\b)/g) || [];
  const transactions = words.filter(word => /^(?:distribution|filing|merger|recall|buyback|acquisition|tender|fundraising|ipo|bankruptcy|settlement)$/.test(word));
  for (const name of subjectWords(names.join(' '))) {
    for (const action of transactions) if (name !== action) phrases.add(name + ' ' + action);
  }
  if (/\b(?:gpus?|inference|compute)\b/.test(content) && /\b(?:resell(?:ers?|ing)?|resale)\b/.test(content)) {
    phrases.add('compute resale');
  }
  return phrases;
}

type StorySource = Pick<StoryCopy, 'storyClusterId' | 'networkTopicId'>;
// buildTopicId hashes the full headline after the entity slug. Two headlines
// can therefore identify the same release. Only collapse slugs with a specific
// major/minor version, never all news about the same company.
function versionedNetworkEntity(id?: string | null): string | undefined {
  return id?.match(/^network-([a-z][a-z0-9-]*?-\d{1,2}-\d{1,2}(?:-[a-z0-9]+)*)-[a-z0-9]{1,6}$/)?.[1];
}

export function sameOriginalSource(candidate: StorySource, prior: StorySource): boolean {
  if (candidate.storyClusterId && prior.storyClusterId) return candidate.storyClusterId === prior.storyClusterId;
  if (!candidate.networkTopicId || !prior.networkTopicId) return false;
  // A bare company slug can cover unrelated stories. Only reserve a
  // specific release or multi-word subject without confirming copy overlap.
  if (candidate.networkTopicId === prior.networkTopicId) {
    const slug = candidate.networkTopicId.replace(/^network-/, '').replace(/-[a-z0-9]{1,6}$/, '');
    if (subjectWords(slug.replaceAll('-', ' ')).length >= 2) return true;
  }
  const entity = versionedNetworkEntity(candidate.networkTopicId);
  return !!entity && entity === versionedNetworkEntity(prior.networkTopicId);
}

function activeStory(prior: PriorStory, now: number): boolean {
  return prior.status === 'queued' || !!prior.xTweetId && date(prior.postedAt) <= now
    && date(prior.postedAt) >= now - RECENT_STORY_MS;
}

export function matchesRecentOriginalSource(candidate: StorySource, history: Tweet[], now: number): boolean {
  return history.some(prior => prior.type === 'original' && !prior.quarantinedAt
    && activeStory(prior, now) && sameOriginalSource(candidate, prior));
}

// A network ID can describe an entire company or a broad discussion. Verify
// the same concrete subject in both posts before reserving a network cue.
function sameNetworkSubject(candidate: StoryCopy, prior: PriorStory): boolean {
  if (candidate.storyClusterId && prior.storyClusterId) return false;
  const label = candidate.topic || candidate.targetTopic || '';
  const network = candidate.networkTopicId;
  const sameId = network && network === prior.networkTopicId;
  if (!sameId && !(label && prior.topic && normalizedCopy(label) === normalizedCopy(prior.topic))) return false;
  const slug = sameId ? network.replace(/^network-/, '').replace(/-[a-z0-9]{5,6}$/, '').replaceAll('-', ' ') : '';
  const cues = subjectWords([label, prior.topic, slug].join(' '));
  const current = new Set(subjectWords(candidate.content));
  const previous = new Set(subjectWords(prior.content));
  const shared = [...current].filter(word => previous.has(word));
  return shared.some(word => cues.includes(word))
    && (shared.length >= 2 || cues.filter(word => current.has(word) || previous.has(word)).length >= 2);
}

function sourceIds(row: StoryCopy & { sourceDocumentIds?: string[] }): string[] {
  return row.sourceDocumentIds || row.assessmentReceipt?.evidence?.map(item => item.sourceDocumentId)
    || (row.generationEvidenceReferences || []).flatMap(ref => ref.kind === 'research_source' && ref.sourceDocumentId ? [ref.sourceDocumentId] : []);
}

/** A new source must postdate publication and contribute a new fact actually used in this copy.
 * A second URL, a refreshed observation or a different reaction is insufficient. */
export function hasNewOriginalDevelopment(candidate: StoryCopy, prior: PriorStory, now: number): boolean {
  if (!candidate.storyClusterId || prior.status !== 'posted' || !prior.xTweetId) return false;
  const seen = sourceIds(prior);
  const priorText = [prior.content, ...(prior.sourceEvidenceTexts || [])].join(' ');
  const previous = new Set(subjectWords(priorText));
  const changed = subjectWords(candidate.content).filter(word => !previous.has(word));
  const substantiates = (id: string, publishedAt: string, claim: string) => {
    if (!validId(id) || seen.includes(id) || !(date(publishedAt) > date(prior.postedAt) && date(publishedAt) <= now)) return false;
    const facts = new Set(subjectWords(claim));
    const introduced = changed.filter(word => facts.has(word));
    const numbers = (value: string): string[] => normalizedCopy(value).match(/\b\d+(?:\.\d+)?(?:%|[a-z]+)?/g) || [];
    const newNumber = numbers(candidate.content).some(number => numbers(claim).includes(number) && !numbers(priorText).includes(number));
    // New adjectives, attribution, or commentary alone don't establish a development.
    const action = introduced.some(word => /^(?:approv|reject|launch|releas|cancel|delay|withdraw|acquir|merg|sign|clos|grant|resign|appoint|open|ship|fund|rais|doubl|halt|expand|sell|sold|file|settle|reverse|revok|announc)(?:e|es|s|d|ed|ped|al|ion|ment|ing)?$/.test(word));
    return introduced.length >= 2 && action || newNumber && introduced.length >= 1;
  };
  if (candidate.evidenceMode === 'verified_source') {
    return !!candidate.evidence?.some(ref => substantiates(ref.sourceDocumentId, ref.publishedAt, ref.claim));
  }
  return !!candidate.generationEvidenceReferences?.some(ref => ref.kind === 'research_source'
    && ref.sourceDocumentId && ref.publishedAt && ref.verifiedAt && date(ref.verifiedAt) <= now && date(ref.expiresAt) > now
    && candidate.assessmentReceipt?.evidence?.some(item => item.sourceDocumentId === ref.sourceDocumentId && item.contentHash)
    && substantiates(ref.sourceDocumentId, ref.publishedAt, ref.content));
}

// Only authenticated, one-off requests or a direct operator brief can release
// a published subject. Scope the exception to the exact originals reviewed.
function directedRevisits(context: OriginalRepetitionContext, candidate: StoryCopy): string[] {
  const topic = candidate.operatorTopicContext?.ownerRequestedTopic;
  if (!topic || topic !== candidate.topic) return [];
  if (candidate.ownerSteeringId && !candidate.editorialContext?.editorialSteering?.some(row =>
    row.id === candidate.ownerSteeringId && row.provenance === 'explicit_authenticated_owner'
    && row.kind === 'topic' && row.scope === 'one_off' && row.topic === topic
    && !isNegativeSteeringInstruction(row.instruction))) return [];
  const content = new Set(subjectWords(candidate.content));
  const words = subjectWords(topic).filter(word => content.has(word));
  if (words.length < 2) return [];
  return context.comparators.filter(post => {
    const prior = new Set(subjectWords(post.content));
    return post.status === 'posted' && words.filter(word => prior.has(word)).length >= 2;
  }).map(post => post.tweetId);
}

function recentStoryMatch(candidate: StoryCopy, now: number, directed: string[] = []) {
  const phrases = storyPhrases(candidate);
  const ids = sourceIds(candidate);
  return (prior: PriorStory, id: string) => {
    if (!activeStory(prior, now)) return false;
    // A new development or direction never releases a copy duplicate.
    if (isNearDuplicate(candidate.content, [prior.content], .72).isDuplicate) return true;
    const sameStory = sameOriginalSource(candidate, prior);
    if (!(sameStory || sameNetworkSubject(candidate, prior) || ids.some(source => sourceIds(prior).includes(source))
      || phrases.size && [...storyPhrases(prior)].some(phrase => phrases.has(phrase)))) return false;
    return !(prior.status === 'posted' && (directed.includes(id) || hasNewOriginalDevelopment(candidate, prior, now)));
  };
}

export function matchesRecentOriginalStory(context: OriginalRepetitionContext, candidate: StoryCopy): boolean {
  const matches = recentStoryMatch(candidate, date(context.observedAt), directedRevisits(context, candidate));
  return context.comparators.some(post => matches(post, post.tweetId));
}

function comparedPost(comparator: OriginalRepetitionComparator): OriginalRepetitionComparedPost {
  const { content: _content, ...post } = comparator;
  return structuredClone(post);
}

function contextHash(context: Pick<OriginalRepetitionContext, 'version' | 'observedAt' | 'queryHash' | 'policy' | 'history'> & {
  comparedPosts: OriginalRepetitionComparedPost[];
  directedRevisitIds?: string[];
}): string {
  return hash({ version: context.version, observedAt: context.observedAt, queryHash: context.queryHash,
    policy: context.policy, history: context.history, comparedPosts: context.comparedPosts, directedRevisitIds: context.directedRevisitIds });
}

export function parseOriginalRepetitionAssessment(value: unknown): OriginalRepetitionAssessment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as OriginalRepetitionAssessment;
  if (Object.keys(row).some(key => !['verdict', 'matchedTweetIds', 'explanation'].includes(key))
    || !['fresh', 'repeat', 'uncertain'].includes(row.verdict)
    || !Array.isArray(row.matchedTweetIds) || row.matchedTweetIds.length > POLICY.maximumComparators
    || !row.matchedTweetIds.every(validId) || unique(row.matchedTweetIds).length !== row.matchedTweetIds.length
    || typeof row.explanation !== 'string' || !row.explanation.trim() || row.explanation.length > 1500
    || row.verdict === 'fresh' && row.matchedTweetIds.length !== 0
    || row.verdict === 'repeat' && row.matchedTweetIds.length === 0) return null;
  return { verdict: row.verdict, matchedTweetIds: [...row.matchedTweetIds], explanation: row.explanation };
}

function isValidHistory(value: OriginalRepetitionHistory): boolean {
  return Boolean(value && nonnegative(value.viralLikesThreshold) && value.viralLikesThreshold > 0
    && count(value.originalCount) && count(value.queuedCount) && count(value.deletedCount)
    && count(value.omittedOversizePosts) && count(value.omittedComparatorCount)
    && Array.isArray(value.recentOriginals) && value.recentOriginals.length < POLICY.maximumReturnsPerPosts
    && value.recentOriginals.every(row => validId(row.tweetId) && Number.isFinite(date(row.postedAt)) && typeof row.returning === 'boolean')
    && Array.isArray(value.queuedReturnIds) && value.queuedReturnIds.every(validId)
    && unique(value.queuedReturnIds).length === value.queuedReturnIds.length);
}

function isValidComparedPost(post: OriginalRepetitionComparedPost): boolean {
  const evidence = post?.viralEvidence;
  return Boolean(post && validId(post.tweetId) && validHash(post.contentHash)
    && (!post.xTweetId || validId(post.xTweetId))
    && (post.storyClusterId === undefined || validId(post.storyClusterId))
    && (post.networkTopicId === undefined || validId(post.networkTopicId))
    && (post.topic === undefined || validId(post.topic))
    && (post.sourceDocumentIds === undefined || Array.isArray(post.sourceDocumentIds)
      && post.sourceDocumentIds.length <= 10 && post.sourceDocumentIds.every(validId))
    && (post.authorship === undefined || ['owner_human', 'bot_generated', 'unknown'].includes(post.authorship))
    && ['queued', 'posted', 'deleted_from_x'].includes(post.status)
    && (post.postedAt === null || Number.isFinite(date(post.postedAt)))
    && typeof post.reuseEligible === 'boolean' && Array.isArray(post.eligibilityReasons)
    && post.eligibilityReasons.length > 0 && post.eligibilityReasons.every(reason => typeof reason === 'string' && reason.length > 0)
    && post.family && Array.isArray(post.family.tweetIds) && post.family.tweetIds.includes(post.tweetId)
    && post.family.tweetIds.every(validId) && unique(post.family.tweetIds).length === post.family.tweetIds.length
    && (post.family.latestPostedAt === null || Number.isFinite(date(post.family.latestPostedAt)))
    && (post.family.latestPostStatus === null || ['posted', 'deleted_from_x'].includes(post.family.latestPostStatus))
    && (post.family.latestPostedAt === null) === (post.family.latestPostStatus === null)
    && count(post.family.interveningOriginals) && Array.isArray(post.family.queuedTweetIds) && post.family.queuedTweetIds.every(validId)
    && unique(post.family.queuedTweetIds).length === post.family.queuedTweetIds.length
    && post.family.queuedTweetIds.every(id => post.family.tweetIds.includes(id))
    && (!evidence || (evidence.source === 'official_x_performance_history' && validId(evidence.snapshotId)
      && validId(evidence.xTweetId) && evidence.xTweetId === post.xTweetId
      && Number.isFinite(date(evidence.postedAt)) && Number.isFinite(date(evidence.checkedAt))
      && Number.isFinite(date(post.postedAt)) && Math.abs(date(evidence.postedAt) - date(post.postedAt)) <= 2000
      && date(evidence.checkedAt) - date(evidence.postedAt) >= POLICY.minimumMatureHours * 60 * 60 * 1000
      && ['likes', 'retweets', 'replies', 'impressions', 'baselineLikes', 'baselinePosts', 'measuredRelativeSpread', 'metricCoverage']
        .every(key => nonnegative(evidence[key]))
      && nonnegative(evidence.viralLikesThreshold) && evidence.viralLikesThreshold > 0
      && count(evidence.baselinePosts) && evidence.baselinePosts >= POLICY.minimumMatureBaselinePosts
      && evidence.measuredRelativeSpread <= 1 && evidence.metricCoverage <= 1
      && (evidence.quotes === undefined || nonnegative(evidence.quotes))
      && (evidence.bookmarks === undefined || nonnegative(evidence.bookmarks))
      && (evidence.criterion === 'mature_likes_breakout'
        ? evidence.likes >= Math.max(evidence.viralLikesThreshold, POLICY.minimumViralLikes, evidence.baselineLikes * POLICY.viralLikesMultiple)
        : evidence.criterion === 'human_p90_breakout' ? nonnegative(evidence.amplification) && nonnegative(evidence.humanP90)
          && reachesBreakoutPercentile(evidence.amplification, evidence.humanP90)
        : evidence.criterion === 'mature_relative_spread' && evidence.measuredRelativeSpread >= POLICY.minimumRelativeSpreadScore)))
    && (!post.reuseEligible || (post.status === 'posted' && Boolean(evidence) && post.family.latestPostStatus === 'posted' && post.family.queuedTweetIds.length === 0
      && same(post.eligibilityReasons, ['mature_viral_proof_and_spacing_met'])
      && post.family.interveningOriginals >= POLICY.minimumInterveningOriginals)));
}

function clearsFamilySpacing(post: OriginalRepetitionComparedPost, observedAt: number): boolean {
  return post.status === 'posted' && validId(post.xTweetId) && Number.isFinite(date(post.postedAt))
    && post.family.latestPostStatus === 'posted' && Boolean(post.family.latestPostedAt)
    && observedAt - date(post.family.latestPostedAt) >= POLICY.minimumDaysBetweenReturns * 24 * 60 * 60 * 1000
    && post.family.interveningOriginals >= POLICY.minimumInterveningOriginals && post.family.queuedTweetIds.length === 0;
}

/** Receipt validation does not make a new performance or semantic judgment. */
export function isValidOriginalRepetitionProof(value: unknown): value is OriginalRepetitionProof {
  const proof = value as OriginalRepetitionProof;
  if (!proof || proof.version !== ORIGINAL_REPETITION_POLICY_VERSION || !Number.isFinite(date(proof.observedAt))
    || !validHash(proof.contentHash) || !validHash(proof.contextHash) || !validHash(proof.queryHash)
    || !same(proof.policy, POLICY) || !isValidHistory(proof.history)
    || !Array.isArray(proof.comparedPosts) || proof.comparedPosts.length > POLICY.maximumComparators
    || !proof.comparedPosts.every(post => isValidComparedPost(post)
      && (!post.viralEvidence || date(post.viralEvidence.checkedAt) <= date(proof.observedAt))
      && (!post.viralEvidence || post.viralEvidence.viralLikesThreshold === proof.history.viralLikesThreshold)
      && (!post.family.latestPostedAt || date(post.family.latestPostedAt) <= date(proof.observedAt)))
    || unique(proof.comparedPosts.map(post => post.tweetId)).length !== proof.comparedPosts.length
    || !Array.isArray(proof.matchedPosts) || !parseOriginalRepetitionAssessment(proof.assessment)
    || proof.assessment.verdict === 'uncertain') return false;
  if (proof.directedRevisitIds !== undefined && (!Array.isArray(proof.directedRevisitIds)
    || proof.directedRevisitIds.length > POLICY.maximumComparators
    || proof.directedRevisitIds.some(id => !proof.comparedPosts.some(post => post.tweetId === id && post.status === 'posted')))) return false;
  if (proof.contextHash !== contextHash(proof)) return false;
  const matched = proof.assessment.matchedTweetIds.map(id => proof.comparedPosts.find(post => post.tweetId === id));
  if (matched.some(post => !post) || !same(matched, proof.matchedPosts)) return false;
  // One measured winner can anchor the take family. Later returns need not
  // independently go viral, but every matched original must clear the live
  // family's spacing and publication boundaries.
  return proof.assessment.verdict === 'fresh' || matched.some(post => post.reuseEligible && Boolean(post.viralEvidence))
    && matched.every(post => clearsFamilySpacing(post, date(proof.observedAt)))
    && proof.history.queuedReturnIds.length === 0 && !proof.history.recentOriginals.some(post => post.returning);
}

function storedProofValue(tweet: Pick<Tweet, 'assessmentReceipt'> & Record<string, unknown>): unknown {
  const receipt = tweet.assessmentReceipt as (Tweet['assessmentReceipt'] & { repetition?: unknown }) | undefined;
  const decision = receipt?.editorialDecision as typeof receipt.editorialDecision & { repetition?: unknown };
  if (decision?.repetition !== undefined) return decision.repetition;
  if (receipt?.repetition !== undefined) return receipt.repetition;
  return tweet.originalRepetition;
}

function storedProof(tweet: Pick<Tweet, 'assessmentReceipt'> & { content?: string } & Record<string, unknown>): OriginalRepetitionProof | null {
  const value = storedProofValue(tweet);
  return isValidOriginalRepetitionProof(value) && (typeof tweet.content !== 'string' || value.contentHash === hash(tweet.content)) ? value : null;
}

function originalRows(tweets: Tweet[]): Tweet[] {
  const byId = new Map<string, Tweet>();
  for (const tweet of tweets) {
    if (!validId(tweet?.id) || tweet.type !== 'original' || typeof tweet.content !== 'string' || !tweet.content.trim()
      || !['queued', 'posted', 'deleted_from_x'].includes(tweet.status) || tweet.status === 'queued' && Boolean(tweet.quarantinedAt)) continue;
    if (!byId.has(tweet.id)) byId.set(tweet.id, tweet);
  }
  return [...byId.values()];
}

function published(tweet: Tweet, now: number): boolean {
  return ['posted', 'deleted_from_x'].includes(tweet.status) && validId(tweet.xTweetId)
    && Number.isFinite(date(tweet.postedAt)) && date(tweet.postedAt) <= now;
}

/** Coverage starts at publication. Fresh owner posts need no mature performance to occupy a subject. */
export function recentExternalOriginals(history: TweetPerformance[], now: number): TweetPerformance[] {
  return history.filter(row => validId(row.xTweetId) && date(row.postedAt) >= now - RECENT_STORY_MS
    && date(row.postedAt) <= date(row.checkedAt) && date(row.checkedAt) <= now && verifiedHumanOriginal(row));
}

/** Read-only public originals without an internal Tweet. Local lifecycle rows always win a join. */
export function unionHumanOriginals(tweets: Tweet[], measured: TweetPerformance[], agentId?: string): Tweet[] {
  const linked = new Set(tweets.map(tweet => tweet.xTweetId));
  const rows = [...tweets];
  for (const entry of measured) {
    if (linked.has(entry.xTweetId) || entry.tweetId || !verifiedHumanOriginal(entry)
      || entry.agentId && agentId && entry.agentId !== agentId) continue;
    rows.push({ id: `timeline:${entry.xTweetId}`, agentId: agentId || entry.agentId || '', xTweetId: entry.xTweetId,
      content: entry.content, type: 'original', status: 'posted', topic: entry.topic, format: entry.format,
      createdAt: entry.postedAt, postedAt: entry.postedAt } as Tweet);
    linked.add(entry.xTweetId);
  }
  return rows;
}

function buildFamilies(rows: Tweet[]): Map<string, Set<string>> {
  const edges = new Map(rows.map(tweet => [tweet.id, new Set([tweet.id])]));
  for (const tweet of rows) {
    const proof = storedProof(tweet as Tweet & Record<string, unknown>);
    const matches = new Set(proof?.assessment.verdict === 'repeat' ? proof.matchedPosts.map(post => post.tweetId) : []);
    if (tweet.priorWinningPostId) matches.add(tweet.priorWinningPostId);
    for (const tweetId of matches) {
      if (!edges.has(tweetId)) edges.set(tweetId, new Set([tweetId]));
      edges.get(tweet.id)!.add(tweetId);
      edges.get(tweetId)!.add(tweet.id);
    }
  }
  const result = new Map<string, Set<string>>();
  for (const id of edges.keys()) {
    if (result.has(id)) continue;
    const family = new Set<string>(), pending = [id];
    while (pending.length) {
      const next = pending.pop()!;
      if (family.has(next)) continue;
      family.add(next);
      for (const linked of edges.get(next) || []) if (!family.has(linked)) pending.push(linked);
    }
    for (const member of family) result.set(member, family);
  }
  return result;
}

/** Every original strictly newer than a family's latest publication is outside that family. */
function indexFamilyStates(rows: Tweet[], publishedRows: Tweet[]): Map<string, RepetitionFamily> {
  const newerCount = new Map<number, number>();
  publishedRows.forEach((row, index) => {
    const at = date(row.postedAt);
    if (!newerCount.has(at)) newerCount.set(at, index);
  });
  const byId = new Map(rows.map(row => [row.id, row]));
  const states = new Map<string, RepetitionFamily>();
  const publishedIds = new Set(publishedRows.map(row => row.id));
  for (const members of new Set(buildFamilies(rows).values())) {
    const family = [...members].flatMap(id => byId.get(id) || []);
    const latest = family.filter(row => publishedIds.has(row.id)).sort((a, b) =>
      date(b.postedAt) - date(a.postedAt) || Number(b.status === 'deleted_from_x') - Number(a.status === 'deleted_from_x'))[0];
    const state: RepetitionFamily = {
      tweetIds: [...members].sort(), latestPostedAt: latest?.postedAt || null,
      latestPostStatus: latest ? latest.status as 'posted' | 'deleted_from_x' : null,
      interveningOriginals: latest ? newerCount.get(date(latest.postedAt))! : 0,
      queuedTweetIds: family.filter(row => row.status === 'queued').map(row => row.id).sort(),
    };
    for (const id of members) states.set(id, state);
  }
  return states;
}

function validPerformance(row: TweetPerformance, now: number): boolean {
  return validId(row.xTweetId) && typeof row.content === 'string' && Boolean(row.content.trim())
    && ['manual', 'autopilot', 'timeline'].includes(row.source) && !row.referenceType && row.isTextComplete !== false
    && isMaturePerformance(row) && date(row.checkedAt) <= now && date(row.postedAt) <= now
    && ['likes', 'retweets', 'replies', 'impressions', 'engagementRate'].every(key => nonnegative(row[key]))
    && (row.quotes === undefined || nonnegative(row.quotes)) && (row.bookmarks === undefined || nonnegative(row.bookmarks));
}

export function buildOriginalRepetitionContext(input: {
  tweets: Tweet[]; performance: TweetPerformance[]; query: string; now?: number; agentId?: string; viralLikesThreshold?: number;
  priorWinningPostId?: string | null;
  priorWinningPostIds?: string[];
  preferReturn?: (comparator: OriginalRepetitionComparator) => boolean;
}): OriginalRepetitionContext {
  const now = input.now ?? Date.now();
  if (!Number.isFinite(now) || typeof input.query !== 'string') throw new Error('original_repetition_invalid_input');
  const viralLikesThreshold = nonnegative(input.viralLikesThreshold) && input.viralLikesThreshold > 0
    ? input.viralLikesThreshold : POLICY.fallbackViralLikesThreshold;
  const local = originalRows(input.tweets);
  const ownerIds = new Set(local.map(row => row.agentId).filter(Boolean));
  if (input.agentId) ownerIds.add(input.agentId);
  if (!ownerIds.size) for (const row of input.performance) if (row.agentId) ownerIds.add(row.agentId);
  if (ownerIds.size > 1) throw new Error('original_repetition_account_mismatch');
  const ownerId = [...ownerIds][0];
  const measured = latestMatureMeasurements(input.performance.filter(row => validPerformance(row, now)
    && (!row.agentId || row.agentId === ownerId)), now);
  const measuredById = new Map(measured.map(row => [row.xTweetId, row]));
  const rows = originalRows(unionHumanOriginals(input.tweets, [...measured, ...recentExternalOriginals(input.performance, now)], ownerId));
  const human = buildHumanBaseline(measured, now);
  const baseline = human.sampleCount >= POLICY.minimumMatureBaselinePosts ? human : buildPerformanceSignalBaseline(measured);
  const publishedRows = rows.filter(tweet => published(tweet, now)).sort((a, b) => date(b.postedAt) - date(a.postedAt) || a.id.localeCompare(b.id));
  const familyStates = indexFamilyStates(rows, publishedRows);
  const queuedReturnIds = rows.filter(tweet => tweet.status === 'queued' && (tweet.priorWinningPostId || storedProof(tweet as Tweet & Record<string, unknown>)?.assessment.verdict === 'repeat')).map(tweet => tweet.id).sort();
  const recentOriginals = publishedRows.slice(0, POLICY.maximumReturnsPerPosts - 1).map(tweet => ({
    tweetId: tweet.id, postedAt: tweet.postedAt!, returning: Boolean(tweet.priorWinningPostId) || storedProof(tweet as Tweet & Record<string, unknown>)?.assessment.verdict === 'repeat',
  }));
  const comparators = rows.map((tweet): OriginalRepetitionComparator => {
    const family = familyStates.get(tweet.id)!;
    const entry = measuredById.get(tweet.xTweetId || '');
    const metric = entry && entry.content === tweet.content && (!entry.tweetId || entry.tweetId === tweet.id)
      && Math.abs(date(entry.postedAt) - date(tweet.postedAt)) <= 2000 ? entry : undefined;
    const amplification = metric ? endorsementGatedSpreadEngagement(metric, human) : 0;
    const humanBreakout = human.sampleCount >= POLICY.minimumMatureBaselinePosts && reachesBreakoutPercentile(amplification, human.p90);
    const spread = metric ? computeRelativeSpreadSignal(metric, baseline) : null;
    const likesBreakout = metric && metric.likes >= Math.max(viralLikesThreshold, POLICY.minimumViralLikes, baseline.likes * POLICY.viralLikesMultiple);
    const proven = metric && baseline.sampleCount >= POLICY.minimumMatureBaselinePosts && !spread.projectedTo24Hours
      && (likesBreakout || humanBreakout || spread.score >= POLICY.minimumRelativeSpreadScore);
    const reasons: string[] = [];
    if (tweet.status !== 'posted' || !published(tweet, now)) reasons.push(tweet.status === 'queued' ? 'queued_take_reserved' : tweet.status === 'deleted_from_x' ? 'deleted_post_not_reusable' : 'publication_time_unavailable');
    if (!proven) reasons.push('mature_viral_evidence_unavailable');
    if (!family.latestPostedAt || now - date(family.latestPostedAt) < POLICY.minimumDaysBetweenReturns * 24 * 60 * 60 * 1000) reasons.push('minimum_spacing_not_met');
    if (family.latestPostStatus === 'deleted_from_x') reasons.push('latest_return_deleted');
    if (family.interveningOriginals < POLICY.minimumInterveningOriginals) reasons.push('minimum_intervening_originals_not_met');
    if (family.queuedTweetIds.length) reasons.push('same_take_already_queued');
    if (queuedReturnIds.length || recentOriginals.some(post => post.returning)) reasons.push('return_share_reserved');
    const viralEvidence: OriginalViralEvidence | undefined = proven ? {
      source: 'official_x_performance_history', snapshotId: `performance:${metric.xTweetId}:${metric.checkedAt}`,
      xTweetId: metric.xTweetId, postedAt: metric.postedAt, checkedAt: metric.checkedAt,
      likes: metric.likes, retweets: metric.retweets, replies: metric.replies, impressions: metric.impressions,
      ...(metric.quotes === undefined ? {} : { quotes: metric.quotes }), ...(metric.bookmarks === undefined ? {} : { bookmarks: metric.bookmarks }),
      baselineLikes: baseline.likes, baselinePosts: baseline.sampleCount, viralLikesThreshold, measuredRelativeSpread: spread.score,
      amplification, ...(humanBreakout ? { humanP90: human.p90 } : {}),
      metricCoverage: spread.metricCoverage, criterion: humanBreakout && !likesBreakout ? 'human_p90_breakout' : likesBreakout ? 'mature_likes_breakout' : 'mature_relative_spread',
    } : undefined;
    const humanEntry = Boolean(entry && verifiedHumanOriginal(entry));
    const authorship: RepetitionComparatorAuthorship = (
      tweet.contentProvenance === 'generated_v2'
      || entry?.source === 'autopilot'
      || entry?.authorshipProvenance === 'known_clawfable_generated'
      || (!humanEntry && Boolean(tweet.generationRunId || tweet.draftCandidateId || tweet.generationModel || tweet.assessmentReceipt?.editorialDecision))
    )
      ? 'bot_generated'
      : (tweet.id.startsWith('timeline:') || humanEntry)
        ? 'owner_human'
        : 'unknown';
    const sources = sourceIds(tweet).filter(validId).slice(0, 10);
    return { tweetId: tweet.id, ...(tweet.xTweetId ? { xTweetId: tweet.xTweetId } : {}), content: tweet.content,
      ...(validId(tweet.topic) ? { topic: tweet.topic } : {}),
      ...(sources.length ? { sourceDocumentIds: sources } : {}),
      ...(validId(tweet.storyClusterId) ? { storyClusterId: tweet.storyClusterId } : {}),
      ...(validId(tweet.networkTopicId) ? { networkTopicId: tweet.networkTopicId } : {}),
      contentHash: hash(tweet.content), status: tweet.status, postedAt: Number.isFinite(date(tweet.postedAt)) ? tweet.postedAt! : null,
      authorship, reuseEligible: reasons.length === 0, eligibilityReasons: reasons.length ? reasons : ['mature_viral_proof_and_spacing_met'], family,
      ...(viralEvidence ? { viralEvidence } : {}) };
  });
  const eligible = comparators.filter(row => row.content.length <= POLICY.maximumPostCharacters);
  const eligibleById = new Map(eligible.map(row => [row.tweetId, row]));
  const recentPublished = publishedRows.filter(tweet => tweet.status === 'posted' && eligibleById.has(tweet.id))
    .slice(0, RECENT_PUBLISHED_COMPARATOR_LIMIT).map(tweet => eligibleById.get(tweet.id)!);
  const byId = new Map(rows.map(row => [row.id, row]));
  const recencyTime = (row: OriginalRepetitionComparator) => {
    const tweet = byId.get(row.tweetId)!, postedAt = date(tweet.postedAt), createdAt = date(tweet.createdAt);
    return Number.isFinite(postedAt) ? postedAt : Number.isFinite(createdAt) ? createdAt : 0;
  };
  const recent = [...eligible].sort((a, b) => recencyTime(b) - recencyTime(a) || a.tweetId.localeCompare(b.tweetId));
  const recencyRank = new Map(recent.map((row, index) => [row.tweetId, index]));
  // BM25 ranks rare shared terms above repeated account-wide filler. This is
  // retrieval only: neither terms nor scores can declare two takes duplicates.
  // Compare the actual public copy. Generated topic/thesis metadata can be
  // missing or revised, and must not displace a relevant historical sentence.
  const terms = new Map(eligible.map(row => [row.tweetId, significantResearchTokens(row.content)]));
  const frequencies = new Map<string, number>();
  for (const document of terms.values()) for (const term of new Set(document)) frequencies.set(term, (frequencies.get(term) || 0) + 1);
  const averageLength = Math.max(1, [...terms.values()].reduce((sum, document) => sum + document.length, 0) / Math.max(1, terms.size));
  const queryTerms = new Set(significantResearchTokens(input.query));
  const scores = new Map(eligible.map(row => {
    const document = terms.get(row.tweetId)!, termCounts = new Map<string, number>();
    for (const term of document) termCounts.set(term, (termCounts.get(term) || 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const frequency = termCounts.get(term) || 0, documentsWithTerm = frequencies.get(term) || 0;
      const inverseFrequency = Math.log(1 + (eligible.length - documentsWithTerm + 0.5) / (documentsWithTerm + 0.5));
      score += inverseFrequency * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * document.length / averageLength));
    }
    return [row.tweetId, score] as const;
  }));
  const relevant = [...eligible].sort((a, b) => scores.get(b.tweetId)! - scores.get(a.tweetId)! || recencyRank.get(a.tweetId)! - recencyRank.get(b.tweetId)!);
  const lexicalRank = new Map(relevant.map((row, index) => [row.tweetId, index]));
  const retrievalScore = (row: OriginalRepetitionComparator) => 1 / (RETRIEVAL_RANK_OFFSET + lexicalRank.get(row.tweetId)!)
    + 1 / (RETRIEVAL_RANK_OFFSET + recencyRank.get(row.tweetId)!);
  const positive = relevant.filter(row => scores.get(row.tweetId)! > 0);
  const balanced = [...positive].sort((a, b) => retrievalScore(b) - retrievalScore(a) || lexicalRank.get(a.tweetId)! - lexicalRank.get(b.tweetId)!);
  const reusable = relevant.filter(row => row.reuseEligible);
  const preferred = new Set(input.preferReturn ? reusable.filter(input.preferReturn) : []);
  const pinnedWinners = new Set([
    ...(input.priorWinningPostId ? [input.priorWinningPostId] : []),
    ...(input.priorWinningPostIds || []),
  ]);
  const winners = reusable.sort((a, b) =>
    Number(pinnedWinners.has(b.tweetId)) - Number(pinnedWinners.has(a.tweetId))
    || Number(preferred.has(b)) - Number(preferred.has(a))
    || Number(b.viralEvidence?.criterion !== 'mature_relative_spread') - Number(a.viralEvidence?.criterion !== 'mature_relative_spread')
    || (b.viralEvidence?.amplification || 0) - (a.viralEvidence?.amplification || 0)).slice(0, 4);
  // Protect recent published takes before queue/deletion recency or lexical
  // hits consume the bounded context. Retain the strongest lexical hits, then
  // balance positive matches with recency so paraphrased recent history still
  // competes for the remaining slots. These ranks only retrieve comparisons;
  // they never decide repetition or eligibility. Full-copy/size limits apply.
  const candidates = [...winners, ...recentPublished, ...recent.slice(0, 2), ...positive.slice(0, STRONG_LEXICAL_COMPARATOR_LIMIT), ...balanced, ...relevant];
  const context: OriginalRepetitionContext = {
    version: ORIGINAL_REPETITION_POLICY_VERSION, observedAt: new Date(now).toISOString(), queryHash: hash(input.query), policy: { ...POLICY },
    history: { viralLikesThreshold, originalCount: publishedRows.length, queuedCount: rows.filter(row => row.status === 'queued').length,
      deletedCount: rows.filter(row => row.status === 'deleted_from_x').length, recentOriginals, queuedReturnIds,
      ...(rows.some(row => row.id.startsWith('timeline:')) ? { includesExternalOriginals: true as const } : {}),
      omittedOversizePosts: comparators.length - eligible.length, omittedComparatorCount: eligible.length }, comparators: [],
  };
  for (const row of candidates) {
    if (context.comparators.length >= POLICY.maximumComparators) break;
    if (context.comparators.some(existing => existing.tweetId === row.tweetId)) continue;
    const next = { ...context, comparators: [...context.comparators, row], history: { ...context.history, omittedComparatorCount: eligible.length - context.comparators.length - 1 } };
    if (JSON.stringify(next).length <= POLICY.maximumContextCharacters) {
      context.comparators.push(row);
      context.history.omittedComparatorCount = eligible.length - context.comparators.length;
    }
  }
  return context;
}

export function assessOriginalRepetition(input: StoryCopy & {
  context: OriginalRepetitionContext; assessment: unknown;
}): { proof: OriginalRepetitionProof | null; issue: string | null } {
  const assessment = parseOriginalRepetitionAssessment(input.assessment), context = input.context;
  if (!assessment || typeof input.content !== 'string' || !input.content.trim() || !context
    || context.version !== ORIGINAL_REPETITION_POLICY_VERSION || !same(context.policy, POLICY) || !isValidHistory(context.history)
    || !Number.isFinite(date(context.observedAt)) || !validHash(context.queryHash) || !Array.isArray(context.comparators)
    || context.comparators.length > POLICY.maximumComparators || JSON.stringify(context).length > POLICY.maximumContextCharacters
    || context.comparators.some(post => typeof post.content !== 'string' || post.content.length > POLICY.maximumPostCharacters
      || post.contentHash !== hash(post.content) || !isValidComparedPost(post))
    || unique(context.comparators.map(post => post.tweetId)).length !== context.comparators.length) {
    return { proof: null, issue: 'Original take comparison is missing or malformed; a valid editorial assessment is required.' };
  }
  const comparedPosts = context.comparators.map(comparedPost);
  const matchedPosts = assessment.matchedTweetIds.flatMap(id => comparedPosts.filter(post => post.tweetId === id));
  const directed = directedRevisits(context, input);
  const direction = directed.length ? { directedRevisitIds: directed } : {};
  const proof: OriginalRepetitionProof = { version: ORIGINAL_REPETITION_POLICY_VERSION, observedAt: context.observedAt,
    contentHash: hash(input.content), queryHash: context.queryHash, policy: structuredClone(context.policy), history: structuredClone(context.history),
    contextHash: contextHash({ ...context, comparedPosts, ...direction }), assessment, comparedPosts, matchedPosts, ...direction };
  let issue: string | null = null;
  if (assessment.verdict === 'uncertain') issue = 'The editorial assessment could not establish that this take is fresh or an eligible spaced viral return.';
  else if (matchedPosts.length !== assessment.matchedTweetIds.length) issue = 'The editorial assessment names an unknown previous post.';
  else if (!isValidOriginalRepetitionProof(proof)) issue = 'This take repeats a previous post without mature viral proof and the required spacing or return capacity.';
  else if (matchesRecentOriginalStory(context, input)) issue = 'This story is already queued or was covered in the past 48 hours.';
  return { proof, issue };
}

/** A proactive brief must carry its chosen winner all the way through admission and dispatch. */
export function hasRequiredReturnProof(candidate: Pick<Tweet, 'sourceLane' | 'priorWinningPostId'>,
  proof?: OriginalRepetitionProof | null): boolean {
  if (candidate.sourceLane !== 'banger_return' && !candidate.priorWinningPostId) return true;
  return !!candidate.priorWinningPostId && proof?.assessment.verdict === 'repeat'
    && proof.matchedPosts.some(post => post.tweetId === candidate.priorWinningPostId
      && isProactiveReturnWinner(post, date(proof.observedAt)));
}

/** Recheck approved copy against live publication lineage without buying another judgment. */
export function getOriginalRepetitionPublishIssue(candidate: StoryCopy & Pick<Tweet, 'sourceLane' | 'priorWinningPostId'> & {
  id?: string; contentProvenance?: Tweet['contentProvenance']; generationSurface?: Tweet['generationSurface'];
}, history: Tweet[], now = Date.now()): string | null {
  const legacy = storedProofValue(candidate as typeof candidate & Record<string, unknown>) === undefined;
  if (legacy) {
    if (!hasRequiredReturnProof(candidate)) return 'Spaced return requires a proof bound to its prior original.';
    // No retrospective proof requirement. Generated originals still reserve
    // subjects; personally written copy and other surfaces remain independent.
    if (candidate.contentProvenance !== 'generated_v2' || candidate.generationSurface !== 'original') return null;
  }
  const proof = storedProof(candidate as typeof candidate & Record<string, unknown>);
  if (!legacy && (!proof || proof.contentHash !== hash(candidate.content))) return 'Original take comparison is missing, changed or not approved.';
  if (!hasRequiredReturnProof(candidate, proof))
    return 'Spaced return requires a proven mature winner with the required spacing.';
  if (!Number.isFinite(now) || proof && date(proof.observedAt) > now) return 'Original take comparison has an invalid observation time.';
  const matchingQueueIds = history.filter(tweet => proof && tweet.status === 'queued' && tweet.content === candidate.content
    && same(storedProof(tweet as Tweet & Record<string, unknown>), proof)).map(tweet => tweet.id);
  const selfIds = candidate.id ? [candidate.id] : matchingQueueIds.length === 1 ? matchingQueueIds : [];
  const rows = originalRows(history).filter(tweet => !selfIds.includes(tweet.id));
  const normalizedCandidate = normalizedCopy(candidate.content);
  if (rows.some(tweet => normalizedCopy(tweet.content) === normalizedCandidate)) return 'Exact previous copy cannot be republished through a returning-take exception.';
  // A fresh verdict compares judgments. Two opposing takes can still replay
  // the same story. For an existing queue collision keep its first reservation.
  const self = history.find(tweet => tweet.status === 'queued' && selfIds.includes(tweet.id));
  const sameStory = recentStoryMatch(candidate, now, proof?.directedRevisitIds);
  const collision = rows.find(row => {
    if (self && row.status === 'queued' && (date(row.createdAt) - date(self.createdAt)
      || row.id.localeCompare(self.id, undefined, { numeric: true })) > 0) return false;
    return sameStory(row, row.id);
  });
  const storyIssue = collision ? `This story is already ${collision.status === 'queued' ? 'queued' : 'covered in the past 48 hours'} by original ${collision.id}.` : null;
  if (proof?.assessment.verdict !== 'repeat') return storyIssue;
  const publishedRows = rows.filter(tweet => published(tweet, now)).sort((a, b) => date(b.postedAt) - date(a.postedAt) || a.id.localeCompare(b.id));
  const familyStates = indexFamilyStates(rows, publishedRows);
  const recent = publishedRows.slice(0, POLICY.maximumReturnsPerPosts - 1);
  if (recent.some(tweet => Boolean(tweet.priorWinningPostId) || storedProof(tweet as Tweet & Record<string, unknown>)?.assessment.verdict === 'repeat')
    || rows.some(tweet => tweet.status === 'queued' && (tweet.priorWinningPostId || storedProof(tweet as Tweet & Record<string, unknown>)?.assessment.verdict === 'repeat'))) {
    return 'Another returning take occupies the one-in-ten return allowance.';
  }
  for (const match of proof.matchedPosts) {
    const previous = rows.find(tweet => tweet.id === match.tweetId);
    if (!previous || hash(previous.content) !== match.contentHash || previous.status !== 'posted' || !published(previous, now)) {
      return 'The matched original is missing, changed, deleted or no longer an eligible published post.';
    }
    const family = familyStates.get(previous.id)!;
    if (family.latestPostStatus === 'deleted_from_x') return 'The latest returning take was deleted; it cannot authorize another return.';
    if (family.queuedTweetIds.length || !family.latestPostedAt
      || now - date(family.latestPostedAt) < (candidate.priorWinningPostId ? 21 : POLICY.minimumDaysBetweenReturns) * 24 * 60 * 60 * 1000
      || family.interveningOriginals < POLICY.minimumInterveningOriginals) return 'The returning take no longer clears live spacing or queue reservation.';
  }
  return storyIssue;
}

export function isProactiveReturnWinner(post: OriginalRepetitionComparedPost, now: number): boolean {
  return post.reuseEligible && !!post.viralEvidence && post.viralEvidence.criterion !== 'mature_relative_spread'
    && now - date(post.family.latestPostedAt) >= 21 * 86_400_000;
}
