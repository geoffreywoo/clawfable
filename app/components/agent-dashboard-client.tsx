'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { HealthAlerts } from '@/app/components/health-alerts';
import type { AgentHealthAlert } from '@/lib/autopilot-health';
import { CONTROL_ROOM_PATH } from '@/lib/app-routes';
import type { AutopilotHealthSnapshot, AgentDetail, Metric, PostLogEntry, ProtocolSettings } from '@/lib/types';

const ReviewTab = dynamic(() => import('@/app/components/review-tab').then((mod) => mod.ReviewTab), {
  loading: () => <TabSkeleton />,
});
const AutomationTab = dynamic(() => import('@/app/components/autopilot-tab').then((mod) => mod.AutopilotTab), {
  loading: () => <TabSkeleton />,
});
const InsightsTab = dynamic(() => import('@/app/components/insights-tab').then((mod) => mod.InsightsTab), {
  loading: () => <TabSkeleton />,
});
const SettingsTab = dynamic(() => import('@/app/components/settings-tab').then((mod) => mod.SettingsTab), {
  loading: () => <TabSkeleton />,
});

const TABS = [
  {
    id: 'today',
    label: 'Today',
    title: 'See what needs attention right now.',
    description: 'Check connection, queue health, automation, blockers, and the next best action from one place.',
  },
  {
    id: 'review',
    label: 'Review',
    title: 'Decide what deserves to publish.',
    description: 'Generate drafts, inspect why they were made, approve strong ones, and rescue or remove weak ones.',
  },
  {
    id: 'learn',
    label: 'Learn',
    title: 'See whether the account is getting sharper.',
    description: 'Track quality, what changed this week, and which experiments are helping or hurting.',
  },
  {
    id: 'settings',
    label: 'Settings',
    title: 'Manage account, voice, and posting rules.',
    description: 'Update identity, SOUL.md, X connection, and voice evolution settings.',
  },
] as const;

type TabId = (typeof TABS)[number]['id'];
type InsightsView = 'learning' | 'results';
type OAuthNotice = {
  tone: 'success' | 'warning' | 'error';
  message: string;
};

interface AutopilotInitialData {
  agentConnected: boolean;
  agentHandle: string;
  settings: ProtocolSettings;
  postLog: PostLogEntry[];
  metrics: Metric[];
  autopilotHealth?: AutopilotHealthSnapshot | null;
}

interface AgentDashboardClientProps {
  agentId: string;
  initialAgent: AgentDetail;
  initialHealthAlerts?: AgentHealthAlert[];
  initialAutopilotData: AutopilotInitialData;
}

interface DashboardShellPayload {
  agent?: AgentDetail;
}

function TabSkeleton() {
  return (
    <div className="space-y-3">
      {[1, 2, 3].map((index) => (
        <div key={index} className="skeleton" style={{ height: '96px', borderRadius: '10px' }} />
      ))}
    </div>
  );
}

function getAgentHue(name: string): number {
  return name.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % 360;
}

function normalizeInsightsView(rawView: string | null): InsightsView {
  return rawView === 'results' ? 'results' : 'learning';
}

function resolveDashboardLocation(rawTab: string | null, rawView: string | null): { tab: TabId; insightsView: InsightsView } {
  const insightsView = normalizeInsightsView(rawView);

  switch (rawTab) {
    case 'autopilot':
    case 'automation':
    case 'today':
    case 'inbox':
    case 'mentions':
    case 'engage':
      return { tab: 'today', insightsView };
    case 'drafts':
    case 'compose':
    case 'queue':
    case 'review':
      return { tab: 'review', insightsView };
    case 'metrics':
    case 'results':
      return { tab: 'learn', insightsView: 'results' };
    case 'learning':
    case 'insights':
    case 'learn':
      return { tab: 'learn', insightsView };
    case 'settings':
      return { tab: 'settings', insightsView };
    default:
      return { tab: 'today', insightsView };
  }
}

