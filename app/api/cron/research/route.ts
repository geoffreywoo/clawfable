import { maybeEvolveSoul } from '@/lib/soul-evolution';
import { NextRequest, NextResponse } from 'next/server';
import { getPrimaryAgent } from '@/lib/account-access';
import { PUBLISHING_V2_MODEL_STACK } from '@/lib/ai';
import { getAgentAutomationEntitlement } from '@/lib/automation-entitlement';
import { durableGenerationEnabled } from '@/lib/generation-job';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { getLearnings, getProtocolSettings, resetReadCache } from '@/lib/kv-storage';
import { autoAdjustSettings, buildLearnings, checkPerformance, maybeReanalyze } from '@/lib/performance';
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
            const maintenance = async (name: string, fn: () => Promise<unknown>) => {
              try { await fn(); }
              catch (error) { partialFailures.push({ agentId: agent.id, error: name + ': ' + (error instanceof Error ? error.message : String(error)) }); }
            };
            await maintenance('topic_intelligence', () => refreshAgentTopicIntelligence(agent));
            let learnings: Awaited<ReturnType<typeof buildLearnings>> | undefined;
            try {
              await checkPerformance(agent);
            } catch (err) {
              performanceError = err instanceof Error ? err.message : 'check_performance_failed';
              partialFailures.push({ agentId: agent.id, error: `performance: ${performanceError}` });
            }
            try {
              // Durable learning also refreshes the account’s weekly spread model from mature receipts.
              learnings = await buildLearnings(agent, { refreshBlogGuide: true });
            } catch (err) {
              learningsError = err instanceof Error ? err.message : 'build_learnings_failed';
              partialFailures.push({ agentId: agent.id, error: `learnings: ${learningsError}` });
            }
            await maintenance('reanalyze', () => maybeReanalyze(agent, { propagateFailure: true }));
            await maintenance('auto_adjust', async () => {
              const evidence = learnings || await getLearnings(agent.id);
              if (evidence) await autoAdjustSettings(agent.id, evidence);
            });
            await maintenance('soul_evolution', async () => {
              const result = await maybeEvolveSoul(agent);
              if (result.reason.startsWith('Evolution failed:')) throw new Error(result.reason);
            });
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
