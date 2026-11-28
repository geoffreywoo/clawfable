import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSpendLedgerClient, mutateSpendLedger, readSpendLedger, SPEND_LEDGER_PAGE_BYTES } from '@/lib/spend-ledger-storage';
import { getAiOperationalState, mutateAiOperationalState, resetReadCache } from '@/lib/kv-storage';
import { aiBudgetDay, reserveAiSpendInLedger, type AiSpendAttempt, type AiSpendLedger } from '@/lib/ai-budget';

const key = 'agent:13:ai:spend';
const limit = 10 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function historicalLedger(targetBytes: number): Buffer {
  const skeleton = { version: 'budget-1', day: aiBudgetDay(), attempts: {}, notes: '' };
  const prefix = JSON.stringify(skeleton).slice(0, -2);
  // Split a four-byte character across the first read range. Backslashes and
  // quotes make the REST-serialized write materially larger than the Redis value.
  const notes = 'a'.repeat(SPEND_LEDGER_PAGE_BYTES - 1 - prefix.length) + '🌱' + '\\"'.repeat(700000);
  const json = JSON.stringify({ ...skeleton, notes });
  return Buffer.from(json.slice(0, -2) + 'z'.repeat(targetBytes - Buffer.byteLength(json)) + '"}');
}

function mockRedis(initial?: Buffer) {
  const values = new Map<string, Buffer>(initial ? [[key, initial]] : []);
  const temporaries = new Set<string>();
  const operations = { pages: 0, stages: 0, commits: 0, conflicts: 0, receipts: 0, maxBody: 0, maxResponse: 0 };
  const faults = { loseAppend: false, loseCommit: false, dropStage: false, refuseWrites: false,
    afterFirstPage: undefined as undefined | (() => void) };
  const rev = key + ':cas_revision';
  const revision = () => Number(values.get(rev)?.toString() || 0);
  function execute(command: string[]) {
    const [op, k, ...args] = command;
    if (op === 'GET') return values.get(k)?.toString('base64') ?? null;
    if (op === 'EXISTS') return Number(values.has(k));
    if (op === 'STRLEN') return values.get(k)?.length ?? 0;
    if (op === 'GETRANGE') {
      operations.pages++;
      return (values.get(k) || Buffer.alloc(0)).subarray(Number(args[0]), Number(args[1]) + 1).toString('base64');
    }
    if (op !== 'EVAL' || faults.refuseWrites) throw new Error('write forbidden');
    const keys = args.slice(1, 1 + Number(args[0]));
    const parameters = args.slice(keys.length + 1);
    if (k.includes('clawfable:spend-stage:')) {
      const bytes = values.get(keys[0]) || Buffer.alloc(0);
      const [offset, part] = parameters;
      const end = Number(offset) + Buffer.byteLength(part);
      if (bytes.length === end) return end;
      if (bytes.length !== Number(offset)) return -1;
      operations.stages++;
      values.set(keys[0], Buffer.concat([bytes, Buffer.from(part)]));
      temporaries.add(keys[0]);
      if (faults.loseAppend) { faults.loseAppend = false; throw new Error('lost append reply'); }
      return end;
    }
    if (values.has(keys[2])) { operations.receipts++; return 2; }
    if (revision() !== Number(parameters[0])) {
      values.delete(keys[3]); temporaries.delete(keys[3]); operations.conflicts++; return 0;
    }
    if (k.includes('clawfable:spend-commit:')) {
      if (faults.dropStage) values.delete(keys[3]);
      const stage = values.get(keys[3]);
      if (!stage || stage.length !== Number(parameters[1])) return -1;
      values.set(keys[0], stage); values.delete(keys[3]); temporaries.delete(keys[3]);
    } else if (k.includes('clawfable:cas-commit:')) {
      values.set(keys[0], Buffer.from(parameters[2]));
    } else throw new Error('unexpected script');
    values.set(rev, Buffer.from(String(revision() + 1)));
    values.set(keys[2], Buffer.from('1'));
    operations.commits++;
    if (faults.loseCommit) { faults.loseCommit = false; throw new Error('lost commit reply'); }
    return 1;
  }

  vi.stubEnv('KV_REST_API_URL', 'https://unused.invalid');
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture-only');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe('https://unused.invalid/pipeline');
    const token = process.env.KV_REST_API_TOKEN || process.env.KV_REST_API_READ_ONLY_TOKEN;
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer ' + token);
    const body = String(init.body);
    operations.maxBody = Math.max(operations.maxBody, Buffer.byteLength(body));
    if (Buffer.byteLength(body) > limit) throw new Error('oversized REST request');
    const commands = JSON.parse(body) as string[][];
    const rows = commands.map(cmd => ({ result: execute(cmd) }));
    if (commands.some(row => row[0] === 'GETRANGE') && operations.pages === 1) faults.afterFirstPage?.();
    const json = JSON.stringify(rows);
    operations.maxResponse = Math.max(operations.maxResponse, Buffer.byteLength(json));
    if (Buffer.byteLength(json) > limit) throw new Error('oversized REST response');
    return new Response(json);
  });
  return { values, temporaries, faults, operations, revision };
}

