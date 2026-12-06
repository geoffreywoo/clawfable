import { durableGenerationEnabled } from '@/lib/generation-job';
import { NextRequest, NextResponse } from 'next/server';
import { getPrimaryAgent } from '@/lib/account-access';
import { getProtocolSettings, addPostLogEntry, addCronLogEntry, getLearnings, getPerformanceHistory, resetReadCache, setAutopilotHealth, acquireAutopilotLock, releaseAutopilotLock, addOutcomeEvent, getQueuedTweets, quarantineAgentAutomation } from '@/lib/kv-storage';
import { runAutopilot } from '@/lib/autopilot';
import type { AutopilotResult } from '@/lib/autopilot';
import { refreshAutopilotHealth, runAutopilotWatchdog } from '@/lib/autopilot-health';
import { maybeEvolveSoul } from '@/lib/soul-evolution';
import { checkPerformance, buildLearnings, autoAdjustSettings, getLearningRefreshIntervalMs, maybeReanalyze } from '@/lib/performance';
import { formatActionError, getTwitterRateLimitResetAt, isRateLimitTwitterError } from '@/lib/twitter-debug';
import { getAgentAutomationEntitlement } from '@/lib/automation-entitlement';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { refreshAgentTopicIntelligence } from '@/lib/topic-intelligence-refresh';
import { VOICE_CORPUS_SCHEMA_VERSION } from '@/lib/voice-corpus';
import { LEARNING_DERIVATION_VERSION } from '@/lib/learning-evidence';
import { CRON_AUTOPILOT_LOCK_TTL_SECONDS } from '@/lib/cron-settings';

export const maxDuration = 800;

