import { aiBudgetDay, nextAiBudgetDayAt } from './ai-budget';
import { median } from './performance-signals';
import type { PostLogEntry, Tweet, TweetPerformance } from './types';

const HOUR = 3_600_000;
const AUTHORS = ['owner', 'generated', 'edited', 'codex_assisted', 'unknown'] as const;
type Author = typeof AUTHORS[number];
type Channel = 'autopilot' | 'manual' | 'external' | 'unknown';
type Input = {
  agentId: string;
  tweets: Tweet[];
  /** Exact-copy join from loadEditorialPerformance. Never infer ownership from source alone. */
  performance: TweetPerformance[];
  postLog?: PostLogEntry[];
  now?: number;
};

const validId = (id: unknown): id is string => typeof id === 'string' && /^\d+$/.test(id);
const count = (x: number | null | undefined) => Number.isFinite(x) && x! >= 0 ? x! : null;
const daysBefore = (day: string, n: number) =>
  new Date(Date.parse(day + 'T00:00:00Z') - n * 24 * HOUR).toISOString().slice(0, 10);

function attribute(post: Tweet | undefined, sample: TweetPerformance | undefined, channel: Channel): Author {
  if (!post) {
    return channel === 'external' && sample?.voiceCorpusVersion && !sample.tweetId
      && sample.authorshipProvenance === 'attested_owner_external' ? 'owner' : 'unknown';
  }
  if (sample && (sample.content !== post.content || (sample.tweetId && sample.tweetId !== post.id))) return 'unknown';
  // Human edits, assistant edits and other rewrites can all have operator lineage.
  // The parent proves derivation, not the identity of the person at the keyboard.
  if (post.parentTweetId || post.parentDraftCandidateId || post.parentIdeaId || post.editCount > 0
    || (post.originalContent && post.originalContent !== post.content)) return 'edited';
  if (post.authorshipOrigin === 'codex_assisted' || sample?.authorshipProvenance === 'codex_assisted') return 'codex_assisted';
  if (post.contentProvenance === 'generated_v2') return post.authorshipOrigin === 'owner'
    || sample?.authorshipProvenance === 'operator_composed' || sample?.authorshipProvenance === 'attested_owner_external'
    ? 'unknown' : 'generated';
  if (!post.generationRunId && !post.draftCandidateId && !post.generationProvider && !post.generationModel
    && post.contentProvenance === 'operator_written' && post.authorshipOrigin === 'owner'
    && sample?.voiceCorpusVersion && sample.authorshipProvenance === 'operator_composed') return 'owner';
  return 'unknown';
}

function metrics(sample?: TweetPerformance) {
  // Older X imports defaulted absent reach to zero. Do not treat that as a measured audience.
  if (!sample || !count(sample.impressions)) return null;
  return { checkedAt: sample.checkedAt, impressions: sample.impressions, likes: count(sample.likes),
    reposts: count(sample.retweets), bookmarks: count(sample.bookmarks), replies: count(sample.replies),
    quotes: count(sample.quotes), profileClicks: count(sample.profileClicks) };
}

type Row = { xTweetId: string; postedAt: string; author: Author; channel: Channel; metrics: ReturnType<typeof metrics> };
function summarize(rows: Row[]) {
  const observations = rows.flatMap(row => row.metrics ? [row.metrics] : []);
  // Pool only impressions for which the corresponding action was measured.
  function rate(key: 'likes' | 'reposts' | 'bookmarks' | 'replies' | 'quotes' | 'profileClicks') {
    const covered = observations.filter(row => row[key] !== null && row.impressions > 0);
    const impressions = covered.reduce((s, row) => s + row.impressions, 0);
    const total = covered.reduce((s, row) => s + row[key]!, 0);
    return { posts: covered.length, impressions, total: covered.length ? total : null,
      per1000: impressions ? 1000 * total / impressions : null };
  }
  const rates = { likes: rate('likes'), reposts: rate('reposts'), bookmarks: rate('bookmarks'),
    replies: rate('replies'), quotes: rate('quotes'), profileClicks: rate('profileClicks') };
  return { eligible: rows.length, measured: observations.length, missing: rows.length - observations.length,
    medianImpressions: observations.length ? median(observations.map(row => row.impressions), 0) : null,
    likesPer1000: rates.likes.per1000, repostsPer1000: rates.reposts.per1000, bookmarksPer1000: rates.bookmarks.per1000,
    rates };
}

