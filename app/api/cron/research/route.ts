import { NextRequest, NextResponse } from 'next/server';
import { getPrimaryAgent } from '@/lib/account-access';
import { PUBLISHING_V2_MODEL_STACK } from '@/lib/ai';
import { getAgentAutomationEntitlement } from '@/lib/automation-entitlement';
import { durableGenerationEnabled } from '@/lib/generation-job';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { getProtocolSettings, resetReadCache } from '@/lib/kv-storage';
import { buildLearnings, checkPerformance } from '@/lib/performance';
import { refreshAgentResearch, type ResearchRefreshResult } from '@/lib/research-pipeline';
import { refreshDynamicIdeaSeeds } from '@/lib/seed-synthesis';
import { refreshAgentTopicIntelligence } from '@/lib/topic-intelligence-refresh';

export const maxDuration = 800;

interface CronResearchAgentResult extends ResearchRefreshResult {
  performanceError?: string;
  learningsError?: string;
}

export async function GET(request: NextRequest) {
  const authError = getInternalRequestAuthError(request, process.env.CRON_SECRET);
  if (authError) {
    return NextResponse.json({ error: authError.message }, { status: authError.status });
  }

  resetReadCache();
  const agent = await getPrimaryAgent();
  const results: CronResearchAgentResult[] = [];
  const partialFailures: Array<{ agentId: string; error: string }> = [];

  if (agent) {
    let performanceError: string | undefined;
    let learningsError: string | undefined;

    try {
      const settings = await getProtocolSettings(agent.id);
      if (settings.enabled) {
        const entitlement = await getAgentAutomationEntitlement(agent.id, { agent });
        if (entitlement.eligible) {
          if (durableGenerationEnabled(agent.id, settings)) {
            await refreshAgentTopicIntelligence(agent);
            try {
              await checkPerformance(agent);
            } catch (err) {
              performanceError = err instanceof Error ? err.message : 'check_performance_failed';
              partialFailures.push({ agentId: agent.id, error: `performance: ${performanceError}` });
            }
            try {
              await buildLearnings(agent, { refreshBlogGuide: true });
            } catch (err) {
              learningsError = err instanceof Error ? err.message : 'build_learnings_failed';
              partialFailures.push({ agentId: agent.id, error: `learnings: ${learningsError}` });
            }
          }

          const result = await refreshAgentResearch(agent, {
            modelStack: PUBLISHING_V2_MODEL_STACK,
          });
          results.push({
            ...result,
            ...(performanceError ? { performanceError } : {}),
            ...(learningsError ? { learningsError } : {}),
          });
          for (const error of result.errors) {
            partialFailures.push({ agentId: result.agentId, error });
          }

          if (result.refreshed) {
            await refreshDynamicIdeaSeeds(agent).catch(() => null);
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Research refresh failed';
      console.error(`[cron/research] agent ${agent.id} failed:`, message);
      results.push({
        agentId: agent.id,
        attempted: true,
        refreshed: false,
        busy: false,
        documentsFetched: 0,
        documentsStored: 0,
        storiesStored: 0,
        storiesQualified: 0,
        errors: [message],
        ...(performanceError ? { performanceError } : {}),
        ...(learningsError ? { learningsError } : {}),
      });
      partialFailures.push({ agentId: agent.id, error: message });
    }
  }

  return NextResponse.json({
    refreshedAt: new Date().toISOString(),
    agentsAttempted: results.length,
    documentsFetched: results.reduce((sum, result) => sum + result.documentsFetched, 0),
    storiesQualified: results.reduce((sum, result) => sum + result.storiesQualified, 0),
    partialFailures,
    results,
  });
}
