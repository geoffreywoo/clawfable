import { NextRequest, NextResponse } from 'next/server';
import { getPostLog, getProtocolSettings, getQueuedTweets, getLearnings, getBaseline, getAutopilotHealth } from '@/lib/kv-storage';
import { requireAgentAccess, handleAuthError } from '@/lib/auth';
import { buildAgentHealthAlerts, evaluateAutopilotHealth } from '@/lib/autopilot-health';
import { getAgentMetricsSnapshot } from '@/lib/metrics-snapshot';

// GET /api/agents/[id]/metrics — compute live metrics from actual data
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { agent } = await requireAgentAccess(id);

    const [metrics, postLog, settings, storedAutopilotHealth] = await Promise.all([
      getAgentMetricsSnapshot(id),
      getPostLog(id, 100),
      getProtocolSettings(id),
      getAutopilotHealth(id),
    ]);
    const liveAutopilotHealth = await evaluateAutopilotHealth(agent, settings, postLog);
    const autopilotHealth = storedAutopilotHealth
      ? {
          ...liveAutopilotHealth,
          details: [...new Set([...storedAutopilotHealth.details, ...liveAutopilotHealth.details])],
          selfHealAttemptedAt: storedAutopilotHealth.selfHealAttemptedAt,
          selfHealAction: storedAutopilotHealth.selfHealAction,
        }
      : liveAutopilotHealth;

    const queuedTweets = await getQueuedTweets(id);
    const health = buildAgentHealthAlerts({
      agent,
      settings,
      autopilotHealth,
      postLog,
      queuedCount: queuedTweets.length,
    });

    // Health score (0-100)
    const learnings = await getLearnings(id);
    const baseline = await getBaseline(id);
    let healthScore = 0;
    if (settings.enabled) healthScore += 20;
    const recentPosts = postLog.filter((e) => (!e.action || e.action === 'posted') && new Date(e.postedAt).getTime() > Date.now() - 24 * 60 * 60 * 1000);
    if (recentPosts.length > 0) healthScore += 20;
    if (baseline && learnings && learnings.avgLikes > baseline.avgLikes) healthScore += 20;
    if (queuedTweets.length > 0) healthScore += 10;
    if (queuedTweets.length >= Math.max(1, settings.minQueueSize)) healthScore += 10;
    if (learnings && new Date(learnings.updatedAt).getTime() > Date.now() - 48 * 60 * 60 * 1000) healthScore += 10;
    if (health.length === 0) healthScore += 10;

    return NextResponse.json({ metrics, health, healthScore, autopilotHealth });
  } catch (err) {
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to fetch metrics' }, { status: 500 });
  }
}
