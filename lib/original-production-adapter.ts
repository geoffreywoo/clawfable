import { premiseSelectionScore } from './editorial-selection-score';
import { buildOriginalPremiseJudgePrompt, matchesPremiseSteering } from './original-premise-judgment';
import { hasConcreteConsequence } from './editorial-specificity';
import {
  activeAiModelPolicy,
  getModelChainForTask,
  resolveTournamentBlindCriticTarget,
  resolveTournamentIdeationTargets,
  resolveTournamentWriterTargets,
  TOURNAMENT_ROUTING_POLICY,
  usesTournamentRouting,
  withOriginalModelPolicy,
  type AiModelTarget,
} from './ai';
import { textCalibratorSignals } from './outcome-calibrator';
import type { TweetPerformance } from './types';
import { loadEditorialPerformance, observedEditorialExamples, editorialExamplesForTopic, buildCriticCalibrationFlops } from './editorial-performance';
import { buildOriginalAudienceStudy, freezeAudienceLearning, type AudienceStudy } from './original-audience';
import { selectionEvidence } from './audience-ranking';
import { rankActiveDynamicSeeds } from './seed-synthesis';
import { isPrescriptiveDraft, recentOriginalShapeContents } from './shape-signature';
import { ORIGINAL_PRODUCTION_VERSION, ORIGINAL_EDITORIAL_POLICY_VERSION, ORIGINAL_EDITORIAL_CRITIC_VERSION } from './original-editorial-policy';
import {
  buildGenerationBriefsV2, rankOriginalSubjects, selectContinuousTournamentWinner, normalizeIdeaCandidatesV2, originalIdeaCues,
  normalizeDraftContentV2, preflightDraft, qualifyOriginalDrafts,
  sourceDocumentsForBrief, getGenerationPolicyVersions, countRejections, finalizeTrace, isStoryEditoriallyQualifiedV2,
  type GenerateTweetBatchV2Input, type GenerationBriefV2, type DraftEvaluation,
} from './generation-v2';
import { runOriginalProduction } from './original-production';
import { alternateReviewCounts, runOriginalModelStage, type OriginalModelOptions } from './original-model-stage';
import { hasOriginalModelJudgment, ORIGINAL_PAID_RECOVERY_KEY, type OriginalPaidRecovery } from './original-paid-recovery';
import { MIN_ORIGINAL_VOICE_EXAMPLES, SUPPORTED_ORIGINAL_CONTEXT_VERSIONS, EditorialContextError, buildOriginalEditorialContext, contextForOriginalMode, type OriginalEditorialContext } from './original-editorial-context';
import { buildOriginalIdeationPrompt, buildOriginalWritingPrompt, originalTakeMode } from './original-prompts';
import { buildSubjectPacket } from './subject-packet';
import { isCurrentSourceEvidence } from './source-validity';
import { getRecentEditorialComparisons } from './editorial-comparison';
import { getOwnerAuthorshipAttestation } from './owner-authorship';
import { corpusVoiceReferenceRows, selectOriginalProductionVoiceExamples } from './original-voice-selection';
import {
  getResearchAgenda, getSourceDocuments, getStoryClusters, getSemanticBlocks, getIdeaCandidates, getDynamicIdeaSeeds,
  getDraftCandidates, getTweets, getVoiceCorpusSnapshot, resetReadCache, saveGenerationRun, upsertIdeaCandidates, upsertDraftCandidates,
} from './kv-storage';
import { aiSpendContext, AiBudgetError, GEOFFREY_DAILY_AI_LIMIT_USD, GENERATION_RUN_LIMIT_USD, releaseAiCompletionHold } from './ai-budget';
import { normalizeCandidateDisposition } from './candidate-disposition';
import { jobFingerprint, queuedOriginalSiblingIds } from './generation-job';
import { recoverOpinionPremises, standaloneRecoveredDecision, type RecoveryResponse } from './premise-recovery';
import { TopicTrialSession } from './topic-trial-session';
import { stableResearchId } from './research-utils';
import type { DraftCandidate, IdeaCandidate, GenerationModelCallTrace, GenerationRunTrace, SemanticBlock, SourceDocument } from './types';
import type { RankedPublishingCandidate } from './publishing-candidate';
import { compareQueueChallenge } from './queue-challenge';
import { activeEditorialSteering, claimEditorialSteeringForJob, completeEditorialSteeringJob, type EditorialSteeringGuidance } from './editorial-steering';
import { selectApprovedEditExamples } from './learning-loop';
import { quarantinedReturnIds, returnLanePause, type BriefFailure } from './original-subject-rotation';
import { buildOriginalRepetitionContext } from './original-repetition';
import { buildEditorialTopicOutcomeLearning, editorialTopicOutcomePriorFor, type EditorialTopicOutcomeLearning } from './editorial-topic-learning';
import { buildProductionVoiceStylePreferences, resolveAgentBlogWritingGuide } from './blog-writing-guide';

export { ORIGINAL_PRODUCTION_VERSION };
type Subject = GenerationBriefV2 & { editorialContext: OriginalEditorialContext };
function parseArray(text: string, field: string): Array<Record<string, any>> {
  try {
    const values = JSON.parse(text)?.[field];
    if (Array.isArray(values) && values.every(row => row && typeof row === 'object' && !Array.isArray(row))) return values;
  } catch { /* Keep malformed paid output pending without buying another call. */ }
  throw new Error('malformed_output');
}

/** Validate the live evidence, not merely the once-valid job snapshot. */
export function validateOriginalSubjects(subjects: GenerationBriefV2[], frozen: SourceDocument[], current: SourceDocument[], now = Date.now(), selectedIdea?: Pick<IdeaCandidate, 'briefId'>) {
  const required = selectedIdea ? subjects.filter(subject => subject.id === selectedIdea.briefId) : subjects;
  if (selectedIdea && required.length !== 1) throw new Error('stale_evidence');
  for (const subject of required) {
    if (!subject.subjectPacket || !(Date.parse(subject.subjectPacket.expiresAt) > now)) throw new Error('subject_expired');
    for (const id of subject.sourceDocumentIds) {
      const original = frozen.find(source => source.id === id), live = current.find(source => source.id === id);
      if (!original || !live || !isCurrentSourceEvidence(live, now) || live.contentHash !== original.contentHash) throw new Error('stale_evidence');
    }
  }
}

const bounded = (v: number | undefined, fallback = .5) => Number.isFinite(v) ? Math.max(0, Math.min(1, v!)) : fallback;

