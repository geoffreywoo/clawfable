import { NextRequest, NextResponse } from 'next/server';
import { getPrimaryAgent } from '@/lib/account-access';
import { reconcileAiProviderAttempts } from '@/lib/ai';
import { inspectPublishableOriginalQueue, forecastUpcomingPostingSlots, refillQueue } from '@/lib/autopilot';
import { durableGenerationEnabled } from '@/lib/generation-job';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { getProtocolSettings, getPostLog, resetReadCache } from '@/lib/kv-storage';
import { getReliableGenerationStatus } from '@/lib/reliable-generation-status';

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
    if (reserve.refillableSlots === 0) {
      return NextResponse.json({ results: [{ agentId: agent.id, queued: 0, reserveFull: true,
        beyondFreshHorizonUncoveredSlots: reserve.beyondFreshHorizonUncoveredSlots }] });
    }
    const queued = await refillQueue(agent, reserve.refillableSlots, {}, { generationWorker: true });
    const status = await getReliableGenerationStatus(agent.id);
    return NextResponse.json({ results: [{ agentId: agent.id, queued, ...status, ...(queued === 0 && status.refillableSlots === 0 ? { reserveFull: true } : {}) }] });
  } catch (e) {
    return NextResponse.json({
      results: [{ agentId: agent.id, error: e instanceof Error ? e.message : 'generation_failed' }],
    });
  }
}
