import { NextResponse } from 'next/server';
import { addLearningSignal, addPostLogEntry, acquireAutopilotLock, createTweet, getTweet, invalidateAgentConnection, releaseAutopilotLock, updateTweet } from '@/lib/kv-storage';
import { postTweet, replyToTweet, decodeKeys, getSanitizedTweetTextIssue } from '@/lib/twitter-client';
import { handleAuthError } from '@/lib/auth';
import type { Agent, User } from '@/lib/types';
import { getTweetCompletenessIssue, getTweetLengthIssue } from '@/lib/survivability';
import { resolveQueuedTweetFailure } from '@/lib/queue-healing';
import { formatActionError, getTwitterRateLimitResetAt, isInvalidTwitterCredentialError, isRateLimitTwitterError, isTransientTwitterError } from '@/lib/twitter-debug';
import { metadataWithStyleMode } from '@/lib/style-mode';
import { assessTasteRisk } from '@/lib/virality-signals';
import { findPostedReplyForConversation, normalizeTweetTarget } from '@/lib/reply-conversation-guard';
import { areRepliesDisabled, REPLY_AUTOMATION_DISABLED_REASON } from '@/lib/reply-safety';
import { originalPublishingIssue } from '@/lib/original-publishing-history';
import { getGeneratedPublishIssue } from '@/lib/generation-origin';
import { AutomationEntitlementError, assertAgentAutomationEntitlement, entitlementErrorResponse } from '@/lib/automation-entitlement';
import { getAccountPublishingPolicyIssue } from '@/lib/account-publish-policy';
import { readJsonObjectBody } from '@/lib/request-validation';
import { checkManualOriginalDispatch, dispatchOriginalPost, OriginalDispatchPendingError } from '@/lib/original-post-dispatch';