export async function GET(request: NextRequest) {
  const authError = getInternalRequestAuthError(request, process.env.CRON_SECRET);
  if (authError) {
    return NextResponse.json({ error: authError.message }, { status: authError.status });
  }

  // Fresh cache per cron tick — request-scoped memoization (cuts duplicate KV reads).
  resetReadCache();

  try {
    const primaryAgent = await getPrimaryAgent();
    const agents = primaryAgent ? [primaryAgent] : [];
    const autopilotResults: AutopilotResult[] = [];
    let performanceTracked = 0;
    let topicIntelligenceRefreshed = 0;
    let networkTopicCandidates = 0;

    for (const agent of agents) {
      // Every per-agent step (settings, entitlement, quarantine writes, lock
      // acquisition, autopilot) is isolated: one agent throwing records an
      // error result for that agent and the tick continues with the rest.
      try {
        const isConnected = agent.isConnected && agent.apiKey && agent.apiSecret && agent.accessToken && agent.accessSecret && agent.xUserId;

        // Early exit: if agent isn't connected AND has no autopilot config, skip everything.
        // Saves KV commands on dormant or unconfigured agents.
        const settings = await getProtocolSettings(agent.id);
        const entitlement = await getAgentAutomationEntitlement(agent.id, { agent });
        if (!entitlement.eligible) {
          const queued = await getQueuedTweets(agent.id);
          const hadAutomationState = settings.enabled || queued.length > 0;
          if (hadAutomationState) {
            await quarantineAgentAutomation(agent.id, entitlement.reason);
            await addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: '',
              xTweetId: '',
              content: '',
              format: 'entitlement_lock',
              topic: 'entitlement',
              postedAt: new Date().toISOString(),
              source: 'cron',
              action: 'skipped',
              reason: entitlement.reason,
            });
            await setAutopilotHealth({
              agentId: agent.id,
              status: 'blocked',
              checkedAt: new Date().toISOString(),
              reason: entitlement.reason,
              details: ['Only the authorized @geoffwoo primary account can run automation.'],
              lastPostedAt: settings.lastPostedAt,
              expectedPostBy: null,
              minutesOverdue: 0,
              cadenceHours: 0,
              queueDepth: 0,
              postableQueueDepth: 0,
              staleLowConfidenceDepth: 0,
              maxConfidence: null,
              externalBlocker: 'entitlement',
              selfHealAttemptedAt: null,
              selfHealAction: null,
            });
          }
          continue;
        }

        if (!isConnected && !settings.enabled) {
          continue;
        }

        if (isConnected && !durableGenerationEnabled(agent.id,settings)) {
          // Track performance of posted tweets
          try {
            const tracked = await checkPerformance(agent);
            performanceTracked += tracked;
          } catch (err) {
            console.error(`[cron] performance tracking failed for agent ${agent.id}:`, err instanceof Error ? err.message : err);
            await addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: '',
              xTweetId: '',
              content: '',
              format: 'cron_performance_error',
              topic: 'learning',
              postedAt: new Date().toISOString(),
              source: 'cron',
              action: 'error',
              reason: formatActionError(err, 'check_performance', {
                handle: `@${agent.handle}`,
              }),
            });
          }

          // High-cadence accounts rebuild after each posting interval so fresh
          // spread signals can steer the next batch. Other accounts stay daily.
          try {
            const existingLearnings = await getLearnings(agent.id);
            const hasPerformanceData = (await getPerformanceHistory(agent.id, 1)).length > 0;
            const learningsAge = existingLearnings?.updatedAt
              ? Date.now() - new Date(existingLearnings.updatedAt).getTime()
              : Infinity;
            const learningRefreshIntervalMs = getLearningRefreshIntervalMs(agent);
            const needsVoiceCorpusMigration = (
              !existingLearnings?.voiceCorpus
              || existingLearnings.voiceCorpus.version !== VOICE_CORPUS_SCHEMA_VERSION
            );

            const needsLearningDerivation = existingLearnings?.learningDerivation?.version !== LEARNING_DERIVATION_VERSION;
            if (hasPerformanceData && (!existingLearnings || learningsAge > learningRefreshIntervalMs || needsVoiceCorpusMigration || needsLearningDerivation)) {
              const learnings = await buildLearnings(agent);
              await autoAdjustSettings(agent.id, learnings);
            }
          } catch (err) {
            console.error(`[cron] learnings build failed for agent ${agent.id}:`, err instanceof Error ? err.message : err);
            await addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: '',
              xTweetId: '',
              content: '',
              format: 'cron_learning_error',
              topic: 'learning',
              postedAt: new Date().toISOString(),
              source: 'cron',
              action: 'error',
              reason: formatActionError(err, 'build_learnings', {
                handle: `@${agent.handle}`,
              }),
            });
          }

          // Auto re-analyze if analysis is older than 7 days
          try {
            await maybeReanalyze(agent);
          } catch (err) {
            console.error(`[cron] re-analysis failed for agent ${agent.id}:`, err instanceof Error ? err.message : err);
            await addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: '',
              xTweetId: '',
              content: '',
              format: 'cron_reanalysis_error',
              topic: 'analysis',
              postedAt: new Date().toISOString(),
              source: 'cron',
              action: 'error',
              reason: formatActionError(err, 'reanalyze_account', {
                handle: `@${agent.handle}`,
              }),
            });
          }

          // Evolve soul if conditions are met (weekly, 50+ tweets tracked)
          try {
            const evoResult = await maybeEvolveSoul(agent);
            if (evoResult.evolved) {
              console.log(`[cron] soul evolved for agent ${agent.id}: ${evoResult.changeSummary}`);
            }
          } catch (err) {
            console.error(`[cron] soul evolution failed for agent ${agent.id}:`, err instanceof Error ? err.message : err);
            await addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: '',
              xTweetId: '',
              content: '',
              format: 'cron_soul_evolution_error',
              topic: 'learning',
              postedAt: new Date().toISOString(),
              source: 'cron',
              action: 'error',
              reason: formatActionError(err, 'evolve_soul', {
                handle: `@${agent.handle}`,
              }),
            });
          }
        }

        // Run autopilot if auto-post is enabled (settings already loaded above)
        if (!settings.enabled) continue;

        const runId = `cron:${Date.now()}:${agent.id}`;
        const lock = await acquireAutopilotLock(agent.id, runId, CRON_AUTOPILOT_LOCK_TTL_SECONDS, 'cron');
        if (!lock.acquired) {
          const reason = lock.lock
            ? `Autopilot already running since ${lock.lock.acquiredAt}; lock expires ${lock.lock.expiresAt}.`
            : 'Autopilot already running.';
          const skipped: AutopilotResult = {
            agentId: agent.id,
            action: 'skipped',
            reason,
          };
          autopilotResults.push(skipped);
          await addPostLogEntry(agent.id, {
            agentId: agent.id,
            tweetId: '',
            xTweetId: '',
            content: '',
            format: 'autopilot_lock',
            topic: 'autopilot',
            postedAt: new Date().toISOString(),
            source: 'cron',
            action: 'skipped',
            reason,
            runId,
            skipReason: 'lock_held',
          });
          await addOutcomeEvent(agent.id, {
            eventType: 'skipped',
            source: 'cron',
            idempotencyKey: `${runId}:lock_held`,
            reason,
            metadata: { skipReason: 'lock_held' },
          }).catch(() => null);
          continue;
        }

        try {
          if (settings.enabled && !durableGenerationEnabled(agent.id,settings)) {
            const topicRefresh = await refreshAgentTopicIntelligence(agent);
            if (topicRefresh.refreshed) {
              topicIntelligenceRefreshed++;
              networkTopicCandidates += topicRefresh.networkCandidateTweets;
            }
            if (topicRefresh.error) {
              const resetAt = isRateLimitTwitterError(topicRefresh.error)
                ? getTwitterRateLimitResetAt(topicRefresh.error)
                : null;
              await addPostLogEntry(agent.id, {
                agentId: agent.id,
                tweetId: '',
                xTweetId: '',
                content: '',
                format: 'topic_intelligence_refresh_error',
                topic: 'network_topics',
                postedAt: new Date().toISOString(),
                source: 'cron',
                action: 'error',
                reason: `${resetAt ? `X topic intelligence rate limited until ${resetAt}. ` : ''}${formatActionError(topicRefresh.error, 'refresh_topic_intelligence', {
                  handle: `@${agent.handle}`,
                })}`,
              });
            }
          }

          if (settings.enabled && !durableGenerationEnabled(agent.id,settings)) {
            await runAutopilotWatchdog(agent, settings);
          }

          const result = await runAutopilot(agent);
          autopilotResults.push(result);
          // Tick outcomes otherwise live only in KV; never log post copy here.
          console.info('[cron:autopilot]', JSON.stringify({
            agentId: agent.id,
            action: result.action,
            reason: (result.reason || '').slice(0, 240),
          }));

          // Log the result to the agent's post log (skips, errors, etc.)
          if (result.action !== 'posted') {
            // Posted tweets are already logged by runAutopilot itself
            await addPostLogEntry(agent.id, {
              agentId: agent.id,
              tweetId: result.tweetId || '',
              xTweetId: result.xTweetId || '',
              content: result.content || '',
              format: result.format || 'cron',
              topic: result.topic || '',
              postedAt: new Date().toISOString(),
              source: 'cron',
              action: result.action,
              reason: result.reason,
              runId,
              skipReason: result.action === 'skipped' ? result.reason || 'skipped' : undefined,
            });
          }

          if (settings.enabled) {
            await refreshAutopilotHealth(agent, undefined, { clearExternalBlockers: result.action === 'posted' });
          }
        } catch (err) {
          const reason = formatActionError(err, 'run_autopilot', {
            handle: `@${agent.handle}`,
          });
          autopilotResults.push({
            agentId: agent.id,
            action: 'error',
            reason,
          });
          await addPostLogEntry(agent.id, {
            agentId: agent.id,
            tweetId: '',
            xTweetId: '',
            content: '',
            format: 'cron_autopilot_error',
            topic: 'autopilot',
            postedAt: new Date().toISOString(),
            source: 'cron',
            action: 'error',
            reason,
            runId,
            errorCode: 'run_autopilot',
          });
          await refreshAutopilotHealth(agent).catch(() => null);
        } finally {
          await releaseAutopilotLock(agent.id, lock.owner).catch(() => false);
        }
      } catch (err) {
        const reason = formatActionError(err, 'cron_agent_tick', {
          handle: `@${agent.handle}`,
        });
        console.error(`[cron] agent ${agent.id} tick failed:`, reason);
        autopilotResults.push({
          agentId: agent.id,
          action: 'error',
          reason,
        });
        try {
          await addPostLogEntry(agent.id, {
            agentId: agent.id,
            tweetId: '',
            xTweetId: '',
            content: '',
            format: 'cron_agent_error',
            topic: 'autopilot',
            postedAt: new Date().toISOString(),
            source: 'cron',
            action: 'error',
            reason,
            errorCode: 'cron_agent_tick',
          });
        } catch (logErr) {
          console.error(`[cron] failed to log agent ${agent.id} tick error:`, logErr instanceof Error ? logErr.message : logErr);
        }
      }
    }

    const responsePayload = {
      timestamp: new Date().toISOString(),
      performanceTracked,
      topicIntelligenceRefreshed,
      networkTopicCandidates,
      autopilotProcessed: autopilotResults.length,
      results: autopilotResults,
    };
    await addCronLogEntry(responsePayload);

    return NextResponse.json(responsePayload);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Cron failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
