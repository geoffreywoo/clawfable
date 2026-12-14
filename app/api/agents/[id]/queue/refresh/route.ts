import { NextRequest, NextResponse } from 'next/server';
import { requireAgentAccess, handleAuthError } from '@/lib/auth';
import { QueueMutationError } from '@/lib/queue-mutations';
import { regenerateAgentQueue } from '@/lib/autopilot';
import { AutomationEntitlementError, assertAgentAutomationEntitlement, entitlementErrorResponse } from '@/lib/automation-entitlement';

// POST /api/agents/[id]/queue/refresh
// Submit a same-subject comparison. The incumbent stays queued throughout review.
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { agent } = await requireAgentAccess(id);
    const { queueRegenerationStatus } = await import('@/lib/queue-regeneration');
    return NextResponse.json({ batch: await queueRegenerationStatus(agent.id) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to read queue comparison' }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { agent, user } = await requireAgentAccess(id);
    await assertAgentAutomationEntitlement(id, { agent, user });
    const body = await request.json().catch(() => ({}));
    const postsPerDay = typeof body?.postsPerDay === 'number' && Number.isFinite(body.postsPerDay)
      ? body.postsPerDay
      : undefined;
    const result = await regenerateAgentQueue(agent, { postsPerDay });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof QueueMutationError) return NextResponse.json({ error: err.message }, { status: err.status });
    if (err instanceof AutomationEntitlementError) {
      return NextResponse.json(entitlementErrorResponse(err), { status: err.status });
    }
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to refresh queue' }, { status: 500 });
  }
}
