import { NextRequest, NextResponse } from 'next/server';
import { handleAuthError, requireAgentAccess } from '@/lib/auth';
import { getAgentResearchAgenda, ResearchAgendaError, updateAgentResearchAgenda } from '@/lib/research-agenda-service';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const { agent } = await requireAgentAccess(id);
    return NextResponse.json(await getAgentResearchAgenda(agent));
  } catch (error) {
    if (error instanceof ResearchAgendaError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    try { return handleAuthError(error); } catch {}
    return NextResponse.json({ error: 'Failed to load research agenda' }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const { agent } = await requireAgentAccess(id);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const updated = await updateAgentResearchAgenda(agent, body as Record<string, unknown>);
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof ResearchAgendaError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    try { return handleAuthError(error); } catch {}
    return NextResponse.json({ error: 'Failed to update research agenda' }, { status: 500 });
  }
}
