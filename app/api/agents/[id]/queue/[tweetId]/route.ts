import { NextRequest, NextResponse } from 'next/server';
import { requireAgentAccess, handleAuthError } from '@/lib/auth';
import { deleteAgentQueuedTweet, mutateAgentQueuedTweet, QueueMutationError } from '@/lib/queue-mutations';
import { readJsonObjectBody, validateQueueDeleteRequest, validateQueueUpdateRequest } from '@/lib/request-validation';
import { AutomationEntitlementError, entitlementErrorResponse } from '@/lib/automation-entitlement';

// PATCH /api/agents/[id]/queue/[tweetId]
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; tweetId: string }> }
) {
  const { id, tweetId } = await params;
  try {
    const { agent, user } = await requireAgentAccess(id);
    const body = await readJsonObjectBody(request);
    if (!body.ok || !body.value) {
      return NextResponse.json({ error: body.error || 'Invalid JSON body' }, { status: 400 });
    }
    const parsed = validateQueueUpdateRequest(body.value);
    if (!parsed.ok || !parsed.value) {
      return NextResponse.json({ error: parsed.error || 'Invalid queue update' }, { status: 400 });
    }
    const result = await mutateAgentQueuedTweet({ agent, user }, tweetId, parsed.value);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof QueueMutationError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    if (err instanceof AutomationEntitlementError) {
      return NextResponse.json(entitlementErrorResponse(err), { status: err.status });
    }
    try { return handleAuthError(err); } catch {}
    const message = err instanceof Error ? err.message : 'Failed to update tweet';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// DELETE /api/agents/[id]/queue/[tweetId]
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; tweetId: string }> }
) {
  const { id, tweetId } = await params;
  try {
    const { agent } = await requireAgentAccess(id);
    const body = await request.json().catch(() => null);
    const parsed = validateQueueDeleteRequest(body);
    if (!parsed.ok || !parsed.value) {
      return NextResponse.json({ error: parsed.error || 'Invalid feedback' }, { status: 400 });
    }
    const result = await deleteAgentQueuedTweet({ agent }, tweetId, parsed.value);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof QueueMutationError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to delete tweet' }, { status: 500 });
  }
}
