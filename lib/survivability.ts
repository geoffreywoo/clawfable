/**
 * Survivability guardrails for autopilot posting.
 *
 * Protects accounts from detection by:
 * 1. Jittering post timing (±15% of interval)
 * 2. Enforcing content diversity (no consecutive same-format/topic)
 * 3. Detecting near-duplicate content before posting
 * 4. Enforcing daily original-post caps regardless of settings
 */

import type { Tweet, PostLogEntry } from './types';
import { isLeadingXMention } from './entity-mentions';
import { classifyDraftShapeSignature } from './shape-signature';

// ─── Timing jitter ──────────────────────────────────────────────────────────

export const POST_INTERVAL_JITTER_FRACTION = 0.15;

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index++) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Deterministic unit-interval sample for a seed (mulberry32 over an FNV-1a hash). */
function seededUnit(seed: string): number {
  let t = hashSeed(seed) + 0x6d2b79f5;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Given a base interval in ms, returns a jittered interval ±15%.
 * Posts at perfectly regular intervals are the #1 bot detection signal.
 *
 * Pass the scheduling anchor (for example the last posted-at timestamp) as
 * `seed` so every cron tick evaluating the same slot samples the same
 * interval. Re-rolling per tick lets the first low draw win, which collapses
 * the spread to a few minutes and pushes the realized rate above postsPerDay.
 */
export function jitterInterval(baseMs: number, seed?: string | null): number {
  const min = baseMs * (1 - POST_INTERVAL_JITTER_FRACTION);
  const max = baseMs * (1 + POST_INTERVAL_JITTER_FRACTION);
  const unit = seed ? seededUnit(seed) : Math.random();
  return Math.round(min + unit * (max - min));
}

// ─── Daily hard cap ─────────────────────────────────────────────────────────

/** Absolute max original posts per day, regardless of user settings. */
export const DAILY_HARD_CAP = 12;

/** Absolute max postsPerDay the user can configure. */
export const MAX_POSTS_PER_DAY_SETTING = 12;

/**
 * Autopilot never schedules more than this many automated originals per day,
 * whatever the setting says. Status, health, and the posting tick must all
 * derive cadence from the same clamp so the UI never promises a window the
 * tick will not honor.
 */
export const MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY = 5;

export function effectivePostsPerDay(requested: number): number {
  return Math.min(MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY, clampPostsPerDay(requested));
}

/** Longform-aware hard cap for a single X post or reply. */
export const X_POST_TEXT_LIMIT = 4000;

const NON_ORIGINAL_POST_FORMATS = new Set([
  'auto_reply',
  'auto_reply_high_value',
  'proactive_reply',
  'proactive_like',
  'auto_follow',
  'cron',
  'learning',
  'queue_refresh',
  'system',
]);

function isOriginalPostEntry(entry: PostLogEntry): boolean {
  const format = (entry.format || '').toLowerCase();
  if (NON_ORIGINAL_POST_FORMATS.has(format)) return false;
  if (format.endsWith('_error')) return false;
  return true;
}

/** Both dispatch and the slot forecast charge only automated original posts against this cap. */
export function countsTowardRollingPostCap(entry: PostLogEntry): boolean {
  return (entry.source === 'autopilot' || entry.source === 'cron')
    && (!entry.action || entry.action === 'posted') && isOriginalPostEntry(entry);
}

export function countPostsInLast24h(postLog: PostLogEntry[]): number {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  return postLog.filter(entry => countsTowardRollingPostCap(entry) && Date.parse(entry.postedAt) >= cutoff).length;
}

/**
 * Returns true if posting another tweet would exceed the daily hard cap.
 */
export function isDailyCapReached(postLog: PostLogEntry[]): boolean {
  return countPostsInLast24h(postLog) >= DAILY_HARD_CAP;
}

// ─── Content diversity ──────────────────────────────────────────────────────

/**
 * Check if the candidate tweet's format or topic repeats the last N posts.
 * Posting 3+ consecutive tweets on the same topic or in the same format
 * is a strong bot signal.
 */
export function isRepetitiveContent(
  candidateFormat: string,
  candidateTopic: string,
  recentPosts: Array<{ format: string; topic: string }>,
  maxConsecutive = 2
): boolean {
  if (recentPosts.length < maxConsecutive) return false;

  const recent = recentPosts.slice(0, maxConsecutive);

  // Check format repetition
  if (candidateFormat && candidateFormat !== 'unknown') {
    const allSameFormat = recent.every(
      (p) => p.format.toLowerCase() === candidateFormat.toLowerCase()
    );
    if (allSameFormat) return true;
  }

  // Check topic repetition
  if (candidateTopic && candidateTopic !== 'general') {
    const allSameTopic = recent.every(
      (p) => p.topic.toLowerCase() === candidateTopic.toLowerCase()
    );
    if (allSameTopic) return true;
  }

  return false;
}

// ─── Near-duplicate detection ───────────────────────────────────────────────

/**
 * Normalize text for comparison: lowercase, strip mentions/URLs/punctuation,
 * collapse whitespace.
 */
function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/@\w+/g, '')           // strip mentions
    .replace(/https?:\/\/\S+/g, '') // strip URLs
    .replace(/[^\w\s]/g, '')        // strip punctuation
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compute bigram (2-gram) overlap ratio between two strings.
 * Returns 0.0 to 1.0 where 1.0 = identical bigram sets.
 */
function bigramSimilarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1.0 : 0.0;

  const bigrams = (s: string): Set<string> => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) {
      set.add(s.slice(i, i + 2));
    }
    return set;
  };

  const setA = bigrams(a);
  const setB = bigrams(b);
  let intersection = 0;
  for (const bg of setA) {
    if (setB.has(bg)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Check if a candidate tweet is too similar to any recent post.
 * Threshold of 0.6 catches paraphrases while allowing topic overlap.
 */
export function isNearDuplicate(
  candidate: string,
  recentPosts: string[],
  threshold = 0.6
): { isDuplicate: boolean; matchedContent?: string; similarity?: number } {
  const normalizedCandidate = normalizeForComparison(candidate);
  if (!normalizedCandidate) return { isDuplicate: false };

  for (const post of recentPosts) {
    const normalizedPost = normalizeForComparison(post);
    if (!normalizedPost) continue;

    const sim = bigramSimilarity(normalizedCandidate, normalizedPost);
    if (sim >= threshold) {
      return { isDuplicate: true, matchedContent: post, similarity: sim };
    }
  }

  return { isDuplicate: false };
}

export const RECENT_POST_DUPLICATE_THRESHOLD = 0.72;

export function getRecentPostDuplicateIssue(
  candidate: string,
  recentPosts: string[],
  threshold = RECENT_POST_DUPLICATE_THRESHOLD,
): string | null {
  const duplicate = isNearDuplicate(candidate, recentPosts, threshold);
  if (!duplicate.isDuplicate) return null;

  const score = typeof duplicate.similarity === 'number'
    ? `${Math.round(duplicate.similarity * 100)}%`
    : 'high';
  const preview = (duplicate.matchedContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);

  return `Recent duplicate gate: queued draft is ${score} similar to a recent live post${preview ? ` (“${preview}”)` : ''}.`;
}

// ─── Internal prompt leak detection ─────────────────────────────────────────

const INTERNAL_PROMPT_LEAK_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /(?:^|\n)\s*#{1,6}\s*(?:operator voice reference|manual\s*\/\s*operator voice anchors|manual topic priors|operator voice directives|style fingerprint|hard blocklist|learnings from account performance|prescriptive rules|soul\.md|voice profile|clawfable platform goal|critical safety rules|reply strategy|autonomy mode|bandit slot plan|creative lanes|post portfolio roles|media experiments|source-aware planner|recently posted|engagement data|audience context|active topic bias|exploration budget)\b/i,
    label: 'an internal markdown heading',
  },
  {
    pattern: /\bmanual\/operator-written tweets\b/i,
    label: 'operator-written tweet calibration text',
  },
  {
    pattern: /\bDerived from \d+ manually posted or operator-written tweets\b/i,
    label: 'operator voice reference metadata',
  },
  {
    pattern: /\bmatch voice, sentiment, tone, topic boundaries\b/i,
    label: 'voice matching instructions',
  },
  {
    pattern: /\bUse these as VOICE calibration examples\b/i,
    label: 'voice calibration instructions',
  },
  {
    pattern: /\bVoice anchors:\b/i,
    label: 'voice anchor metadata',
  },
  {
    pattern: /(?:^|\n)\s*Style analysis:\s*/i,
    label: 'style analysis metadata',
  },
  {
    pattern: /(?:^|\n)\s*-\s*(?:Tone|Topics|Communication style|Anti-goals|Creator):/i,
    label: 'voice profile metadata',
  },
];

export function getInternalPromptLeakIssue(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const match = INTERNAL_PROMPT_LEAK_PATTERNS.find(({ pattern }) => pattern.test(trimmed));
  if (!match) return null;

  return `Internal prompt leak gate: draft contains ${match.label}.`;
}

// ─── Draft completeness detection ──────────────────────────────────────────

