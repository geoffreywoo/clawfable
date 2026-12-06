import type { Agent, User } from './types';

export const PRIMARY_AGENT_ID = (process.env.CLAWFABLE_PRIMARY_AGENT_ID || '13').trim() || '13';

const DEFAULT_PRIMARY_OWNER_HANDLES = ['geoffwoo', 'geoffreywoo'] as const;

export function normalizeHandle(value: string | null | undefined): string {
  return String(value || '').replace(/^@/, '').trim().toLowerCase();
}

export function getPrimaryOwnerHandles(): Set<string> {
  const configured = (process.env.CLAWFABLE_PRIMARY_HANDLES || '')
    .split(',')
    .map((entry) => normalizeHandle(entry))
    .filter(Boolean);
  return new Set([...DEFAULT_PRIMARY_OWNER_HANDLES, ...configured]);
}

export function isPrimaryOwnerHandle(handle: string | null | undefined): boolean {
  const normalized = normalizeHandle(handle);
  return Boolean(normalized) && getPrimaryOwnerHandles().has(normalized);
}

export function isPrimaryOwnerUser(user: Pick<User, 'username'> | null | undefined): boolean {
  return Boolean(user) && isPrimaryOwnerHandle(user?.username);
}

export function isPrimaryAgentId(agentId: string | null | undefined): boolean {
  const trimmed = String(agentId || '').trim();
  const configuredPrimaryId = (process.env.CLAWFABLE_PRIMARY_AGENT_ID || '13').trim() || '13';
  return trimmed === configuredPrimaryId;
}

export function isPrimaryAgent(agent: Pick<Agent, 'id' | 'handle'> | null | undefined): boolean {
  if (!agent) return false;
  return isPrimaryAgentId(agent.id) || isPrimaryOwnerHandle(agent.handle);
}
