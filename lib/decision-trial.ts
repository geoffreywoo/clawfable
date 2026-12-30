import type { GenerationOutcomeEvent, Tweet, TweetPerformance } from './types';
import type { authorPerformance } from './author-performance';
import type { AiSpendLedger } from './ai-budget';
import { median } from './performance-signals';

type Report = ReturnType<typeof authorPerformance>;
const middle = (values: number[]) => values.length ? median(values, 0) : null;

/** Intent to treat. The random unit is the job (shared ideas), not the winning
 * tweet. Keep failed jobs in the denominator and retain unknown cost coverage. */
export function decisionTrialReport(agentId: string, events: GenerationOutcomeEvent[], tweets: Tweet[],
  performance: TweetPerformance[], report: Report | null, ledger?: AiSpendLedger | null) {
  const jobs = new Map<string, GenerationOutcomeEvent>();
  for (const event of events) {
    const id = event.generationRunId;
    if (event.agentId !== agentId || event.surface !== 'original' || !id?.startsWith('generation-job-')
      || event.id !== id + ':terminal' || !['control-v1', 'decision-v1'].includes(String(event.metadata?.decisionTrial))) continue;
    const prior = jobs.get(id);
    if (!prior || event.createdAt > prior.createdAt) jobs.set(id, event);
  }
  const rows = [...(report?.previous.rows || []), ...(report?.current.rows || [])];
  const excluded = new Set(performance.filter(p => p.experimentHoldout).map(p => p.xTweetId));
  const editedParents = new Set(tweets.filter(t => t.agentId === agentId && t.contentProvenance === 'operator_written'
    && t.parentTweetId).map(t => String(t.parentTweetId)));
  // The winning model call alone misses paid failures and provider switches.
  const attempts = Object.values(ledger?.attempts || {}).filter(a => a.operation === 'generation' && a.state !== 'released');
  const group = (arm: string) => {
    const assigned = [...jobs.values()].filter(e => e.metadata.decisionTrial === arm);
    const ids = new Set(assigned.map(e => e.generationRunId));
    const candidates = tweets.filter(t => t.agentId === agentId && t.type === 'original' && ids.has(t.generationRunId!)
      && !t.followupForTweetId && !t.quoteTweetId && !t.parentTweetId && !t.parentDraftCandidateId && !t.parentIdeaId
      && !t.assessmentReceipt?.evaluationOnly);
    const published = candidates.filter(t => t.xTweetId && t.postedAt && ['posted', 'deleted_from_x'].includes(t.status));
    const publishedJobs = new Set(published.map(t => t.generationRunId)).size;
    const spent = attempts.filter(a => ids.has(a.runId));
    const unsettled = spent.filter(a => a.state !== 'settled' || !Number.isFinite(a.observedUsd));
    const unresolved = new Set(unsettled.map(a => a.runId));
    const completeJobs = new Set(spent.filter(a => !unresolved.has(a.runId)).map(a => a.runId));
    const observed = spent.reduce((sum, a) => sum + (a.observedUsd ?? 0), 0);
    const publicationCount = new Set(published.map(t => t.xTweetId)).size;
    // Holdout winners consumed real budget and delivered to X, but must
    // never enter the coaching comparison.
    const publishedIds = new Set(published.filter(t => t.status === 'posted' && !t.quarantinedAt && !t.experimentHoldout)
      .map(t => t.xTweetId));
    const eligible = rows.filter(r => r.author === 'generated' && publishedIds.has(r.xTweetId) && !excluded.has(r.xTweetId));
    const measured = eligible.flatMap(({ metrics: m }) => m && m.likes != null && m.bookmarks != null && m.profileClicks != null
      && [m.impressions, m.likes, m.bookmarks, m.profileClicks].every(n => Number.isSafeInteger(n) && n <= m.impressions)
      ? [{ views: m.impressions, likes: 1000*m.likes/m.impressions, bookmarks: 1000*m.bookmarks/m.impressions,
        clicks: 1000*m.profileClicks/m.impressions }] : []);
    return { jobs: ids.size, publishedJobs, jobPublishRate: ids.size ? publishedJobs / ids.size : null,
      publishedOriginals: publicationCount,
      publishedHoldouts: published.filter(t => t.experimentHoldout || excluded.has(t.xTweetId!)).length,
      queued: candidates.filter(t => t.status === 'queued').length,
      quarantined: candidates.filter(t => t.status === 'quarantined').length,
      deletedFromX: published.filter(t => t.status === 'deleted_from_x').length,
      edited: candidates.filter(t => editedParents.has(t.id) || t.editCount > 0 || t.lastEditedAt).length,
      completeCostJobs: completeJobs.size, observedGenerationUsd: spent.length ? observed : null,
      unresolvedReservationsUsd: ledger ? unsettled.reduce((sum, a) => sum + a.reservedUsd, 0) : null,
      estimatedUsdPerPublished: publicationCount && completeJobs.size === ids.size ? observed / publicationCount : null,
      eligible: eligible.length, measured: measured.length, missing: eligible.length - measured.length,
      medianImpressions: middle(measured.map(m => m.views)), medianClicksPer1000: middle(measured.map(m => m.clicks)),
      medianLikesPer1000: middle(measured.map(m => m.likes)), medianBookmarksPer1000: middle(measured.map(m => m.bookmarks)) };
  };
  return { version: 'decision-trial-1', scope: 'retained_job_outcomes', lifetimeComplete: false,
    audienceFrom: report?.previous.from ?? null, audienceUntilExclusive: report?.current.untilExclusive ?? null,
    control: group('control-v1'), decision: group('decision-v1') };
}
