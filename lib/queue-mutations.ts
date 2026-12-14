import {
  addLearningSignal,
  addSemanticBlock,
  createTweet,
  deleteTweet,
  getIdeaCandidates,
  getTweet,
  replaceQueueSlot,
  recordV2CandidateOutcomeForTweet,
  saveFeedback,
  updateTweet,
} from './kv-storage';
import { inferDeleteIntent } from './delete-intent';
import { buildEditLearningMetadata, buildGenerationLearningMetadata, summarizeEditDelta } from './learning-loop';
import { metadataWithStyleMode } from './style-mode';
import type { QueueCreateRequest, QueueDeleteRequest, QueueUpdateRequest } from './request-validation';
import { getTweetCompletenessIssue } from './survivability';
import { assessTasteRisk } from './virality-signals';
import { classifyTasteFeedbackReason } from './account-taste';
import { parseSoulMd } from './soul-parser';
import {
  buildSemanticBlockFromQueueFeedback,
  feedbackStage,
  inferQueueFeedbackReasonCode,
  QUEUE_FEEDBACK_OPTIONS,
} from './queue-feedback';
import { originalPublishingIssue } from './original-publishing-history';
import { getGeneratedPublishIssue } from './generation-origin';
import { assertAgentAutomationEntitlement } from './automation-entitlement';
import { getAccountPublishingPolicyIssue } from './account-publish-policy';
import { resolveAntiFundPortfolioContext } from './antifund-portfolio';
import { createOperatorChildDraft, isImmutableGeneratedDraft } from './draft-lineage';
import type { Agent, FeedbackBlockScope, PortfolioCompanyGenerationContext, QueueFeedbackReasonCode, Tweet, TweetAuthorshipOrigin, User } from './types';

export async function commitWinningRegeneration(before: Tweet, replacement: Tweet, owner: string, version: number) {
  if (before.contentProvenance !== 'generated_v2' || replacement.contentProvenance !== 'generated_v2'
    || replacement.parentTweetId !== before.id || replacement.parentDraftCandidateId !== before.draftCandidateId
    || replacement.parentIdeaId !== before.ideaId || !replacement.generationRunId?.startsWith('generation-job-regenerate-')
    || getGeneratedPublishIssue(replacement, { agentId: before.agentId })) return false;
  const reason = `Replaced by #${replacement.id} after a blind same-subject comparison.`;
  if (!await replaceQueueSlot(before, replacement, owner, version, reason)) return false;
  // Audit the change without inventing a negative owner preference.
  await addLearningSignal(before.agentId, { tweetId: before.id, signalType: 'deleted_from_queue',
    surface: 'queue', rewardDelta: 0, reason, metadata: { softArchive: true, evidenceCategory: 'selection',
      replacementId: replacement.id, generationRunId: replacement.generationRunId } });
  return true;
}

export class QueueMutationError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'QueueMutationError';
  }
}

export interface OperatorEnqueueInput extends QueueCreateRequest {
  portfolioCompanyContext?: PortfolioCompanyGenerationContext | null;
  storyClusterId?: string | null;
  authorshipOrigin?: TweetAuthorshipOrigin | null;
  sourceEvidenceTexts?: string[] | null;
}

export async function enqueueOperatorTweet(
  context: { agent: Agent; user: User },
  input: OperatorEnqueueInput,
): Promise<Tweet> {
  const agentId = String(context.agent.id);
  await assertAgentAutomationEntitlement(agentId, context);

  return createTweet({
    agentId,
    content: input.content,
    type: input.type || 'original',
    status: 'queued',
    topic: input.topic || null,
    xTweetId: null,
    quoteTweetId: input.quoteTweetId || null,
    quoteTweetAuthor: input.quoteTweetAuthor || null,
    scheduledAt: null,
    contentProvenance: 'operator_written',
    ...(input.authorshipOrigin !== undefined ? { authorshipOrigin: input.authorshipOrigin } : {}),
    ...(input.sourceEvidenceTexts !== undefined ? { sourceEvidenceTexts: input.sourceEvidenceTexts } : {}),
    ...(input.portfolioCompanyContext !== undefined ? { portfolioCompanyContext: input.portfolioCompanyContext } : {}),
    ...(input.storyClusterId !== undefined ? { storyClusterId: input.storyClusterId } : {}),
  });
}

