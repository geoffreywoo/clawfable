import { forecastUpcomingPostingSlots } from './original-post-cadence';
import {aiBudgetDay, committedAiSpend, getAiBudgetSummary, type AiSpendLedger} from './ai-budget';
import {emptyQueueRetryAt, getGenerationJob, getGenerationCanary, getRetiredGenerationCanary, type GenerationJob} from './generation-job';
import {getAiOperationalState, getGenerationRuns, getTweets, getAgent, getIdeaCandidates, getDraftCandidates, getProtocolSettings, getPostLog} from './kv-storage';
import type {GenerationRunTrace, Tweet, IdeaCandidate, DraftCandidate} from './types';
import {editorialRejectionCodes} from './candidate-disposition';
import {getOriginalPostDispatch} from './original-post-dispatch';
import {generationFailureDiagnostics} from './original-queue-blocker';
import {repeatedQueueAlerts} from './original-subject-rotation';
import {ORIGINAL_EDITORIAL_POLICY_VERSION, ORIGINAL_EDITORIAL_QUALITY_THRESHOLD} from './original-editorial-policy';
import {
  ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT,
  ANTIFUND_PORTFOLIO_SNAPSHOT_VERSION,
  isAntiFundPortfolioSnapshotExpired,
} from './antifund-portfolio';

function ratio(a:number,b:number) { return b ? a/b : null; }
export function summarizeOriginalDelivery(tweets:Tweet[], runs:GenerationRunTrace[], ledger:AiSpendLedger|null, day=aiBudgetDay(), artifacts?:{ideas:IdeaCandidate[];drafts:DraftCandidate[]}) {
  const originals=tweets.filter(t=>t.type!=='reply' && !t.followupForTweetId && (!t.generationSurface || t.generationSurface==='original'));
  const confirmed=originals.filter(t=>t.xTweetId && ['posted','deleted_from_x'].includes(t.status) && t.postedAt && aiBudgetDay(new Date(t.postedAt))===day);
  const published=new Set(confirmed.map(t=>t.xTweetId)).size;
  const outputIds=new Set(Object.values(ledger?.outputs || {}).filter(o=>o.day===day).map(o=>o.tweetId));
  const queued=new Set(originals.filter(t=>outputIds.has(t.id)).map(t=>t.id)).size;
  const committed=Object.values(ledger?.attempts || {}).filter(a=>a.day===day).reduce((sum,a)=>sum+committedAiSpend(a),0)
    +(ledger?.openingBalance?.day===day ? ledger.openingBalance.unresolvedUsd : 0);
  // A resumed run has one trace id. Do not count each cron delivery as a new
  // idea batch, or include replies/follows in publishing conversions.
  const sample=[...new Map(runs.filter(r=>r.surface==='original' && r.id.startsWith('generation-job-')).map(r=>[r.id,r])).values()];
  const count=(key:string)=>sample.reduce((n,r)=>n+(r.stageCounts[key] || 0),0);
  // Multiple reviewers, reserves and replays can all produce copy calls.
  // Only attribute a retry to a job with explicit alternate outcome counters.
  const tracked=sample.filter(r=>Number.isInteger(r.stageCounts.alternateReviewFailed));
  const reviews=(key:string)=>tracked.reduce((sum,r)=>sum+(r.stageCounts[key] || 0),0);
  const alternateReviews={
    trackedJobs:tracked.length, untrackedJobs:sample.length-tracked.length,
    succeeded:reviews('alternateReviewSucceeded'), failed:reviews('alternateReviewFailed'),
    pending:reviews('alternateReviewPending'), noEligible:reviews('alternateReviewNoEligible'),
    settledInvalid:reviews('alternateReviewSettledInvalid'),
  };
  let counts={jobs:sample.length,ideas:count('ideasGenerated'),eligibleIdeas:count('ideasEligible'),selectedIdeas:count('ideasSelected'),drafts:count('draftsGenerated'),assessedDrafts:count('copyJudgeCandidates'),selectedDrafts:count('draftsSelected')};
  if (artifacts) {
    const jobs=new Set(sample.map(run=>run.id));
    const retained=<T extends IdeaCandidate|DraftCandidate>(items:T[]):T[]=>{
      const latest=new Map<string,T>();
      for (const item of items) {
        if (!jobs.has(item.generationRunId) || (item.surface && item.surface!=='original')) continue;
        const key=`${item.generationRunId}:${item.id}`;
        const previous=latest.get(key);
        if (!previous || item.updatedAt>previous.updatedAt) latest.set(key,item);
      }
      return [...latest.values()];
    };
    const ideas=retained(artifacts.ideas), drafts=retained(artifacts.drafts);
    const hasScore=(item:IdeaCandidate|DraftCandidate)=>typeof item.judgeScore==='number' && Number.isFinite(item.judgeScore);
    // Traces are overwritten on resume. Candidate identities span those
    // resumes, and a pending judge request is not a completed assessment.
    counts={jobs:sample.length,ideas:ideas.length,
      eligibleIdeas:ideas.filter(i=>(hasScore(i) || Number.isFinite(i.generatorRankScore) && ['generated','selected','reserve'].includes(i.status)) && editorialRejectionCodes(i.rejectionCodes).length===0).length,
      selectedIdeas:new Set(drafts.map(d=>`${d.generationRunId}:${d.ideaId}`)).size,
      drafts:drafts.length,assessedDrafts:drafts.filter(hasScore).length,
      // Selection precedes queue admission, posting and subsequent disposition.
      // Preserve that conversion after the mutable candidate advances.
      selectedDrafts:drafts.filter(d=>hasScore(d) &&
        ['selected','queued','posted','edited','quarantined','deleted'].includes(d.status)).length};
  }
  return {day,confirmedOriginals:published,queuedOriginals:queued,committedUsd:committed,
    costPerQueuedOriginalUsd:ratio(committed,queued),costPerPublishedOriginalUsd:ratio(committed,published),
    costBasis:'Pacific-day AI commitments, including unresolved attempts, divided by same-day originals' as const,
    stageSample:{scope:artifacts ? 'retained candidates for recent durable original jobs' : 'latest checkpoint per recent durable original job',
      retentionNote:artifacts ? 'Candidate storage is bounded; this is a retained sample, not lifetime totals. Selected ideas count distinct ideas with written drafts.' : null,
      counts,alternateReviews,ideaEligibilityRate:ratio(counts.eligibleIdeas,counts.ideas),draftAssessmentRate:ratio(counts.assessedDrafts,counts.drafts),draftSelectionRate:ratio(counts.selectedDrafts,counts.drafts)},
  };
}

