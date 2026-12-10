import { NextRequest, NextResponse } from 'next/server';
import {
  updateAgent,
  getTweet,
  saveFeedback,
  pushSoulVersion,
} from '@/lib/kv-storage';
import { parseSoulMd } from '@/lib/soul-parser';
import { requireAgentAccess, handleAuthError } from '@/lib/auth';
import { buildAgentDetail } from '@/lib/dashboard-data';
import { readJsonObjectBody, validateFeedbackEntry } from '@/lib/request-validation';

// GET /api/agents/[id]
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { agent } = await requireAgentAccess(id);
    return NextResponse.json(await buildAgentDetail(agent));
  } catch (err) {
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to fetch agent' }, { status: 500 });
  }
}

// PATCH /api/agents/[id]
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { agent: existing } = await requireAgentAccess(id);
    const parsedBody = await readJsonObjectBody(request);
    if (!parsedBody.ok || !parsedBody.value) {
      return NextResponse.json({ error: parsedBody.error || 'Invalid JSON body' }, { status: 400 });
    }
    const body = parsedBody.value;

    // Handle feedback action
    if (body.action === 'feedback') {
      const feedback = validateFeedbackEntry(body.feedback);
      if (!feedback.ok || !feedback.value) {
        return NextResponse.json({ error: feedback.error || 'Invalid feedback entry' }, { status: 400 });
      }
      let tweetText = feedback.value.tweetText;
      if (!tweetText && feedback.value.tweetId) {
        const tweet = await getTweet(feedback.value.tweetId);
        if (!tweet || String(tweet.agentId) !== String(id)) {
          return NextResponse.json({ error: 'Feedback tweetId does not belong to this agent' }, { status: 400 });
        }
        tweetText = tweet.content;
      }
      if (!tweetText) {
        return NextResponse.json({ error: 'Feedback needs tweetText or tweetId' }, { status: 400 });
      }
      await saveFeedback(id, {
        tweetId: feedback.value.tweetId,
        tweetText,
        rating: feedback.value.rating,
        generatedAt: new Date().toISOString(),
        reason: feedback.value.reason,
        intentSummary: feedback.value.intentSummary,
        source: feedback.value.source,
      });
      return NextResponse.json({ success: true });
    }

    const name = typeof body.name === 'string' ? body.name : undefined;
    const soulMd = typeof body.soulMd === 'string' ? body.soulMd : undefined;
    if (body.name !== undefined && name === undefined) {
      return NextResponse.json({ error: 'name must be a string' }, { status: 400 });
    }
    if (body.soulMd !== undefined && soulMd === undefined) {
      return NextResponse.json({ error: 'soulMd must be a string' }, { status: 400 });
    }

    const updates: Record<string, unknown> = {};
    if (name !== undefined) updates.name = name;
    if (soulMd !== undefined) {
      if (existing.soulMd && soulMd !== existing.soulMd) {
        await pushSoulVersion(id, existing.soulMd, 'Updated in Settings');
      }
      updates.soulMd = soulMd;
      const profile = parseSoulMd(name ?? existing.name, soulMd, existing.handle);
      updates.soulSummary = profile.summary;
    }

    const updated = await updateAgent(id, updates as Parameters<typeof updateAgent>[1]);
    return NextResponse.json({
      id: updated.id,
      handle: updated.handle,
      name: updated.name,
      soulMd: updated.soulMd,
      soulSummary: updated.soulSummary,
      isConnected: updated.isConnected,
    });
  } catch (err) {
    try { return handleAuthError(err); } catch {}
    return NextResponse.json({ error: 'Failed to update agent' }, { status: 500 });
  }
}
