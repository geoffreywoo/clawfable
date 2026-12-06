import { redirect } from 'next/navigation';
import { AgentDashboardShell } from '@/app/components/agent-dashboard-shell';
import { CONTROL_ROOM_PATH } from '@/lib/app-routes';
import { AuthError, NotFoundError, requireAgentAccess } from '@/lib/auth';
import { buildAgentHealthAlerts } from '@/lib/autopilot-health';
import { buildAgentDetail, getProtocolSnapshot } from '@/lib/dashboard-data';
import { getAgentMetricsSnapshot } from '@/lib/metrics-snapshot';

export const dynamic = 'force-dynamic';

interface AgentDashboardPageProps {
  params: Promise<{ id: string }>;
}

export default async function AgentDashboardPage({ params }: AgentDashboardPageProps) {
  const { id } = await params;

  try {
    const { agent } = await requireAgentAccess(id);
    const [protocol, metrics, agentDetail] = await Promise.all([
      getProtocolSnapshot(agent),
      getAgentMetricsSnapshot(agent.id),
      buildAgentDetail(agent),
    ]);
    const initialHealthAlerts = buildAgentHealthAlerts({
      agent,
      settings: protocol.settings,
      autopilotHealth: protocol.autopilotHealth,
      postLog: protocol.postLog,
    });

    return (
      <AgentDashboardShell
        agentId={agent.id}
        initialAgent={agentDetail}
        initialHealthAlerts={initialHealthAlerts}
        initialAutopilotData={{
          agentConnected: agent.isConnected === 1,
          agentHandle: agent.handle,
          settings: protocol.settings,
          postLog: protocol.postLog,
          metrics,
          autopilotHealth: protocol.autopilotHealth,
        }}
      />
    );
  } catch (err) {
    if (err instanceof AuthError || err instanceof NotFoundError) {
      redirect(CONTROL_ROOM_PATH);
    }

    console.error('Agent dashboard load failed', {
      agentId: id,
      error: err instanceof Error ? err.message : err,
    });
    throw err;
  }
}
