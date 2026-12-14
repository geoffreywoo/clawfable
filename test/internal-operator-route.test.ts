import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  executeOperatorAction: vi.fn(),
  withRequestReadCache: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
  resetReadCache: vi.fn(),
}));

vi.mock('@/lib/kv-storage', () => ({
  withRequestReadCache: mocks.withRequestReadCache,
  resetReadCache: mocks.resetReadCache,
}));

vi.mock('@/lib/operator-driver', async () => {
  const actual = await vi.importActual<typeof import('@/lib/operator-driver')>('@/lib/operator-driver');
  return {
    ...actual,
    executeOperatorAction: mocks.executeOperatorAction,
  };
});

import { GET, POST } from '@/app/api/internal/operator/route';
import { EditorialComparisonError } from '@/lib/editorial-comparison';
import { OperatorDriverError } from '@/lib/operator-driver';

describe('/api/internal/operator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLAWFABLE_OPERATOR_TOKEN;
    delete process.env.CRON_SECRET;
  });

  afterEach(() => {
    delete process.env.CLAWFABLE_OPERATOR_TOKEN;
    delete process.env.CRON_SECRET;
  });

  it('fails closed with 503 when neither CLAWFABLE_OPERATOR_TOKEN nor CRON_SECRET is set', async () => {
    const res = await GET(new NextRequest('http://localhost/api/internal/operator?action=briefing'));
    expect(res.status).toBe(503);
    expect(mocks.executeOperatorAction).not.toHaveBeenCalled();
  });

  it('rejects missing or invalid Bearer tokens with 401 and falls back to CRON_SECRET', async () => {
    process.env.CRON_SECRET = 'cron-secret-123';

    const unauth = await GET(new NextRequest('http://localhost/api/internal/operator?action=briefing'));
    expect(unauth.status).toBe(401);

    mocks.executeOperatorAction.mockResolvedValueOnce({ agent: { handle: 'geoffwoo' } });
    const okRes = await GET(new NextRequest('http://localhost/api/internal/operator?action=briefing', {
      headers: { authorization: 'Bearer cron-secret-123' },
    }));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ action: 'briefing', result: { agent: { handle: 'geoffwoo' } } });
    expect(mocks.executeOperatorAction).toHaveBeenCalledWith('briefing', {});
  });

  it('prefers CLAWFABLE_OPERATOR_TOKEN over CRON_SECRET when both are configured', async () => {
    process.env.CLAWFABLE_OPERATOR_TOKEN = 'op-secret-xyz';
    process.env.CRON_SECRET = 'cron-secret-123';

    const cronRes = await GET(new NextRequest('http://localhost/api/internal/operator?action=briefing', {
      headers: { authorization: 'Bearer cron-secret-123' },
    }));
    expect(cronRes.status).toBe(401);

    mocks.executeOperatorAction.mockResolvedValueOnce({ items: [] });
    const opRes = await GET(new NextRequest('http://localhost/api/internal/operator?action=topics&count=3&includeBlocked=true', {
      headers: { authorization: 'Bearer op-secret-xyz' },
    }));
    expect(opRes.status).toBe(200);
    expect(mocks.executeOperatorAction).toHaveBeenCalledWith('topics', { count: 3, includeBlocked: true });
  });

  it('authenticates comparison reads, forbids GET votes and preserves private conflict responses', async () => {
    process.env.CLAWFABLE_OPERATOR_TOKEN = 'test-token';
    const url = 'http://localhost/api/internal/operator';
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    const body = JSON.stringify({ action: 'compare.vote', params: { id: 'a'.repeat(64), premise: 'A', wording: 'neither' } });
    expect((await GET(new NextRequest(url + '?action=compare.next'))).status).toBe(401);
    expect((await POST(new NextRequest(url, { method: 'POST', body }))).status).toBe(401);
    expect((await GET(new NextRequest(url + '?action=compare.vote', { headers }))).status).toBe(405);
    expect(mocks.executeOperatorAction).not.toHaveBeenCalled();
    mocks.executeOperatorAction.mockResolvedValueOnce({ comparison: null });
    const read = await GET(new NextRequest(url + '?action=compare.next&jobId=fixture', { headers }));
    expect(read.status).toBe(200);
    expect(read.headers.get('cache-control')).toBe('private, no-store');
    expect(mocks.executeOperatorAction).toHaveBeenCalledWith('compare.next', { jobId: 'fixture' });
    mocks.executeOperatorAction.mockRejectedValueOnce(new EditorialComparisonError('Comparison already answered', 409));
    const conflict = await POST(new NextRequest(url, { method: 'POST', headers, body }));
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get('cache-control')).toBe('private, no-store');
    expect(await conflict.json()).toEqual({ error: 'Comparison already answered' });
  });

  it('rejects mutation actions on GET with 405 and unknown read actions with 400', async () => {
    process.env.CLAWFABLE_OPERATOR_TOKEN = 'op-secret-xyz';

    const mutationOnGet = await GET(new NextRequest('http://localhost/api/internal/operator?action=queue.add', {
      headers: { authorization: 'Bearer op-secret-xyz' },
    }));
    expect(mutationOnGet.status).toBe(405);

    const unknownOnGet = await GET(new NextRequest('http://localhost/api/internal/operator?action=weird.cmd', {
      headers: { authorization: 'Bearer op-secret-xyz' },
    }));
    expect(unknownOnGet.status).toBe(400);
  });

  it('dispatches POST actions and maps OperatorDriverError status and code', async () => {
    process.env.CLAWFABLE_OPERATOR_TOKEN = 'op-secret-xyz';
    mocks.executeOperatorAction.mockResolvedValueOnce({ verdict: 'pass', blockers: [], warnings: [] });

    const okPost = await POST(new NextRequest('http://localhost/api/internal/operator', {
      method: 'POST',
      headers: {
        authorization: 'Bearer op-secret-xyz',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'check',
        params: { content: 'Shipping custom silicon is bottlenecked by packaging.' },
      }),
    }));
    expect(okPost.status).toBe(200);
    expect(await okPost.json()).toEqual({
      action: 'check',
      result: { verdict: 'pass', blockers: [], warnings: [] },
    });

    mocks.executeOperatorAction.mockRejectedValueOnce(
      new OperatorDriverError('Content rejected by policy', 422, 'account_publish_policy'),
    );
    const errPost = await POST(new NextRequest('http://localhost/api/internal/operator', {
      method: 'POST',
      headers: {
        authorization: 'Bearer op-secret-xyz',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'queue.add', params: { content: 'bad' } }),
    }));
    expect(errPost.status).toBe(422);
    expect(await errPost.json()).toEqual({
      error: 'Content rejected by policy',
      code: 'account_publish_policy',
    });
  });
});