const LEARNING_VARIANT = 'owner-outcomes-1';
function heldOut(record: Tweet | TweetPerformance) {
  const flags = record as { holdout?: boolean; reservedForEvaluation?: boolean; evaluationOnly?: boolean };
  return record.experimentHoldout || flags.holdout || flags.reservedForEvaluation || flags.evaluationOnly;
}

function matchedCoverage(rows: Row[]) {
  const measuredIds: string[] = [], missingIds: string[] = [];
  const complete = rows.flatMap(({ xTweetId, metrics: m }) => {
    if (!m || m.likes == null || m.profileClicks == null
      || ![m.impressions, m.likes, m.profileClicks].every(Number.isSafeInteger)
      || m.likes > m.impressions || m.profileClicks > m.impressions) {
      missingIds.push(xTweetId);
      return [];
    }
    measuredIds.push(xTweetId);
    return [{ impressions: m.impressions, likes: 1000 * m.likes / m.impressions, clicks: 1000 * m.profileClicks / m.impressions }];
  });
  const middle = (key: 'impressions' | 'likes' | 'clicks') => complete.length ? median(complete.map(m => m[key]), 0) : null;
  return { eligible: rows.length, measured: complete.length, missing: missingIds.length, measuredIds, missingIds,
    medianImpressions: middle('impressions'), medianLikesPer1000: middle('likes'), medianClicksPer1000: middle('clicks') };
}

/** Descriptive within-period comparison. Use the same complete posts for all three medians. */
function compareLearning(rows: Row[]) {
  const tagged = rows.filter(r => r.author === 'generated');
  if (!tagged.length) return null;
  const first = Math.min(...tagged.map(r => Date.parse(r.postedAt)));
  const owner = matchedCoverage(rows.filter(r => r.author === 'owner' && Date.parse(r.postedAt) >= first));
  const generated = matchedCoverage(tagged);
  const measures = ['medianImpressions', 'medianLikesPer1000', 'medianClicksPer1000'] as const;
  const status = owner.measured < 5 || generated.measured < 10 ? 'insufficient_data'
    : measures.every(key => generated[key]! > owner[key]!) ? 'ahead'
    : measures.every(key => generated[key]! < owner[key]!) ? 'behind' : 'mixed';
  return { promptVariant: LEARNING_VARIANT, firstPostedAt: new Date(first).toISOString(), owner, generated, status };
}