export async function mutateAgentQueuedTweet(
  context: { agent: Agent; user: User },
  tweetId: string,
  input: QueueUpdateRequest,
): Promise<Tweet & { immutableParentId?: string }> {
  const { agent, user } = context;
  const id = String(agent.id);
  const tweet = await getTweet(String(tweetId));
  if (!tweet || String(tweet.agentId) !== id) {
    throw new QueueMutationError('Tweet not found', 404);
  }

  const { content, status, scheduledAt, deletionReason, topic } = input;
  if (
    (tweet.status === 'posted' || Boolean(tweet.xTweetId))
    && (content !== undefined || topic !== undefined || (status !== undefined && status !== 'posted'))
  ) {
    throw new QueueMutationError(
      'Cannot modify content, topic, or queue status of an already-posted tweet.',
      409,
      'tweet_already_posted',
    );
  }
  const effectiveTopic = topic !== undefined ? topic : tweet.topic;
  const immutableV2Edit = content !== undefined
    && content !== tweet.content
    && isImmutableGeneratedDraft(tweet);

  const updates: Record<string, unknown> = {};
  if (content !== undefined) updates.content = content;
  if (topic !== undefined) updates.topic = topic;
  if (status !== undefined) {
    if (status === 'queued' || status === 'posted') {
      await assertAgentAutomationEntitlement(id, { agent, user });
      const generationOriginIssue = immutableV2Edit
        ? null
        : getGeneratedPublishIssue(tweet, { accountHandle: agent.handle });
      if (generationOriginIssue) {
        throw new QueueMutationError(generationOriginIssue, 409, 'generation_origin_retired');
      }
      if (!immutableV2Edit && status === 'queued' && tweet.status !== 'queued') {
        const issue = await originalPublishingIssue(tweet);
        if (issue) throw new QueueMutationError(issue, 409, 'original_repetition');
      }
    }
    if (status === 'queued') {
      const candidateContent = content ?? tweet.content;
      const completenessIssue = getTweetCompletenessIssue(candidateContent);
      if (completenessIssue) {
        throw new QueueMutationError(completenessIssue, 422);
      }
      const taste = assessTasteRisk(candidateContent, {
        surface: tweet.type === 'reply' ? 'reply' : 'post',
        policyRiskScore: tweet.policyRiskScore,
        creativeRiskScore: tweet.creativeRiskScore,
        slopScore: tweet.slopScore,
        voiceScore: tweet.voiceScore,
      });
      if (taste.action === 'block') {
        throw new QueueMutationError(
          `Taste gate blocked queueing: ${taste.reasons.join(', ') || 'quality risk'}`,
          422,
        );
      }
    }
    if ((status === 'queued' || status === 'posted') && !immutableV2Edit && tweet.type !== 'reply') {
      const publishingPolicyIssue = getAccountPublishingPolicyIssue({
        handle: agent.handle,
        content: content ?? tweet.content,
        topic: effectiveTopic,
        portfolioCompanyContext: tweet.portfolioCompanyContext,
      });
      if (publishingPolicyIssue) {
        throw new QueueMutationError(publishingPolicyIssue, 422, 'account_publish_policy');
      }
    }
    updates.status = status;
  }

  if (
    (content !== undefined || topic !== undefined)
    && status === undefined
    && tweet.status === 'queued'
    && !immutableV2Edit
    && tweet.type !== 'reply'
  ) {
    const publishingPolicyIssue = getAccountPublishingPolicyIssue({
      handle: agent.handle,
      content: content ?? tweet.content,
      topic: effectiveTopic,
      portfolioCompanyContext: tweet.portfolioCompanyContext,
    });
    if (publishingPolicyIssue) {
      throw new QueueMutationError(publishingPolicyIssue, 422, 'account_publish_policy');
    }
  }
  if (scheduledAt !== undefined) updates.scheduledAt = scheduledAt;
  if (deletionReason !== undefined) updates.deletionReason = deletionReason;

  if (immutableV2Edit) {
    const requestedChildStatus = status || (tweet.status === 'queued' ? 'queued' : 'draft');
    const childStatus = requestedChildStatus;
    if (childStatus === 'queued') {
      await assertAgentAutomationEntitlement(id, { agent, user });
      const completenessIssue = getTweetCompletenessIssue(content);
      if (completenessIssue) {
        throw new QueueMutationError(completenessIssue, 422);
      }
    }
    const portfolioCompanyContext = resolveAntiFundPortfolioContext(
      content,
      tweet.portfolioCompanyContext,
      'constructive_conviction',
    );
    if (childStatus === 'queued' && tweet.type !== 'reply') {
      const publishingPolicyIssue = getAccountPublishingPolicyIssue({
        handle: agent.handle,
        content,
        topic: effectiveTopic,
        portfolioCompanyContext,
      });
      if (publishingPolicyIssue) {
        throw new QueueMutationError(publishingPolicyIssue, 422, 'account_publish_policy');
      }
    }
    const child = await createOperatorChildDraft(tweet, content, {
      status: childStatus,
      scheduledAt: scheduledAt !== undefined ? scheduledAt : tweet.scheduledAt,
      portfolioCompanyContext,
      topic: effectiveTopic,
    });
    return { ...child, immutableParentId: tweet.id };
  }

  const updated = await updateTweet(tweetId, updates as Parameters<typeof updateTweet>[1]);

  if (status === 'queued' && tweet.status !== 'queued') {
    if ((updated.editCount ?? 0) > 0 && updated.originalContent && updated.originalContent !== updated.content) {
      const editSummary = summarizeEditDelta(updated.originalContent, updated.content);
      await addLearningSignal(id, {
        tweetId: tweet.id,
        signalType: 'edited_before_queue',
        surface: tweet.type === 'reply' ? 'mentions' : tweet.status === 'preview' ? 'setup' : 'queue',
        rewardDelta: editSummary.rewardDelta,
        reason: editSummary.summary,
        metadata: metadataWithStyleMode(updated, {
          ...buildGenerationLearningMetadata(updated),
          ...buildEditLearningMetadata(updated.originalContent, updated.content, updated.topic || undefined),
          preferenceHint: editSummary.preferenceHints[0] || null,
          preferenceHints: editSummary.preferenceHints.join('\n') || null,
          draftExperimentId: updated.draftExperimentId ?? null,
          creativeLane: updated.creativeLane ?? null,
          experimentHoldout: updated.experimentHoldout === true,
          timeToApprovalMins: Math.round((Date.now() - new Date(tweet.createdAt).getTime()) / 60000),
        }),
      });
    } else {
      await addLearningSignal(id, {
        tweetId: tweet.id,
        signalType: 'approved_without_edit',
        surface: tweet.type === 'reply' ? 'mentions' : tweet.status === 'preview' ? 'setup' : 'queue',
        rewardDelta: 0.85,
        metadata: metadataWithStyleMode(updated, {
          ...buildGenerationLearningMetadata(updated),
          draftExperimentId: updated.draftExperimentId ?? null,
          creativeLane: updated.creativeLane ?? null,
          experimentHoldout: updated.experimentHoldout === true,
          timeToApprovalMins: Math.round((Date.now() - new Date(tweet.createdAt).getTime()) / 60000),
        }),
      });
    }
  }

  if (status === 'posted' && tweet.status !== 'posted') {
    if ((updated.editCount ?? 0) > 0 && updated.originalContent && updated.originalContent !== updated.content) {
      const editSummary = summarizeEditDelta(updated.originalContent, updated.content);
      await addLearningSignal(id, {
        tweetId: tweet.id,
        xTweetId: updated.xTweetId || undefined,
        signalType: 'edited_before_post',
        surface: tweet.type === 'reply' ? 'mentions' : 'manual_post',
        rewardDelta: editSummary.rewardDelta,
        reason: editSummary.summary,
        metadata: metadataWithStyleMode(updated, {
          ...buildGenerationLearningMetadata(updated),
          ...buildEditLearningMetadata(updated.originalContent, updated.content, updated.topic || undefined),
          preferenceHint: editSummary.preferenceHints[0] || null,
          preferenceHints: editSummary.preferenceHints.join('\n') || null,
          draftExperimentId: updated.draftExperimentId ?? null,
          creativeLane: updated.creativeLane ?? null,
          experimentHoldout: updated.experimentHoldout === true,
          timeToApprovalMins: Math.round((Date.now() - new Date(tweet.createdAt).getTime()) / 60000),
        }),
      });
    }
    await addLearningSignal(id, updated.xTweetId
      ? {
          tweetId: tweet.id,
          xTweetId: updated.xTweetId,
          signalType: tweet.type === 'reply' ? 'reply_posted' : 'x_post_succeeded',
          surface: tweet.type === 'reply' ? 'mentions' : 'manual_post',
          rewardDelta: 0.7,
          metadata: metadataWithStyleMode(updated, {
            ...buildGenerationLearningMetadata(updated),
            confidenceScore: updated.confidenceScore ?? null,
            candidateScore: updated.candidateScore ?? null,
            generationMode: updated.generationMode ?? null,
            draftExperimentId: updated.draftExperimentId ?? null,
            creativeLane: updated.creativeLane ?? null,
            experimentHoldout: updated.experimentHoldout === true,
          }),
        }
      : {
          tweetId: tweet.id,
          signalType: 'approved_without_edit',
          surface: tweet.type === 'reply' ? 'mentions' : 'manual_post',
          rewardDelta: 0.45,
          reason: 'Marked as posted by operator without an X receipt.',
          metadata: metadataWithStyleMode(updated, {
            ...buildGenerationLearningMetadata(updated),
            operatorReportedPosted: true,
            draftExperimentId: updated.draftExperimentId ?? null,
            creativeLane: updated.creativeLane ?? null,
            experimentHoldout: updated.experimentHoldout === true,
          }),
        });
  }

  if (deletionReason !== undefined && tweet.status === 'deleted_from_x') {
    const trimmedReason = typeof deletionReason === 'string' ? deletionReason.trim() : '';
    const alreadyRecorded = Boolean(tweet.deletionReason && tweet.deletionReason.trim() === trimmedReason);
    if (trimmedReason && trimmedReason !== 'skipped' && !alreadyRecorded) {
      const tasteFeedback = classifyTasteFeedbackReason(trimmedReason, tweet.content, {
        voiceProfile: parseSoulMd(agent.name, agent.soulMd, agent.handle),
      });
      const reasonCode = inferQueueFeedbackReasonCode(trimmedReason);
      const stage = feedbackStage(reasonCode);
      const idea = tweet.pipelineVersion === 'v2' && tweet.ideaId
        ? (await getIdeaCandidates(id, 500)).find((candidate) => candidate.id === tweet.ideaId) || null
        : null;
      const semanticBlock = buildSemanticBlockFromQueueFeedback({
        tweet,
        idea,
        reasonCode,
        reason: trimmedReason,
        permanent: /do not regenerate|never (?:write|post|use|cover)/i.test(trimmedReason),
      });
      await saveFeedback(id, {
        tweetId: tweet.id,
        tweetText: tweet.content,
        topic: tweet.topic || null,
        format: tweet.format || null,
        rating: 'down',
        generatedAt: new Date().toISOString(),
        reason: trimmedReason,
        intentSummary: trimmedReason,
        source: 'queue_delete',
        userProvidedReason: true,
        reasonCode,
        blockScope: semanticBlock?.scope || null,
        permanentBlock: semanticBlock?.permanent || false,
        semanticKey: semanticBlock?.semanticKey || null,
      });
      await addLearningSignal(id, {
        tweetId: tweet.id,
        xTweetId: tweet.xTweetId || undefined,
        signalType: 'deleted_from_x',
        surface: 'queue',
        rewardDelta: -0.95,
        reason: trimmedReason,
        metadata: metadataWithStyleMode(tweet, {
          ...buildGenerationLearningMetadata(tweet),
          ...tasteFeedback.metadata,
          userProvidedReason: true,
          feedbackReasonCode: reasonCode,
          feedbackStage: stage,
          feedbackBlockScope: semanticBlock?.scope || null,
          feedbackPermanent: semanticBlock?.permanent || false,
          feedbackSemanticKey: semanticBlock?.semanticKey || null,
          draftExperimentId: tweet.draftExperimentId ?? null,
          creativeLane: tweet.creativeLane ?? null,
          experimentHoldout: tweet.experimentHoldout === true,
        }),
      });
      if (semanticBlock) await addSemanticBlock(id, semanticBlock);
      await recordV2CandidateOutcomeForTweet(tweet, 'deleted', [`feedback:${reasonCode}`], {
        updateIdea: stage !== 'writing' || semanticBlock?.scope !== 'copy',
      });
    }
    // Skipping dismisses the explanation prompt. It supplies no editorial
    // evidence and must not replace the verified removal signal with a guess.
  }

  return updated;
}

