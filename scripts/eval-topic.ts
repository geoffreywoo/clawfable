import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs, parseEnv } from 'node:util';

const origin = 'https://www.clawfable.com';
const usage = 'npm exec -- tsx scripts/eval-topic.ts --topic "..." [--arm discovery|control] [--trial-id UUID] [--commit SHA] [--env-file PATH]';
const sha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function main() {
  const { values } = parseArgs({ options: {
    topic: { type: 'string' }, arm: { type: 'string', default: 'discovery' },
    'trial-id': { type: 'string' }, commit: { type: 'string' }, 'env-file': { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const topic = values.topic?.trim(), arm = values.arm, trialId = values['trial-id'] ?? randomUUID();
  if (!topic || !['control', 'discovery'].includes(arm) || !uuid.test(trialId)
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
  const response = await fetch(origin + '/api/internal/generation/topic-evaluation', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(810_000),
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', 'x-evaluation-commit': health.commit },
    body: JSON.stringify({ topic, arm, trialId }),
  }).catch(() => null);
  if (!response) return fail('response_unavailable', attempt);
  const report = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof report?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(report.code) ? report.code : 'evaluation_failed';
    const scope = ['job', 'daily', 'campaign', 'operation'].includes(report?.scope) ? report.scope : undefined;
    return fail(code, { ...attempt, status: response.status, scope });
  }
  if (report?.gitCommit !== health.commit || report?.trialId !== trialId || report?.arm !== arm) return fail('unexpected_result', attempt);
  console.log(JSON.stringify(report, (key, value) => ['error', 'message', 'stack'].includes(key) ? undefined : value, 2));
}

function fail(code: string, details: Record<string, unknown> = {}) {
  console.error(JSON.stringify({ code, ...details }));
  process.exitCode = 1;
}

main().catch(() => fail('invalid_request'));
