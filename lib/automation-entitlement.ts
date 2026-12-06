import { getAgent } from './kv-storage';
import { isPrimaryAgent, isPrimaryOwnerUser } from './primary-account';
import type { Agent, AutomationEntitlement, User } from './types';

export const PRIMARY_ACCOUNT_REQUIRED_CODE = 'primary_account_required';

export class AutomationEntitlementError extends Error {
  readonly code = PRIMARY_ACCOUNT_REQUIRED_CODE;
  readonly status = 403;
  readonly entitlement: AutomationEntitlement;

  constructor(entitlement: AutomationEntitlement) {
    super(entitlement.reason);
    this.name = 'AutomationEntitlementError';
    this.entitlement = entitlement;
  }
}

function deniedEntitlement(reason: string): AutomationEntitlement {
  return {
    source: 'none',
    eligible: false,
    reason,
    verifiedAt: new Date().toISOString(),
  };
}

function primaryEntitlement(reason: string): AutomationEntitlement {
  return {
    source: 'primary_account',
    eligible: true,
    reason,
    verifiedAt: new Date().toISOString(),
  };
}

export async function getAgentAutomationEntitlement(
  agentId: string,
  options: { agent?: Agent | null; user?: User | null; now?: Date } = {},
): Promise<AutomationEntitlement> {
  const agent = options.agent === undefined ? await getAgent(agentId) : options.agent;
  if (!agent) {
    return deniedEntitlement('Agent not found.');
  }

  if (options.user && !isPrimaryOwnerUser(options.user)) {
    return deniedEntitlement('Only the authorized @geoffwoo operator can access this workspace.');
  }

  if (isPrimaryAgent(agent)) {
    return primaryEntitlement('Automation is enabled for the primary @geoffwoo account.');
  }

  return deniedEntitlement('Automation is disabled for non-primary accounts.');
}

export async function assertAgentAutomationEntitlement(
  agentId: string,
  options: { agent?: Agent | null; user?: User | null; now?: Date } = {},
): Promise<AutomationEntitlement> {
  const entitlement = await getAgentAutomationEntitlement(agentId, options);
  if (!entitlement.eligible) throw new AutomationEntitlementError(entitlement);
  return entitlement;
}

export function entitlementErrorResponse(error: AutomationEntitlementError): {
  error: string;
  code: string;
  entitlement: AutomationEntitlement;
} {
  return {
    error: error.message,
    code: error.code,
    entitlement: error.entitlement,
  };
}