export function originalGenerationNextAction(job: GenerationJob | null, publishableDepth: number, targetDepth: number, now = Date.now()): string {
  if (publishableDepth >= targetDepth) return 'Reserve target met; wait for consumption.';
  const retry = job && job.nextAttemptAt > now
    ? `at or after ${new Date(job.nextAttemptAt).toISOString()}` : 'on the next generation tick';
  let action: string;
  if (job?.blocker === 'budget_daily_exhausted') action = `Resume generation after the Pacific-day allowance resets ${retry}; earlier spending remains charged.`;
  else if (job?.blocker === 'budget_job_exhausted') action = `Start a fresh job ${retry}, within the remaining daily allowance; retain paid artifacts.`;
  else if (job?.blocker === 'malformed_output') action = `Start a new job ${retry}. The malformed response stays archived.`;
  else if (job?.blocker === 'reserve_ready' || job?.status === 'queued' && (job.checkpoints.reserveIdeas as string[] || []).length) action = `Resume the next saved reserve idea ${retry}.`;
  else if (!job || job.status === 'failed' || job.status === 'queued' || job.expiresAt <= now) action = `Start a new eligible generation job ${retry}.`;
  else action = `Resume the saved ${job.stage} stage ${retry}; retain completed paid work.`;
  return publishableDepth > 0 ? `${publishableDepth} original${publishableDepth === 1 ? ' is' : 's are'} ready for the next posting slot. ${action}` : action;
}

