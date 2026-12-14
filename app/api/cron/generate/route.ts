import { NextRequest, NextResponse } from 'next/server';
import { getPrimaryAgent } from '@/lib/account-access';
import { reconcileAiProviderAttempts } from '@/lib/ai';
import { inspectPublishableOriginalQueue, forecastUpcomingPostingSlots, refillQueue } from '@/lib/autopilot';
import { durableGenerationEnabled } from '@/lib/generation-job';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { getProtocolSettings, getPostLog, getStoryClusters, getSourceDocuments, getTweets, resetReadCache } from '@/lib/kv-storage';
import { getReliableGenerationStatus } from '@/lib/reliable-generation-status';
import { isStoryEditoriallyQualifiedV2 } from '@/lib/generation-v2';
import { isCurrentSourceEvidence } from '@/lib/source-validity';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const error = getInternalRequestAuthError(request, process.env.CRON_SECRET);
  if (error) return NextResponse.json({ error: error.message }, { status: error.status });

  resetReadCache();
  const agent = await getPrimaryAgent();
  if (!agent) {
    return NextResponse.json({ results: [] });
  }

  const settings = await getProtocolSettings(agent.id);
  if (!settings.enabled || !agent.isConnected || !durableGenerationEnabled(agent.id, settings)) {
    return NextResponse.json({ results: [] });
  }

  try {
    await reconcileAiProviderAttempts(agent.id);
    const [activeQueued, postLog] = await Promise.all([inspectPublishableOriginalQueue(agent), getPostLog(agent.id, 400)]);
    const reserve = forecastUpcomingPostingSlots(agent.id, postLog, activeQueued, settings.minQueueSize, settings.postsPerDay);
    let requestedSlots = reserve.refillableSlots;
    // A challenge never displaces a missing queue slot or takes over a normal job.
    // Process one checkpointed entry per tick. Existing drafts stay postable.
    if (requestedSlots === 0) {
      const { queueRegenerationStatus, advanceQueueRegeneration } = await import('@/lib/queue-regeneration');
      const batch = await queueRegenerationStatus(agent.id);
      if (batch?.entries.some(entry => entry.state === 'pending')) {
        const advanced = await advanceQueueRegeneration(agent);
        return NextResponse.json({ results: [{ agentId: agent.id, queued: 0, reserveFull: true,
          regenerationPending: advanced?.entries.filter(e => e.state === 'pending').length || 0 }] });
      }
    }
    let preemptiveBreakingRefill = false;
    if (requestedSlots === 0 && activeQueued.length < settings.minQueueSize + 1 && !activeQueued.some(tweet => Boolean(tweet.storyClusterId))) {
      const now = Date.now();
      const [stories, documents, allTweets] = await Promise.all([
        getStoryClusters(agent.id, 200),
        getSourceDocuments(agent.id, 300),
        getTweets(agent.id),
      ]);
      const committedStoryIds = new Set(allTweets
        .filter(tweet => !tweet.quarantinedAt && ['queued', 'posted', 'deleted_from_x'].includes(tweet.status) && tweet.storyClusterId)
        .map(tweet => tweet.storyClusterId!));
      const freshCutoffMs = now - 6 * 3600_000;
      const hasBreakingStory = stories.some((story) => {
        if (committedStoryIds.has(story.id) || story.blockReason) return false;
        if (story.blockedUntil && Date.parse(story.blockedUntil) > now) return false;
        if (!isStoryEditoriallyQualifiedV2(story, { minConsequence: 0.65 })) return false;
        return story.sourceDocumentIds.some((docId) => {
          const doc = documents.find((entry) => entry.id === docId);
          if (!doc || !isCurrentSourceEvidence(doc, now)) return false;
          const observedAt = Date.parse(String(doc.metadata?.observedAt || doc.publishedAt || doc.fetchedAt));
          return Number.isFinite(observedAt) && observedAt >= freshCutoffMs;
        });
      });
      if (hasBreakingStory) {
        requestedSlots = 1;
        preemptiveBreakingRefill = true;
      }
    }
    if (requestedSlots === 0) {
      return NextResponse.json({ results: [{ agentId: agent.id, queued: 0, reserveFull: true,
        beyondFreshHorizonUncoveredSlots: reserve.beyondFreshHorizonUncoveredSlots }] });
    }
    const queued = await refillQueue(agent, requestedSlots, {}, { generationWorker: true });
    const status = await getReliableGenerationStatus(agent.id);
    return NextResponse.json({ results: [{ agentId: agent.id, queued, ...(preemptiveBreakingRefill ? { preemptiveBreakingRefill: true } : {}), ...status, ...(queued === 0 && status.refillableSlots === 0 ? { reserveFull: true } : {}) }] });
  } catch (e) {
    return NextResponse.json({
      results: [{ agentId: agent.id, error: e instanceof Error ? e.message : 'generation_failed' }],
    });
  }
}
