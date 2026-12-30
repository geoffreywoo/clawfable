import type { GenerationJob } from './generation-job';
import type { GenerationBriefV2 } from './generation-v2';
import type { IdeaCandidate, Tweet } from './types';
import { BRIEF_FIRST_FAILURE_COOLDOWN_MS, BRIEF_REPEAT_FAILURE_COOLDOWN_MS } from './generation-efficiency';

export type BriefFailure = {
  briefId: string;
  jobId: string;
  reason: string;
  until: number;
  qualifiedClaimIds?: string[];
  sourceLane?: 'banger_return';
  restedByJobId?: string;
};

/** Carry only terminal job failures into a new schedule. A paid reserve still owns
 * its original subjects. A failed reserve cannot discredit its queued sibling. */
export function nextBriefFailures(job: GenerationJob | null, now: number): BriefFailure[] {
  if (!job || !(job.input as { durableGeneration?: boolean } | null)?.durableGeneration) return [];
  const cp = job.checkpoints;
  const pause = cp.returnLanePause as ReturnLanePause | undefined;
  const failures = ((cp.priorBriefFailures || []) as BriefFailure[]).filter(row => row.until > now)
    .map(row => row.sourceLane === 'banger_return' && pause?.failedJobId === row.jobId
      ? { ...row, restedByJobId: job.id } : row);
  const until = (job.nextAttemptAt || job.createdAt) + BRIEF_FIRST_FAILURE_COOLDOWN_MS;
  if (job.status !== 'failed' || until <= now || !Array.isArray(cp.subjects_ready)) return failures;

  const queued = new Set(cp.queuedIdeas as string[] || []);
  const used = new Set((cp.ideas_ready as IdeaCandidate[] || []).filter(idea => queued.has(idea.id)).map(idea => idea.briefId));
  for (const brief of cp.subjects_ready as GenerationBriefV2[]) {
    if (!brief?.id || used.has(brief.id) || brief.ownerSteeringId) continue;
    failures.push({ briefId: brief.id, jobId: job.id, reason: job.blocker || 'failed', until,
      ...(brief.sourceLane === 'banger_return' ? { sourceLane: brief.sourceLane } : {}),
      ...(brief.qualifiedClaimIds?.length ? { qualifiedClaimIds: brief.qualifiedClaimIds.slice() } : {}) });
  }
  return failures.slice(-16);
}

/** A newly qualified claim can reopen a story. Merely refreshing its timestamp cannot. */
export function restingBrief(failures: BriefFailure[], brief: Pick<GenerationBriefV2, 'id' | 'qualifiedClaimIds'>) {
  return failures.some(row => row.briefId === brief.id
    && !brief.qualifiedClaimIds.some(id => !row.qualifiedClaimIds?.includes(id)));
}

function recentReturnQuarantines(tweets: Tweet[], now: number) {
  return tweets.filter(tweet => {
    if (tweet.status !== 'quarantined' || !tweet.priorWinningPostId || !tweet.quarantinedAt) return false;
    const age = now - Date.parse(tweet.quarantinedAt);
    return age >= 0 && age < BRIEF_REPEAT_FAILURE_COOLDOWN_MS;
  });
}

/** Quarantine is a planning signal only. Never turn it into a publication,
 * an owner rejection or a permanent restriction on the underlying topic. */
export function quarantinedReturnIds(tweets: Tweet[], now: number): string[] {
  return [...new Set(recentReturnQuarantines(tweets, now).map(tweet => String(tweet.priorWinningPostId)))];
}

export type ReturnLanePause = { at: number; failedJobId?: string; quarantinedTweetIds: string[] };

/** A successful round may have no failed briefs. Retain its pause timestamp
 * so the same quarantines cannot also consume every subsequent round. */
export function lastReturnLanePauseAt(job: GenerationJob | null, now: number): number {
  const cp = job?.checkpoints;
  const at = (cp?.returnLanePause as ReturnLanePause | undefined)?.at ?? Number(cp?.priorReturnLanePauseAt);
  return at <= now && now - at < BRIEF_REPEAT_FAILURE_COOLDOWN_MS ? at : 0;
}

/** Count distinct attempts, even when both point to the same past winner.
 * Rest only proactive selection, for one new round. Exact IDs cool separately. */
export function returnLanePause(tweets: Tweet[], failures: BriefFailure[], now: number, priorPauseAt = 0): ReturnLanePause | undefined {
  const failedJobId = failures.find(row => row.until > now && row.sourceLane === 'banger_return' && !row.restedByJobId)?.jobId;
  const recent = recentReturnQuarantines(tweets, now);
  const quarantinedTweetIds = [...new Set(recent.map(tweet => String(tweet.id)))];
  const repeated = quarantinedTweetIds.length >= 2 && recent.some(tweet => Date.parse(tweet.quarantinedAt!) > priorPauseAt);
  if (!failedJobId && !repeated) return;
  return { at: now, ...(failedJobId ? { failedJobId } : {}), quarantinedTweetIds };
}