/** Two fully aged fortnight windows. Measures audience response, never a publishing receipt or an authorship vote. */
export function authorPerformance({ agentId, tweets, performance, postLog = [], now = Date.now() }: Input) {
  const end = aiBudgetDay(new Date(now - 20 * HOUR));
  const middle = daysBefore(end, 14), start = daysBefore(end, 28);
  const samples = new Map<string, TweetPerformance[]>();
  const app = new Map<string, Tweet>();
  const conflicting = new Set<string>();
  const dispatch = new Map<string, Set<Channel>>();
  let firstCheck = Infinity, lastCheck = -Infinity;
  for (const post of tweets) {
    if (post.agentId !== agentId || !validId(post.xTweetId) || !['posted', 'deleted_from_x'].includes(post.status)) continue;
    if (app.has(post.xTweetId) && app.get(post.xTweetId)!.id !== post.id) conflicting.add(post.xTweetId);
    app.set(post.xTweetId, post);
  }
  for (const log of postLog) {
    if (log.agentId !== agentId || !validId(log.xTweetId) || (log.action && log.action !== 'posted')
      || /reply|_error$/.test(log.format || '')) continue;
    const post = app.get(log.xTweetId);
    if (post && log.tweetId && log.tweetId !== post.id) { conflicting.add(log.xTweetId); continue; }
    const channels = dispatch.get(log.xTweetId) || new Set<Channel>();
    channels.add(log.source === 'manual' ? 'manual'
      : log.source === 'cron' || log.source === 'autopilot' ? 'autopilot' : 'unknown');
    dispatch.set(log.xTweetId, channels);
  }
  for (const row of performance) {
    if ((row.agentId && row.agentId !== agentId) || !validId(row.xTweetId)) continue;
    const checked = Date.parse(row.checkedAt), posted = Date.parse(row.postedAt);
    if (!(posted <= checked && checked <= now)) continue;
    firstCheck = Math.min(firstCheck, checked);
    lastCheck = Math.max(lastCheck, checked);
    const list = samples.get(row.xTweetId) || [];
    list.push(row);
    samples.set(row.xTweetId, list);
  }

  function period(from: string, until: string) {
    const rows: Row[] = [];
    const learningRows: Row[] = [];
    const excluded = { deleted: 0, reference: 0, media: 0, incomplete: 0 };
    for (const id of new Set([...app.keys(), ...samples.keys()])) {
      const post = app.get(id), history = samples.get(id) || [];
      const postedAt = history[0]?.postedAt || post?.postedAt;
      if (!postedAt || !Number.isFinite(Date.parse(postedAt))) continue;
      const day = aiBudgetDay(new Date(postedAt));
      if (day < from || day >= until) continue;
      if (post?.status === 'deleted_from_x') { excluded.deleted++; continue; }
      if ((post && post.type !== 'original') || post?.followupForTweetId || post?.quoteTweetId
        || history.some(r => r.referenceType || r.referencedTweetId || r.followupForTweetId)) { excluded.reference++; continue; }
      if ((post?.mediaExperimentType && post.mediaExperimentType !== 'text_only')
        || history.some(r => r.hasMedia || (r.mediaExperimentType && r.mediaExperimentType !== 'text_only'))) { excluded.media++; continue; }
      if (history.some(r => r.isTextComplete === false)) { excluded.incomplete++; continue; }
      const checked = history.filter(r => {
        const age = Date.parse(r.checkedAt) - Date.parse(postedAt);
        return age >= 18 * HOUR && age < 20 * HOUR;
      }).sort((a, b) => Date.parse(a.checkedAt) - Date.parse(b.checkedAt))[0];
      const identity = checked || history[0];
      const channels = dispatch.get(id);
      const channel: Channel = channels?.size === 1 ? [...channels][0]
        : !post && !channels && !identity?.tweetId && identity?.source === 'timeline' ? 'external' : 'unknown';
      const conflict = conflicting.has(id) || history.some(r => r.content !== identity.content
        || (r.tweetId && (post ? post.id !== r.tweetId : r.tweetId !== identity.tweetId))
        || (!post && (r.authorshipProvenance === 'known_clawfable_generated' || r.authorshipProvenance === 'codex_assisted')));
      const row: Row = { xTweetId: id, postedAt, channel, author: conflict ? 'unknown' : attribute(post, identity, channel),
        metrics: metrics(checked) };
      rows.push(row);
      // Only a matching public observation establishes the cohort start. A later
      // clean reading cannot undo a held-out experiment or qualify an edit.
      if (identity && !(post && heldOut(post)) && !history.some(heldOut)
        && !post?.quarantinedAt && !post?.assessmentReceipt?.evaluationOnly
        && (row.author === 'owner' || (row.author === 'generated' && post?.promptVariant === LEARNING_VARIANT))) {
        learningRows.push(row);
      }
    }
    rows.sort((a, b) => b.postedAt.localeCompare(a.postedAt));
    const groups = Object.fromEntries(AUTHORS.map(key => [key, summarize(rows.filter(row => row.author === key))]));
    // Noon UTC on the preceding date is always on that Pacific day, even across DST.
    const firstMidnight = nextAiBudgetDayAt(Date.parse(daysBefore(from, 1) + 'T12:00:00Z'));
    return { from, untilExclusive: until, historyStartsLate: firstCheck > firstMidnight + 18 * HOUR,
      groups, excluded, rows, learningComparison: compareLearning(learningRows) };
  }
  return { version: 'author-performance-1', timeZone: 'America/Los_Angeles', minHours: 18, untilHoursExclusive: 20,
    oldestCheck: Number.isFinite(firstCheck) ? new Date(firstCheck).toISOString() : null,
    newestCheck: Number.isFinite(lastCheck) ? new Date(lastCheck).toISOString() : null,
    current: period(middle, end), previous: period(start, middle) };
}
