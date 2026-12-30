import { createHash } from 'node:crypto';
import { getPrimaryAgent } from './account-access';
import { activeAiModelPolicy, resolvePublishingV2ModelStacks, usesTournamentRouting } from './ai';
import { evaluationSpendContext } from './ai-budget';
import { getAgentAutomationEntitlement } from './automation-entitlement';
import { DEFAULT_CONTENT_STYLE } from './content-style';
import { loadEditorialPerformance } from './editorial-performance';
import { buildGenerationBriefsV2, originalIdeaCues, type GenerateTweetBatchV2Input } from './generation-v2';
import { getAiOperationalState, getAnalysis, getDraftCandidates, getLearnings, getTweets, getVoiceCorpusSnapshot, mutateAiOperationalState } from './kv-storage';
import { buildOriginalEditorialContext, MIN_ORIGINAL_VOICE_EXAMPLES } from './original-editorial-context';
import { generateOriginalProduction } from './original-production-adapter';
import { buildOriginalIdeationPrompt } from './original-prompts';
import { corpusVoiceReferenceRows, selectOriginalProductionVoiceExamples } from './original-voice-selection';
import { getOwnerAuthorshipAttestation } from './owner-authorship';
import { parseSoulMd } from './soul-parser';
import { buildSubjectPacket } from './subject-packet';
import { TopicTrialSession } from './topic-trial-session';
import type { DraftCandidate, GenerationRunTrace, IdeaCandidate } from './types';

export interface TopicTrial {
  topic: string;
  arm: 'discovery' | 'control';
  trialId: string;
}

export function parseTopicTrial(value: unknown): TopicTrial | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['topic', 'arm', 'trialId'].includes(key))) return null;
  const { topic, arm, trialId } = value as TopicTrial;
  if (typeof topic !== 'string' || !topic.trim() || topic.length > 160 || /[\u0000-\u001f]/.test(topic)
    || !['discovery', 'control'].includes(arm) || typeof trialId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(trialId)) return null;
  return { topic: topic.trim(), arm, trialId };
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Keep the account's safety rules and independently verified diction. No
// accepted edits, prior takes, topical examples, seeds, stories or queue copy.
export async function prepareTopicTrial({ topic, arm, trialId }: TopicTrial, createdAt = Date.now()) {
  const agent = await getPrimaryAgent();
  if (agent?.id !== '13') throw new Error('primary_agent_unavailable');
  const agentId = agent.id;
  const [learnings, analysis, entitlement, history, corpus, attestation, tweets, drafts] = await Promise.all([
    getLearnings(agentId), getAnalysis(agentId), getAgentAutomationEntitlement(agentId, { agent }),
    loadEditorialPerformance(agentId), getVoiceCorpusSnapshot(agentId), getOwnerAuthorshipAttestation(agentId),
    getTweets(agentId), getDraftCandidates(agentId, 1000),
  ]);
  if (!analysis || !learnings?.voiceCorpus?.active || !learnings.voiceCorpus.snapshotId) throw new Error('voice_not_ready');
  if (!entitlement.eligible) throw new Error('payment_required');
  const voiceProfile = { ...parseSoulMd(agent.name, agent.soulMd, agent.handle), accountHandle: agent.handle,
    learnedVoiceGuidance: undefined, ownerThesis: undefined };
  const input: GenerateTweetBatchV2Input = {
    agentId, count: 1, requestedTopic: topic, voiceProfile, analysis, learnings,
    style: DEFAULT_CONTENT_STYLE, recentPosts: [], allTweets: [], signals: [], memory: null, trending: [],
    modelStack: resolvePublishingV2ModelStacks(agent.handle).activeStack, entitlement,
    mode: 'preview', durableGeneration: true, persistArtifacts: false, requireAutopostQuality: true,
  };
  const [brief] = buildGenerationBriefsV2({ ...input, stories: [], documents: [], durable: true, now: new Date(createdAt) });
  if (!brief || brief.topic !== topic || brief.evidenceMode !== 'operator_opinion'
    || brief.sourceDocumentIds.length || brief.storyClusterId || brief.portfolioCompanyContext)
    throw new Error('unsupported_trial_topic');
  brief.creativeSeed = null;
  brief.personalTopicSignals = [];
  brief.experimentHoldout = true;
  const subject = buildSubjectPacket(brief, [], createdAt);
  const reference = learnings.operatorVoiceReference;
  const references = corpusVoiceReferenceRows(corpus, history, [
    ...reference?.pinnedExamples || [], ...reference?.bestPerformers || [], ...reference?.startupRegisterExamples || [],
  ]);
  const tokens = (text: string) => {
    const words: string[] = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    return words.filter(word => word.length >= 3 || word === 'ai' || word === 'vc');
  };
  const words = new Set(tokens(topic));
  // Authorship checks still see all internal drafts, even those excluded from prompts.
  const examples = selectOriginalProductionVoiceExamples({
    agentId, references, tweets, drafts, attestation, seedRotationKey: trialId, subjectTexts: [],
    excludeExample: text => tokens(text).some(word => words.has(word)),
  });
  const editorialContext = buildOriginalEditorialContext({
    voiceProfile, subject, editorialTopic: topic, contentMode: 'opinion', voiceExamples: examples,
    verifiedEntityMentions: brief.verifiedEntityMentions,
  });
  if (editorialContext.voiceExamples.length < MIN_ORIGINAL_VOICE_EXAMPLES) throw new Error('voice_not_ready');
  if (arm === 'control') {
    // Isolate the domain change against the preceding release. Unrelated
    // topics retain their established discovery vs. legacy control.
    if (editorialContext.domainTake) delete editorialContext.domainTake;
    else {
      delete editorialContext.premiseDiscoveryPolicy;
      delete editorialContext.premiseRecoveryPolicy;
    }
  }
  const prompt = buildOriginalIdeationPrompt([{ briefId: brief.id, context: editorialContext, ideaCues: originalIdeaCues(brief) }]);
  const runId = 'topic-eval-' + trialId + '-' + arm;
  const session = new TopicTrialSession(agentId, trialId, runId, createdAt, { ...brief, subjectPacket: subject, editorialContext });
  return { session, input, prompt, editorialContext };
}