/** Preserve the generator's vote and the independent allocation evidence on each idea. */
export function rankOriginalPremises(ideas: IdeaCandidate[], subjects: Subject[], learning?: EditorialTopicOutcomeLearning | null,
  preferredTopic?: string | null, comparison?: { scores: Map<string, number>; provider: 'openai' | 'anthropic' | 'google'; model: string }) {
  const topicKey = (s: string) => s.trim().toLowerCase();
  return ideas.map(idea => {
    const brief = subjects.find(row => row.id === idea.briefId);
    const thought = idea.publicMove || idea.claim;
    const topic = topicKey(brief?.topic || idea.topic);
    const aligned = Boolean(brief?.ownerSteeringId || (preferredTopic && topicKey(preferredTopic) === topic)
      || brief?.editorialContext.editorialSteering?.some(rule => matchesPremiseSteering(rule, topic, idea.id)));
    const prior = editorialTopicOutcomePriorFor(learning, brief?.topic || idea.topic) ?? brief?.topicOutcomeLearning;
    const shape = textCalibratorSignals(thought, idea.takeMode);
    const generator = bounded(idea.generatorRankScore, 0);
    const novelty = .8 * bounded(idea.noveltyScore) + .1 + .1 * Number(shape.boldPosture);
    const consequence = .65 * bounded(idea.identityScore) + .35 * Number(hasConcreteConsequence(thought));
    const topicP90 = .1 + (bounded(prior?.breakoutRate, .1) - .1) * bounded(prior?.confidence, 0);
    const steering = Number(aligned);
    const prescriptivePenalty = isPrescriptiveDraft(thought) ? .10 : 0;
    const diagnosticPenalty = .05 * Math.min(3, idea.diagnosticCodes?.length || 0);
    const freshSourceBoost = brief?.evidenceMode === 'verified_source' && brief.sourceDocumentIds.length > 0
      ? .08 * bounded(brief.freshnessScore, .5) : 0;
    const vote = comparison?.scores.get(idea.id);
    const features = { generator, novelty, consequence, steering, topicP90, prescriptivePenalty, diagnosticPenalty,
      freshSourceBoost, ...(vote !== undefined ? { comparison: vote, comparisonProvider: comparison!.provider, comparisonModel: comparison!.model } : {}) };
    const evidence = selectionEvidence(thought, 'premise', brief?.editorialContext?.ownerComparisons);
    const ranking = evidence ? { ...features, selectionEvidence: evidence, baseScore: premiseSelectionScore(features) } : features;
    return { ...idea, premiseRanking: { ...ranking, score: premiseSelectionScore(ranking) } };
  }).sort((a, b) => b.premiseRanking.score - a.premiseRanking.score || b.identityScore - a.identityScore || a.id.localeCompare(b.id));
}

/** Pin routing across cron leases so a rollout cannot repurchase a partially completed tournament. */
export async function generateOriginalProduction(input: GenerateTweetBatchV2Input): Promise<RankedPublishingCandidate[]> {
  const session = input.jobSession;
  if (!session) throw new Error('generation_session_required');
  const saved = session.job.checkpoints.originalRoutingPolicy;
  const current = activeAiModelPolicy();
  const policy = typeof saved === 'string' ? saved
    : session.job.checkpoints.originalProductionVersion && current === TOURNAMENT_ROUTING_POLICY ? '' : current;
  return withOriginalModelPolicy(policy, () => executeOriginalProduction(input));
}

