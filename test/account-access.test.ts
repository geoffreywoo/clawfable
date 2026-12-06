import { afterEach, describe, expect, it } from 'vitest';
import { canAccessAgent } from '@/lib/account-access';
import { addAgentToUser, createAgent, deleteAgent, getOrCreateUser } from '@/lib/kv-storage';

const createdAgentIds: string[] = [];

async function makeAgent(input: Record<string, unknown>) {
  const agent = await createAgent(input as any);
  createdAgentIds.push(agent.id);
  return agent;
}

afterEach(async () => {
  while (createdAgentIds.length > 0) {
    const id = createdAgentIds.pop();
    if (id) await deleteAgent(id);
  }
});

describe('single-account @geoffwoo access lockdown', () => {
  it('lets primary owner accounts access the primary @geoffwoo agent while denying other users and non-primary agents', async () => {
    const geoffrey = await getOrCreateUser('shared-user-1', 'geoffreywoo', 'Geoffrey Woo');
    const geoffwooUser = await getOrCreateUser('shared-user-2', 'geoffwoo', 'Geoff Woo');
    const outsider = await getOrCreateUser('shared-user-3', 'outsidefriend', 'Outside Friend');

    const primaryAgent = await makeAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# soul',
    });
    await addAgentToUser(geoffrey.id, primaryAgent.id);

    const outsiderAgent = await makeAgent({
      handle: 'outsider-agent',
      name: 'Outsider Agent',
      soulMd: '# soul',
    });
    await addAgentToUser(outsider.id, outsiderAgent.id);
    await addAgentToUser(geoffrey.id, outsiderAgent.id);

    expect(await canAccessAgent(geoffrey, primaryAgent.id)).toBe(true);
    expect(await canAccessAgent(geoffwooUser, primaryAgent.id)).toBe(true);
    expect(await canAccessAgent(geoffrey, outsiderAgent.id)).toBe(false);
    expect(await canAccessAgent(outsider, primaryAgent.id)).toBe(false);
  });

  it('recovers access when the user-agent index is missing but the primary agent xUserId matches the primary owner', async () => {
    const user = await getOrCreateUser('fallback-user-1', 'geoffwoo', 'Geoff Woo');

    const agent = await makeAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Primary',
      soulMd: '# soul',
      xUserId: user.id,
      isConnected: 1,
      setupStep: 'ready',
    });

    expect(await canAccessAgent(user, agent.id)).toBe(true);
  });

  it('recovers access for the primary handle aliases across primary owners', async () => {
    const geoffrey = await getOrCreateUser('fallback-user-2', 'geoffreywoo', 'Geoffrey Woo');

    const primaryAgent = await makeAgent({
      handle: 'geoffwoo',
      name: 'Geoff Woo Primary',
      soulMd: '# soul',
      isConnected: 1,
      setupStep: 'ready',
    });

    expect(await canAccessAgent(geoffrey, primaryAgent.id)).toBe(true);
  });
});

describe('handle equality versus verified X identity', () => {
  it('does not grant access when the primary agent is bound to a foreign verified X user', async () => {
    const outsider = await getOrCreateUser('recycled-owner-111', 'foreignhandle', 'Foreign Owner');
    const primaryOwner = await getOrCreateUser('recycled-newcomer-222', 'geoffwoo', 'Geoffrey Woo');

    const agent = await makeAgent({
      handle: 'geoffwoo',
      name: 'Bound Agent',
      soulMd: '# soul',
      xUserId: outsider.id,
      xIdentityVerifiedHandle: 'foreignhandle',
      isConnected: 1,
      setupStep: 'ready',
    });
    await addAgentToUser(outsider.id, agent.id);

    expect(await canAccessAgent(primaryOwner, agent.id)).toBe(false);
    expect(await canAccessAgent(outsider, agent.id)).toBe(false);
  });

  it('allows the primary owner to recover an unbound primary handle agent', async () => {
    const user = await getOrCreateUser('unbound-user-333', 'geoffreywoo', 'Geoffrey Woo');

    const agent = await makeAgent({
      handle: 'geoffreywoo',
      name: 'Unbound Primary Agent',
      soulMd: '# soul',
      xUserId: null,
      isConnected: 0,
      setupStep: 'oauth',
    });

    expect(await canAccessAgent(user, agent.id)).toBe(true);
  });
});
