import { randomUUID } from 'node:crypto';
import { COMMIT_CAS_SCRIPT, type CasMutation } from './kv-atomic';

// Includes room for escaped JSON request strings and base64 REST responses.
export const SPEND_LEDGER_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_CAS_ATTEMPTS = 16;

export interface SpendLedgerClient {
  readPage(key: string, offset: number, length: number): Promise<{
    before: string; after: string; exists: boolean; length: number; bytes: Buffer;
  }>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

const STAGE_PAGE = `-- clawfable:spend-stage:v1
local offset = tonumber(ARGV[1])
local length = redis.call('STRLEN', KEYS[1])
if length == offset + #ARGV[2] then return length end
if length ~= offset then return -1 end
local written = redis.call('APPEND', KEYS[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], 600)
return written`;

const COMMIT_STAGED = `-- clawfable:spend-commit:v1
if redis.call('EXISTS', KEYS[3]) == 1 then return 2 end
if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1] then
  redis.call('DEL', KEYS[4])
  return 0
end
if redis.call('STRLEN', KEYS[4]) ~= tonumber(ARGV[2]) then return -1 end
redis.call('RENAME', KEYS[4], KEYS[1])
redis.call('PERSIST', KEYS[1])
redis.call('INCR', KEYS[2])
redis.call('SET', KEYS[3], '1', 'EX', 3600)
return 1`;

// A range may bisect a multibyte character or consist entirely of valid JSON.
// Use the raw REST base64 response so the SDK neither decodes partial UTF-8 nor
// interprets a page as an object/number. Read-only credentials need no EVAL.
// Each request is its own pipeline, including writes from concurrent callers.
export function createSpendLedgerClient(): SpendLedgerClient {
  let syncToken = '';
  async function pipeline(commands: string[][]) {
    const url = process.env.KV_REST_API_URL;
    const token = process.env.KV_REST_API_TOKEN || process.env.KV_REST_API_READ_ONLY_TOKEN;
    if (!url || !token) throw new Error('spend_ledger_transport_unavailable');
    const response = await fetch(`${url.replace(/\/$/, '')}/pipeline`, {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Upstash-Encoding': 'base64',
        ...(syncToken ? { 'upstash-sync-token': syncToken } : {}) },
      body: JSON.stringify(commands),
    });
    if (!response.ok) throw new Error(`spend_ledger_http_${response.status}`);
    syncToken = response.headers.get('upstash-sync-token') || syncToken;
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length !== commands.length
      || rows.some(row => !row || row.error || !Object.hasOwn(row, 'result'))) throw new Error('spend_ledger_command_failed');
    return rows.map(row => row.result);
  }
  function revision(raw: unknown): string {
    if (raw === null) return '0';
    if (typeof raw !== 'string') throw new Error('invalid_spend_ledger_revision');
    const value = Buffer.from(raw, 'base64').toString('utf8');
    if (!/^\d+$/.test(value)) throw new Error('invalid_spend_ledger_revision');
    return value;
  }
  return {
    async readPage(key, offset, length) {
      const rev = ['GET', key + ':cas_revision'];
      const [before, exists, total, raw, after] = await pipeline([rev, ['EXISTS', key], ['STRLEN', key],
        ['GETRANGE', key, String(offset), String(offset + length - 1)], rev]);
      if ((exists !== 0 && exists !== 1) || !Number.isSafeInteger(total) || total < 0 || typeof raw !== 'string')
        throw new Error('invalid_spend_ledger_page');
      return { before: revision(before), after: revision(after), exists: exists === 1, length: total,
        bytes: Buffer.from(raw, 'base64') };
    },
    async eval(script, keys, args) {
      const [result] = await pipeline([['EVAL', script, String(keys.length), ...keys, ...args]]);
      return result;
    },
  };
}

async function readSnapshot<T>(client: SpendLedgerClient, key: string): Promise<{ value: T | null; revision: string }> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const chunks: Buffer[] = [];
    let revision: string | undefined;
    let total = 0;
    for (let offset = 0; ; offset += SPEND_LEDGER_PAGE_BYTES) {
      // A lost read response can be retried at the same offset. The revision
      // checks below still reject a page from a concurrent committed write.
      const getPage = () => client.readPage(key, offset, SPEND_LEDGER_PAGE_BYTES);
      const page = await getPage().catch(getPage);
      if (page.before !== page.after || (revision !== undefined && (revision !== page.before || total !== page.length))) break;
      revision = page.before;
      total = page.length;
      if (!page.exists) {
        if (offset || total || page.bytes.length) throw new Error('invalid_spend_ledger_page');
        return { revision, value: null };
      }
      if (total <= 0 || page.bytes.length !== Math.min(SPEND_LEDGER_PAGE_BYTES, total - offset))
        throw new Error('invalid_spend_ledger_page');
      chunks.push(page.bytes);
      if (offset + page.bytes.length === total) {
        const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
        return { revision, value: JSON.parse(json) as T };
      }
    }
  }
  throw new Error('spend_ledger_read_conflict');
}

export async function readSpendLedger<T>(client: SpendLedgerClient, key: string): Promise<T | null> {
  return (await readSnapshot<T>(client, key)).value;
}

// Repeat the exact script and arguments after an ambiguous transport failure.
// The stage is unique to this preimage and the receipt to this logical mutation.
async function evalWithRetry(client: SpendLedgerClient, script: string, keys: string[], args: string[]) {
  for (let attempt = 1; ; attempt++) {
    try { return Number(await client.eval(script, keys, args)); }
    catch (error) { if (attempt >= MAX_CAS_ATTEMPTS) throw error; }
  }
}

export async function mutateSpendLedger<T, R>(client: SpendLedgerClient, key: string,
  update: (current: T | null) => CasMutation<T, R>): Promise<R> {
  const keys = [key, key + ':cas_revision', key + ':cas_receipt:' + randomUUID()];
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const { value, revision } = await readSnapshot<T>(client, key);
    const mutation = update(value);
    if (mutation.skip) return mutation.result;
    const json = JSON.stringify(mutation.value);
    const bytes = Buffer.from(json, 'utf8');
    let result: number;
    if (bytes.length <= SPEND_LEDGER_PAGE_BYTES) {
      result = await evalWithRetry(client, COMMIT_CAS_SCRIPT, keys, [revision, 'json', json]);
    } else {
      const stage = key + ':cas_stage:' + randomUUID();
      for (let start = 0; start < bytes.length;) {
        let end = Math.min(start + SPEND_LEDGER_PAGE_BYTES, bytes.length);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        const page = bytes.toString('utf8', start, end);
        if (await evalWithRetry(client, STAGE_PAGE, [stage], [String(start), page]) !== end)
          throw new Error('incomplete_spend_ledger_stage');
        start = end;
      }
      result = await evalWithRetry(client, COMMIT_STAGED, [...keys, stage], [revision, String(bytes.length)]);
    }
    if (result === 1 || result === 2) return mutation.result;
    if (result !== 0) throw new Error('invalid_spend_ledger_commit');
  }
  throw new Error('spend_ledger_write_conflict');
}
