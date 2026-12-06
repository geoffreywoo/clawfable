import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Agent } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getOAuthTemp: vi.fn(),
  deleteOAuthTemp: vi.fn(),
  getOrCreateUser: vi.fn(),
  createSession: vi.fn(),
  addAgentToUser: vi.fn(),
  addPostLogEntry: vi.fn(),
  updateAgent: vi.fn(),
  exchangeOAuthTokens: vi.fn(),
  getPrimaryAgent: vi.fn(),
}));

vi.mock('@/lib/kv-storage', () => ({
  getOAuthTemp: mocks.getOAuthTemp,
  deleteOAuthTemp: mocks.deleteOAuthTemp,
  getOrCreateUser: mocks.getOrCreateUser,
  createSession: mocks.createSession,
  addAgentToUser: mocks.addAgentToUser,
  addPostLogEntry: mocks.addPostLogEntry,
  updateAgent: mocks.updateAgent,
}));

vi.mock('@/lib/twitter-client', () => ({
  exchangeOAuthTokens: mocks.exchangeOAuthTokens,
}));

vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'clawfable_session',
}));

vi.mock('@/lib/account-access', () => ({
  getPrimaryAgent: mocks.getPrimaryAgent,
}));

import { GET } from '@/app/api/auth/login/callback/route';

const CALLBACK_URL = 'https://www.clawfable.com/api/auth/login/callback?oauth_token=login-token&oauth_verifier=verifier';
const OWNER_X_ID = 'geoffrey-x-id';

function agentFixture(overrides: Partial<Agent> = {}): Agent {
  return {
    id: '13',
    handle: 'geoffwoo',
    name: 'Geoffrey Woo',
    soulMd: '# Pending SOUL.md setup',
    soulSummary: null,
    apiKey: null,
    apiSecret: null,
    accessToken: null,
    accessSecret: null,
    isConnected: 0,
    xUserId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('login callback single-account lockdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TWITTER_CONSUMER_KEY', 'consumer-key');
    vi.stubEnv('TWITTER_CONSUMER_SECRET', 'consumer-secret');
    mocks.getOAuthTemp.mockResolvedValue({
      oauthTokenSecret: 'login-secret',
      agentId: null,
      purpose: 'login',
    });
    mocks.deleteOAuthTemp.mockResolvedValue(undefined);
    mocks.exchangeOAuthTokens.mockResolvedValue({
      accessToken: 'owner-access-token',
      accessSecret: 'owner-access-secret',
      userId: OWNER_X_ID,
      screenName: 'geoffwoo',
    });
    mocks.getOrCreateUser.mockImplementation(async (id: string, username: string, name: string) => ({
      id,
      username,
      name,
    }));
    mocks.createSession.mockResolvedValue('session-token');
    mocks.addAgentToUser.mockResolvedValue(undefined);
    mocks.addPostLogEntry.mockResolvedValue(undefined);
    mocks.getPrimaryAgent.mockResolvedValue(null);
    mocks.updateAgent.mockImplementation(async (id: string, updates: Partial<Agent>) => agentFixture({ id, ...updates }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects non-primary X accounts without creating a session', async () => {
    mocks.getPrimaryAgent.mockResolvedValue(agentFixture({ id: '13', handle: 'geoffwoo', xUserId: null }));
    mocks.exchangeOAuthTokens.mockResolvedValue({
      accessToken: 'outsider-token',
      accessSecret: 'outsider-secret',
      userId: 'outsider-x-id',
      screenName: 'outsider',
    });

    const response = await GET(new NextRequest(CALLBACK_URL));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://www.clawfable.com/?auth=unauthorized');
    expect(response.cookies.get('clawfable_session')).toBeUndefined();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it('attaches the primary login to the existing primary @geoffwoo agent', async () => {
    const primaryAgent = agentFixture({ id: '13', handle: 'geoffwoo', xUserId: null });
    mocks.getPrimaryAgent.mockResolvedValue(primaryAgent);

    const response = await GET(new NextRequest(CALLBACK_URL));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://www.clawfable.com/agent/13?oauth=success&username=geoffwoo');
    expect(response.cookies.get('clawfable_session')?.value).toBe('session-token');
    expect(mocks.addAgentToUser).toHaveBeenCalledWith(OWNER_X_ID, '13');
    expect(mocks.updateAgent).toHaveBeenCalledWith('13', expect.objectContaining({
      xUserId: OWNER_X_ID,
      isConnected: 1,
      accessToken: Buffer.from('owner-access-token').toString('base64'),
    }));
  });

  it('refuses to attach if the primary agent is already verified for a foreign X handle', async () => {
    const foreignPrimary = agentFixture({
      id: '13',
      handle: 'geoffwoo',
      xUserId: 'foreign-x-id',
      xIdentityVerifiedHandle: 'foreignhandle',
    });
    mocks.getPrimaryAgent.mockResolvedValue(foreignPrimary);

    const response = await GET(new NextRequest(CALLBACK_URL));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://www.clawfable.com/?auth=unauthorized');
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it('denies login without creating a new agent when no primary agent exists', async () => {
    const response = await GET(new NextRequest(CALLBACK_URL));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://www.clawfable.com/?auth=unauthorized');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });
});
