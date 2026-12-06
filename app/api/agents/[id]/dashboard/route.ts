import { NextRequest, NextResponse } from 'next/server';
import { requireAgentAccess, handleAuthError } from '@/lib/auth';
import {
  buildAgentDetail,
  getAgentLearningSnapshot,
  getAgentQueueFeed,
  getAgentTopics,
  getProtocolSnapshot,
} from '@/lib/dashboard-data';
import { getAnalysis } from '@/lib/kv-storage';
import { getAgentMetricsSnapshot } from '@/lib/metrics-snapshot';

const VALID_SECTIONS = new Set([
  'agent',
  'protocol',
  'metrics',
  'queue',
  'learning',
  'analysis',
  'topics',
] as const);

type DashboardSection =
  | 'agent'
  | 'protocol'
  | 'metrics'
  | 'queue'
  | 'learning'
  | 'analysis'
  | 'topics';

function parseSections(searchParams: URLSearchParams): DashboardSection[] {
  const raw = searchParams.get('sections');
  if (!raw) return ['agent'];

  const deduped = new Set<DashboardSection>();
  for (const part of raw.split(',')) {
    const section = part.trim() as DashboardSection;
    if (VALID_SECTIONS.has(section)) deduped.add(section);
  }
  return Array.from(deduped);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const { agent } = await requireAgentAccess(id);
    const sections = parseSections(request.nextUrl.searchParams);

    const response: Record<string, unknown> = {};
    const tasks = sections.map(async (section) => {
      switch (section) {
        case 'agent':
          response.agent = await buildAgentDetail(agent);
          return;
        case 'protocol':
          response.protocol = await getProtocolSnapshot(agent);
          return;
        case 'metrics':
          response.metrics = await getAgentMetricsSnapshot(agent.id);
          return;
        case 'queue':
          response.queue = await getAgentQueueFeed(agent.id);
          return;
        case 'learning':
          response.learning = await getAgentLearningSnapshot(agent);
          return;
        case 'analysis':
          response.analysis = await getAnalysis(agent.id);
          return;
        case 'topics':
          response.topics = await getAgentTopics(agent);
          return;
      }
    });

    await Promise.all(tasks);
    return NextResponse.json(response);
  } catch (err) {
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to fetch dashboard data' }, { status: 500 });
  }
}
