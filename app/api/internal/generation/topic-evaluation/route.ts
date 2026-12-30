import { after, NextResponse } from 'next/server';
import { AiBudgetError } from '@/lib/ai-budget';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { getTopicTrialReport, saveTopicTrialReport } from '@/lib/kv-storage';
import { parseTopicTrial, planTopicTrial } from '@/lib/topic-evaluation';

export const runtime = 'nodejs';
export const maxDuration = 800;

const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });

function authorize(request: Request) {
  const auth = getInternalRequestAuthError(request, process.env.CRON_SECRET);
  if (auth) return json({ code: 'unauthorized' }, auth.status);
  const commit = process.env.VERCEL_GIT_COMMIT_SHA;
  if (!commit || request.headers.get('x-evaluation-commit') !== commit) return json({ code: 'deployment_changed' }, 409);
  return commit;
}

function failure(err: unknown) {
  if (err instanceof AiBudgetError) return { status: 429, body: { code: err.code, scope: err.scope } };
  const code = err instanceof Error ? err.message : '';
  if (code === 'trial_already_claimed') return { status: 409, body: { code } };
  if (['primary_agent_unavailable', 'payment_required', 'voice_not_ready', 'unsupported_trial_topic', 'live_routing_unavailable',
    'budget_exhausted', 'budget_unavailable', 'run_deadline', 'malformed_output', 'copy_judgment_failed',
    'provider_attempts_exhausted', 'copy_judgment_invalid_assessment', 'copy_judgment_schema_rejected'].includes(code))
    return { status: 422, body: { code } };
  return { status: 500, body: { code: 'topic_evaluation_failed' } };
}

export async function POST(request: Request) {
  const gitCommit = authorize(request);
  if (typeof gitCommit !== 'string') return gitCommit;
  const input = parseTopicTrial(await request.json().catch(() => null));
  if (!input) return json({ code: 'invalid_topic_trial' }, 400);
  const { trialId, arm } = input;
  const key = trialId + ':' + arm;
  try {
    const run = await planTopicTrial(input, gitCommit);
    const pending = { trialId, arm, gitCommit, status: 'pending' };
    await saveTopicTrialReport('13', key, { status: 202, gitCommit, body: pending });
    // One request owns all paid work. Interrupted clients only read the
    // receipt. A poll cannot start a new job or replay a model call.
    after(async () => {
      const result = await run().then(body => ({ status: 200, body }), failure);
      await saveTopicTrialReport('13', key, { gitCommit, ...result });
    });
    return json(pending, 202);
  } catch (err) {
    const result = failure(err);
    return json(result.body, result.status);
  }
}

export async function GET(request: Request) {
  const gitCommit = authorize(request);
  if (typeof gitCommit !== 'string') return gitCommit;
  const params = new URL(request.url).searchParams;
  const input = parseTopicTrial({ topic: 'status', trialId: params.get('trialId'), arm: params.get('arm') });
  if (!input) return json({ code: 'invalid_topic_trial' }, 400);
  try {
    const record = await getTopicTrialReport('13', input.trialId + ':' + input.arm);
    if (!record) return json({ code: 'trial_report_unavailable' }, 404);
    if (record.gitCommit !== gitCommit) return json({ code: 'deployment_changed' }, 409);
    return json(record.body, record.status);
  } catch {
    return json({ code: 'trial_report_unavailable' }, 503);
  }
}
