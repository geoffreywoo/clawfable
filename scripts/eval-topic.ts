import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, parseEnv } from 'node:util';

const origin = 'https://www.clawfable.com';
const endpoint = origin + '/api/internal/generation/topic-evaluation';
const usage = 'npm exec -- tsx scripts/eval-topic.ts (--topic "..." [--trial-id UUID] | --result --trial-id UUID) [--arm discovery|control] [--commit SHA] [--env-file PATH]';
const sha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function main() {
  const { values } = parseArgs({ options: {
    topic: { type: 'string' }, arm: { type: 'string', default: 'discovery' },
    'trial-id': { type: 'string' }, commit: { type: 'string' }, 'env-file': { type: 'string' },
    result: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const topic = values.topic?.trim(), arm = values.arm, trialId = values['trial-id'] ?? randomUUID();
  if ((values.result ? !values['trial-id'] || values.topic !== undefined : !topic)
    || !['control', 'discovery'].includes(arm) || !uuid.test(trialId)
    || (values.commit !== undefined && !sha.test(values.commit))) return fail('invalid_arguments');

  // Only operator authentication belongs here. Keep provider credentials on the deployment.
  const file = values['env-file'];
  const secret = (!file && process.env.CRON_SECRET?.trim()) ||
    await readFile(file ?? '.env.astra-audit.local', 'utf8').then(text => parseEnv(text).CRON_SECRET?.trim()).catch(() => '');
  if (!secret) return fail('cron_secret_unavailable');

  const health = await fetch(origin + '/api/health', {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
  }).then(r => r.ok ? r.json() : null).catch(() => null);
  if (health?.status !== 'ok' || typeof health.commit !== 'string' || !sha.test(health.commit)) return fail('health_unavailable');
  if (values.commit && values.commit !== health.commit) return fail('deployment_mismatch');
  const attempt = { trialId, arm, gitCommit: health.commit };
  const resultURL = endpoint + '?' + new URLSearchParams({ trialId, arm });
  const headers = { Authorization: 'Bearer ' + secret, 'x-evaluation-commit': health.commit };
  const deadline = Date.now() + 800_000;
  let submit = !values.result;
  if (submit) console.error(JSON.stringify({ ...attempt, status: 'submitting' }));
  while (Date.now() < deadline) {
    // Even if the connection drops during dispatch, only GET is safe from here on.
    const post = submit;
    submit = false;
    const response = await fetch(post ? endpoint : resultURL, {
      method: post ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, deadline - Date.now()))),
      headers: post ? { ...headers, 'Content-Type': 'application/json' } : headers,
      body: post ? JSON.stringify({ topic, arm, trialId }) : undefined,
    }).catch(() => null);
    const report = await response?.json().catch(() => null);
    const alreadyClaimed = post && response?.status === 409 && report?.code === 'trial_already_claimed';
    if (response && !response.ok && !alreadyClaimed) {
      const code = typeof report?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(report.code) ? report.code : 'evaluation_failed';
      const scope = ['job', 'daily', 'campaign', 'operation'].includes(report?.scope) ? report.scope : undefined;
      return fail(code, { ...attempt, status: response.status, scope });
    }
    if (response?.ok && report) {
      if (report.gitCommit !== health.commit || report.trialId !== trialId || report.arm !== arm) return fail('unexpected_result', attempt);
      if (response.status === 200) {
        if (topic && report.topic !== topic) return fail('unexpected_topic', attempt);
        console.log(JSON.stringify(report, (key, value) => ['error', 'message', 'stack'].includes(key) ? undefined : value, 2));
        return;
      }
      if (response.status !== 202 || report.status !== 'pending') return fail('unexpected_result', attempt);
    }
    await delay(Math.max(0, Math.min(6_000, deadline - Date.now())));
  }
  fail('result_timeout', attempt);
}

function fail(code: string, details: Record<string, unknown> = {}) {
  console.error(JSON.stringify({ code, ...details }));
  process.exitCode = 1;
}

main().catch(() => fail('invalid_request'));
