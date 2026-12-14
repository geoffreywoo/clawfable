import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadEnvFileIntoProcess,
  parseCliArgs,
  resolveCliTransport,
  runClawfableCli,
} from '@/scripts/clawfable';

describe('clawfable CLI', () => {
  const tempDirs: string[] = [];

  function makeTempDir() {
    const dir = mkdtempSync(path.join(tmpdir(), 'clawfable-cli-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps blind comparisons opt-in and requires an explicit choice on both dimensions', () => {
    expect(parseCliArgs(['compare', 'next', '--job-id', 'fixture', '--json'])).toMatchObject({
      action: 'compare.next', params: { jobId: 'fixture' },
    });
    expect(parseCliArgs(['compare', 'vote', '--id', 'pair', '--premise', 'A', '--wording', 'neither', '--reason', 'fixture'])).toMatchObject({
      action: 'compare.vote', params: { id: 'pair', premise: 'A', wording: 'neither', reason: 'fixture' },
    });
    expect(() => parseCliArgs(['compare', 'vote', '--id', 'pair', '--premise', 'A'])).toThrow('--wording');
    expect(() => parseCliArgs(['compare', 'vote', '--id', 'pair', '--premise', 'A', '--wording', 'both'])).toThrow('--wording');
    expect(() => parseCliArgs(['compare', 'next', '--agent-id', '1'])).toThrow('--agent-id');
  });

  it('parses subcommands, repeatable flags, --file content, and --confirm-post', () => {
    const dir = makeTempDir();
    const draftPath = path.join(dir, 'draft.txt');
    writeFileSync(draftPath, 'Interposer packaging takes 14 weeks.');

    expect(parseCliArgs(['briefing', '--json'])).toMatchObject({
      action: 'briefing',
      globals: { json: true },
    });

    expect(parseCliArgs(['topics', '--refresh', '--count', '6', '--topic', 'AI hardware'])).toMatchObject({
      action: 'topics',
      params: { refresh: true, force: false, count: 6, topic: 'AI hardware', includeBlocked: false },
    });

    expect(parseCliArgs([
      'check', '--file', draftPath, '--evidence', 'fact 1', '--evidence', 'fact 2', '--strict',
    ], dir)).toMatchObject({
      action: 'check',
      globals: { strict: true },
      params: { content: 'Interposer packaging takes 14 weeks.', evidenceTexts: ['fact 1', 'fact 2'] },
    });

    expect(parseCliArgs([
      'agenda', 'update', '--add-topic', 'photonics', '--add-topic', 'robotics', '--block-topic', 'crypto',
    ])).toMatchObject({
      action: 'agenda.update',
      params: { addTopics: ['photonics', 'robotics'], blockTopics: ['crypto'] },
    });

    expect(parseCliArgs(['queue', 'post', '--id', 'tweet-9', '--confirm-post'])).toMatchObject({
      action: 'queue.post',
      params: { tweetId: 'tweet-9', confirmPost: true },
    });

    expect(parseCliArgs(['settings', 'update', '--enabled', 'true', '--posts-per-day', '3', '--autonomy-mode', 'balanced'])).toMatchObject({
      action: 'settings.update',
      params: { enabled: true, postsPerDay: 3, autonomyMode: 'balanced' },
    });
  });

  it('loads env files without overriding existing shell environment variables', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env.test');
    writeFileSync(envPath, [
      '# comment line',
      'CLAWFABLE_URL="https://clawfable.com"',
      'CRON_SECRET=from-file-secret',
      'EXISTING_VAR=from-file',
    ].join('\n'));

    const env: Record<string, string | undefined> = { EXISTING_VAR: 'keep-me' };
    loadEnvFileIntoProcess(envPath, env, dir);

    expect(env.CLAWFABLE_URL).toBe('https://clawfable.com');
    expect(env.CRON_SECRET).toBe('from-file-secret');
    expect(env.EXISTING_VAR).toBe('keep-me');
  });

  it('resolves local vs remote transport cleanly', () => {
    expect(resolveCliTransport({ local: false }, {})).toEqual({ mode: 'local' });
    expect(resolveCliTransport({ local: true, url: 'https://clawfable.com' }, { CRON_SECRET: 's' })).toEqual({ mode: 'local' });
    expect(resolveCliTransport({ local: false }, {
      CLAWFABLE_URL: 'https://clawfable.com/',
      CLAWFABLE_OPERATOR_TOKEN: 'op-token',
    })).toEqual({
      mode: 'remote',
      baseUrl: 'https://clawfable.com',
      token: 'op-token',
    });
    expect(() => resolveCliTransport({ local: false, url: 'https://clawfable.com' }, {})).toThrow(/requires --token/i);
  });

  it('executes remote POST with Bearer token and local strict exit codes cleanly', async () => {
    const dir = makeTempDir();
    const outputLines: string[] = [];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      action: 'briefing',
      result: {
        agent: { id: '13', handle: 'geoffwoo', isConnected: true },
        queue: { counts: { queued: 2, quarantined: 0, deletedNeedingReason: 0, posted: 10 }, queued: [] },
        autopilot: { settings: { enabled: true, postsPerDay: 3, minQueueSize: 5 }, autopilotHealth: { status: 'healthy' } },
        budget: { remainingUsd: 18.5, committedUsd: 1.5 },
        portfolioSnapshot: { expired: false },
        steering: { activeCount: 1, pendingCount: 0 },
        topicPulse: { qualifiedStoryCount: 3, storyClusterCount: 5, trendingTopicCount: 4, trendingIsFresh: true, dynamicSeedCount: 2 },
      },
    }), { status: 200 }));

    const remoteOutcome = await runClawfableCli(['briefing', '--json'], {
      cwd: dir,
      env: { CLAWFABLE_URL: 'https://clawfable.com', CLAWFABLE_OPERATOR_TOKEN: 'op-secret' },
      fetchImpl: fetchMock as unknown as typeof fetch,
      stdout: (line) => outputLines.push(line),
    });

    expect(remoteOutcome.exitCode).toBe(0);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://clawfable.com/api/internal/operator',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer op-secret' }),
      }),
    );

    const strictBlocked = await runClawfableCli(['check', '--text', 'Draft copy', '--strict'], {
      cwd: dir,
      env: {},
      executeLocal: async () => ({
        verdict: 'block',
        characterCount: 10,
        blockers: [{ code: 'claim_evidence', message: 'Unsupported claim.' }],
        warnings: [],
      }),
      stdout: (line) => outputLines.push(line),
    });
    expect(strictBlocked.exitCode).toBe(2);
    expect(strictBlocked.output).toContain('[BLOCK:claim_evidence]');

    const dryRunPost = await runClawfableCli(['queue', 'post', '--id', 'tweet-1'], {
      cwd: dir,
      env: {},
      executeLocal: async () => ({
        dryRun: true,
        confirmed: false,
        tweetId: 'tweet-1',
        content: 'Sample post',
        preflight: { verdict: 'pass', blockers: [], warnings: [] },
        nextStep: 'Re-run with confirmPost: true (--confirm-post) to publish live to X.',
      }),
      stdout: (line) => outputLines.push(line),
    });
    expect(dryRunPost.exitCode).toBe(0);
    expect(dryRunPost.output).toContain('DRY RUN ONLY');
  });

  it('parses separated falsey boolean flags cleanly and rejects unknown flags or surplus positionals', () => {
    expect(parseCliArgs(['queue', 'post', '--id', 'fixture', '--confirm-post', 'false'])).toMatchObject({
      action: 'queue.post',
      params: { tweetId: 'fixture', confirmPost: false },
    });

    expect(parseCliArgs(['queue', 'post', '--id', 'fixture', '--confirm-post', '0'])).toMatchObject({
      action: 'queue.post',
      params: { tweetId: 'fixture', confirmPost: false },
    });

    expect(() => parseCliArgs(['queue', 'delete', '--id', 'fixture', '--soft-archivee', 'true'])).toThrow(/unknown flag --soft-archivee/i);
    expect(() => parseCliArgs(['queue', 'post', '--id', 'fixture', 'extra'])).toThrow(/unexpected argument "extra"/i);
    expect(() => parseCliArgs(['briefing', 'extra'])).toThrow(/unknown command "briefing extra"/i);
  });

  it('parses directives list, directives retire, rules audit, and soul set flags cleanly', () => {
    expect(parseCliArgs(['directives', 'list', '--all'])).toMatchObject({
      action: 'directives.list',
      params: { includeInactive: true },
    });

    expect(parseCliArgs(['directives', 'retire', '--id', 'r1,r2', '--reason', 'stale rule', '--no-purge-legacy'])).toMatchObject({
      action: 'directives.retire',
      params: { ids: ['r1', 'r2'], reason: 'stale rule', purgeLegacy: false },
    });

    expect(parseCliArgs(['directives', 'retire', '--all-active', '--reason', 'clean slate'])).toMatchObject({
      action: 'directives.retire',
      params: { allActive: true, reason: 'clean slate' },
    });

    expect(() => parseCliArgs(['directives', 'retire', '--reason', 'missing target'])).toThrow(/requires --id/i);
    expect(() => parseCliArgs(['directives', 'retire', '--all-active'])).toThrow(/requires --reason/i);

    expect(parseCliArgs(['rules', 'audit', '--job-id', 'job-99'])).toMatchObject({
      action: 'rules.audit',
      params: { jobId: 'job-99' },
    });

    expect(parseCliArgs(['soul', 'set', '--text', '# SOUL', '--strip-learned', '--reason', 'lean contract'])).toMatchObject({
      action: 'soul.update',
      params: { soulMd: '# SOUL', stripLearned: true, reason: 'lean contract' },
    });
  });
});

it('separates regeneration, progression, receipts and private preferences', () => {
  expect(parseCliArgs(['queue','regenerate','13013'])).toMatchObject({action:'queue.regenerate',params:{tweetId:'13013'}});
  expect(parseCliArgs(['queue','regenerate'])).toMatchObject({action:'queue.regenerate',params:{}});
  expect(() => parseCliArgs(['queue','regenerate','oops'])).toThrow();
  expect(() => parseCliArgs(['queue','regenerate','123','--confirm-post'])).toThrow();
  expect(parseCliArgs(['queue','regeneration'])).toMatchObject({action:'queue.regeneration'});
  expect(parseCliArgs(['queue','advance'])).toMatchObject({action:'queue.advance'});
  expect(parseCliArgs(['compare','benchmark'])).toMatchObject({action:'compare.benchmark'});
  const choices = [{dimension:'premise',topic:'fixture',text:'a specific cost'}];
  expect(parseCliArgs(['compare','record','--choices-json',JSON.stringify(choices)])).toMatchObject({action:'compare.record',params:{choices}});
  expect(() => parseCliArgs(['compare','record','--choices-json','{}'])).toThrow();
});
