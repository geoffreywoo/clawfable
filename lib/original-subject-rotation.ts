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
};

/** Carry only terminal job failures into a new schedule. A paid reserve still owns
 * its original subjects. A failed reserve cannot discredit its queued sibling. */
export function nextBriefFailures(job: GenerationJob | null, now: number): BriefFailure[] {
  if (!job || !(job.input as { durableGeneration?: boolean } | null)?.durableGeneration) return [];
  const cp = job.checkpoints;
  const failures = ((cp.priorBriefFailures || []) as BriefFailure[]).filter(row => row.until > now);
  const until = (job.nextAttemptAt || job.createdAt) + BRIEF_FIRST_FAILURE_COOLDOWN_MS;
  if (job.status !== 'failed' || until <= now || !Array.isArray(cp.subjects_ready)) return failures;

  const queued = new Set(cp.queuedIdeas as string[] || []);
  const used = new Set((cp.ideas_ready as IdeaCandidate[] || []).filter(idea => queued.has(idea.id)).map(idea => idea.briefId));
  for (const brief of cp.subjects_ready as GenerationBriefV2[]) {
    if (!brief?.id || used.has(brief.id) || brief.ownerSteeringId) continue;
    failures.push({ briefId: brief.id, jobId: job.id, reason: job.blocker || 'failed', until,
      ...(brief.qualifiedClaimIds?.length ? { qualifiedClaimIds: brief.qualifiedClaimIds.slice() } : {}) });
  }
  return failures.slice(-16);
}

/** A newly qualified claim can reopen a story. Merely refreshing its timestamp cannot. */
export function restingBrief(failures: BriefFailure[], brief: Pick<GenerationBriefV2, 'id' | 'qualifiedClaimIds'>) {
  return failures.some(row => row.briefId === brief.id
    && !brief.qualifiedClaimIds.some(id => !row.qualifiedClaimIds?.includes(id)));
}

/** Quarantine is a planning signal only. Never turn it into a publication,
 * an owner rejection or a permanent restriction on the underlying topic. */
export function quarantinedReturnIds(tweets: Tweet[], now: number): string[] {
  return [...new Set(tweets.flatMap(tweet => {
    if (tweet.status !== 'quarantined' || !tweet.priorWinningPostId || !tweet.quarantinedAt) return [];
    const age = now - Date.parse(tweet.quarantinedAt);
    return age >= 0 && age < BRIEF_REPEAT_FAILURE_COOLDOWN_MS ? [String(tweet.priorWinningPostId)] : [];
  }))];
}