async function executeOriginalProduction(input: GenerateTweetBatchV2Input): Promise<RankedPublishingCandidate[]> {
  const session = input.jobSession!;
  const trial = session instanceof TopicTrialSession ? session : undefined;
  if (trial && (input.mode !== 'preview' || input.persistArtifacts !== false || !input.spendContext?.evaluation
    || input.spendContext.operation !== 'evaluation' || input.queueChallenge || !trial.job.checkpoints.subjects_ready))
    throw new Error('invalid_topic_evaluation');
  const startedAt = Date.now(), deadlineAt = startedAt + (trial ? 680_000 : 240_000);
  const runId = session.job.id;
  const commit = process.env.VERCEL_GIT_COMMIT_SHA || '';
  const build = /^[a-f0-9]{40}$/.test(commit) ? commit.slice(0, 12) : 'unknown';
  const previousBuild = session.job.checkpoints.editorialRelease;
  const editorialRelease = (previousBuild && previousBuild !== build)
    || (!previousBuild && session.job.checkpoints.originalProductionVersion) ? 'mixed' : build;
  const continuous = input.agentId === '13' && input.durableGeneration === true;
  const tournament = continuous && usesTournamentRouting();
  let writers: AiModelTarget[] = [];
  const hasBlindCriticForRun = () => Boolean(
    tournament
    && resolveTournamentBlindCriticTarget(
      (writers.length ? writers : resolveTournamentWriterTargets(runId)).map(writer => writer.provider),
    ),
  );
  const previousSelectedIdeas = (session.job.checkpoints.selectedIdeas as string[] | undefined) || [];
  const previousSelectedIdea = previousSelectedIdeas[0];
  const hasSavedRepetitionContext = Boolean(previousSelectedIdea) && (
    Object.prototype.hasOwnProperty.call(session.job.checkpoints, `repetition_context:${previousSelectedIdea}`)
    || Object.prototype.hasOwnProperty.call(session.job.checkpoints, `repetition_context:${previousSelectedIdeas.join('+')}`)
    || Object.keys(session.job.checkpoints).some(
      key => key.startsWith(`repetition_context:${previousSelectedIdea}+`)
        || key.startsWith(`repetition_context:${previousSelectedIdea}:`),
    )
  );
  // An old dispatched judgment may have an unresolved provider commitment or a
  // saved raw response. Its request must replay exactly, without added history.
  const legacyPendingJudgmentIdea = session.job.stage === 'copy_judgment'
    && previousSelectedIdeas.length === 1
    && previousSelectedIdea
    && !hasSavedRepetitionContext
    ? previousSelectedIdea : null;
  const policy = continuous ? { qualityPolicyVersion: ORIGINAL_EDITORIAL_POLICY_VERSION, finalCriticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION } : getGenerationPolicyVersions(input.voiceProfile, 'original');
  let ideas: IdeaCandidate[] = [], drafts: DraftCandidate[] = [];
  let trace: GenerationRunTrace = {
    schemaVersion: 2, id: runId, agentId: input.agentId, pipelineVersion: 'v2', editorialRelease,
    generationPolicyVersion: tournament ? TOURNAMENT_ROUTING_POLICY : ORIGINAL_PRODUCTION_VERSION, qualityPolicyVersion: policy.qualityPolicyVersion,
    voiceCorpusVersion: input.learnings?.voiceCorpus?.snapshotId || null, mode: input.mode || 'live', surface: 'original',
    triggerId: input.triggerId || null, idempotencyKey: input.idempotencyKey || null, parentIdeaId: null, parentDraftId: null,
    entitlement: input.entitlement || null, requestedCount: input.count, outcomeCode: null, inputFingerprint: null,
    sourceDocumentIds: [], storyClusterIds: [], ideaCandidateIds: [], draftCandidateIds: [], selectedDraftIds: [],
    stageCounts: { budgetedCount: 1 }, rejectionCounts: {}, modelCalls: [], totalInputTokens: 0, totalOutputTokens: 0,
    estimatedCostUsd: null, startedAt: new Date(startedAt).toISOString(), completedAt: null, durationMs: null, status: 'running', error: null,
  };
  const record = async () => {
    // Derive membership from what was actually frozen, including failed runs.
    // A release or retry must never assign an old paid checkpoint retroactively.
    const frozen = session.job.checkpoints.subjects_ready;
    if (trace.mode === 'live' && Array.isArray(frozen)) {
      const arm = (frozen as Subject[]).find(s => s.editorialContext?.audienceLearning?.decisionTrial)
        ?.editorialContext.audienceLearning?.decisionTrial;
      if (arm) trace.decisionTrial = arm;
    }
    trace.modelCalls = structuredClone(session.job.checkpoints.callHistory as GenerationModelCallTrace[] || []);
    trace.ideaCandidateIds = ideas.map(idea => idea.id);
    trace.draftCandidateIds = drafts.map(draft => draft.id);
    trace.rejectionCounts = countRejections(ideas, drafts);
    trace.stageCounts = { ...trace.stageCounts, ideasGenerated: ideas.length, ideasEligible: ideas.filter(i => i.status !== 'rejected').length,
      premiseRecoveryAttempts: ideas.filter(i => i.premiseRecovery).length,
      premisesRecovered: ideas.filter(i => i.premiseRecovery?.outcome === 'recovered').length,
      ideasSelected: ideas.filter(i => i.status === 'selected').length, draftsGenerated: drafts.length,
      draftsSelected: trace.selectedDraftIds.length, ideaGenerationCalls: trace.modelCalls.filter(c => c.stage === 'idea_generation').length,
      ideaJudgmentCalls: trace.modelCalls.filter(c => c.stage === 'idea_judgment').length, writingCalls: trace.modelCalls.filter(c => c.stage === 'tweet_writing').length,
      finalJudgmentCalls: trace.modelCalls.filter(c => c.stage === 'copy_judgment').length, ...alternateReviewCounts(session.job.checkpoints) };
    if (trace.status !== 'running') trace = finalizeTrace(trace);
    input.onArtifacts?.({ ideas, drafts }); input.onTrace?.(trace);
    if (!trial) await saveGenerationRun(input.agentId, trace);
  };
  const call = async (stage: GenerationModelCallTrace['stage'], options: OriginalModelOptions, alternateReview = false) => runOriginalModelStage({
    session, stage, options, deadlineAt, alternateReview,
    spendContext: { ...aiSpendContext(input.agentId, 'generation', runId, GENERATION_RUN_LIMIT_USD), ...input.spendContext,
      ...(tournament ? { dailyLimitUsd: Math.min(input.spendContext?.dailyLimitUsd ?? GEOFFREY_DAILY_AI_LIMIT_USD, GEOFFREY_DAILY_AI_LIMIT_USD) } : {}),
      downstreamReserveUsd: stage === 'idea_generation' || stage === 'idea_judgment' ? (tournament ? 1.65 : 1.1)
        : stage === 'tweet_writing' ? (hasBlindCriticForRun() ? 1.2 : tournament ? .9 : .3) : 0 },
  });
  // Isolate the unchanged production decision policy behind one adapter. It
  // cannot retry, purchase rewrites, or silently switch to the candidate policy.
  const assessmentInput: GenerateTweetBatchV2Input = { ...input, count: 1,
    ...(continuous ? { originalEditorialPolicy: ORIGINAL_EDITORIAL_POLICY_VERSION } : {}),
    originalModelCall: async (stage, options, _calls, role) => call(stage, { ...options, timeoutMs: trial ? 180_000 : 90_000 }, role === 'alternate_review'),
  };
  await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, originalProductionVersion: ORIGINAL_PRODUCTION_VERSION,
    originalRoutingPolicy: activeAiModelPolicy(), editorialRelease } }));
  try {
    if (input.entitlement?.eligible !== true) throw new Error('payment_required');
    if (input.learnings?.voiceCorpus?.active !== true) throw new Error('voice_not_ready');
    if (input.count <= 0) { trace.status = 'empty'; trace.outcomeCode = 'no_qualified_context'; await record(); return []; }
    if (continuous) {
      const outcomeCalibrator = await session.checkpoint('outcome_calibrator', async () => input.learnings?.outcomeCalibrator ?? null);
      assessmentInput.learnings = { ...input.learnings!, outcomeCalibrator: outcomeCalibrator || undefined };
    }
    const context = await session.checkpoint('context', () => Promise.all([
      getSourceDocuments(input.agentId, 300), getStoryClusters(input.agentId, 200), Promise.resolve([] as SemanticBlock[]),
      getIdeaCandidates(input.agentId, 300), getDynamicIdeaSeeds(input.agentId),
    ]));
    const [documents, stories, , recentIdeas, rawSeeds] = context;
    const [liveTweets, blocks, knownDrafts] = trial ? [[], [], []] : await Promise.all([
      getTweets(input.agentId), getSemanticBlocks(input.agentId), getDraftCandidates(input.agentId, 1000),
    ]);
    const target = input.queueChallenge;
    const currentTweets = target ? liveTweets.filter(row => row.id !== target.tweetId) : liveTweets;
    input = { ...input, allTweets: currentTweets, recentPosts: [...new Set([
      ...currentTweets.filter(tweet => tweet.status === 'posted' || tweet.status === 'deleted_from_x').map(tweet => tweet.content),
      ...input.recentPosts.filter(text => !target || text !== target.content),
    ])] };
    assessmentInput.allTweets = input.allTweets; assessmentInput.recentPosts = input.recentPosts;
    const validate = async (subjects: Subject[], selectedIdea?: IdeaCandidate) => {
      validateOriginalSubjects(subjects, documents, trial ? [] : await getSourceDocuments(input.agentId, 300), Date.now(), selectedIdea);
      if (trial) return;
      const required = selectedIdea ? subjects.filter(subject => subject.id === selectedIdea.briefId) : subjects;
      const liveStories = await getStoryClusters(input.agentId, 200);
      if (required.some(subject => subject.storyClusterId && !liveStories.some(story => story.id === subject.storyClusterId && isStoryEditoriallyQualifiedV2(story) && !story.blockReason))) throw new Error('stale_evidence');
    };
    const prepareSubjects = async (briefs: GenerationBriefV2[], preservePackets = false, steering: EditorialSteeringGuidance[] = [],
      learning?: EditorialTopicOutcomeLearning | null, loadedPerformance?: TweetPerformance[]): Promise<Subject[]> => {
        const frozenContextFor = (brief: GenerationBriefV2) => {
          const context = (brief as Subject).editorialContext;
          return preservePackets && context && SUPPORTED_ORIGINAL_CONTEXT_VERSIONS.includes(context.contextVersion) ? context : null;
        };
        const needsExamples = briefs.some(brief => !frozenContextFor(brief));
        const [attestation, corpus, ownerComparisons] = needsExamples ? await Promise.all([
          getOwnerAuthorshipAttestation(input.agentId), getVoiceCorpusSnapshot(input.agentId),
          getRecentEditorialComparisons(input.agentId).catch(() => []),
        ]) : [null, null, []];
        const performance = needsExamples && (continuous || corpus?.entries)
          ? loadedPerformance ?? await loadEditorialPerformance(input.agentId).catch(() => []) : [];
        const references = input.learnings?.operatorVoiceReference;
        const referenceRows = corpusVoiceReferenceRows(corpus, performance,
          [...references?.pinnedExamples || [], ...references?.bestPerformers || [], ...references?.startupRegisterExamples || []]);
        const writingGuide = resolveAgentBlogWritingGuide(input.voiceProfile.accountHandle, input.learnings);
        const learnedStylePreferences = buildProductionVoiceStylePreferences({
          styleFingerprint: references?.styleFingerprint || input.learnings?.styleFingerprint,
          writingGuide,
        });
        const observed = continuous && performance.length ? observedEditorialExamples(performance, Date.now()) : null;
        let audience: AudienceStudy | null = null;
        if (observed && !preservePackets) {
          try {
            audience = buildOriginalAudienceStudy({ agentId: input.agentId, tweets: input.allTweets, performance, now: session.job.createdAt });
          } catch {
            // Optional coaching must never hold up recovery or require a new paid request.
            await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, audienceLearningUnavailable: true } }));
          }
        }
        return briefs.map(brief => {
          const subjectPacket = preservePackets ? structuredClone(brief.subjectPacket) : buildSubjectPacket(brief, documents, session.job.createdAt);
          if (!subjectPacket) throw new Error('stale_evidence');
          // A release must not retroactively coach already purchased copy. New
          // owner direction belongs to the next unfrozen subject selection.
          const frozenContext = frozenContextFor(brief);
          const study = brief.experimentHoldout ? null : audience;
          const subjectTexts = [brief.topic, brief.title, brief.summary];
          const voiceExamples = frozenContext ? [] : selectOriginalProductionVoiceExamples({
            agentId: input.agentId, references: referenceRows, tweets: input.allTweets, drafts: knownDrafts, attestation,
            seedRotationKey: runId, subjectTexts, audienceWinners: study?.winners,
          });
          const editorialContext = frozenContext ? structuredClone(frozenContext) : buildOriginalEditorialContext({ voiceProfile: input.voiceProfile, subject: subjectPacket,
            editorialTopic: brief.topic, priorWinningPostId: brief.priorWinningPostId,
            contentMode: brief.evidenceMode === 'operator_opinion' ? 'opinion' : 'observation',
            ownerGuidance: learnedStylePreferences, ownerComparisons,
            ...(observed ? editorialExamplesForTopic(observed, brief.topic) : {}),
            ...(brief.styleMode === 'shitpoast' ? { styleMode: brief.styleMode } : {}),
            voiceExamples, audienceLearning: freezeAudienceLearning(study, voiceExamples, subjectTexts, runId),
            recentOriginals: recentOriginalShapeContents(input.allTweets), previousPremises: input.recentPosts, portfolioCompanyContext: brief.portfolioCompanyContext,
            ...(observed ? { calibrationFlops: buildCriticCalibrationFlops(observed, brief.topic) } : {}),
            repetitionHistory: continuous ? buildOriginalRepetitionContext({ tweets: input.allTweets, performance, agentId: input.agentId, priorWinningPostId: brief.priorWinningPostId,
              query: [brief.topic, brief.title, brief.summary].filter(Boolean).join(' '), now: Date.now(),
              viralLikesThreshold: input.analysis?.engagementPatterns?.viralThreshold }) : undefined,
            verifiedEntityMentions: brief.verifiedEntityMentions, editorialSteering: steering,
            spreadEvidence: editorialTopicOutcomePriorFor(learning, brief.topic)?.spreadEvidence,
            acceptedEdits: selectApprovedEditExamples((input.signals || []).filter(signal =>
              !['edited_before_queue', 'edited_before_post', 'taste_calibration_edit'].includes(signal.signalType)
              || signal.metadata?.acceptedEdit === true && signal.metadata?.evaluationOnly !== true
                && signal.metadata?.reservedForEvaluation !== true && signal.metadata?.holdout !== true), brief.topic, 2) });
          const requiredAnchors = Math.max(1, Math.min(MIN_ORIGINAL_VOICE_EXAMPLES, input.learnings?.voiceCorpus?.minimumAnchorCount || MIN_ORIGINAL_VOICE_EXAMPLES));
          if (editorialContext.voiceExamples.length < requiredAnchors) throw new Error('voice_not_ready');
          return { ...brief, subjectPacket, editorialContext };
        });
    };
    const preflight = (draft: DraftCandidate, idea: IdeaCandidate, brief: Subject) => {
      return preflightDraft({ draft, idea, brief, documents: sourceDocumentsForBrief(brief, documents),
        anchors: brief.editorialContext.exampleRefs.map((e, i) => ({ id: e.id, content: brief.editorialContext.voiceExamples[i], topic: idea.topic })),
        input: assessmentInput, blocks });
    };
    const recovery = session.job.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery | undefined;
    if (recovery?.version === 1 && session.job.checkpoints.paidRecoveryPolicy !== session.job.policy
      && !session.job.checkpoints.ideas_ready && !session.job.checkpoints.subjects_ready) {
      const subjects: Subject[] = [];
      for (const frozen of recovery.subjects) {
        try {
          // Preserve original evidence clocks; one stale runner-up cannot discard
          // still-valid paid work on another subject.
          await validate([frozen as Subject]);
          subjects.push(...await prepareSubjects([frozen], true));
        } catch (error) {
          if (!['stale_evidence', 'subject_expired'].includes(error instanceof Error ? error.message : '')) throw error;
        }
      }
      const persisted = currentTweets.filter(tweet => ['queued', 'posted', 'deleted_from_x', 'draft'].includes(tweet.status));
      const persistedDraftIds = new Set(persisted.map(tweet => tweet.draftCandidateId).filter(Boolean));
      // A worker can persist a winner and crash before queue acknowledgement.
      // Recover the reservation before removing the winner from normalization.
      const committed = persisted.filter(tweet => tweet.type === 'original' && tweet.status !== 'draft'
        && !(tweet.status === 'queued' && tweet.quarantinedAt));
      const winners = new Set([...(session.job.checkpoints.queuedIdeas as string[] || []),
        ...committed.map(tweet => tweet.ideaId).filter(Boolean)]);
      const committedDrafts = new Set(committed.map(tweet => tweet.draftCandidateId).filter(Boolean));
      for (const entry of recovery.entries) {
        if (entry.drafts.some(row => committedDrafts.has(row.draft.id))) winners.add(entry.idea.id);
      }
      const excluded = new Set([...recovery.excludedIdeaIds, ...winners,
        ...(input.durableGeneration ? queuedOriginalSiblingIds(recovery.ideas, winners) : []),
        ...persisted.map(tweet => tweet.ideaId).filter(Boolean),
        ...knownDrafts.filter(draft => ['rejected', 'selected', 'reserve'].includes(draft.status)
          && hasOriginalModelJudgment(draft)).map(draft => draft.ideaId)]);
      for (const entry of recovery.entries) {
        if (entry.drafts.some(row => persistedDraftIds.has(row.draft.id) || hasOriginalModelJudgment(row.draft))
          || entry.assessment?.drafts.some(row => hasOriginalModelJudgment(row.draft))) excluded.add(entry.idea.id);
      }
      const retained = recovery.ideas.filter(idea => !excluded.has(idea.id) && subjects.some(subject => subject.id === idea.briefId));
      const normalized = normalizeIdeaCandidatesV2({ raw: retained.map(idea => ({ ...idea })), agentId: input.agentId, runId, briefs: subjects,
        voiceProfile: input.voiceProfile, recentPosts: input.recentPosts, blocks, documents, simpleContract: true,
        surface: 'original', now: new Date(session.job.createdAt).toISOString() });
      const recoveredIdeas = normalized.flatMap(idea => {
        const previous = retained.filter(row => row.briefId === idea.briefId && row.publicMove === idea.publicMove);
        return previous.length === 1 ? [{ ...idea, id: previous[0].id, supportingReasoning: previous[0].supportingReasoning,
          ...(previous[0].premiseRanking ? { premiseRanking: previous[0].premiseRanking } : {}),
          ...(previous[0].premiseRecovery ? { premiseRecovery: previous[0].premiseRecovery } : {}),
          generatorRankScore: previous[0].generatorRankScore }] : [];
      });
      const paidDrafts: Record<string, DraftEvaluation[]> = {}, recoveryIds: string[] = [];
      for (const entry of recovery.entries) {
        const idea = recoveredIdeas.find(row => row.id === entry.idea.id && row.status !== 'rejected');
        const subject = subjects.find(row => row.id === idea?.briefId);
        if (!idea || !subject) continue;
        const evaluations = entry.drafts.map(row => {
          const current = preflight({ ...structuredClone(row.draft), status: 'generated', rejectionCodes: [], failureCategory: undefined }, idea, subject);
          if (current.draft.content !== row.draft.content) throw new Error('frozen_copy_changed_by_preflight');
          return current;
        });
        if (!session.job.checkpoints[`drafts_ready:${idea.id}`]) paidDrafts[`drafts_ready:${idea.id}`] = evaluations;
        if (evaluations.some(row => row.draft.status !== 'rejected')) recoveryIds.push(idea.id);
      }
      // Seed the ordinary stages atomically. This is recovery of paid inputs,
      // never permission to reuse an old assessment or reset attempt history.
      await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, subjects_ready: subjects, briefs: subjects,
        ideas_ready: recoveredIdeas, ...paidDrafts, paidRecoveryIdeaIds: recoveryIds, paidRecoveryPolicy: job.policy,
        reserveIdeas: (job.checkpoints.reserveIdeas as string[] || []).filter(id => !excluded.has(id)),
        [ORIGINAL_PAID_RECOVERY_KEY]: { ...recovery, excludedIdeaIds: [...excluded] } } }));
    }
    const ideationTargets = tournament
      ? await session.checkpoint('tournament_ideation_targets', async () => resolveTournamentIdeationTargets(trial?.seed ?? runId))
      : [];
    writers = tournament ? await session.checkpoint('tournament_writer_targets', async () => resolveTournamentWriterTargets(trial?.seed ?? runId)) : [];
    const loadRepetitionContextForAssessment = async (
      ideasForContext: IdeaCandidate[],
      subjectsForContext: Subject[],
      evaluations: DraftEvaluation[],
      repetitionKey: string,
    ) => {
      const primaryIdea = ideasForContext[0];
      if (!continuous) return undefined;
      if (
        !Object.prototype.hasOwnProperty.call(session.job.checkpoints, repetitionKey)
        && ideasForContext.length === 1
        && legacyPendingJudgmentIdea === primaryIdea.id
      ) return undefined;
      return session.checkpoint(repetitionKey, async () => {
        // Paid generation can outlive a request-scoped history read. Only
        // a new comparison checkpoint refreshes; retries reuse its bytes.
        resetReadCache();
        const [tweets, performance] = trial ? [[], []] : await Promise.all([
          getTweets(input.agentId), loadEditorialPerformance(input.agentId),
        ]);
        const priorWinningPostIds = [...new Set(subjectsForContext.map(subject => subject.priorWinningPostId).filter((id): id is string => Boolean(id)))];
        const priorWinningPostId = priorWinningPostIds[0] ?? null;
        return buildOriginalRepetitionContext({
          tweets: target ? tweets.filter(row => row.id !== target.tweetId) : tweets,
          performance, agentId: input.agentId, priorWinningPostId, priorWinningPostIds,
          query: [...ideasForContext.map(item => item.publicMove || item.claim), ...evaluations.map(entry => entry.draft.content)].join('\n'),
          now: trial?.job.createdAt ?? Date.now(), viralLikesThreshold: input.analysis?.engagementPatterns?.viralThreshold,
        });
      });
    };
    const result = await runOriginalProduction<Subject, DraftEvaluation>({ session, deps: {
      tournamentWriters: writers,
      hasBlindThirdPartyCritic: Boolean(tournament && resolveTournamentBlindCriticTarget(writers.map(writer => writer.provider))),
      loadSubjects: async () => {
        if (trial) throw new Error('missing_trial_subject');
        const steering = await session.checkpoint('editorial_steering', async () => {
          if (target) return (await activeEditorialSteering(input.agentId)).filter(row => row.scope !== 'one_off');
          try { return await claimEditorialSteeringForJob(input.agentId, runId); }
          catch {
            // Optional coaching availability cannot disable an otherwise funded
            // worker. Preserve the gap explicitly instead of claiming it applied.
            await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, editorialSteeringUnavailable: true } }));
            return [] as EditorialSteeringGuidance[];
          }
        });
        // A bounded audience prior ranks existing owner topics. Freeze the
        // actual measurements before selection so a later metrics refresh
        // cannot change a paid job's subject allocation or prompt contract.
        const performance = await loadEditorialPerformance(input.agentId).catch(() => null);
        const agenda = await getResearchAgenda(input.agentId);
        const dynamicIdeaSeeds = rankActiveDynamicSeeds(rawSeeds, session.job.createdAt, input.voiceProfile, agenda?.blockedTopics);
        const topicOutcomeLearning = await session.checkpoint('topic_outcome_learning', async () => {
          try {
            if (!performance) throw new Error('performance_history_unavailable');
            return buildEditorialTopicOutcomeLearning({ tweets: input.allTweets,
              performance, now: Date.now() });
          } catch {
            // Optional outcome learning must not turn an available publishing
            // worker into a wait for analytics or another model call.
            await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, topicOutcomeLearningUnavailable: true } }));
            return null;
          }
        });
        const now = new Date();
        const priorBriefFailures = session.job.checkpoints.priorBriefFailures as BriefFailure[] || [];
        const priorReturnLanePauseAt = Number(session.job.checkpoints.priorReturnLanePauseAt || 0);
        const restedReturnIds = target ? [] : quarantinedReturnIds(input.allTweets, now.getTime());
        const relatedReturnRests = new Map<string, { tweetId:string; restedId:string; reason:string }>();
        const pause = !target && !input.requestedTopic
          ? returnLanePause(input.allTweets, priorBriefFailures, now.getTime(), priorReturnLanePauseAt) : undefined;
        const build = (requestedTopic?: string | null) => buildGenerationBriefsV2({ count: 1, requestedTopic, stories, documents,
          voiceProfile: input.voiceProfile, analysis: input.analysis, learnings: input.learnings, style: input.style,
          trending: input.trending, allTweets: input.allTweets, signals: input.signals, blocks, recentIdeas,
          priorBriefFailures, restedReturnIds, priorReturnLanePauseAt, now,
          onRelatedReturn: (tweetId, restedId, reason) => relatedReturnRests.set(tweetId, { tweetId, restedId, reason }),
          seedRotationKey: runId, dynamicIdeaSeeds, durable: true, topicOutcomeLearning, agentId: input.agentId, performance: performance || [] });
        const combined = target ? [target.brief] : rankOriginalSubjects(build, { runId, requestedTopic: input.requestedTopic, durable: true, steering,
          style: input.style, voiceProfile: input.voiceProfile });
        const subjects = await prepareSubjects(combined.slice(0, 2), Boolean(target), steering, topicOutcomeLearning, performance || []);
        const contextIds = [...new Set(subjects.flatMap(subject => subject.editorialContext.editorialSteering?.map(row => row.id) || []))];
        const topicSelectionId = subjects.find(subject => subject.ownerSteeringId)?.ownerSteeringId;
        // Existing receipt/status readers address this stable artifact name.
        await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, briefs: subjects,
          ...(restedReturnIds.length ? { restedReturnIds } : {}),
          ...(relatedReturnRests.size ? { relatedReturnRests: Array.from(relatedReturnRests.values()) } : {}),
          ...(pause ? { returnLanePause: pause } : {}),
          editorialSteeringUse: { contextIds, topicSelectionId: topicSelectionId || null,
            omittedIds: steering.filter(row => !contextIds.includes(row.id) && row.id !== topicSelectionId).map(row => row.id) } } }));
        return subjects;
      },
      validateSubjects: validate,
      ...(tournament ? { selectTournamentWinner: (pool: RankedPublishingCandidate[]) =>
        selectContinuousTournamentWinner(pool, assessmentInput.learnings?.outcomeCalibrator) } : {}),
      ideate: async subjects => {
        const prompt = buildOriginalIdeationPrompt(subjects.map(subject => ({
          briefId: subject.id, context: subject.editorialContext,
          ideaCues: originalIdeaCues(subject, subject.editorialContext.audienceLearning?.version === 'owner-outcomes-1'),
        })));
        const response = await call('idea_generation', {
          ...prompt,
          ...(ideationTargets.length ? { modelChain: ideationTargets } : {}),
          modelStack: input.modelStack,
          openAiReasoningEffort: 'medium',
          timeoutMs: 120_000,
          maxTokens: 2200,
          temperature: .8,
        });
        const raw = parseArray(response.text, 'ideas');
        if (!Array.isArray(raw) || raw.length !== subjects.length * 3
          || subjects.some(s => raw.filter(i => i.briefId === s.id && s.subjectPacket!.permittedModes.includes(i.contentMode) && Array.isArray(i.evidenceIds) && i.evidenceIds.every(id => s.sourceDocumentIds.includes(id))).length !== 3)) throw new Error('malformed_output');
        const normalize = (rows: Record<string, unknown>[]) => normalizeIdeaCandidatesV2({
          raw: rows, agentId: input.agentId, runId, briefs: subjects, voiceProfile: input.voiceProfile,
          recentPosts: input.recentPosts, blocks, documents, simpleContract: true,
          surface: 'original', now: new Date(session.job.createdAt).toISOString(),
        });
        const normalized = normalize(raw);
        // The original request is unchanged. Only a fresh, opted-in subject
        // can incur a single extra batch, before any comparison is purchased.
        const reviewed = await recoverOpinionPremises(raw, normalized, subjects, normalize, proposal =>
          session.checkpoint<RecoveryResponse>('opinion_recovery', async () => {
            try {
              const revision = await call('idea_generation', {
                ...proposal, modelStack: input.modelStack,
                modelChain: [{ provider: response.provider, model: response.model }],
                excludeProviders: (['openai', 'anthropic', 'google'] as const).filter(p => p !== response.provider),
                openAiReasoningEffort: 'low', timeoutMs: 45_000, maxTokens: 1400, temperature: .5,
              });
              return { proposals: parseArray(revision.text, 'proposals') };
            } catch (error) {
              // Freeze optional skips too. A resume must produce the same
              // premise pool and judge key. Unknown spend and lease errors
              // remain the responsibility of the durable worker.
              if (error instanceof AiBudgetError && error.code === 'budget_exhausted')
                return { proposals: [], skipped: 'budget_exhausted' };
              if (error instanceof Error && (error.message === 'malformed_output' || error.message === 'provider_attempts_exhausted'))
                return { proposals: [], skipped: error.message };
              // The optional call can time out while healthy ideas remain.
              // Keep its reservation and never dispatch it a second time.
              if (error instanceof Error && error.name === 'AiGenerationTimeoutError')
                return { proposals: [], skipped: 'timeout' };
              throw error;
            }
          }));
        const candidates = reviewed.map(idea => {
          if (idea.generatorRankScore !== undefined) return idea;
          const original = raw.find(row => row.briefId === idea.briefId && row.publicMove === idea.publicMove);
          return { ...idea, supportingReasoning: original?.supportingReasoning || '', generatorRankScore: Number.isFinite(original?.rankScore) ? original.rankScore : 0 };
        });
        const qualified = candidates.filter(row => row.status === 'generated');
        const learning = session.job.checkpoints.topic_outcome_learning as EditorialTopicOutcomeLearning | null;
        let comparison: Parameters<typeof rankOriginalPremises>[4];
        if (tournament && qualified.length >= 2) {
          try {
            const ideaJudgeChain = getModelChainForTask('idea_judgment', input.modelStack)
              .filter(target => target.provider !== response.provider);
            const ideaJudgeResponse = await call('idea_judgment', {
              ...buildOriginalPremiseJudgePrompt(subjects, qualified),
              ...(ideaJudgeChain.length > 0 ? { modelChain: ideaJudgeChain, excludeProviders: [response.provider] } : {}),
              modelStack: input.modelStack, openAiReasoningEffort: 'low', maxTokens: 640, timeoutMs: 40_000,
              jsonSchema: { type: 'object', additionalProperties: false, required: ['scores'], properties: { scores: { type: 'array',
                items: { type: 'object', additionalProperties: false, required: ['id', 'score'], properties: {
                  id: { type: 'string', enum: qualified.map(row => row.id) }, score: { type: 'number', minimum: 0, maximum: 1 },
                } } } } } });
            const rows = parseArray(ideaJudgeResponse.text, 'scores');
            const scores = new Map(rows.map(row => [row.id, row.score]));
            if (rows.length !== qualified.length || qualified.some(row => !Number.isFinite(scores.get(row.id))
              || scores.get(row.id) < 0 || scores.get(row.id) > 1)) throw new Error('malformed_output');
            comparison = { scores, provider: ideaJudgeResponse.provider, model: ideaJudgeResponse.providerModel || ideaJudgeResponse.model };
          } catch (error) {
            if (!(error instanceof AiBudgetError && error.code === 'budget_exhausted') && !(error instanceof Error && error.message === 'malformed_output')) throw error;
            await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, premiseComparisonSkipped: error.message } }));
          }
        }
        return rankOriginalPremises(candidates, subjects, learning, input.requestedTopic, comparison);
      },
      write: async (idea, subjects, slot = 0) => {
        const source = subjects.find(s => s.id === idea.briefId)!;
        await session.write(job => ({ ...job, experimentHoldout: source.experimentHoldout === true,
          checkpoints: { ...job.checkpoints, experimentHoldout: source.experimentHoldout === true, styleMode: source.styleMode || 'standard' } }));
        const prompt = buildOriginalWritingPrompt({ idea: { ...idea, contentMode: idea.contentMode || source.editorialContext.contentMode, publicMove: idea.publicMove || idea.claim }, context: contextForOriginalMode(source.editorialContext, idea.contentMode || source.editorialContext.contentMode) });
        const writer: AiModelTarget | undefined = writers[slot] || writers[0];
        const slot1Exclusion = Boolean(
          hasBlindCriticForRun() && slot === 1 && writers[0] && writer && writers[0].provider !== writer.provider,
        );
        const response = await call('tweet_writing', {
          ...prompt,
          ...(writer ? { modelChain: [writer] } : {}),
          ...(slot1Exclusion ? { excludeProviders: [writers[0].provider] } : {}),
          modelStack: input.modelStack, timeoutMs: 120_000, maxTokens: 2400, temperature: .8,
        });
        const raw = parseArray(response.text, 'drafts');
        if (!Array.isArray(raw) || raw.length !== 3 || raw.some(draft => draft.ideaId !== idea.id || typeof draft.content !== 'string' || draft.content.trim().length < 12)) throw new Error('malformed_output');
        let usedOpening = false;
        return raw.map((entry, index) => {
          const content = normalizeDraftContentV2(entry.content);
          const now = new Date(session.job.createdAt).toISOString();
          const draft: DraftCandidate = { schemaVersion: 2, id: tournament ? stableResearchId('draft', runId, idea.id, slot, response.provider, response.providerModel || response.model, index, content)
              : stableResearchId('draft', runId, idea.id, index, content),
            agentId: input.agentId, generationRunId: runId, surface: 'original', ideaId: idea.id, storyClusterId: idea.storyClusterId,
            experimentHoldout: source.experimentHoldout === true, styleMode: source.styleMode || 'standard',
            content, takeMode: originalTakeMode(entry.takeMode, idea.takeMode), format: entry.format || 'short', posture: entry.posture || `Variant ${index + 1}`,
            voiceAnchorIds: source.editorialContext.exampleRefs.map(e => e.id), evidenceIds: idea.evidenceIds,
            generationModelStack: input.modelStack, generationProvider: response.provider, generationModel: tournament ? response.providerModel || response.model : response.model,
            judgeProvider: null, judgeModel: null, judgeScore: null, mutationRound: 0, status: 'generated', rejectionCodes: [], createdAt: now, updatedAt: now };
          const checked = preflight({ ...draft }, idea, source);
          if (usedOpening || checked.draft.status !== 'rejected' || checked.draft.content !== content) return checked;
          const opening = standaloneRecoveredDecision(idea, content, checked.draft.rejectionCodes);
          if (!opening || raw.some(row => normalizeDraftContentV2(row.content) === opening)) return checked;
          // The paid response retains the full text. Give the excerpt a fresh
          // identity and preflight from scratch before independent review.
          const shortened = preflight({ ...draft, id: stableResearchId('draft', draft.id, opening), content: opening,
            deterministicRepairs: ['standalone_decision'] }, idea, source);
          if (shortened.draft.status === 'rejected' || shortened.draft.content !== opening) return checked;
          usedOpening = true;
          return shortened;
        });
      },
      assess: async (evaluations, idea, subjects, includeReserves, slot) => {
        const subject = subjects.find(row => row.id === idea.briefId)!;
        const originalEditorialContext = contextForOriginalMode(subject.editorialContext, idea.contentMode || subject.editorialContext.contentMode);
        const samePremiseWriter = slot === 1 && session.job.checkpoints[`tournament:${idea.id}`] === idea.id;
        const repetitionKey = `repetition_context:${idea.id}${samePremiseWriter ? ':second_writer' : ''}`;
        const originalRepetitionContext = await loadRepetitionContextForAssessment([idea], [subject], evaluations, repetitionKey);
        const selected = await qualifyOriginalDrafts({ evaluations, input: { ...assessmentInput, originalEditorialContext, includeTournamentReserves: includeReserves,
          ...(originalRepetitionContext ? { originalRepetitionContext } : {}) }, calls: [], blocks });
        if (evaluations.some(e => e.draft.rejectionCodes.includes('malformed_copy_judgment'))) throw new Error('malformed_output');
        if (evaluations.some(e => e.draft.rejectionCodes.includes('copy_judge_unavailable'))) throw new Error('copy_judgment_failed');
        return selected;
      },
      assessBlindTournament: async (evaluations, ideaOrIdeas, subjects) => {
        const activeIdeas = Array.isArray(ideaOrIdeas) ? ideaOrIdeas : [ideaOrIdeas];
        const primaryIdea = activeIdeas[0];
        const primarySubject = subjects.find(row => row.id === primaryIdea.briefId)!;
        const activeSubjects = [...new Map(
          activeIdeas
            .map(item => subjects.find(row => row.id === item.briefId))
            .filter((row): row is Subject => Boolean(row))
            .map(row => [row.id, row]),
        ).values()];
        const originalEditorialContext = contextForOriginalMode(primarySubject.editorialContext, primaryIdea.contentMode || primarySubject.editorialContext.contentMode);
        const repetitionKey = activeIdeas.length > 1
          ? `repetition_context:${activeIdeas.map(item => item.id).join('+')}`
          : `repetition_context:${primaryIdea.id}`;
        const originalRepetitionContext = await loadRepetitionContextForAssessment(
          activeIdeas,
          activeSubjects.length ? activeSubjects : [primarySubject],
          evaluations,
          repetitionKey,
        );
        const selected = await qualifyOriginalDrafts({
          evaluations,
          input: {
            ...assessmentInput,
            originalEditorialContext,
            includeTournamentReserves: true,
            ...(originalRepetitionContext ? { originalRepetitionContext } : {}),
          },
          calls: [],
          blocks,
        });
        if (evaluations.some(e => e.draft.rejectionCodes.includes('malformed_copy_judgment'))) throw new Error('malformed_output');
        if (evaluations.some(e => e.draft.rejectionCodes.includes('copy_judge_unavailable'))) throw new Error('copy_judgment_failed');
        return selected;
      },
      persistIdeas: async values => {
        ideas = values.map(normalizeCandidateDisposition);
        if (!trial) await upsertIdeaCandidates(input.agentId, ideas);
        await record();
      },
      persistDrafts: async values => {
        drafts = values.map(normalizeCandidateDisposition);
        if (!trial) await upsertDraftCandidates(input.agentId, drafts);
        await record();
      },
    } });
    const selectedIdeaId = result.selected[0]?.ideaId || (session.job.checkpoints.selectedIdeas as string[] || [])[0];
    const selectedIdea = result.ideas.find(idea => idea.id === selectedIdeaId);
    if (selectedIdea) {
      session.selectedOriginalIdeaId = selectedIdea.id;
      await validate(result.subjects, selectedIdea);
      if (tournament && result.selected.length) {
        const winner = result.subjects.find(row => row.id === selectedIdea.briefId)!;
        await session.write(job => ({ ...job, experimentHoldout: winner.experimentHoldout === true, checkpoints: {
          ...job.checkpoints, experimentHoldout: winner.experimentHoldout === true, styleMode: winner.styleMode || 'standard',
        } }));
      }
    }
    if (target && result.selected.length) {
      if (target.runId !== runId || result.subjects.length !== 1 || result.subjects[0].id !== target.brief.id)
        throw new Error('challenge_subject_mismatch');
      const chosen = result.selected[0];
      await session.checkpoint('queue_verdict', () => compareQueueChallenge(
        target, chosen, result.subjects[0].editorialContext, options => call('copy_judgment', options),
      ));
    }
    trace.sourceDocumentIds = [...new Set(result.subjects.flatMap(s => s.sourceDocumentIds))];
    trace.storyClusterIds = result.subjects.flatMap(s => s.storyClusterId ? [s.storyClusterId] : []);
    trace.inputFingerprint = jobFingerprint(result.subjects);
    trace.stageCounts.briefs = result.subjects.length;
    trace.selectedDraftIds = result.selected.flatMap(c => c.draftCandidateId ? [c.draftCandidateId] : []);
    trace.status = result.selected.length ? 'completed' : 'empty'; trace.outcomeCode = result.outcome;
    await record();
    if (!trial && (session.job.checkpoints.editorial_steering as EditorialSteeringGuidance[] | undefined)?.some(row => row.scope === 'one_off')
      && (result.selected.length || ['quality_empty', 'no_qualified_context'].includes(result.outcome))) {
      try {
        await completeEditorialSteeringJob(input.agentId, runId);
        if (session.job.checkpoints.editorialSteeringCompletionPending)
          await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, editorialSteeringCompletionPending: false } }));
      } catch {
        // The exact paid assessment remains valid when optional learning
        // bookkeeping is unavailable. Same-job replay retries this idempotently.
        await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, editorialSteeringCompletionPending: true } })).catch(() => undefined);
      }
    }
    return result.selected;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'provider_failure';
    trace.status = 'failed'; trace.error = reason;
    trace.outcomeCode = error instanceof EditorialContextError
      ? error.code
      : ['payment_required', 'voice_not_ready', 'budget_exhausted', 'budget_unavailable', 'run_deadline', 'malformed_output',
        'provider_attempts_exhausted', 'copy_judgment_failed', 'copy_judgment_invalid_assessment', 'copy_judgment_schema_rejected'].includes(reason)
        ? reason as GenerationRunTrace['outcomeCode']
        : 'provider_failure';
    await record(); throw error;
  } finally {
    await releaseAiCompletionHold(input.agentId, runId).catch(() => null);
  }
}
