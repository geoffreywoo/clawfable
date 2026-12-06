import { NextRequest, NextResponse } from 'next/server';
import { getPrimaryAgent } from '@/lib/account-access';
import { reconcileAiProviderAttempts } from '@/lib/ai';
import { refillQueue } from '@/lib/autopilot';
import { durableGenerationEnabled } from '@/lib/generation-job';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { getProtocolSettings, getQueuedTweets, resetReadCache } from '@/lib/kv-storage';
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
    const queued = await refillQueue(agent, settings.minQueueSize, {}, { generationWorker: true });
    if (queued === 0) {
      const activeQueued = (await getQueuedTweets(agent.id)).filter(
        (tweet) => !tweet.quarantinedAt && tweet.type !== 'reply' && !tweet.followupForTweetId,
      );
      if (activeQueued.length >= Math.max(1, settings.minQueueSize || 5)) {
        return NextResponse.json({ results: [{ agentId: agent.id, queued: 0, reserveFull: true }] });
      }
    }
    return NextResponse.json({ results: [{ agentId: agent.id, queued, ...(await getReliableGenerationStatus(agent.id)) }] });
  } catch (e) {
    return NextResponse.json({
      results: [{ agentId: agent.id, error: e instanceof Error ? e.message : 'generation_failed' }],
    });
  }
}