export interface DeleteQueuedTweetResult {
  success: true;
  archived?: boolean;
  feedbackSource: 'user' | 'inferred';
  intentSummary: string;
  reasonCode: QueueFeedbackReasonCode;
  blockScope: FeedbackBlockScope | null;
  permanentBlock: boolean;
}

export async function deleteAgentQueuedTweet(
  context: { agent: Agent },
  tweetId: string,
  input: QueueDeleteRequest,
): Promise<DeleteQueuedTweetResult> {
  const { agent } = context;
  const id = String(agent.id);
  const tweet = await getTweet(String(tweetId));
  if (!tweet || String(tweet.agentId) !== id) {
    throw new QueueMutationError('Tweet not found', 404);
  }
  if (tweet.status === 'posted' || Boolean(tweet.xTweetId)) {
    throw new QueueMutationError(
      'Cannot delete or archive an already-posted tweet from the queue.',
      409,
      'tweet_already_posted',
    );
  }

  const userReason = input.reason || '';
  if (input.softArchive === true) {
    const archiveReason = userReason || 'Soft-archived by operator without negative learning signal';
    await updateTweet(tweetId, {
      status: 'draft',
      preQuarantineStatus: tweet.status === 'quarantined' ? tweet.preQuarantineStatus : tweet.status,
      quarantinedAt: new Date().toISOString(),
      quarantineReason: archiveReason,
    });
    return {
      success: true,
      archived: true,
      feedbackSource: userReason ? 'user' : 'inferred',
      intentSummary: archiveReason,
      reasonCode: 'other',
      blockScope: null,
      permanentBlock: false,
    };
  }

  const structuredOption = input.reasonCode
    ? QUEUE_FEEDBACK_OPTIONS.find((option) => option.code === input.reasonCode)
    : null;
  const intentSummary = userReason
    || structuredOption?.description
    || await inferDeleteIntent({
      agentId: id,
      agentName: agent.name,
      soulMd: agent.soulMd,
      tweetText: tweet.content,
    });
  const reasonCode = input.reasonCode || inferQueueFeedbackReasonCode(intentSummary);
  const stage = feedbackStage(reasonCode);
  const userProvidedFeedback = Boolean(userReason || input.reasonCode);
  const tasteFeedback = classifyTasteFeedbackReason(intentSummary, tweet.content, {
    voiceProfile: parseSoulMd(agent.name, agent.soulMd, agent.handle),
  });
  const idea = tweet.pipelineVersion === 'v2' && tweet.ideaId
    ? (await getIdeaCandidates(id, 500)).find((candidate) => candidate.id === tweet.ideaId) || null
    : null;
  const semanticBlock = buildSemanticBlockFromQueueFeedback({
    tweet,
    idea,
    reasonCode,
    reason: intentSummary,
    requestedScope: input.blockScope,
    permanent: input.permanent,
  });

  await saveFeedback(id, {
    tweetId: tweet.id,
    tweetText: tweet.content,
    topic: tweet.topic || null,
    format: tweet.format || null,
    rating: 'down',
    generatedAt: new Date().toISOString(),
    reason: userReason || undefined,
    intentSummary,
    source: 'queue_delete',
    userProvidedReason: userProvidedFeedback,
    reasonCode,
    blockScope: semanticBlock?.scope || null,
    permanentBlock: semanticBlock?.permanent || false,
    semanticKey: semanticBlock?.semanticKey || null,
  });
  await addLearningSignal(id, {
    tweetId: tweet.id,
    signalType: 'deleted_from_queue',
    surface: tweet.type === 'reply' ? 'mentions' : 'queue',
    rewardDelta: -0.75,
    reason: intentSummary,
    inferred: !userProvidedFeedback,
    metadata: metadataWithStyleMode(tweet, {
      ...buildGenerationLearningMetadata(tweet),
      ...tasteFeedback.metadata,
      userProvidedReason: userProvidedFeedback,
      feedbackReasonCode: reasonCode,
      feedbackStage: stage,
      feedbackBlockScope: semanticBlock?.scope || null,
      feedbackPermanent: semanticBlock?.permanent || false,
      feedbackSemanticKey: semanticBlock?.semanticKey || null,
      pipelineVersion: tweet.pipelineVersion || null,
      generationRunId: tweet.generationRunId || null,
      storyClusterId: tweet.storyClusterId || null,
      ideaId: tweet.ideaId || null,
      draftCandidateId: tweet.draftCandidateId || null,
      draftExperimentId: tweet.draftExperimentId ?? null,
      creativeLane: tweet.creativeLane ?? null,
      experimentHoldout: tweet.experimentHoldout === true,
    }),
  });

  if (semanticBlock) await addSemanticBlock(id, semanticBlock);
  await recordV2CandidateOutcomeForTweet(tweet, 'deleted', [`feedback:${reasonCode}`], {
    updateIdea: stage !== 'writing' || semanticBlock?.scope !== 'copy',
  });
  await deleteTweet(tweetId);

  return {
    success: true,
    feedbackSource: userProvidedFeedback ? 'user' : 'inferred',
    intentSummary,
    reasonCode,
    blockScope: semanticBlock?.scope || null,
    permanentBlock: semanticBlock?.permanent || false,
  };
}
