import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, User } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getAgent: vi.fn(),
}));

vi.mock('@/lib/kv-storage', () => ({
  getAgent: mocks.getAgent,
}));

import {
  assertAgentAutomationEntitlement,
  AutomationEntitlementError,
  getAgentAutomationEntitlement,
} from '@/lib/automation-entitlement';

const nonPrimaryAgent: Agent = {
  id: 'agent-other',
  handle: 'otherbuilder',
  name: 'Other Builder',
  soulMd: '# SOUL',
  soulSummary: null,
  apiKey: null,
  apiSecret: null,
  accessToken: null,
  accessSecret: null,
  isConnected: 0,
  xUserId: null,
  createdAt: '2026-08-01T00:00:00.000Z',
};

const primaryAgent: Agent = {
  ...nonPrimaryAgent,
  id: '13',
  handle: 'geoffwoo',
  name: 'Geoffrey Woo',
};

function ownerUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-owner',
    username: 'geoffwoo',
    name: 'Geoffrey Woo',
    createdAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('automation entitlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAgent.mockResolvedValue(nonPrimaryAgent);
  });

  afterEach(() => {
    delete process.env.CLAWFABLE_PRIMARY_AGENT_ID;
  });

  it('grants automation to the primary @geoffwoo agent without any billing metadata', async () => {
    mocks.getAgent.mockResolvedValue(primaryAgent);

    const entitlement = await getAgentAutomationEntitlement('13');

    expect(entitlement).toMatchObject({ source: 'primary_account', eligible: true });
    expect(mocks.getAgent).toHaveBeenCalledWith('13');
  });

  it('fails closed when the agent does not exist', async () => {
    mocks.getAgent.mockResolvedValue(null);

    const entitlement = await getAgentAutomationEntitlement('13');

    expect(entitlement).toMatchObject({ source: 'none', eligible: false });
    expect(entitlement.reason).toContain('Agent not found');
  });

  it('rejects a supplied non-primary owner user', async () => {
    const entitlement = await getAgentAutomationEntitlement(primaryAgent.id, {
      agent: primaryAgent,
      user: ownerUser({ id: 'outsider-id', username: 'outsider' }),
    });

    expect(entitlement).toMatchObject({ source: 'none', eligible: false });
    expect(entitlement.reason).toContain('@geoffwoo operator');
  });

  it('denies non-primary agents with 403 primary_account_required', async () => {
    const entitlement = await getAgentAutomationEntitlement(nonPrimaryAgent.id);

    expect(entitlement).toMatchObject({ source: 'none', eligible: false });
    await expect(assertAgentAutomationEntitlement(nonPrimaryAgent.id)).rejects.toBeInstanceOf(
      AutomationEntitlementError,
    );
  });
});
