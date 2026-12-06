'use client';

import { useState, useEffect } from 'react';
import type { AutopilotHealthSnapshot, ProtocolSettings, PostLogEntry, Metric } from '@/lib/types';
import type { LearningSnapshot } from '@/lib/learning-snapshot';

interface AutopilotTabProps {
  agentId: string;
  initialData?: {
    agentConnected: boolean;
    agentHandle: string;
    settings: ProtocolSettings;
    postLog: PostLogEntry[];
    metrics: Metric[];
    autopilotHealth?: AutopilotHealthSnapshot | null;
  };
}

function getTimeAgo(ts: string): string {
  const secs = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatLaneLabel(lane: string): string {
  return lane.replace(/_/g, ' ');
}

function getHealthTone(status: AutopilotHealthSnapshot['status'] | undefined): { label: string; color: string; bg: string } {
  if (status === 'blocked') return { label: 'Blocked', color: '#d65c5c', bg: 'rgba(214, 92, 92, 0.12)' };
  if (status === 'degraded') return { label: 'Self-healing', color: '#c78528', bg: 'rgba(199, 133, 40, 0.14)' };
  if (status === 'watch') return { label: 'Watching', color: '#4f84c4', bg: 'rgba(79, 132, 196, 0.12)' };
  return { label: 'Healthy', color: '#2f9a5f', bg: 'rgba(47, 154, 95, 0.12)' };
}

export function AutopilotTab({ agentId, initialData }: AutopilotTabProps) {
  const [settings, setSettings] = useState<ProtocolSettings | null>(null);
  const [postLog, setPostLog] = useState<PostLogEntry[]>([]);
  const [metrics, setMetrics] = useState<Metric[]>([]);
  const [autopilotHealth, setAutopilotHealth] = useState<AutopilotHealthSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [runningAutopilot, setRunningAutopilot] = useState(false);
  const [connectingX, setConnectingX] = useState(false);
  const [agentConnected, setAgentConnected] = useState(false);
  const [agentHandle, setAgentHandle] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  // Voice coaching chat
  const [voiceChat, setVoiceChat] = useState<Array<{ id: string; role: string; content: string; directive?: string; ts: string }>>([]);
  const [voiceDirectives, setVoiceDirectives] = useState<string[]>([]);
  const [voiceInput, setVoiceInput] = useState('');
  const [voiceSending, setVoiceSending] = useState(false);
  const [voiceChatOpen, setVoiceChatOpen] = useState(false);
  // Learned rules
  const [learnedInsights, setLearnedInsights] = useState<string[]>([]);
  const [antiPatterns, setAntiPatterns] = useState<string[]>([]);
  const [remixPatterns, setRemixPatterns] = useState<string[]>([]);
  const [learningSnapshot, setLearningSnapshot] = useState<LearningSnapshot | null>(null);

  useEffect(() => {
    let cancelled = false;

    const applyInitialData = () => {
      if (!initialData) return false;
      setAgentConnected(initialData.agentConnected);
      setAgentHandle(initialData.agentHandle);
      setSettings(initialData.settings);
      setPostLog(initialData.postLog);
      setMetrics(initialData.metrics);
      setAutopilotHealth(initialData.autopilotHealth || null);
      setLoading(false);
      return true;
    };

    const loadPrimaryData = async () => {
      try {
        const res = await fetch(`/api/agents/${agentId}/dashboard?sections=agent,protocol,metrics`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok || cancelled) return;
        setAgentConnected(data.agent?.isConnected === 1);
        setAgentHandle(data.agent?.handle || '');
        if (data.protocol) {
          setSettings(data.protocol.settings);
          setPostLog(data.protocol.postLog || []);
          setAutopilotHealth(data.protocol.autopilotHealth || null);
        }
        if (Array.isArray(data.metrics)) setMetrics(data.metrics);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    const loadSecondaryData = async () => {
      try {
        const [voiceChatData, learningsData, learningSnapshotData] = await Promise.all([
          fetch(`/api/agents/${agentId}/voice-chat`).then((r) => r.ok ? r.json() : null).catch(() => null),
          fetch(`/api/agents/${agentId}/learnings`).then((r) => r.ok ? r.json() : null).catch(() => null),
          fetch(`/api/agents/${agentId}/learning`).then((r) => r.ok ? r.json() : null).catch(() => null),
        ]);
        if (cancelled) return;
        if (voiceChatData?.chat) setVoiceChat(voiceChatData.chat);
        if (voiceChatData?.directives) setVoiceDirectives(voiceChatData.directives);
        if (learningsData?.insights) setLearnedInsights(learningsData.insights);
        if (learningsData?.styleFingerprint?.antiPatterns) setAntiPatterns(learningsData.styleFingerprint.antiPatterns);
        if (learningsData?.styleFingerprint?.remixPatterns) setRemixPatterns(learningsData.styleFingerprint.remixPatterns);
        if (learningSnapshotData?.planner) setLearningSnapshot(learningSnapshotData);
      } catch {
        // ignore
      }
    };

    const hasInitialData = applyInitialData();
    if (!hasInitialData) {
      void loadPrimaryData();
    }

    const usedIdleCallback = 'requestIdleCallback' in window;
    const idleLoader = usedIdleCallback
      ? window.requestIdleCallback(() => {
          void loadSecondaryData();
        })
      : window.setTimeout(() => {
          void loadSecondaryData();
        }, 150);

    return () => {
      cancelled = true;
      if (usedIdleCallback && 'cancelIdleCallback' in window) {
        window.cancelIdleCallback(idleLoader);
      } else {
        window.clearTimeout(idleLoader);
      }
    };
  }, [agentId, initialData]);

  // A bfcache restore (Back from X's authorize page) revives React state, so
  // the redirect-in-flight flag must reset or the CTA does not stay disabled.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setConnectingX(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2500);
  };

  const handleVoiceSend = async () => {
    if (!voiceInput.trim() || voiceSending) return;
    const msg = voiceInput.trim();
    setVoiceInput('');
    setVoiceSending(true);
    // Optimistic: add operator message immediately
    setVoiceChat((prev) => [...prev, { id: `op-${Date.now()}`, role: 'operator', content: msg, ts: new Date().toISOString() }]);
    try {
      const res = await fetch(`/api/agents/${agentId}/voice-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: msg }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      // Add agent response
      setVoiceChat((prev) => [...prev, {
        id: `agent-${Date.now()}`,
        role: 'agent',
        content: data.reply,
        directive: data.directive || undefined,
        ts: new Date().toISOString(),
      }]);
      if (data.directives) setVoiceDirectives(data.directives);
      if (data.directive) showToast(`New directive locked in: ${data.directive.slice(0, 60)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Voice chat failed');
    } finally {
      setVoiceSending(false);
    }
  };

  const handleUpdateSettings = async (updates: Partial<ProtocolSettings>) => {
    try {
      const res = await fetch(`/api/agents/${agentId}/protocol/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setSettings(data.settings || data);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Update failed');
    }
  };

  const handleRunAutopilot = async () => {
    setRunningAutopilot(true);
    try {
      const res = await fetch(`/api/agents/${agentId}/protocol/run`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showToast(data.action === 'posted'
        ? `Posted: "${(data.content || '').slice(0, 60)}..."`
        : `${data.action}: ${data.reason}`);
      // Refresh
      const snapshotRes = await fetch(`/api/agents/${agentId}/dashboard?sections=agent,protocol,metrics`, { cache: 'no-store' });
      if (snapshotRes.ok) {
        const snapshot = await snapshotRes.json();
        setAgentConnected(snapshot.agent?.isConnected === 1);
        setAgentHandle(snapshot.agent?.handle || '');
        if (snapshot.protocol) {
          setSettings(snapshot.protocol.settings);
          setPostLog(snapshot.protocol.postLog || []);
          setAutopilotHealth(snapshot.protocol.autopilotHealth || null);
        }
        if (Array.isArray(snapshot.metrics)) setMetrics(snapshot.metrics);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Run failed');
    } finally {
      setRunningAutopilot(false);
    }
  };

  const handleOAuthConnect = async () => {
    setConnectingX(true);
    try {
      const res = await fetch('/api/auth/twitter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to start X connection');
      window.location.href = data.url;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to start X connection');
      setConnectingX(false);
    }
  };

  const getMetricValue = (name: string): number => {
    const m = metrics.find((m) => m.metricName === name);
    return m?.value ?? 0;
  };

  const getMetric = (name: string): Metric | null => metrics.find((m) => m.metricName === name) || null;

  const metricContext = (name: string): string | null => {
    const metric = getMetric(name);
    const status = metric?.availability?.status;
    if (!status || status === 'available') return null;
    if (status === 'not_connected') return 'Connect X';
    if (status === 'waiting_for_cron') return 'Waiting for cron';
    if (status === 'metric_unavailable') return 'Unavailable';
    if (status === 'no_posts_yet') return 'No posts yet';
    if (status === 'no_data_in_window') return 'No data in window';
    return metric?.availability?.reason || null;
  };

  const whyNoPosts = (): string[] => {
    const reasons: string[] = [];
    if (!agentConnected) reasons.push('X is not connected.');
    if (!settings?.enabled) reasons.push('Auto-posting is off.');
    if (getMetricValue('tweets_queued') === 0) reasons.push('Queue is empty.');
    if (autopilotHealth?.externalBlocker) reasons.push(autopilotHealth.reason);
    const lastLock = postLog.find((entry) => entry.format === 'autopilot_lock');
    if (lastLock?.reason) reasons.push(lastLock.reason);
    const recentError = postLog.find((entry) => entry.action === 'error');
    if (recentError?.reason) reasons.push(recentError.reason);
    if (settings?.enabled && agentConnected && reasons.length === 0 && getMetricValue('tweets_posted') === 0) {
      reasons.push('Waiting for the next cron/manual run to clear queue and taste gates.');
    }
    return [...new Set(reasons)].slice(0, 5);
  };

  if (loading) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <div key={i} className="skeleton" style={{ height: '80px', borderRadius: '10px' }} />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6" style={{ position: 'relative' }}>
      {toast && (
        <div className="engage-toast" role="status">
          {toast}
        </div>
      )}

      {/* ─── Metrics Summary ─────────────────────────────────────────────── */}
      <div className="protocol-stats-grid">
        {[
          { key: 'tweets_generated', label: 'Generated', value: getMetricValue('tweets_generated'), color: undefined },
          { key: 'tweets_posted', label: 'Posted', value: getMetricValue('tweets_posted'), color: '#22c55e' },
          { key: 'tweets_queued', label: 'Approved', value: getMetricValue('tweets_queued'), color: 'var(--primary)' },
          { key: 'auto_posted', label: 'Auto-posted', value: getMetricValue('auto_posted'), color: '#22c55e' },
        ].map((m) => (
          <div key={m.label} className="protocol-stat">
            <span className="protocol-stat-value" style={m.color ? { color: m.color } : undefined}>{m.value}</span>
            <span className="protocol-stat-label">{m.label}</span>
            {metricContext(m.key) && (
              <span style={{
                marginTop: '6px',
                fontSize: '11px',
                color: 'var(--text-dim)',
                textAlign: 'center',
                minHeight: '16px',
              }}>
                {metricContext(m.key)}
              </span>
            )}
          </div>
        ))}
      </div>

      {!agentConnected && (
        <div style={{
          background: 'var(--surface)',
          border: '1px solid var(--primary-border)',
          borderRadius: '10px',
          padding: '16px',
          display: 'flex',
          justifyContent: 'space-between',
          gap: '16px',
          alignItems: 'center',
          flexWrap: 'wrap',
        }}>
          <div style={{ minWidth: '240px', flex: 1 }}>
            <p style={{
              margin: 0,
              fontFamily: 'var(--font-mono)',
              fontSize: '11px',
              fontWeight: 700,
              letterSpacing: '0',
              color: 'var(--primary)',
            }}>Connect X to start learning</p>
            <p style={{ margin: '6px 0 0', color: 'var(--text-muted)', fontSize: '14px', lineHeight: 1.6 }}>
              Authorize the X account this agent should represent. You will return here after X approves the connection.
            </p>
          </div>
          <button
            className="btn btn-primary btn-sm"
            onClick={handleOAuthConnect}
            disabled={connectingX}
            data-testid="button-connect-x-today"
          >
            {connectingX ? 'Connecting...' : 'Connect X'}
          </button>
        </div>
      )}

      {getMetricValue('tweets_posted') === 0 && whyNoPosts().length > 0 && (
        <div style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: '10px',
          padding: '16px',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div>
              <p style={{
                margin: 0,
                fontFamily: 'var(--font-mono)',
                fontSize: '11px',
                fontWeight: 700,
                letterSpacing: '0',
                color: 'var(--primary)',
              }}>Why no posts yet</p>
              <p style={{ margin: '6px 0 0', color: 'var(--text-muted)', fontSize: '14px' }}>
                These are the current blockers or waiting states the system can see.
              </p>
            </div>
          </div>
          <div style={{ display: 'grid', gap: '8px', marginTop: '12px' }}>
            {whyNoPosts().map((reason) => (
              <div key={reason} style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--surface-3)',
                border: '1px solid var(--border)',
                color: 'var(--text)',
                fontSize: '13px',
              }}>
                {reason}
              </div>
            ))}
          </div>
        </div>
      )}

      {settings && (
        <div className="control-room-intro">
          <div className="control-room-intro-head">
            <div>
              <p className="control-room-intro-label">Today</p>
              <h2 className="control-room-intro-title">See what is ready, blocked, or learning from the latest run.</h2>
            </div>
            <span className="control-room-intro-chip">
              {(settings.autonomyMode || 'balanced')} mode
            </span>
          </div>
          <div className="control-room-intro-grid">
            <div className="control-room-intro-card">
              <p className="control-room-intro-card-label">Approved queue</p>
              <p className="control-room-intro-card-copy">Approved drafts wait there until you post them or the schedule pulls them live.</p>
            </div>
            <div className="control-room-intro-card">
              <p className="control-room-intro-card-label">Learning loop</p>
              <p className="control-room-intro-card-copy">Operator edits, deletes, and live performance all feed the next generation cycle.</p>
            </div>
            <div className="control-room-intro-card">
              <p className="control-room-intro-card-label">Draft review</p>
              <p className="control-room-intro-card-copy">Ask for fresh drafts whenever you want a new angle, topic, or experiment lane.</p>
            </div>
          </div>
        </div>
      )}

      {settings && (
        <section className="growth-loop-panel">
          <div className="growth-loop-head">
            <div>
              <p className="growth-loop-kicker">Growth loop</p>
              <h2>Catch live attention, publish a sharper take, then double down on what moves.</h2>
            </div>
            <span className="growth-loop-mode">Originals focus</span>
          </div>
          <div className="growth-loop-grid">
            {[
              {
                step: '1',
                label: 'Find waves',
                value: `${settings.trendMixTarget ?? 35}% trend mix`,
                copy: learningSnapshot?.planner.acceptedTrends.length
                  ? `${learningSnapshot.planner.acceptedTrends.length} accepted trend candidate${learningSnapshot.planner.acceptedTrends.length === 1 ? '' : 's'} in the next planner pass.`
                  : 'The follow graph is scanned for fresh, relevant conversations before the next batch.',
              },
              {
                step: '2',
                label: 'Draft takes',
                value: settings.shitpoastEnabled ? 'Sharp mode capped' : 'Standard mode',
                copy: `Hot takes, short punches, and observations compete with ${settings.explorationRate}% exploration reserved for learning.`,
              },
              {
                step: '3',
                label: 'Review & gate',
                value: 'Evidence checked',
                copy: 'Each batch is checked for voice fit, originality, duplicate prevention, and verifiable grounding before queuing.',
              },
              {
                step: '4',
                label: 'Learn fast',
                value: learningSnapshot?.overview.trainingSource === 'autopilot' ? 'Autopilot data' : 'Mixed data',
                copy: learningSnapshot
                  ? `${Math.round(learningSnapshot.overview.localEvidenceWeight * 100)}% local evidence weight. Outcomes feed the next ranking pass.`
                  : 'Approvals, edits, deletes, and performance will update the next ranking pass.',
              },
            ].map((item) => (
              <article key={item.step} className="growth-loop-card">
                <div className="growth-loop-step">{item.step}</div>
                <p className="growth-loop-label">{item.label}</p>
                <strong>{item.value}</strong>
                <p>{item.copy}</p>
              </article>
            ))}
          </div>
        </section>
      )}

      {settings && agentConnected && autopilotHealth && (
        <div className="protocol-card" style={{
          padding: '14px 16px',
          borderColor: autopilotHealth.status === 'healthy' ? 'var(--border)' : getHealthTone(autopilotHealth.status).color,
          background: autopilotHealth.status === 'healthy' ? 'var(--surface)' : getHealthTone(autopilotHealth.status).bg,
          marginBottom: '16px',
        }}>
          <div className="flex items-center justify-between" style={{ gap: '12px', alignItems: 'flex-start' }}>
            <div>
              <div className="flex items-center gap-2" style={{ marginBottom: '4px' }}>
                <span style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '9px',
                  fontWeight: 700,
                  letterSpacing: '0',
                  color: getHealthTone(autopilotHealth.status).color,
                  textTransform: 'none',
                }}>
                  Automation check · {getHealthTone(autopilotHealth.status).label}
                </span>
              </div>
              <p style={{ fontFamily: 'var(--font-display)', fontSize: '15px', fontWeight: 700, color: 'var(--text)' }}>
                {autopilotHealth.reason}
              </p>
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)', marginTop: '4px' }}>
                {autopilotHealth.postableQueueDepth}/{autopilotHealth.queueDepth} postable · cadence {autopilotHealth.cadenceHours}h
                {autopilotHealth.minutesOverdue > 0 ? ` · ${autopilotHealth.minutesOverdue}m overdue` : ''}
                {autopilotHealth.selfHealAction ? ` · last heal: ${autopilotHealth.selfHealAction}` : ''}
              </p>
            </div>
            <span style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '9px',
              color: 'var(--text-dim)',
              whiteSpace: 'nowrap',
            }}>
              checked {getTimeAgo(autopilotHealth.checkedAt)}
            </span>
          </div>
          {autopilotHealth.details.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '10px' }}>
              {autopilotHealth.details.slice(0, 3).map((detail) => (
                <span key={detail} className="chip" style={{ fontSize: '10px' }}>{detail}</span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ─── Background Jobs ─────────────────────────────────────────────── */}
      {settings && agentConnected && (
        <div>
          <div className="section-header">
            <div className="section-title">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                <circle cx="8" cy="8" r="6" stroke={settings.enabled ? '#22c55e' : 'var(--primary)'} strokeWidth="1.5" />
                <circle cx="8" cy="8" r="2" fill={settings.enabled ? '#22c55e' : 'var(--text-dim)'} />
              </svg>
              <h2>Publishing automation</h2>
              <span className="section-count">runs every 10 min</span>
            </div>
            <button className="btn btn-outline btn-sm" onClick={handleRunAutopilot}
              disabled={runningAutopilot || !settings.enabled}
            >
              {runningAutopilot ? 'Running...' : 'Run now'}
            </button>
          </div>

          <div className="space-y-2" style={{ marginTop: '8px' }}>
            {/* Auto-Post */}
            <div className="protocol-card" style={{ padding: '12px 14px' }}>
              <div className="flex items-center justify-between" style={{ marginBottom: settings.enabled ? '8px' : '0' }}>
                <div className="flex items-center gap-3">
                  <button className="btn btn-sm" style={{
                    background: settings.enabled ? '#22c55e' : 'var(--surface-2)',
                    color: settings.enabled ? '#fff' : 'var(--text-muted)',
                    border: `1px solid ${settings.enabled ? '#22c55e' : 'var(--border)'}`,
                    minWidth: '40px',
                  }} onClick={() => handleUpdateSettings({ enabled: !settings.enabled })}>
                    {settings.enabled ? 'On' : 'Off'}
                  </button>
                  <div>
                    <p style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', fontWeight: 600, color: 'var(--text)' }}>Auto-posting</p>
                    <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)' }}>
                      Pull from approved queue and post on schedule · {settings.totalAutoPosted} posted
                      {settings.lastPostedAt && ` · last ${getTimeAgo(settings.lastPostedAt)}`}
                    </p>
                  </div>
                </div>
              </div>
              {settings.enabled && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px' }}>
                  <div className="field"><label>Posts per day</label>
                    <select className="input" style={{ fontSize: '11px', padding: '4px 6px' }} value={settings.postsPerDay}
                      onChange={(e) => handleUpdateSettings({ postsPerDay: Number(e.target.value) })}>
                      {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}{n === 5 ? ' (max)' : ''}</option>)}
                      {settings.postsPerDay > 5 && <option value={settings.postsPerDay}>{settings.postsPerDay} (capped to 5 automated posts)</option>}
                    </select>
                  </div>
                  <div className="field"><label>Minimum queue</label>
                    <select className="input" style={{ fontSize: '11px', padding: '4px 6px' }} value={settings.minQueueSize}
                      onChange={(e) => handleUpdateSettings({ minQueueSize: Number(e.target.value) })}>
                      {[3, 5, 10, 15, 20].map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </div>
                </div>
              )}
            </div>

            {/* Always-on jobs */}
            <div className="protocol-card" style={{ padding: '10px 14px', display: 'flex', gap: '12px' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 600, color: '#22c55e' }}>Always on</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)' }}>
                Generation worker (every 10 min) · Research &amp; learning refresh (hourly)
              </span>
            </div>
          </div>
        </div>
      )}

      {settings && (
        <details className="today-advanced">
          <summary>
            <span>Advanced controls and learning details</span>
            <small>Voice coaching, audience growth, idea mix, and style experiments</small>
          </summary>
          <div className="today-advanced-body">

      {/* ─── Voice Coaching ─────────────────────────────────────────────── */}
      {settings && (
        <div>
          <div className="section-header">
            <div className="section-title">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                <path d="M8 1C5.2 1 3 3.2 3 6c0 1.9 1 3.5 2.5 4.3V12a1 1 0 001 1h3a1 1 0 001-1v-1.7C12 9.5 13 7.9 13 6c0-2.8-2.2-5-5-5z" stroke="var(--primary)" strokeWidth="1.3" />
                <line x1="6" y1="14" x2="10" y2="14" stroke="var(--primary)" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
              <h2>Coach the voice</h2>
              <span className="section-count">{voiceDirectives.length} active directive{voiceDirectives.length !== 1 ? 's' : ''}</span>
            </div>
            <button className="btn btn-outline btn-sm" onClick={() => setVoiceChatOpen(!voiceChatOpen)}>
              {voiceChatOpen ? 'Close' : 'Open chat'}
            </button>
          </div>

          {/* Active directives */}
          {voiceDirectives.length > 0 && !voiceChatOpen && (
            <div style={{ marginTop: '8px', display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              {voiceDirectives.slice(0, 5).map((d, i) => (
                <span key={i} style={{
                  fontFamily: 'var(--font-mono)', fontSize: '9px', color: 'var(--primary)',
                  background: 'rgba(74,139,103,0.1)', border: '1px solid rgba(74,139,103,0.3)',
                  borderRadius: '4px', padding: '3px 8px', maxWidth: '300px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {d.slice(0, 60)}{d.length > 60 ? '...' : ''}
                </span>
              ))}
              {voiceDirectives.length > 5 && (
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', color: 'var(--text-dim)' }}>
                  +{voiceDirectives.length - 5} more
                </span>
              )}
            </div>
          )}

          {/* Chat interface */}
          {voiceChatOpen && (
            <div style={{
              marginTop: '12px',
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-lg)',
              overflow: 'hidden',
            }}>
              {/* Chat messages */}
              <div style={{ maxHeight: '300px', overflowY: 'auto', padding: '12px' }}>
                {voiceChat.length === 0 && (
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-dim)', textAlign: 'center', padding: '20px 0' }}>
                    Tell the agent how to adjust its voice. Each message becomes a permanent directive.
                  </p>
                )}
                {voiceChat.map((msg) => (
                  <div key={msg.id} style={{
                    marginBottom: '10px',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: msg.role === 'operator' ? 'flex-end' : 'flex-start',
                  }}>
                    <div style={{
                      maxWidth: '80%',
                      padding: '8px 12px',
                      borderRadius: '10px',
                      background: msg.role === 'operator' ? 'rgba(74,139,103,0.15)' : 'var(--surface-2)',
                      border: `1px solid ${msg.role === 'operator' ? 'rgba(74,139,103,0.3)' : 'var(--border)'}`,
                    }}>
                      <p style={{ fontFamily: 'var(--font-body)', fontSize: '13px', color: 'var(--text)', lineHeight: 1.5 }}>
                        {msg.content}
                      </p>
                      {msg.directive && (
                        <p style={{
                          fontFamily: 'var(--font-mono)', fontSize: '9px', color: '#22c55e',
                          marginTop: '6px', padding: '3px 6px',
                          background: 'rgba(34,197,94,0.1)', borderRadius: '4px',
                        }}>
                          Locked in: {msg.directive}
                        </p>
                      )}
                    </div>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '8px', color: 'var(--text-dim)', marginTop: '2px' }}>
                      {msg.role === 'operator' ? 'you' : agentHandle ? `@${agentHandle}` : 'agent'}
                    </span>
                  </div>
                ))}
                {voiceSending && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 0' }}>
                    <div className="wizard-spinner" style={{ width: '14px', height: '14px' }} />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)' }}>thinking...</span>
                  </div>
                )}
              </div>

              {/* Input */}
              <div style={{
                display: 'flex', gap: '8px', padding: '10px 12px',
                borderTop: '1px solid var(--border)',
              }}>
                <input
                  type="text"
                  className="input"
                  placeholder="e.g. Be more contrarian, use more data points, stop saying 'democratizing'..."
                  value={voiceInput}
                  onChange={(e) => setVoiceInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleVoiceSend(); } }}
                  disabled={voiceSending}
                  style={{ flex: 1, fontSize: '12px' }}
                />
                <button
                  className="btn btn-primary btn-sm"
                  style={{ background: 'var(--primary)', flexShrink: 0 }}
                  disabled={!voiceInput.trim() || voiceSending}
                  onClick={handleVoiceSend}
                >
                  Send
                </button>
              </div>

              {/* Active directives list */}
              {voiceDirectives.length > 0 && (
                <div style={{ padding: '8px 12px', borderTop: '1px solid var(--border)', background: 'rgba(74,139,103,0.03)' }}>
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0', marginBottom: '6px' }}>
                    Active directives ({voiceDirectives.length})
                  </p>
                  {voiceDirectives.map((d, i) => (
                    <p key={i} style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--primary)', marginBottom: '3px' }}>
                      {i + 1}. {d}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ─── Active Rules (all learned + coached) ──────────────────────── */}
      {(voiceDirectives.length > 0 || learnedInsights.length > 0 || antiPatterns.length > 0) && (
        <div>
          <div className="section-header">
            <div className="section-title">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                <rect x="2" y="2" width="12" height="12" rx="2" stroke="var(--primary)" strokeWidth="1.5" />
                <polyline points="5,8 7,10 11,6" stroke="var(--primary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <h2>Current rules</h2>
              <span className="section-count">{voiceDirectives.length + learnedInsights.length + antiPatterns.length} total</span>
            </div>
          </div>
          <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {/* Voice coaching directives (operator-directed) */}
            {voiceDirectives.length > 0 && (
              <div style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                borderLeft: '3px solid var(--primary)',
                borderRadius: 'var(--radius-lg)',
                padding: '12px 16px',
              }}>
                <p style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', fontWeight: 700, letterSpacing: '0', color: 'var(--primary)', marginBottom: '8px' }}>
                  From voice coaching ({voiceDirectives.length})
                </p>
                {voiceDirectives.map((d, i) => (
                  <p key={i} style={{ fontFamily: 'var(--font-body)', fontSize: '12px', color: 'var(--text)', lineHeight: 1.5, marginBottom: '4px', paddingLeft: '12px', borderLeft: '2px solid rgba(74,139,103,0.3)' }}>
                    {d}
                  </p>
                ))}
              </div>
            )}

            {/* Learned insights (from performance data) */}
            {learnedInsights.length > 0 && (
              <div style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                borderLeft: '3px solid #22c55e',
                borderRadius: 'var(--radius-lg)',
                padding: '12px 16px',
              }}>
                <p style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', fontWeight: 700, letterSpacing: '0', color: '#22c55e', marginBottom: '8px' }}>
                  From performance data ({learnedInsights.length})
                </p>
                {learnedInsights.map((insight, i) => (
                  <p key={i} style={{ fontFamily: 'var(--font-body)', fontSize: '12px', color: 'var(--text)', lineHeight: 1.5, marginBottom: '4px', paddingLeft: '12px', borderLeft: '2px solid rgba(34,197,94,0.3)' }}>
                    {insight}
                  </p>
                ))}
              </div>
            )}

            {/* Anti-patterns (from worst performers) */}
            {antiPatterns.length > 0 && (
              <div style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                borderLeft: '3px solid #ef4444',
                borderRadius: 'var(--radius-lg)',
                padding: '12px 16px',
              }}>
                <p style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', fontWeight: 700, letterSpacing: '0', color: '#ef4444', marginBottom: '8px' }}>
                  Avoid ({antiPatterns.length})
                </p>
                {antiPatterns.map((ap, i) => (
                  <p key={i} style={{ fontFamily: 'var(--font-body)', fontSize: '12px', color: 'var(--text-muted)', lineHeight: 1.5, marginBottom: '4px', paddingLeft: '12px', borderLeft: '2px solid rgba(239,68,68,0.3)' }}>
                    {ap}
                  </p>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ─── Content Style Controls ──────────────────────────────────────── */}
      {settings && (
        <div>
          <div className="section-header">
            <div className="section-title">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                <rect x="2" y="2" width="12" height="12" rx="2" stroke="var(--primary)" strokeWidth="1.5" />
                <line x1="5" y1="6" x2="11" y2="6" stroke="var(--primary)" strokeWidth="1.2" strokeLinecap="round" />
                <line x1="5" y1="10" x2="9" y2="10" stroke="var(--primary)" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
              <h2>Draft style</h2>
              <span className="section-count">controls the next generation batch</span>
            </div>
          </div>

          <div className="space-y-3" style={{ marginTop: '8px' }}>
            <div className="protocol-card" style={{ padding: '14px' }}>
              <div className="flex items-center justify-between" style={{ marginBottom: '10px' }}>
                <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: 'var(--text-muted)' }}>
                  Autonomy mode
                </p>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)' }}>
                  choose how cautious or curious the agent should be
                </span>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {[
                  { id: 'safe', label: 'Safe', hint: 'mostly proven bets with the lowest surprise level' },
                  { id: 'balanced', label: 'Balanced', hint: 'blend proven patterns with measured exploration' },
                  { id: 'explore', label: 'Explore', hint: 'push into new formats and topics to learn faster' },
                ].map((mode) => {
                  const active = (settings.autonomyMode || 'balanced') === mode.id;
                  return (
                    <button
                      key={mode.id}
                      className="protocol-tag"
                      style={{
                        cursor: 'pointer',
                        fontSize: '10px',
                        padding: '8px 10px',
                        background: active ? 'rgba(74,139,103,0.15)' : 'var(--surface)',
                        borderColor: active ? 'rgba(74,139,103,0.4)' : 'var(--border)',
                        color: active ? 'var(--primary)' : 'var(--text-dim)',
                        opacity: active ? 1 : 0.7,
                      }}
                      onClick={() => handleUpdateSettings({ autonomyMode: mode.id as ProtocolSettings['autonomyMode'] })}
                      title={mode.hint}
                    >
                      {mode.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="protocol-card" style={{ padding: '14px', borderColor: settings.shitpoastEnabled ? 'var(--primary-border)' : 'var(--border)', background: settings.shitpoastEnabled ? 'var(--primary-soft)' : 'var(--surface)' }}>
              <div className="flex items-center justify-between" style={{ gap: '12px' }}>
                <div>
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: settings.shitpoastEnabled ? 'var(--primary)' : 'var(--text-muted)' }}>
                    Wild-card style
                  </p>
                  <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px', lineHeight: 1.5 }}>
                    Sharper, weirder, higher-chaos takes. Capped and still filtered before posting.
                  </p>
                </div>
                <button
                  className={settings.shitpoastEnabled ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                  onClick={() => handleUpdateSettings({ shitpoastEnabled: !settings.shitpoastEnabled })}
                  aria-pressed={Boolean(settings.shitpoastEnabled)}
                >
                  {settings.shitpoastEnabled ? 'On' : 'Off'}
                </button>
              </div>
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)', marginTop: '10px' }}>
                Max 20% of generated slots. If no wild draft passes quality gates, that slot falls back to standard posting.
              </p>
            </div>

            {/* Length mix */}
            <div className="protocol-card" style={{ padding: '14px' }}>
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: 'var(--text-muted)', marginBottom: '10px' }}>
                Length mix
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
                <div className="field">
                  <label>SHORT (&lt;200)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="range" min="0" max="100" step="10"
                      value={settings.lengthMix?.short ?? 30}
                      onChange={(e) => {
                        const short = Number(e.target.value);
                        const current = settings.lengthMix || { short: 30, medium: 30, long: 40 };
                        const remaining = 100 - short;
                        const ratio = current.medium + current.long > 0 ? current.medium / (current.medium + current.long) : 0.5;
                        handleUpdateSettings({ lengthMix: { short, medium: Math.round(remaining * ratio), long: Math.round(remaining * (1 - ratio)) } });
                      }}
                      style={{ flex: 1, accentColor: 'var(--primary)' }}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 600, color: 'var(--text)', width: '32px', textAlign: 'right' }}>
                      {settings.lengthMix?.short ?? 30}%
                    </span>
                  </div>
                </div>
                <div className="field">
                  <label>MEDIUM (200-500)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="range" min="0" max="100" step="10"
                      value={settings.lengthMix?.medium ?? 30}
                      onChange={(e) => {
                        const medium = Number(e.target.value);
                        const current = settings.lengthMix || { short: 30, medium: 30, long: 40 };
                        const remaining = 100 - medium;
                        const ratio = current.short + current.long > 0 ? current.short / (current.short + current.long) : 0.5;
                        handleUpdateSettings({ lengthMix: { short: Math.round(remaining * ratio), medium, long: Math.round(remaining * (1 - ratio)) } });
                      }}
                      style={{ flex: 1, accentColor: 'var(--primary)' }}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 600, color: 'var(--text)', width: '32px', textAlign: 'right' }}>
                      {settings.lengthMix?.medium ?? 30}%
                    </span>
                  </div>
                </div>
                <div className="field">
                  <label>LONG (500+)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="range" min="0" max="100" step="10"
                      value={settings.lengthMix?.long ?? 40}
                      onChange={(e) => {
                        const long = Number(e.target.value);
                        const current = settings.lengthMix || { short: 30, medium: 30, long: 40 };
                        const remaining = 100 - long;
                        const ratio = current.short + current.medium > 0 ? current.short / (current.short + current.medium) : 0.5;
                        handleUpdateSettings({ lengthMix: { short: Math.round(remaining * ratio), medium: Math.round(remaining * (1 - ratio)), long } });
                      }}
                      style={{ flex: 1, accentColor: 'var(--primary)' }}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 600, color: 'var(--text)', width: '32px', textAlign: 'right' }}>
                      {settings.lengthMix?.long ?? 40}%
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Format toggles */}
            <div className="protocol-card" style={{ padding: '14px' }}>
              <div className="flex items-center justify-between" style={{ marginBottom: '10px' }}>
                <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: 'var(--text-muted)' }}>
                  Allowed formats
                </p>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: '9px' }}
                  onClick={() => handleUpdateSettings({ enabledFormats: [] })}
                >
                  {(settings.enabledFormats?.length || 0) === 0 ? 'All enabled' : 'Reset to all'}
                </button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {[
                  { id: 'hot_take', label: 'Hot Take' },
                  { id: 'question', label: 'Question' },
                  { id: 'data_point', label: 'Data Point' },
                  { id: 'short_punch', label: 'Short Punch' },
                  { id: 'long_form', label: 'Long Form' },
                  { id: 'analysis', label: 'Analysis' },
                  { id: 'observation', label: 'Observation' },
                ].map((f) => {
                  const enabled = !settings.enabledFormats || settings.enabledFormats.length === 0 || settings.enabledFormats.includes(f.id);
                  return (
                    <button
                      key={f.id}
                      className="protocol-tag"
                      style={{
                        cursor: 'pointer',
                        fontSize: '10px',
                        background: enabled ? 'rgba(74,139,103,0.15)' : 'var(--surface)',
                        borderColor: enabled ? 'rgba(74,139,103,0.4)' : 'var(--border)',
                        color: enabled ? 'var(--primary)' : 'var(--text-dim)',
                        opacity: enabled ? 1 : 0.5,
                      }}
                      onClick={() => {
                        const current = settings.enabledFormats || [];
                        if (current.length === 0) {
                          // Switching from "all" to specific: enable all except this one
                          const allIds = ['hot_take','question','data_point','short_punch','long_form','analysis','observation'];
                          handleUpdateSettings({ enabledFormats: allIds.filter((id) => id !== f.id) });
                        } else if (current.includes(f.id)) {
                          const next = current.filter((id: string) => id !== f.id);
                          handleUpdateSettings({ enabledFormats: next.length === 0 ? [] : next });
                        } else {
                          handleUpdateSettings({ enabledFormats: [...current, f.id] });
                        }
                      }}
                    >
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="protocol-card" style={{ padding: '14px' }}>
              <div className="flex items-center justify-between" style={{ marginBottom: '10px' }}>
                <div>
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: 'var(--text-muted)' }}>
                    Idea mix
                  </p>
                  <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Balance proven manual voice against timely follow-graph trends.
                  </p>
                </div>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)' }}>
                  tuned in Insights
                </span>
              </div>

              <div style={{ display: 'grid', gap: '12px' }}>
                <div className="field">
                  <label>Trend mix target</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min="0"
                      max="70"
                      step="5"
                      value={settings.trendMixTarget ?? 35}
                      onChange={(e) => handleUpdateSettings({ trendMixTarget: Number(e.target.value) })}
                      style={{ flex: 1, accentColor: 'var(--primary)' }}
                    />
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 600, color: 'var(--text)', width: '36px', textAlign: 'right' }}>
                      {settings.trendMixTarget ?? 35}%
                    </span>
                  </div>
                </div>

                <div>
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: 'var(--text-muted)', marginBottom: '8px' }}>
                    Trend tolerance
                  </p>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {[
                      { id: 'adjacent', label: 'Adjacent', hint: 'stay close to core topics' },
                      { id: 'moderate', label: 'Moderate', hint: 'allow measured adjacent bets' },
                      { id: 'aggressive', label: 'Aggressive', hint: 'push further when network momentum is strong' },
                    ].map((option) => {
                      const active = (settings.trendTolerance || 'moderate') === option.id;
                      return (
                        <button
                          key={option.id}
                          className="protocol-tag"
                          style={{
                            cursor: 'pointer',
                            fontSize: '10px',
                            padding: '8px 10px',
                            background: active ? 'var(--primary-soft)' : 'var(--surface)',
                            borderColor: active ? 'var(--primary-border)' : 'var(--border)',
                            color: active ? 'var(--primary)' : 'var(--text-dim)',
                            opacity: active ? 1 : 0.75,
                          }}
                          title={option.hint}
                          onClick={() => handleUpdateSettings({ trendTolerance: option.id as ProtocolSettings['trendTolerance'] })}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {learningSnapshot?.planner && (
                  <div style={{ display: 'grid', gap: '10px' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
                      <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', padding: '10px', background: learningSnapshot.planner.shitpoast.enabled ? 'var(--primary-soft)' : 'var(--surface-3)' }}>
                        <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-muted)', marginBottom: '6px' }}>Wild-card</p>
                        <div style={{ fontFamily: 'var(--font-display)', fontSize: '22px', color: 'var(--text)' }}>
                          {learningSnapshot.planner.shitpoast.enabled ? `${learningSnapshot.planner.shitpoast.plannedSlots}` : 'Off'}
                        </div>
                        <p style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                          {learningSnapshot.planner.shitpoast.posts > 0
                            ? `avg ${learningSnapshot.planner.shitpoast.avgEngagement} across ${learningSnapshot.planner.shitpoast.posts} posts`
                            : `cap ${learningSnapshot.planner.shitpoast.capPercent}% of slots`}
                        </p>
                      </div>
                      {learningSnapshot.planner.nextBatchMix.map((lane) => (
                        <div key={lane.lane} style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', padding: '10px', background: 'var(--surface-3)' }}>
                          <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-muted)', marginBottom: '6px' }}>{formatLaneLabel(lane.lane)}</p>
                          <div style={{ fontFamily: 'var(--font-display)', fontSize: '22px', color: 'var(--text)' }}>{lane.plannedSlots}</div>
                          <p style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                            avg {lane.avgEngagement || 0} engagement across {lane.posts} posts
                          </p>
                        </div>
                      ))}
                    </div>

                    {learningSnapshot.planner.acceptedTrends.length > 0 && (
                      <div style={{ display: 'grid', gap: '8px' }}>
                        <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', fontWeight: 700, letterSpacing: '0', color: 'var(--text-muted)' }}>
                          Accepted trend candidates
                        </p>
                        {learningSnapshot.planner.acceptedTrends.slice(0, 3).map((trend) => (
                          <div key={trend.id} style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', padding: '10px', background: 'var(--surface)' }}>
                            <div className="flex items-center justify-between" style={{ gap: '8px', marginBottom: '4px' }}>
                              <p style={{ fontWeight: 600, color: 'var(--text)' }}>{trend.category}</p>
                              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--primary)' }}>
                                {trend.lane} · {trend.fit}%
                              </span>
                            </div>
                            <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>{trend.headline}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

          </div>
        </details>
      )}

      {/* ─── Activity Log ─────────────────────────────────────────────────── */}
      <div>
        <div className="section-header">
          <div className="section-title">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
              <rect x="2" y="2" width="12" height="12" rx="2" stroke="var(--primary)" strokeWidth="1.5" />
              <line x1="5" y1="6" x2="11" y2="6" stroke="var(--primary)" strokeWidth="1.2" strokeLinecap="round" />
              <line x1="5" y1="10" x2="9" y2="10" stroke="var(--primary)" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
              <h2>Recent activity</h2>
            <span className="section-count">{postLog.length} events</span>
          </div>
        </div>
        {postLog.length === 0 ? (
          <div style={{ padding: '24px 16px', textAlign: 'center', background: 'var(--surface)', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border)' }}>
            <p style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)', lineHeight: '1.7' }}>
              No activity yet. Enable auto-posting or run automation now.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {postLog.map((entry) => {
              const isPost = entry.action === 'posted' || (!entry.action && entry.xTweetId);
              const tagLabel = entry.source === 'cron' ? 'Cron' : entry.source === 'autopilot' ? 'Auto' : 'Manual';
              const tagColor = entry.action === 'posted' ? '#22c55e'
                : entry.action === 'error' ? '#ef4444'
                : entry.action === 'skipped' ? 'var(--text-dim)'
                : isPost ? '#22c55e' : 'var(--text-dim)';

              return (
                <div key={entry.id} className="protocol-viral-card">
                  <div className="flex items-center justify-between" style={{ marginBottom: '4px' }}>
                    <div className="flex items-center gap-2">
                      <span className="protocol-tag" style={{
                        fontSize: '9px', background: `${tagColor}15`, borderColor: `${tagColor}40`, color: tagColor,
                      }}>{tagLabel}</span>
                      {entry.action && entry.action !== 'posted' && (
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', color: tagColor, textTransform: 'none' }}>
                          {entry.action.replace(/_/g, ' ')}
                        </span>
                      )}
                    </div>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)' }}>
                      {getTimeAgo(entry.postedAt)}
                    </span>
                  </div>
                  {entry.content && <p className="protocol-viral-text" style={{ fontSize: '11px' }}>{entry.content}</p>}
                  {entry.reason && (
                    <p style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px' }}>{entry.reason}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
