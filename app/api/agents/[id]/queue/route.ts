import { NextRequest, NextResponse } from 'next/server';
import { requireAgentAccess, handleAuthError } from '@/lib/auth';
import { getAgentQueueFeed } from '@/lib/dashboard-data';
import { enqueueOperatorTweet, QueueMutationError } from '@/lib/queue-mutations';
import { readJsonObjectBody, validateQueueCreateRequest } from '@/lib/request-validation';
import { AutomationEntitlementError, entitlementErrorResponse } from '@/lib/automation-entitlement';

// GET /api/agents/[id]/queue
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    await requireAgentAccess(id);
    return NextResponse.json(await getAgentQueueFeed(id));
  } catch (err) {
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to fetch queue' }, { status: 500 });
  }
}

// POST /api/agents/[id]/queue
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { agent, user } = await requireAgentAccess(id);
    const rawBody = await readJsonObjectBody(request);
    if (!rawBody.ok || !rawBody.value) {
      return NextResponse.json({ error: rawBody.error || 'Invalid JSON body' }, { status: 400 });
    }
    const parsed = validateQueueCreateRequest(rawBody.value);
    if (!parsed.ok || !parsed.value) {
      return NextResponse.json({ error: parsed.error || 'Invalid queue request' }, { status: 400 });
    }
    const tweet = await enqueueOperatorTweet({ agent, user }, parsed.value);
    return NextResponse.json(tweet);
  } catch (err) {
    if (err instanceof QueueMutationError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    if (err instanceof AutomationEntitlementError) {
      return NextResponse.json(entitlementErrorResponse(err), { status: err.status });
    }
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to add to queue' }, { status: 500 });
  }
}