function resolveOAuthNotice(params: URLSearchParams): OAuthNotice | null {
  const oauth = params.get('oauth');
  if (!oauth) return null;

  if (oauth === 'success') {
    const username = params.get('username');
    return {
      tone: 'success',
      message: username
        ? `X connected as @${username}.`
        : 'X connected.',
    };
  }

  if (oauth === 'denied') {
    return {
      tone: 'warning',
      message: 'X connection was cancelled. Nothing changed.',
    };
  }

  return {
    tone: 'error',
    message: 'X did not finish connecting. Try again from Today or Settings.',
  };
}

function oauthNoticeStyle(tone: OAuthNotice['tone']) {
  if (tone === 'success') {
    return {
      border: '1px solid var(--primary-border)',
      background: 'var(--primary-soft)',
      color: 'var(--primary)',
    };
  }
  if (tone === 'warning') {
    return {
      border: '1px solid rgba(199, 133, 40, 0.28)',
      background: 'rgba(199, 133, 40, 0.10)',
      color: 'var(--warning)',
    };
  }
  return {
    border: '1px solid rgba(214, 92, 92, 0.28)',
    background: 'rgba(214, 92, 92, 0.10)',
    color: 'var(--red)',
  };
}

export function AgentDashboardClient({
  agentId,
  initialAgent,
  initialHealthAlerts,
  initialAutopilotData,
}: AgentDashboardClientProps) {
  const router = useRouter();
  const [agent, setAgent] = useState<AgentDetail | null>(initialAgent);
  const [activeTab, setActiveTab] = useState<TabId>('today');
  const [insightsView, setInsightsView] = useState<InsightsView>('learning');
  const [locationReady, setLocationReady] = useState(false);
  const [oauthNotice, setOAuthNotice] = useState<OAuthNotice | null>(null);

  const loadDashboardShell = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/${agentId}/dashboard?sections=agent`, { cache: 'no-store' });
      if (res.status === 401) {
        router.push(CONTROL_ROOM_PATH);
        return;
      }
      const data: DashboardShellPayload = await res.json();
      if (!res.ok) throw new Error('Failed to refresh dashboard');
      if (data.agent) setAgent(data.agent);
    } catch {
      // Keep last good state.
    }
  }, [agentId, router]);

  useEffect(() => {
    let lastRefreshAt = Date.now();
    const refreshIfVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastRefreshAt < 1000) return;
      lastRefreshAt = now;
      void loadDashboardShell();
    };

    const interval = window.setInterval(refreshIfVisible, 60000);
    window.addEventListener('focus', refreshIfVisible);
    document.addEventListener('visibilitychange', refreshIfVisible);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshIfVisible);
      document.removeEventListener('visibilitychange', refreshIfVisible);
    };
  }, [loadDashboardShell]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const params = url.searchParams;
    const location = resolveDashboardLocation(params.get('tab'), params.get('view'));
    const notice = resolveOAuthNotice(params);
    if (notice) {
      setOAuthNotice(notice);
      url.searchParams.delete('oauth');
      url.searchParams.delete('username');
      window.history.replaceState(window.history.state, '', url.toString());
    }
    setActiveTab(location.tab);
    setInsightsView(location.insightsView);
    setLocationReady(true);
  }, []);

  useEffect(() => {
    if (!locationReady) return;

    const url = new URL(window.location.href);
    url.searchParams.set('tab', activeTab);

    if (activeTab === 'learn') {
      url.searchParams.set('view', insightsView);
    } else {
      url.searchParams.delete('view');
    }

    window.history.replaceState(window.history.state, '', url.toString());
  }, [activeTab, insightsView, locationReady]);

  const navigateToTab = useCallback((rawTab: string) => {
    const location = resolveDashboardLocation(rawTab, rawTab === 'metrics' ? 'results' : rawTab === 'learning' ? 'learning' : null);
    setActiveTab(location.tab);
    setInsightsView(location.insightsView);
  }, []);

  if (!agent) {
    return (
      <div className="dashboard-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--text-muted)', marginBottom: '12px' }}>
          Agent not found
        </p>
        <button className="back-btn" onClick={() => router.push('/')}>
          Back home
        </button>
      </div>
    );
  }

  const isConnected = agent.isConnected === 1;
  const hue = getAgentHue(agent.name);
  const currentTab = TABS.find((tab) => tab.id === activeTab) ?? TABS[0];
  const connectionTone = isConnected ? 'live' : 'offline';
  const connectionLabel = isConnected ? 'Connected' : 'Disconnected';

  return (
    <div className="dashboard-shell">
      <header className="dashboard-header">
        <div className="flex items-center gap-3">
          <button className="back-btn" onClick={() => router.push('/')} data-testid="button-back-to-agents">
            <svg viewBox="0 0 12 12" width="11" height="11" fill="none"><polyline points="7,2 3,6 7,10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            Lab
          </button>

          <div
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '12px',
              background: `hsla(${hue}, 78%, 92%, 0.95)`,
              border: `1px solid hsla(${hue}, 40%, 48%, 0.22)`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontFamily: 'var(--font-mono)',
              fontSize: '13px',
              fontWeight: 700,
              color: `hsl(${hue}, 42%, 34%)`,
              flexShrink: 0,
            }}
          >
            {agent.name.charAt(0).toUpperCase()}
          </div>

          <div>
            <h1
              style={{ fontFamily: 'var(--font-space)', fontSize: '24px', fontWeight: 650, lineHeight: 1.05 }}
              data-testid="text-agent-name"
            >
              {agent.name}
            </h1>
            <p style={{ fontFamily: 'var(--font-body)', fontSize: '13px', color: 'var(--text-muted)', marginTop: '3px' }}>
              Editorial publishing workspace
            </p>
          </div>
        </div>

        <div className="flex items-center gap-4">
          <div className="status-dot">
            <div className={`status-dot-indicator ${connectionTone}`} />
            <span className={`status-label ${connectionTone}`}>
              {connectionLabel}
            </span>
          </div>
          <span
            style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-muted)' }}
            data-testid="text-handle"
          >
            @{agent.handle}
          </span>
        </div>
      </header>

      <nav className="dashboard-nav">
        {TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              className={`tab-btn ${isActive ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              data-testid={`button-tab-${tab.id}`}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>

      {oauthNotice && (
        <div style={{
          margin: '16px 24px 0',
          padding: '12px 14px',
          borderRadius: 'var(--radius-lg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          ...oauthNoticeStyle(oauthNotice.tone),
        }}>
          <p style={{
            margin: 0,
            fontFamily: 'var(--font-body)',
            fontSize: '13px',
            fontWeight: 650,
            color: 'var(--text)',
          }}>
            {oauthNotice.message}
          </p>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setOAuthNotice(null)}
            style={{ flexShrink: 0 }}
          >
            Dismiss
          </button>
        </div>
      )}

      <main className="dashboard-content">
        <HealthAlerts
          agentId={agentId}
          initialAlerts={initialHealthAlerts}
          onNavigateTab={navigateToTab}
        />

        <section className="dashboard-context-card">
          <div>
            <p className="dashboard-context-kicker">{currentTab.label}</p>
            <h2 className="dashboard-context-title">{currentTab.title}</h2>
            <p className="dashboard-context-copy">{currentTab.description}</p>
          </div>
          <div className="dashboard-context-meta">
            <span className="dashboard-context-chip">@{agent.handle}</span>
            <span className={`dashboard-context-chip ${connectionTone}`}>{connectionLabel}</span>
          </div>
        </section>

        {activeTab === 'review' && <ReviewTab agentId={agentId} />}
        {activeTab === 'learn' && (
          <InsightsTab
            agentId={agentId}
            initialView={insightsView}
            onViewChange={setInsightsView}
          />
        )}
        {activeTab === 'today' && <AutomationTab agentId={agentId} initialData={initialAutopilotData} />}
        {activeTab === 'settings' && (
          <SettingsTab
            agentId={agentId}
            agent={agent}
            onAgentUpdated={loadDashboardShell}
          />
        )}
      </main>
    </div>
  );
}
