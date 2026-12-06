'use client';

import { AgentDashboardClient } from './agent-dashboard-client';
import type { AgentHealthAlert } from '@/lib/autopilot-health';
import type { AutopilotHealthSnapshot, AgentDetail, Metric, PostLogEntry, ProtocolSettings } from '@/lib/types';

interface AutopilotInitialData {
  agentConnected: boolean;
  agentHandle: string;
  settings: ProtocolSettings;
  postLog: PostLogEntry[];
  metrics: Metric[];
  autopilotHealth?: AutopilotHealthSnapshot | null;
}

interface AgentDashboardShellProps {
  agentId: string;
  initialAgent: AgentDetail;
  initialHealthAlerts?: AgentHealthAlert[];
  initialAutopilotData: AutopilotInitialData;
}

export function AgentDashboardShell(props: AgentDashboardShellProps) {
  return <AgentDashboardClient {...props} />;
}
