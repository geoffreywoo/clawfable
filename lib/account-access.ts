import { getAgent, getAgentByHandle, getUser } from './kv-storage';
import {
  PRIMARY_AGENT_ID,
  getPrimaryOwnerHandles,
  isPrimaryAgent,
  isPrimaryOwnerHandle,
  isPrimaryOwnerUser,
} from './primary-account';
import type { Agent, User } from './types';

export async function getPrimaryAgent(): Promise<Agent | null> {
  const configuredId = (process.env.CLAWFABLE_PRIMARY_AGENT_ID || PRIMARY_AGENT_ID).trim() || '13';
  const byId = await getAgent(configuredId);
  if (byId && isPrimaryAgent(byId)) {
    return byId;
  }

  for (const handle of getPrimaryOwnerHandles()) {
    const byHandle = await getAgentByHandle(handle);
    if (byHandle) {
      return byHandle;
    }
  }

  return null;
}

export async function canAccessAgent(user: User, agentId: string, preloadedAgent?: Agent | null): Promise<boolean> {
  if (!isPrimaryOwnerUser(user)) {
    return false;
  }

  const normalizedAgentId = String(agentId);
  const agent = preloadedAgent ?? await getAgent(normalizedAgentId);
  if (!agent || !isPrimaryAgent(agent)) {
    return false;
  }

  if (agent.xUserId && String(agent.xUserId) !== String(user.id)) {
    if (isPrimaryOwnerHandle(agent.xIdentityVerifiedHandle)) {
      return true;
    }
    const boundUser = await getUser(String(agent.xUserId));
    return isPrimaryOwnerUser(boundUser);
  }

  return true;
}
