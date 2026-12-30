import { NextResponse } from 'next/server';
import { AiBudgetError } from '@/lib/ai-budget';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { parseTopicTrial, runTopicTrial } from '@/lib/topic-evaluation';

export const runtime = 'nodejs';
export const maxDuration = 800;
const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function POST(request: Request) {
  const auth = getInternalRequestAuthError(request, process.env.CRON_SECRET);
  if (auth) return json({ code: 'unauthorized' }, auth.status);
  const commit = process.env.VERCEL_GIT_COMMIT_SHA;
  if (!commit || request.headers.get('x-evaluation-commit') !== commit) return json({ code: 'deployment_changed' }, 409);
  const input = parseTopicTrial(await request.json().catch(() => null));
  if (!input) return json({ code: 'invalid_topic_trial' }, 400);
  try {
    return json(await runTopicTrial(input, commit));
  } catch (err) {
    if (err instanceof AiBudgetError) return json({ code: err.code, scope: err.scope }, 429);
    const code = err instanceof Error ? err.message : '';
    if (code === 'trial_already_claimed') return json({ code }, 409);
    if (['primary_agent_unavailable', 'payment_required', 'voice_not_ready', 'unsupported_trial_topic', 'live_routing_unavailable',
      'budget_exhausted', 'budget_unavailable', 'run_deadline', 'malformed_output', 'copy_judgment_failed',
      'provider_attempts_exhausted', 'copy_judgment_invalid_assessment', 'copy_judgment_schema_rejected'].includes(code))
      return json({ code }, 422);
    return json({ code: 'topic_evaluation_failed' }, 500);
  }
}