export async function getReliableGenerationStatus(agentId:string) {
  const [job,canary,budget,tweets,runs,ledger,agent,dispatch,ideas,drafts,retired,settings,postLog]=await Promise.all([
    getGenerationJob(agentId),getGenerationCanary(agentId),getAiBudgetSummary(agentId),getTweets(agentId),getGenerationRuns(agentId,120),getAiOperationalState<AiSpendLedger>(agentId,'spend'),getAgent(agentId),getOriginalPostDispatch(agentId),getIdeaCandidates(agentId,600),getDraftCandidates(agentId,600),
    getRetiredGenerationCanary(agentId),getProtocolSettings(agentId),getPostLog(agentId,400),
  ]);
  const {inspectPublishableOriginalQueue}=await import('./autopilot');
  const publishable=agent ? await inspectPublishableOriginalQueue(agent) : [];
  const campaignCommittedUsd=canary ? Object.values(ledger?.attempts || {}).filter(a=>a.campaignId===canary.id).reduce((n,a)=>n+committedAiSpend(a),0) : 0;
  const targetDepth = Math.max(1, settings.minQueueSize || 5);
  const blocker=dispatch?.state==='dispatched' ? 'x_publication_unresolved' : job?.blocker || null;
  const {slots, coveredSlots, uncoveredSlots, refillableSlots, beyondFreshHorizonUncoveredSlots, expiringBeforeSlotIds} = forecastUpcomingPostingSlots(agentId, postLog, publishable, targetDepth, settings.postsPerDay);
  const earlyAt = agentId === '13' && !tweets.some(t => t.status === 'queued') && refillableSlots > 0
    && slots?.[0]?.tweetId === null && Date.parse(slots[0].slotAt) <= Date.now() ? emptyQueueRetryAt(job) : null;
  const nextAction=blocker==='x_publication_unresolved' ? 'Reconcile the official X receipt before another original write.'
    : refillableSlots === 0 && coveredSlots < targetDepth
      ? 'No refill is due. Recheck when a queued draft is consumed or another slot enters the next 24 hours.'
      : originalGenerationNextAction(job && earlyAt !== null ? { ...job, nextAttemptAt: earlyAt } : job,coveredSlots,targetDepth);
  const trace=runs.find(r=>r.id===job?.id);
  const failureDiagnostics=generationFailureDiagnostics(job?.id,drafts,job?.checkpoints?.selectedIdeas as string[] | undefined);
  return {publishableDepth:publishable.length,coveredSlots,uncoveredSlots,refillableSlots,beyondFreshHorizonUncoveredSlots,expiringBeforeSlotIds,targetDepth,blocker,nextAction,
    portfolioSnapshot: {
      version: ANTIFUND_PORTFOLIO_SNAPSHOT_VERSION,
      expiresAt: ANTIFUND_PORTFOLIO_SNAPSHOT_EXPIRES_AT,
      expired: isAntiFundPortfolioSnapshotExpired(),
    },
    queueAlerts:repeatedQueueAlerts(tweets,ideas),
    productionFlow: agentId === '13' ? {version:'continuous-original-1',stages:['subjects','ideas','drafts','assessment','queue'],maximumAlternateReviewsPerInvalidAssessment:1,automaticRewrites:0,activeJobFlow:job?.checkpoints.originalProductionVersion || 'legacy-existing-job',editorialPolicy:ORIGINAL_EDITORIAL_POLICY_VERSION,editorialQualityThreshold:ORIGINAL_EDITORIAL_QUALITY_THRESHOLD,sourceCopyPolicy:'semantic-assessment-with-receipt',qualification:'one-shared-final-decision'} : null,
    rejectionCounts:failureDiagnostics.assessedDrafts ? failureDiagnostics.assessedRejectionCounts : failureDiagnostics.hasActiveSelection ? failureDiagnostics.currentPreflightRejectionCounts : trace?.rejectionCounts || {},
    failureDiagnostics,historicalRejectionCounts:trace?.rejectionCounts || {},
    publication:dispatch?{tweetId:dispatch.tweetId,state:dispatch.state,xTweetId:dispatch.receipt?.tweetId || null,nextReconcileAt:dispatch.nextReconcileAt}:null,
    job:job?{id:job.id,version:job.version,policy:job.policy,stage:job.stage,status:job.status,blocker:job.blocker,nextAttemptAt:earlyAt ?? job.nextAttemptAt,
      ...(earlyAt !== null ? { regularRetryAt:job.nextAttemptAt } : {}),
      ...(job.checkpoints.lastEmptyQueueRetryAt ? { lastEmptyQueueRetryAt:job.checkpoints.lastEmptyQueueRetryAt } : {}),expiresAt:job.expiresAt}:null,
    canary:canary?{...canary,runtimeGate:false,retiredAt:retired?.retiredAt || null,archiveNamespace:retired ? 'generation-canary-retired' : null,committedUsd:campaignCommittedUsd,remainingUsd:Math.max(0,canary.limitUsd-campaignCommittedUsd)}:null,
    budget,delivery:summarizeOriginalDelivery(tweets,runs,ledger,aiBudgetDay(),{ideas,drafts}),
  };
}