// Shared by the authenticated web route and the trusted local operator CLI.
// Callers must establish account ownership before entering this service.
export async function publishAgentPost(
  request: Request,
  context: { agent: Agent; user: User },
) {
  const { agent, user } = context;
  const id = String(agent.id);
  let dbTweetId: string | null = null;
  let existingTweet = null as Awaited<ReturnType<typeof getTweet>> | null;
  let isReply = false;
  let currentAgent: Agent | null = null;
  let lockOwner: string | null = null;
  try {
    currentAgent = agent;
    await assertAgentAutomationEntitlement(id, { agent, user });

    if (!agent.isConnected || !agent.apiKey || !agent.apiSecret || !agent.accessToken || !agent.accessSecret) {
      return NextResponse.json({ error: 'Twitter API not configured for this agent' }, { status: 503 });
    }

    const parsedBody = await readJsonObjectBody(request);
    if (!parsedBody.ok || !parsedBody.value) {
      return NextResponse.json({ error: parsedBody.error || 'Invalid JSON body' }, { status: 400 });
    }
    const body = parsedBody.value;
    const { replyToId, tweetId } = body;
    const suppliedTopic = typeof body?.topic === 'string' && body.topic.trim()
      ? body.topic.trim().slice(0, 120)
      : null;
    const suppliedAuthorshipOrigin = body?.authorshipOrigin === 'codex_assisted' ? 'codex_assisted' as const : 'owner' as const;
    let content = String(body?.content || '');
    dbTweetId = tweetId ? String(tweetId) : null;
    if (!content.trim()) return NextResponse.json({ error: 'Content required' }, { status: 400 });
    existingTweet = dbTweetId ? await getTweet(String(dbTweetId)) : null;
    if (dbTweetId && (!existingTweet || String(existingTweet.agentId) !== String(id))) {
      return NextResponse.json({ error: 'Tweet not found for this agent' }, { status: 404 });
    }
    if (existingTweet?.status === 'posted' && existingTweet.xTweetId) {
      return NextResponse.json({
        success: true,
        alreadyPosted: true,
        tweetUrl: `https://x.com/${agent.handle.replace(/^@/, '')}/status/${existingTweet.xTweetId}`,
        tweetId: existingTweet.xTweetId,
      });
    }
    if (existingTweet && content.trim() !== existingTweet.content.trim()) {
      return NextResponse.json({
        error: 'The supplied content does not match the persisted draft. Save the edit first so V2 can create immutable child lineage.',
        code: 'immutable_draft_mismatch',
      }, { status: 409 });
    }
    if (existingTweet) content = existingTweet.content;
    const inferredReplyToId = existingTweet?.type === 'reply'
      ? (existingTweet.followupForTweetId || existingTweet.quoteTweetId || null)
      : null;
    const effectiveReplyToId = normalizeTweetTarget(replyToId) || inferredReplyToId;
    let replyConversationId = normalizeTweetTarget(body?.conversationId || body?.replyConversationId)
      || existingTweet?.replyConversationId
      || null;
    isReply = existingTweet?.type === 'reply' || Boolean(effectiveReplyToId);
    if (isReply && !effectiveReplyToId) {
      return NextResponse.json({ error: 'This reply needs an X post to reply to.', code: 'reply_target_required' }, { status: 422 });
    }
    const generationOriginIssue = existingTweet
      ? getGeneratedPublishIssue(existingTweet, { accountHandle: agent.handle })
      : null;
    if (generationOriginIssue) {
      return NextResponse.json({ error: generationOriginIssue, code: 'generation_origin_retired' }, { status: 409 });
    }
    if (!isReply) {
      const publishingPolicyIssue = getAccountPublishingPolicyIssue({
        handle: agent.handle,
        content,
        topic: existingTweet?.topic || suppliedTopic,
        portfolioCompanyContext: existingTweet?.portfolioCompanyContext,
      });
      if (publishingPolicyIssue) {
        return NextResponse.json({ error: publishingPolicyIssue, code: 'account_publish_policy' }, { status: 422 });
      }
    }
    if (isReply && !replyConversationId) {
      replyConversationId = existingTweet?.followupForTweetId || existingTweet?.quoteTweetId || effectiveReplyToId;
    }
    if (isReply && areRepliesDisabled()) {
      await addPostLogEntry(id, {
        agentId: id,
        tweetId: dbTweetId || '',
        xTweetId: '',
        content: String(content),
        format: 'manual_reply_emergency_disabled',
        topic: existingTweet?.topic || 'reply',
        postedAt: new Date().toISOString(),
        source: 'manual',
        action: 'skipped',
        reason: REPLY_AUTOMATION_DISABLED_REASON,
      }).catch(() => null);
      return NextResponse.json({
        error: REPLY_AUTOMATION_DISABLED_REASON,
        code: 'reply_emergency_disabled',
      }, { status: 503 });
    }

    const sanitizedIssue = getSanitizedTweetTextIssue(String(content), isReply ? 'reply' : 'post');
    if (sanitizedIssue) {
      if (dbTweetId && existingTweet?.status === 'queued') {
        const resolved = await resolveQueuedTweetFailure(agent, existingTweet, sanitizedIssue);
        return NextResponse.json({
          error: sanitizedIssue,
          autoFixed: false,
          queueResolved: true,
          repairedContent: null,
          queueAction: resolved.action,
        }, { status: 422 });
      }
      return NextResponse.json({ error: sanitizedIssue }, { status: 422 });
    }

    const lengthIssue = getTweetLengthIssue(String(content), isReply ? 'reply' : 'post');
    if (lengthIssue) {
      if (dbTweetId && existingTweet?.status === 'queued') {
        const resolved = await resolveQueuedTweetFailure(agent, existingTweet, lengthIssue);
        return NextResponse.json({
          error: lengthIssue,
          autoFixed: false,
          queueResolved: true,
          repairedContent: null,
          queueAction: resolved.action,
        }, { status: 422 });
      }
      return NextResponse.json({ error: lengthIssue }, { status: 422 });
    }

    const completenessIssue = getTweetCompletenessIssue(String(content));
    if (completenessIssue) {
      if (dbTweetId && existingTweet?.status === 'queued') {
        const resolved = await resolveQueuedTweetFailure(agent, existingTweet, completenessIssue);
        return NextResponse.json({
          error: completenessIssue,
          autoFixed: false,
          queueResolved: true,
          repairedContent: null,
          queueAction: resolved.action,
        }, { status: 422 });
      }
      return NextResponse.json({ error: completenessIssue }, { status: 422 });
    }

    const taste = assessTasteRisk(String(content), {
      surface: isReply ? 'reply' : 'post',
      policyRiskScore: existingTweet?.policyRiskScore,
      creativeRiskScore: existingTweet?.creativeRiskScore,
      slopScore: existingTweet?.slopScore,
      voiceScore: existingTweet?.voiceScore,
      highValueScore: existingTweet?.replyBaitScore,
    });
    if (existingTweet?.pipelineVersion !== 'v2' && taste.action === 'block') {
      return NextResponse.json({
        error: `Taste gate blocked posting: ${taste.reasons.join(', ') || 'quality risk'}`,
        tasteRisk: {
          score: taste.score,
          action: taste.action,
          reasons: taste.reasons,
        },
      }, { status: 422 });
    }

    const lock = await acquireAutopilotLock(id, `manual-post:${Date.now()}:${dbTweetId || 'ad-hoc'}`, 8 * 60, 'manual');
    if (!lock.acquired) {
      const reason = lock.lock
        ? `Posting already running since ${lock.lock.acquiredAt}; lock expires ${lock.lock.expiresAt}.`
        : 'Posting already running.';
      return NextResponse.json({ error: reason, code: 'lock_held' }, { status: 409 });
    }
    lockOwner = lock.owner;

    // Everything above used a pre-lock snapshot. A competing post/edit/delete
    // may have completed before we acquired the lease, including on another
    // server whose write could not invalidate this instance's read cache.
    if (dbTweetId) {
      const fresh = await getTweet(dbTweetId, { fresh: true });
      if (!fresh || String(fresh.agentId) !== String(id)) {
        return NextResponse.json({ error: 'Tweet not found for this agent' }, { status: 404 });
      }
      if (fresh.status === 'posted' && fresh.xTweetId) {
        return NextResponse.json({ success: true, alreadyPosted: true,
          tweetUrl: `https://x.com/${agent.handle.replace(/^@/, '')}/status/${fresh.xTweetId}`,
          tweetId: fresh.xTweetId });
      }
      if (fresh.content !== existingTweet?.content || fresh.sourceBrief !== existingTweet?.sourceBrief || fresh.status !== existingTweet?.status
        || fresh.type !== existingTweet?.type || fresh.followupForTweetId !== existingTweet?.followupForTweetId
        || fresh.quoteTweetId !== existingTweet?.quoteTweetId || fresh.replyConversationId !== existingTweet?.replyConversationId
        || fresh.quarantinedAt || fresh.xTweetId || !['preview', 'draft', 'queued'].includes(fresh.status)) {
        return NextResponse.json({ error: 'This draft changed before posting. Review its current state and try again.',
          code: 'draft_changed_before_post' }, { status: 409 });
      }
      const freshOriginIssue = getGeneratedPublishIssue(fresh, { accountHandle: agent.handle });
      if (freshOriginIssue) {
        return NextResponse.json({ error: freshOriginIssue, code: 'generation_origin_retired' }, { status: 409 });
      }
      if (!isReply) {
        const freshPolicyIssue = getAccountPublishingPolicyIssue({ handle: agent.handle, content: fresh.content,
          topic: fresh.topic, portfolioCompanyContext: fresh.portfolioCompanyContext });
        if (freshPolicyIssue) return NextResponse.json({ error: freshPolicyIssue, code: 'account_publish_policy' }, { status: 422 });
      }
      existingTweet = fresh;
    }

    if (!isReply) {
      let dispatch: Awaited<ReturnType<typeof checkManualOriginalDispatch>>;
      try {
        dispatch = await checkManualOriginalDispatch(agent, dbTweetId, content);
      } catch {
        return NextResponse.json({ error: 'Could not verify the previous X dispatch. Try again shortly.',
          code: 'original_dispatch_unavailable' }, { status: 503 });
      }
      if (dispatch?.kind === 'pending') {
        return NextResponse.json({ error: new OriginalDispatchPendingError().message, code: 'original_dispatch_pending' }, { status: 409 });
      }
      if (dispatch?.kind === 'conflict') {
        return NextResponse.json({ error: 'A confirmed X post conflicts with this draft. Review the original before posting again.',
          code: 'original_dispatch_conflict' }, { status: 409 });
      }
      if (dispatch?.kind === 'confirmed') {
        return NextResponse.json({ success: true, alreadyPosted: true, localTweetId: dispatch.localTweetId,
          tweetId: dispatch.receipt.tweetId, tweetUrl: dispatch.receipt.tweetUrl });
      }
      // Idempotent recovery above always wins over a subsequent topic hold.
      const repetitionIssue = existingTweet && await originalPublishingIssue(existingTweet);
      if (repetitionIssue) return NextResponse.json({ error: repetitionIssue, code: 'original_repetition' }, { status: 409 });
    }

    if (!dbTweetId) {
      const operatorDraft = await createTweet({
        agentId: id,
        content: String(content),
        type: isReply ? 'reply' : 'original',
        status: 'draft',
        topic: isReply ? 'reply' : (suppliedTopic || 'manual'),
        contentProvenance: 'operator_written',
        authorshipOrigin: isReply ? null : suppliedAuthorshipOrigin,
        followupForTweetId: isReply ? effectiveReplyToId : null,
        replyConversationId: isReply ? replyConversationId : null,
        quoteTweetId: isReply ? effectiveReplyToId : null,
        quoteTweetAuthor: null,
        xTweetId: null,
        scheduledAt: null,
      });
      dbTweetId = operatorDraft.id;
      existingTweet = operatorDraft;
    }

    if (dbTweetId) {
      if (!existingTweet || String(existingTweet.agentId) !== String(id)) {
        return NextResponse.json({ error: 'Tweet not found for this agent' }, { status: 404 });
      }
      if (existingTweet.status === 'posted' && existingTweet.xTweetId) {
        return NextResponse.json({
          success: true,
          alreadyPosted: true,
          tweetUrl: `https://x.com/${agent.handle.replace(/^@/, '')}/status/${existingTweet.xTweetId}`,
          tweetId: existingTweet.xTweetId,
        });
      }
      if (isReply && !replyConversationId) {
        replyConversationId = existingTweet.replyConversationId
          || existingTweet.followupForTweetId
          || existingTweet.quoteTweetId
          || effectiveReplyToId;
      }
    }

    if (isReply) {
      const duplicateReply = await findPostedReplyForConversation(id, replyConversationId, dbTweetId);
      if (duplicateReply) {
        const reason = `Reply conversation gate: this account already posted reply ${duplicateReply.xTweetId} for conversation ${replyConversationId}.`;
        await addPostLogEntry(id, {
          agentId: id,
          tweetId: dbTweetId || '',
          xTweetId: '',
          content: String(content),
          format: 'manual_reply_duplicate_gate',
          topic: existingTweet?.topic || 'reply',
          postedAt: new Date().toISOString(),
          source: 'manual',
          action: 'skipped',
          reason,
        }).catch(() => null);
        return NextResponse.json({
          error: 'This account has already replied to that root conversation.',
          code: 'duplicate_reply_conversation',
          duplicateSource: duplicateReply.source,
          existingTweetId: duplicateReply.tweetId,
          existingXTweetId: duplicateReply.xTweetId,
        }, { status: 409 });
      }
    }

    const keys = decodeKeys({
      apiKey: agent.apiKey,
      apiSecret: agent.apiSecret,
      accessToken: agent.accessToken,
      accessSecret: agent.accessSecret,
    });

    let result: { tweetUrl: string; tweetId: string; username: string };
    if (effectiveReplyToId) {
      result = await replyToTweet(keys, content, String(effectiveReplyToId), { username: agent.handle });
    } else if (!isReply && String(agent.id) === '13' && agent.xUserId && existingTweet) {
      result = await dispatchOriginalPost(agent, existingTweet, keys, { source: 'manual' });
    } else {
      result = await postTweet(keys, content, { username: agent.handle });
    }

    const postedAt = new Date().toISOString();
    const persistenceFailures: string[] = [];
    if (dbTweetId) {
      try {
        const updated = await updateTweet(String(dbTweetId), {
          status: 'posted',
          xTweetId: result.tweetId,
          postedAt,
          followupForTweetId: isReply ? effectiveReplyToId : existingTweet?.followupForTweetId,
          replyConversationId: isReply ? replyConversationId : existingTweet?.replyConversationId,
        });
        await addLearningSignal(id, {
          tweetId: String(dbTweetId),
          xTweetId: result.tweetId,
          signalType: updated.type === 'reply' ? 'reply_posted' : 'x_post_succeeded',
          surface: updated.type === 'reply' ? 'mentions' : 'manual_post',
          rewardDelta: 0.72,
          metadata: metadataWithStyleMode(updated, {
            confidenceScore: updated.confidenceScore ?? null,
            candidateScore: updated.candidateScore ?? null,
            targetTweetId: isReply ? effectiveReplyToId ?? null : null,
            replyConversationId: isReply ? replyConversationId ?? null : null,
            generationMode: updated.generationMode ?? null,
            draftExperimentId: updated.draftExperimentId ?? null,
            creativeLane: updated.creativeLane ?? null,
            experimentHoldout: updated.experimentHoldout === true,
            wasEdited: (existingTweet?.editCount ?? 0) > 0,
          }),
        });
      } catch (persistErr) {
        persistenceFailures.push(persistErr instanceof Error ? persistErr.message : 'tweet persistence failed');
      }
    }

    await addPostLogEntry(id, {
      agentId: id,
      tweetId: dbTweetId || '',
      xTweetId: result.tweetId,
      content: String(content),
      format: isReply ? 'manual_reply' : 'manual_post',
      topic: existingTweet?.topic || (isReply ? 'reply' : 'manual'),
      postedAt,
      source: 'manual',
      action: 'posted',
      reason: persistenceFailures.length
        ? `Posted to X, but local persistence had warnings: ${persistenceFailures.join('; ')}`
        : 'Posted manually.',
    }).catch(() => null);

    return NextResponse.json({
      success: true,
      tweetUrl: result.tweetUrl,
      tweetId: result.tweetId,
      localTweetId: dbTweetId,
      persistenceWarning: persistenceFailures.length ? persistenceFailures.join('; ') : undefined,
    });
  } catch (err) {
    if (err instanceof OriginalDispatchPendingError) {
      return NextResponse.json({
        error: err.message,
        code: 'original_dispatch_pending',
        retryable: true,
      }, { status: 409 });
    }
    if (err instanceof AutomationEntitlementError) {
      return NextResponse.json(entitlementErrorResponse(err), { status: err.status });
    }
    try { return handleAuthError(err); } catch {}
    const message = formatActionError(err, isReply ? 'manual_reply' : 'manual_post', {
      draftId: dbTweetId || undefined,
    });
    let queueAction: string | null = null;
    let repairedContent: string | null = null;

    if (currentAgent && isInvalidTwitterCredentialError(err)) {
      await invalidateAgentConnection(currentAgent.id);
      return NextResponse.json({
        error: `X credentials rejected by X. Agent disconnected, reconnect in Settings. ${message}`,
        queueResolved: false,
        autoFixed: false,
        repairedContent: null,
        queueAction: null,
      }, { status: 401 });
    }

    const rateLimited = isRateLimitTwitterError(err);
    if (rateLimited || isTransientTwitterError(err)) {
      const resetAt = rateLimited ? getTwitterRateLimitResetAt(err) : null;
      const retryMessage = rateLimited
        ? `X posting is rate limited${resetAt ? ` until ${resetAt}` : ''}. Try again after the reset.`
        : 'Temporary X posting failure. Try again in a few minutes.';
      return NextResponse.json({
        error: `${retryMessage} ${formatActionError(err, isReply ? 'reply_to_tweet' : 'post_tweet', {
          handle: currentAgent ? `@${currentAgent.handle}` : undefined,
          tweetId: dbTweetId,
        })}`,
        queueResolved: false,
        autoFixed: false,
        repairedContent: null,
        queueAction: null,
        retryable: true,
      }, { status: rateLimited ? 429 : 503 });
    }

    if (dbTweetId) {
      await addLearningSignal(id, {
        tweetId: dbTweetId,
        signalType: isReply ? 'reply_rejected' : 'x_post_rejected',
        surface: isReply ? 'mentions' : 'manual_post',
        rewardDelta: -0.75,
        reason: message,
        metadata: metadataWithStyleMode(existingTweet, {
          evidenceCategory: 'operational',
          draftExperimentId: existingTweet?.draftExperimentId ?? null,
          creativeLane: existingTweet?.creativeLane ?? null,
          experimentHoldout: existingTweet?.experimentHoldout === true,
        }),
      }).catch(() => null);
    }

    if (dbTweetId && existingTweet?.status === 'queued' && currentAgent) {
      const resolved = await resolveQueuedTweetFailure(currentAgent, existingTweet, message).catch(() => null);
      queueAction = resolved?.action ?? null;
      repairedContent = null;
    }
    return NextResponse.json({
      error: message,
      queueResolved: Boolean(queueAction),
      autoFixed: false,
      repairedContent,
      queueAction,
    }, { status: 500 });
  } finally {
    if (lockOwner) {
      await releaseAutopilotLock(id, lockOwner).catch(() => false);
    }
  }
}