type TrialClaim = { trialId: string; arm: TopicTrial['arm']; fingerprint: string; started: number };
// Fence duplicated POSTs including an ambiguous timeout. Do not save model
// output or place trial drafts in the operator's learning or publishing history.
export async function claimTopicTrial({ trialId, arm }: TopicTrial, fingerprint: string, started: number) {
  return mutateAiOperationalState<TrialClaim[], boolean>('13', 'topic-evaluations', rows => {
    if (rows?.some(row => row.trialId === trialId && (row.arm === arm || row.fingerprint !== fingerprint)))
      return { value: rows, skip: true, result: false };
    const recent = (rows || []).filter(row => started - row.started < 86_400_000);
    if (recent.length >= 32) return { value: recent, result: false };
    return { value: [...recent, { trialId, arm, fingerprint, started }], result: true };
  });
}

export async function planTopicTrial(request: TopicTrial, gitCommit: string) {
  if (!usesTournamentRouting()) throw new Error('live_routing_unavailable');
  const claims = await getAiOperationalState<TrialClaim[]>('13', 'topic-evaluations');
  const prior = claims?.find(row => row.trialId === request.trialId);
  const started = Date.now();
  const spendContext = await evaluationSpendContext('topic-trial-' + request.trialId, 3);
  if (spendContext.agentId !== '13') throw new Error('primary_agent_unavailable');
  const prepared = await prepareTopicTrial(request, prior?.started || started);
  const { prompt } = prepared;
  // Policy differs between arms. Fingerprint the identical topic, evidence
  // and voice packet, retaining the full request hash in each receipt.
  const packet = JSON.parse(prompt.prompt);
  delete packet.sharedContext.domainTake;
  const contextHash = digest(packet);
  if (!await claimTopicTrial(request, digest([gitCommit, request.topic, contextHash]), started))
    throw new Error('trial_already_claimed');
  return () => executeTopicTrial(request, gitCommit, contextHash, spendContext, prepared);
}

async function executeTopicTrial(request: TopicTrial, gitCommit: string, contextHash: string,
  spendContext: Awaited<ReturnType<typeof evaluationSpendContext>>,
  { input, session, prompt, editorialContext }: Awaited<ReturnType<typeof prepareTopicTrial>>) {
  let ideas: IdeaCandidate[] = [], drafts: DraftCandidate[] = [];
  let trace: GenerationRunTrace | undefined;
  const selected = await generateOriginalProduction({ ...input, jobSession: session, spendContext,
    onArtifacts: rows => { ideas = rows.ideas; drafts = rows.drafts; }, onTrace: row => { trace = row; } });
  const calls = (trace?.modelCalls || []).map(row => ({
    stage: row.stage, provider: row.provider, model: row.providerModel || row.model, succeeded: row.succeeded,
    inputTokens: row.inputTokens, outputTokens: row.outputTokens, estimatedCostUsd: row.estimatedCostUsd,
    durationMs: row.durationMs, fallbackCount: row.fallbackAttempts?.length || 0,
  }));
  return {
    ...request, gitCommit, runId: session.job.id, routing: activeAiModelPolicy(),
    policy: editorialContext.premiseDiscoveryPolicy || 'control', recoveryPolicy: editorialContext.premiseRecoveryPolicy ?? null,
    ...(editorialContext.domainTake ? { domainTake: editorialContext.domainTake } : {}),
    outcome: trace?.outcomeCode,
    input: { voiceExamples: editorialContext.voiceExamples.length, ideaPromptHash: digest(prompt),
      contextHash, topicOnly: true },
    calls,
    premiseComparisonSkipped: session.job.checkpoints.premiseComparisonSkipped === 'budget_exhausted' ? 'budget_exhausted'
      : session.job.checkpoints.premiseComparisonSkipped === 'malformed_output' ? 'malformed_output' : null,
    ideas: ideas.map(({ id, publicMove, generatorRankScore, premiseRanking, premiseRecovery, status, rejectionCodes }) =>
      ({ id, publicMove, generatorRankScore, premiseRecovery, comparison: premiseRanking?.comparison, rank: premiseRanking?.score, status, rejectionCodes })),
    drafts: drafts.map(({ id, ideaId, content, generationModel, status, rejectionCodes, deterministicRepairs, editorialDecision }) =>
      ({ id, ideaId, content, generationModel, status, rejectionCodes, deterministicRepairs, score: editorialDecision?.assessment?.editorialScore })),
    selected: selected.map(row => ({ id: row.draftCandidateId, ideaId: row.ideaId, content: row.content })),
  };
}
