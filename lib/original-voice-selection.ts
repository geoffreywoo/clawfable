import { createHash } from 'node:crypto';
import type { DraftCandidate, Tweet, TweetPerformance, VoiceCorpusSnapshot } from './types';
import type { OwnerAuthorshipAttestation } from './owner-authorship';
import { authorshipOverlapMatcher, normalizedAuthorshipText, validExternalAttestation } from './owner-authorship';
import { eligibleOriginalVoiceExamples, MIN_ORIGINAL_VOICE_EXAMPLES, type OriginalVoiceExample } from './original-editorial-context';
import { endorsementGatedSpreadEngagement, isMaturePerformance, spreadPercentile } from './performance-signals';
import { classifyDraftShapeSignature } from './shape-signature';
import { collapsePerformanceSnapshots } from './performance-history';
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
  const attested = validExternalAttestation(input.agentId, input.attestation);
  const matchesDraft = authorshipOverlapMatcher(input.drafts.map(draft => draft.content));
  const matchesInternal = authorshipOverlapMatcher(input.tweets.map(tweet => tweet.content));
  const conflicting = [...input.references.filter(disqualifiedReference), ...priorConflicts];
  const conflictingIds = new Set(conflicting.map(reference => reference.xTweetId));
  const conflictingTexts = new Set(conflicting.map(reference => normalizedAuthorshipText(reference.content)));
  return input.references.flatMap(reference => {
    if (!include(reference)) return [];
    const row = reference as VoiceReference;
    if (row.agentId && row.agentId !== input.agentId || reference.source === 'autopilot' || reference.isTextComplete === false
      || (reference.referenceType && !(reference.referenceType === 'quoted' && reference.voiceCorpusDispositions?.includes('diction_anchor')))
      || typeof reference.xTweetId !== 'string' || !reference.xTweetId.trim() || reference.xTweetId !== reference.xTweetId.trim()
      || typeof reference.content !== 'string' || heldOutOrCopied(row)
      || reference.draftExperimentId || reference.experimentBatchId
      || reference.tweetId && !input.tweets.some(tweet => tweet.id === reference.tweetId && safeComposedMatch(tweet, reference, input.agentId))) return [];
    const text = normalizedAuthorshipText(reference.content);
    if (reference.authorshipProvenance !== 'operator_composed' && matchesInternal(text)) return [];
    if (matchesDraft(text) || conflictingIds.has(reference.xTweetId) || conflictingTexts.has(text)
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

export function corpusVoiceReferenceRows(corpus: VoiceCorpusSnapshot | null | undefined, history: TweetPerformance[], references: TweetPerformance[]): TweetPerformance[] {
  if (corpus?.entries && !corpus.active) return [];
  const anchors = corpus?.entries?.filter(entry => entry.dispositions.includes('diction_anchor'));
  const fallback = new Map(references.map(row => [row.xTweetId, row]));
  // An old checkpoint can call a manually published original "autopilot".
  // Retain a manual correction only for the exact app-linked, verified copy.
  // authoredReferences also checks that live app row and all generated lineage.
  const manual = new Map(anchors?.filter(entry => {
    if (entry.provenance !== 'operator_composed' || !entry.tweetId) return false;
    const prior = fallback.get(entry.xTweetId);
    return entry.source === 'manual' || (!entry.source && prior?.source === 'manual'
      && prior.authorshipProvenance === 'operator_composed' && normalizedAuthorshipText(prior.content) === normalizedAuthorshipText(entry.content));
  }).map(entry => [entry.xTweetId, entry]));
  const correctedHistory = history.map(row => {
    if (row.source !== 'autopilot') return row;
    const anchor = manual.get(row.xTweetId);
    if (!anchor || row.tweetId && row.tweetId !== anchor.tweetId
      || normalizedAuthorshipText(row.content) !== normalizedAuthorshipText(anchor.content)) return row;
    return { ...row, source: 'manual' as const };
  });
  // A later metrics checkpoint must not erase evaluation flags or prior app lineage.
  const conflicts = correctedHistory.filter((row: VoiceReference) => disqualifiedReference(row)
    || row.draftExperimentId || row.experimentBatchId || row.agentId && corpus?.agentId && row.agentId !== corpus.agentId);
  const conflictIds = new Set(conflicts.map(row => row.xTweetId));
  const conflictText = new Set(conflicts.map(row => normalizedAuthorshipText(row.content)));
  const eligibleHistory = (row: TweetPerformance) => !conflictIds.has(row.xTweetId) && !conflictText.has(normalizedAuthorshipText(row.content));
  if (!anchors) return references.filter(eligibleHistory);
  const metrics = new Map(collapsePerformanceSnapshots(correctedHistory).map(row => [row.xTweetId, row]));
  const rows = anchors.map(entry => {
    const row = metrics.get(entry.xTweetId) || fallback.get(entry.xTweetId);
    return {
      format: 'unknown', source: entry.source || 'timeline' as const, impressions: 0, engagementRate: 0, wasViral: false,
      checkedAt: entry.checkedAt || entry.postedAt, likes: entry.likes, retweets: entry.retweets, replies: entry.replies,
      quotes: entry.quotes, bookmarks: entry.bookmarks, referenceType: entry.referenceType,
      ...row, tweetId: row?.tweetId || entry.tweetId || '', xTweetId: entry.xTweetId,
      postedAt: entry.postedAt, content: entry.content, topic: entry.topic,
      authorshipProvenance: entry.provenance, voiceCorpusDispositions: entry.dispositions,
    };
  });
  return rows.filter(eligibleHistory);
}

export function selectOriginalProductionVoiceExamples(input: OriginalVoiceInputs & {
  subjectTexts: string[]; seedRotationKey?: string;
  audienceWinners?: ReadonlyMap<string, string>;
  excludeExample?: (text: string) => boolean;
}): OriginalVoiceExample[] {
  const eligible = eligibleOriginalVoiceExamples(authoredReferences(input, () => true))
    .filter(row => !input.excludeExample?.(row.content));
  const metrics = new Map(input.references.map(row => [row.xTweetId, row]));
  const spread = (example: OriginalVoiceExample) => endorsementGatedSpreadEngagement(metrics.get(example.id)!);
  const rank = (example: OriginalVoiceExample) => createHash('sha256').update(`${input.seedRotationKey}:${example.id}`).digest('hex');
  const rotated = input.seedRotationKey ? eligible.map(example => ({ example, key: rank(example) }))
    .sort((a, b) => a.key.localeCompare(b.key)).map(row => row.example) : eligible;
  const nonFirstPersonCount = rotated.filter(example => !/^i\b/i.test(example.content.trim())).length;
  const openerCap = Math.max(2, MIN_ORIGINAL_VOICE_EXAMPLES - nonFirstPersonCount);
  const mature = rotated.filter(example => isMaturePerformance(metrics.get(example.id)!));
  const p90 = spreadPercentile(mature.map(spread), .90);
  const breakouts = mature.filter(example => spread(example) > 0 && spread(example) >= p90);
  const local = selectRegisterMatchedDictionAnchors(rotated, input.subjectTexts, rotated.length);
  const cross = selectCrossTopicDictionAnchors(rotated, input.subjectTexts, rotated.length).filter(example => !local.includes(example));
  // Prefer one recent owner example with measured reader interest, first in
  // the subject's register. It must pass the same attestation and overlap
  // checks as every other anchor. Rotate among matches using the job key.
  const measured = input.audienceWinners?.size
    ? [...local, ...cross].find(row => input.audienceWinners!.get(row.id) === row.content) : undefined;
  const strata = [breakouts, local, cross].map(pool => new Set(pool.map(example => example.id)));
  const reasons = ['breakout', 'subject_register', 'cross_topic_diction'] as const;
  // Each pair of slots has a preferred stratum. Match without replacement so a
  // breakout that also fits a scarce register cannot accidentally exhaust it.
  interface Selection { mask: number; firstPerson: number; short: boolean; fit: number; picks: OriginalVoiceExample[] }
  const empty: Selection = { mask: 0, firstPerson: 0, short: false, fit: 0, picks: [] };
  const states = new Map<number, Selection>([[0, empty]]);
  for (const example of rotated) {
    const text = example.content.trim();
    const firstPerson = Number(/^i\b/i.test(text));
    const short = text.length < 100 && !/[?:]/.test(text)
      && !/^(?:who|what|when|where|why|how|should|would|could)\b/i.test(text)
      && ['declarative_thesis', 'short_punch'].includes(classifyDraftShapeSignature(text).openingClass);
    for (const prior of [...states.values()]) {
      const openers = prior.firstPerson + firstPerson;
      if (openers > openerCap) continue;
      for (let stratum = 0; stratum < strata.length; stratum++) {
        // The two slots within a stratum are interchangeable.
        const first = 1 << (2 * stratum);
        const slot = prior.mask & first ? first << 1 : first;
        if (prior.mask & slot) continue;
        const matches = strata[stratum].has(example.id);
        const mask = prior.mask | slot, hasShort = prior.short || short;
        const key = (mask * (openerCap + 1) + openers) * 2 + Number(hasShort);
        // Maximize filled strata first, then prefer breakouts over fallback.
        const fit = prior.fit + (matches ? 16 + (2 - stratum) : 0) + (measured === example ? 4 : 0);
        if ((states.get(key)?.fit ?? -1) >= fit) continue;
        states.set(key, { mask, firstPerson: openers, short: hasShort, fit, picks: [...prior.picks,
          { ...example, selectionReason: matches ? reasons[stratum] : 'authored_range' }] });
      }
    }
  }
  const best = [...states.values()].sort((a, b) => b.picks.length - a.picks.length || Number(b.short) - Number(a.short) || b.fit - a.fit)[0];
  const order = ['breakout', 'subject_register', 'cross_topic_diction', 'authored_range'];
  return best.picks.sort((a, b) => order.indexOf(a.selectionReason!) - order.indexOf(b.selectionReason!));
}
