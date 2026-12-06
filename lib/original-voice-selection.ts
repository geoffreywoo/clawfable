import type { DraftCandidate, Tweet, TweetPerformance } from './types';
import type { OwnerAuthorshipAttestation } from './owner-authorship';
import { normalizedAuthorshipText } from './owner-authorship';
import { eligibleOriginalVoiceExamples, ORIGINAL_VOICE_EXAMPLE_LIMIT, type OriginalVoiceExample } from './original-editorial-context';
import { selectNativeReactionAnchors } from './generation-v2';
import { selectCrossTopicDictionAnchors, selectRegisterMatchedDictionAnchors } from './voice-anchor-selection';

type VoiceReference = TweetPerformance & { agentId?: string; copied?: boolean; reservedForEvaluation?: boolean; holdout?: boolean };
const heldOutOrCopied = (row: VoiceReference) => Boolean(row.copied || row.reservedForEvaluation || row.holdout || row.experimentHoldout);

/** An exact, explicitly composed manual row may be human; app membership alone is not generation. */
function safeComposedMatch(tweet: Tweet, reference: TweetPerformance, agentId: string): boolean {
  return reference.authorshipProvenance === 'operator_composed' && tweet.agentId === agentId && tweet.type === 'original'
    && typeof reference.xTweetId === 'string' && Boolean(reference.xTweetId.trim()) && tweet.xTweetId === reference.xTweetId
    && normalizedAuthorshipText(tweet.content) === normalizedAuthorshipText(reference.content)
    && !tweet.generationProvider && !tweet.generationModel && !tweet.generationMode && !tweet.sourceLane
    && tweet.candidateScore == null && tweet.judgeScore == null && !tweet.pipelineVersion && !tweet.generationSurface
    && !tweet.generationRunId && !tweet.generationTriggerId && !tweet.generationIdempotencyKey && !tweet.draftCandidateId
    && !tweet.ideaId && !tweet.parentDraftCandidateId && !tweet.parentTweetId && !tweet.parentIdeaId
    && !tweet.draftExperimentId && !tweet.experimentBatchId && !tweet.experimentHoldout
    && tweet.authorshipOrigin !== 'codex_assisted'
    && (tweet.contentProvenance == null || tweet.contentProvenance === 'operator_written');
}

interface OriginalVoiceInputs {
  agentId: string; references: TweetPerformance[]; tweets: Tweet[]; drafts: DraftCandidate[];
  attestation?: OwnerAuthorshipAttestation | null;
}

function disqualifiedReference(row: VoiceReference) {
  return row.authorshipProvenance === 'known_clawfable_generated' || row.authorshipProvenance === 'codex_assisted' || row.source === 'autopilot' || heldOutOrCopied(row)
    || row.voiceCorpusDispositions?.some(disposition => ['mechanics_only', 'negative', 'excluded'].includes(disposition));
}

function authoredReferences(input: OriginalVoiceInputs, include: (reference: TweetPerformance) => boolean, priorConflicts: TweetPerformance[] = []): OriginalVoiceExample[] {
  const attested = input.attestation?.agentId === input.agentId
    && input.attestation.scope === 'posts_published_outside_clawfable' && input.attestation.source === 'explicit_owner_statement'
    && typeof input.attestation.id === 'string' && Boolean(input.attestation.id.trim());
  const draftTexts = new Set(input.drafts.map(draft => normalizedAuthorshipText(draft.content)));
  const conflicting = [...input.references.filter(disqualifiedReference), ...priorConflicts];
  const conflictingIds = new Set(conflicting.map(reference => reference.xTweetId));
  const conflictingTexts = new Set(conflicting.map(reference => normalizedAuthorshipText(reference.content)));
  return input.references.flatMap(reference => {
    if (!include(reference)) return [];
    const row = reference as VoiceReference;
    if (row.agentId && row.agentId !== input.agentId || reference.source === 'autopilot' || reference.isTextComplete === false || reference.referenceType
      || typeof reference.xTweetId !== 'string' || !reference.xTweetId.trim() || reference.xTweetId !== reference.xTweetId.trim()
      || typeof reference.content !== 'string' || heldOutOrCopied(row)
      || reference.draftExperimentId || reference.experimentBatchId
      || reference.tweetId && !input.tweets.some(tweet => tweet.id === reference.tweetId && safeComposedMatch(tweet, reference, input.agentId))) return [];
    const text = normalizedAuthorshipText(reference.content);
    if (draftTexts.has(text) || conflictingIds.has(reference.xTweetId) || conflictingTexts.has(text)
      || input.tweets.some(tweet => (tweet.xTweetId === reference.xTweetId || normalizedAuthorshipText(tweet.content) === text)
      && !safeComposedMatch(tweet, reference, input.agentId))) return [];
    return [{ id: reference.xTweetId, content: reference.content, topic: reference.topic || '',
      provenance: reference.authorshipProvenance || 'unknown', dispositions: reference.voiceCorpusDispositions || [],
      ...(attested ? { authorshipAttestationId: input.attestation!.id } : {}) }];
  });
}

/** Only complete, external originals covered by the owner's statement can supply missing diction. */
export function attestedUnclassifiedDictionIds(input: OriginalVoiceInputs, candidateIds: Set<string>, rawHistory: TweetPerformance[]): Set<string> {
  // A later metrics row cannot clear a prior holdout, foreign ID or app lineage.
  const priorConflicts = rawHistory.filter((row: VoiceReference) => disqualifiedReference(row) || row.tweetId
    || row.draftExperimentId || row.experimentBatchId || row.agentId && row.agentId !== input.agentId
    || row.referenceType || row.referencedTweetId || row.hasMedia);
  const rows = authoredReferences(input, row =>
    candidateIds.has(row.xTweetId) && row.source === 'timeline' && row.isTextComplete === true
    && !row.hasMedia && !row.referencedTweetId && !row.tweetId && typeof row.content === 'string'
    && row.content.length <= 800 && !/^\s*(?:RT|QT)\s+@/i.test(row.content), priorConflicts);
  return new Set(rows.filter(row => row.authorshipAttestationId).map(row => row.id));
}

export function selectOriginalProductionVoiceExamples(input: OriginalVoiceInputs & {subjectTexts: string[]}): OriginalVoiceExample[] {
  const eligible = eligibleOriginalVoiceExamples(authoredReferences(input, () => true));
  const anchors = eligible.map(example => ({ id: example.id, content: example.content, topic: example.topic || '' }));
  const local = new Set(selectRegisterMatchedDictionAnchors(anchors, input.subjectTexts, anchors.length).map(anchor => anchor.id));
  const crossTopic = new Set(selectCrossTopicDictionAnchors(anchors, input.subjectTexts, anchors.length).map(anchor => anchor.id));
  return selectNativeReactionAnchors(anchors, input.subjectTexts, ORIGINAL_VOICE_EXAMPLE_LIMIT).map(anchor => ({
    ...eligible.find(example => example.id === anchor.id)!,
    selectionReason: local.has(anchor.id) ? 'subject_register' : crossTopic.has(anchor.id) ? 'cross_topic_diction' : 'authored_range',
  }));
}
