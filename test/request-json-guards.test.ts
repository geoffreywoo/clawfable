import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return {
    ...actual,
    requireAgentAccess: vi.fn(async (id: string) => ({
      user: { id: 'user-1', handle: 'operator', name: 'Operator' },
      agent: {
        id,
        handle: 'guard-agent',
        name: 'Guard Agent',
        soulMd: '# soul',
        isConnected: 0,
      },
    })),
    handleAuthError: vi.fn((err: unknown) => {
      throw err;
    }),
  };
});

vi.mock('@/lib/automation-entitlement', async () => {
  const actual = await vi.importActual<typeof import('@/lib/automation-entitlement')>('@/lib/automation-entitlement');
  return {
    ...actual,
    assertAgentAutomationEntitlement: vi.fn(async () => ({
      source: 'primary_account',
      eligible: true,
      reason: 'primary account',
      verifiedAt: new Date().toISOString(),
    })),
  };
});

import { POST as voiceChatPost } from '@/app/api/agents/[id]/voice-chat/route';
import { POST as learningSignalPost } from '@/app/api/agents/[id]/learning-signal/route';
import { PATCH as manualExamplesPatch } from '@/app/api/agents/[id]/learning/manual-examples/route';
import { PATCH as protocolSettingsPatch } from '@/app/api/agents/[id]/protocol/settings/route';
import { POST as twitterOauthPost } from '@/app/api/auth/twitter/route';

function jsonRequest(body: string, method = 'POST'): Request {
  return new Request('http://localhost/api/guard', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

async function expectInvalidJsonBody(response: Response) {
  expect(response.status).toBe(400);
  expect((await response.json()).error).toBe('Invalid JSON body');
}

describe('mutation routes reject malformed JSON bodies with 400', () => {
  it('guards POST /api/agents/[id]/voice-chat', async () => {
    await expectInvalidJsonBody(await voiceChatPost(
      jsonRequest('not json') as any,
      { params: Promise.resolve({ id: 'agent-1' }) },
    ));
  });

  it('guards POST /api/agents/[id]/learning-signal', async () => {
    await expectInvalidJsonBody(await learningSignalPost(
      jsonRequest('{') as any,
      { params: Promise.resolve({ id: 'agent-1' }) },
    ));
  });

  it('guards PATCH /api/agents/[id]/learning/manual-examples', async () => {
    await expectInvalidJsonBody(await manualExamplesPatch(
      jsonRequest('{', 'PATCH') as any,
      { params: Promise.resolve({ id: 'agent-1' }) },
    ));
  });

  it('guards PATCH /api/agents/[id]/protocol/settings', async () => {
    await expectInvalidJsonBody(await protocolSettingsPatch(
      jsonRequest('{', 'PATCH') as any,
      { params: Promise.resolve({ id: 'agent-1' }) },
    ));
  });

  it('guards POST /api/auth/twitter', async () => {
    await expectInvalidJsonBody(await twitterOauthPost(jsonRequest('{') as any));
  });

  it('rejects a well-formed JSON body that is not an object', async () => {
    await expectInvalidJsonBody(await learningSignalPost(
      jsonRequest('[1,2,3]') as any,
      { params: Promise.resolve({ id: 'agent-1' }) },
    ));
    await expectInvalidJsonBody(await voiceChatPost(
      jsonRequest('"just a string"') as any,
      { params: Promise.resolve({ id: 'agent-1' }) },
    ));
  });
});