afterEach(() => { resetReadCache(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('size-safe account spend ledger', () => {
  it('admits an update at the deployed size, preserving every byte, TTL semantics and receipt on retry', async () => {
    const initial = historicalLedger(10_485_011);
    const server = mockRedis(initial);
    const original = JSON.parse(initial.toString());
    server.faults.loseAppend = true;
    server.faults.loseCommit = true;
    let updates = 0;
    await mutateAiOperationalState<AiSpendLedger, void>('13', 'spend', ledger => {
      updates++;
      return { value: { ...ledger!, day: 'unchanged-attempts', newAudit: 'ü'.repeat(1300) }, result: undefined };
    });
    const expected = JSON.stringify({ ...original, day: 'unchanged-attempts', newAudit: 'ü'.repeat(1300) });
    const canonical = server.values.get(key)!;
    expect(canonical.length).toBeGreaterThan(limit);
    expect(digest(canonical)).toEqual(digest(Buffer.from(expected)));
    expect(updates).toBe(1);
    expect(server.operations).toMatchObject({ commits: 1, receipts: 1 });
    expect(server.operations.maxBody).toBeLessThan(limit);
    expect(server.operations.maxResponse).toBeLessThan(limit);
    expect(server.revision()).toBe(1);
    expect(server.temporaries.size).toBe(0);
    server.faults.refuseWrites = true;
    vi.stubEnv('KV_REST_API_TOKEN', '');
    vi.stubEnv('KV_REST_API_READ_ONLY_TOKEN', 'read-only-fixture');
    const read = await getAiOperationalState<AiSpendLedger>('13', 'spend');
    expect(digest(Buffer.from(JSON.stringify(read)))).toBe(digest(canonical));
  });

  it('rechecks the legacy revision and budget when two large-ledger writers race for the last allowance', async () => {
    const server = mockRedis(historicalLedger(SPEND_LEDGER_PAGE_BYTES + 131072 + 3_000_000));
    const day = aiBudgetDay();
    const reserve = (id: string) => mutateSpendLedger<AiSpendLedger, void>(createSpendLedgerClient(), key, ledger => {
      const context = { agentId: '13', operation: 'generation', runId: id, runLimitUsd: 5 };
      const attempt = { id, day, runId: id, provider: 'openai', model: 'fixture', operation: 'generation',
        reservedUsd: 2, observedUsd: null, state: 'reserved', createdAt: new Date().toISOString() } as AiSpendAttempt;
      return { value: reserveAiSpendInLedger(ledger, context, attempt, day, 3), result: undefined };
    });
    const results = await Promise.allSettled([reserve('a'), reserve('b')]);
    expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(row => row.status === 'rejected')).toMatchObject({ reason: { message: 'budget_exhausted' } });
    const stored = JSON.parse(server.values.get(key)!.toString());
    expect(Object.keys(stored.attempts)).toHaveLength(1);
    expect(server.operations.conflicts).toBe(1);
    expect(server.temporaries.size).toBe(0);
  });

  it('restarts a torn read and fails closed if staged bytes disappear before commit', async () => {
    const prior = historicalLedger(6_000_000);
    const server = mockRedis(prior);
    const next = Buffer.from(prior.toString().replace('budget-1', 'budget-2'));
    server.faults.afterFirstPage = () => {
      server.values.set(key, next); server.values.set(key + ':cas_revision', Buffer.from('1'));
    };
    const client = createSpendLedgerClient();
    const read = await readSpendLedger<AiSpendLedger>(client, key);
    expect(read?.version).toBe('budget-2');
    server.faults.dropStage = true;
    await expect(mutateSpendLedger(client, key, ledger => ({ value: ledger, result: null }))).rejects.toThrow('invalid_spend_ledger_commit');
    expect(digest(server.values.get(key)!)).toBe(digest(next));
    expect(server.revision()).toBe(1);
  });

  it('creates an absent key through the legacy CAS and never creates receipts or stages for a skipped change', async () => {
    const server = mockRedis();
    const client = createSpendLedgerClient();
    expect(await readSpendLedger(client, key)).toBeNull();
    await mutateSpendLedger(client, key, () => ({ value: { attempts: {} }, result: 'created' }));
    await mutateSpendLedger(client, key, ledger => ({ value: ledger, skip: true, result: 0 }));
    expect(server.values.get(key)?.toString()).toBe('{"attempts":{}}');
    expect(server.operations).toMatchObject({ commits: 1, stages: 0 });
  });
});