const TERMINAL_PUNCTUATION_RE = /[.!?…'")\]]$/;
const TRAILING_DELIMITER_RE = /(?:[,:;\/\\([{]|[-–—])$/;
const INCOMPLETE_FRAGMENT_RE = /^(?:the|a|an)\s+(?:only|best|worst|first|last|next|real|whole|same|main|biggest|smallest|hardest|easiest|most|least|key|problem|point|reason|question|answer|difference)\b|^(?:because|while|if|when|unless|until|although|though|where|which|who|whose|that|than|then|and|or|but|so|to|for|with|without|from|into|onto|about|around|through|under|over|between|across)\b/i;
const SHORT_TRAILING_TOKEN_RE = /^[a-z]{1,3}$/;
const PRECEDING_CONNECTOR_RE = /^(?:than|because|while|if|when|unless|until|although|though|where|which|who|whose|that|then|and|or|but|so|to|for|with|without|from|into|onto|about|around|through|under|over|between|across|against|inside|outside|toward|towards|via|like)$/i;
const ALLOWED_SHORT_TRAILING_TOKENS = new Set([
  'ai', 'vc', 'lp', 'gp', 'pm', 'am', 'gm', 'gn', 'us', 'uk', 'eu',
  'it', 'me', 'him', 'her',
]);

function hasUnbalancedOpeningDelimiters(text: string): boolean {
  const delimiterPairs: Array<[string, string]> = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ];

  for (const [open, close] of delimiterPairs) {
    const opens = (text.match(new RegExp(`\\${open}`, 'g')) || []).length;
    const closes = (text.match(new RegExp(`\\${close}`, 'g')) || []).length;
    if (opens > closes) return true;
  }

  const doubleQuotes = (text.match(/"/g) || []).length;
  return doubleQuotes % 2 === 1;
}

export function getTweetCompletenessIssue(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return 'Draft is empty.';

  if (hasUnbalancedOpeningDelimiters(trimmed)) {
    return 'Draft ends with an unclosed parenthesis, bracket, or quote.';
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || trimmed;
  const lastLineWords = lastLine.split(/\s+/).filter(Boolean);
  const lastLineWordCount = lastLineWords.length;
  const lastWord = lastLineWords[lastLineWords.length - 1] || '';
  const previousWord = lastLineWords[lastLineWords.length - 2] || '';

  if (TRAILING_DELIMITER_RE.test(lastLine)) {
    return `Draft ends with an unfinished clause (“${lastLine}”).`;
  }

  if (
    !TERMINAL_PUNCTUATION_RE.test(lastLine)
    && lastLineWordCount <= 4
    && INCOMPLETE_FRAGMENT_RE.test(lastLine)
  ) {
    return `Draft ends with an incomplete trailing fragment (“${lastLine}”).`;
  }

  if (
    !TERMINAL_PUNCTUATION_RE.test(lastLine)
    && trimmed.length >= 80
    && SHORT_TRAILING_TOKEN_RE.test(lastWord)
    && !ALLOWED_SHORT_TRAILING_TOKENS.has(lastWord.toLowerCase())
    && PRECEDING_CONNECTOR_RE.test(previousWord)
  ) {
    return `Draft appears to end mid-word or mid-thought (“${lastLine}”).`;
  }

  return null;
}

export function isCompleteTweetDraft(text: string): boolean {
  return getTweetCompletenessIssue(text) === null;
}

export function getTweetLengthIssue(
  text: string,
  surface: 'post' | 'reply' = 'post',
): string | null {
  const trimmed = text.trim();
  if (trimmed.length <= X_POST_TEXT_LIMIT) return null;

  const label = surface === 'reply' ? 'Reply' : 'Draft';
  return `${label} is ${trimmed.length} characters; X API posts must be ${X_POST_TEXT_LIMIT} characters or fewer.`;
}

const X_HANDLE_RE = /(^|[^\w])@([a-zA-Z0-9_]{1,15})\b/g;

function normalizeHandle(value: string): string {
  return value.replace(/^@/, '').trim().toLowerCase();
}

export function extractMentionHandles(text: string): string[] {
  const handles = new Set<string>();
  for (const match of text.matchAll(X_HANDLE_RE)) {
    handles.add(match[2].toLowerCase());
  }
  return [...handles];
}

export function getAutopostPolicyIssue(
  text: string,
  options: {
    allowedMentions?: string[];
    allowLeadingMention?: boolean;
  } = {},
): string | null {
  if (!options.allowLeadingMention && isLeadingXMention(text)) {
    return 'Autopost blocked because an original post cannot start with an @mention; put the handle after ordinary feed text.';
  }
  const allowed = new Set((options.allowedMentions || []).map(normalizeHandle).filter(Boolean));
  const unsolicited = extractMentionHandles(text)
    .filter((handle) => !allowed.has(handle));

  if (unsolicited.length === 0) return null;

  return `Autopost blocked because original posts cannot contain unsolicited @mentions: ${unsolicited.map((handle) => `@${handle}`).join(', ')}.`;
}

export function getGeneratedTweetIssue(
  text: string,
  stopReason?: string | null,
): string | null {
  if (stopReason === 'max_tokens') {
    return 'Model output hit the token limit before the draft finished.';
  }
  return getInternalPromptLeakIssue(text) || getTweetCompletenessIssue(text);
}

// ─── Queue selection with diversity ─────────────────────────────────────────

function queuedDraftExpiryMs(tweet: Tweet): number {
  const dates = [
    (tweet as Tweet & { expiresAt?: string | null }).expiresAt,
    tweet.assessmentReceipt?.validUntil,
    ...(tweet.generationEvidenceReferences || []).map((reference) => reference.expiresAt),
  ];
  return Math.min(Infinity, ...dates.filter((value) => value != null).map((value) => {
    const time = Date.parse(value!);
    return Number.isFinite(time) ? time : -Infinity;
  }));
}

function isUrgentSourcedNews(tweet: Tweet, now: number): boolean {
  const isSourced = tweet.sourceLane !== 'banger_return' && Boolean(
    tweet.storyClusterId
    || tweet.evidenceReferences?.some((ref) => Boolean(ref.sourceDocumentId))
    || tweet.generationEvidenceReferences?.some((ref) => Boolean(ref.sourceDocumentId)),
  );
  if (!isSourced) return false;
  const expiresAt = queuedDraftExpiryMs(tweet);
  return Number.isFinite(expiresAt) && expiresAt > now && expiresAt - now <= 12 * 3600_000;
}

/**
 * Pick the best tweet from the queue, preferring diversity over rank order.
 * The caller passes the queue best-first; with no recent history there is
 * nothing to diversify against, so the top-ranked draft wins.
 */
export function pickDiverseTweet(
  queue: Tweet[],
  recentPosts: Array<{ format: string; topic: string; content: string }>,
  now = Date.now(),
): Tweet | null {
  if (queue.length === 0) return null;
  if (recentPosts.length === 0) return queue[0];

  const recentContent = recentPosts.map((p) => p.content);
  const recentOpenings = recentPosts.slice(0, 3).map((p) => classifyDraftShapeSignature(p.content || '').openingClass);
  const recentWindowOpenings = recentPosts.slice(0, 5).map((p) => classifyDraftShapeSignature(p.content || '').openingClass);
  const boldOpenings = new Set(['first_person_bet', 'conditional_either']);

  // Score each candidate: prefer non-repetitive, non-duplicate tweets
  const scored = queue.map((tweet) => {
    let score = 0;

    // Penalize repetitive format/topic
    const repetitive = isRepetitiveContent(
      tweet.format || 'unknown',
      tweet.topic || 'general',
      recentPosts,
      2
    );
    if (!repetitive) score += 2;

    // Penalize near-duplicates
    const dupCheck = isNearDuplicate(tweet.content, recentContent, 0.6);
    if (!dupCheck.isDuplicate) score += 3;

    // Avoid back-to-back or heavy streaks of the same formulaic opening class
    const urgentNews = isUrgentSourcedNews(tweet, now);
    const opening = classifyDraftShapeSignature(tweet.content || '').openingClass;
    const formulaicOpening = opening !== 'declarative_thesis' && opening !== 'short_punch';
    const repeatedOpening = !formulaicOpening
      ? recentWindowOpenings.filter(prior => prior === opening).length >= 3
      : recentOpenings.length > 0 && (
      boldOpenings.has(opening)
        ? recentWindowOpenings.filter((prior) => prior === opening).length >= 2
        : (recentOpenings[0] === opening || recentOpenings.filter((prior) => prior === opening).length >= 2)
    );
    if (!repeatedOpening || urgentNews) score += 1;
    if (urgentNews) score += 1.25;

    // Slight preference for higher-ranked tweets (rank-order tiebreaker)
    const index = queue.indexOf(tweet);
    score += (queue.length - index) * 0.01;

    return { tweet, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0].tweet;
}

// ─── Settings sanitization ──────────────────────────────────────────────────

/**
 * Clamp postsPerDay to safe range. Even if the user tries to set 24,
 * we cap at MAX_POSTS_PER_DAY_SETTING.
 */
export function clampPostsPerDay(requested: number): number {
  return Math.max(1, Math.min(MAX_POSTS_PER_DAY_SETTING, Math.round(requested)));
}
