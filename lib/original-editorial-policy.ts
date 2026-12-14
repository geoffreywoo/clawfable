import { isPrescriptiveDraft } from './shape-signature';
import { candidateEditorialDecision, deterministicEditorialBlockers, editorialHash, parseEditorialAssessment, type EditorialAssessment, type EditorialHardBlocker } from './editorial-contract';
import { isValidOriginalRepetitionProof, type OriginalRepetitionProof } from './original-repetition';

// Invalidate derived selections on deployment while retaining raw paid stages.
export const ORIGINAL_PRODUCTION_VERSION = 'simple-original-5';
export const ORIGINAL_EDITORIAL_POLICY_VERSION = 'original-editorial-policy-3';
export const ORIGINAL_EDITORIAL_CRITIC_VERSION = 'original-editorial-critic-3';
/** Provisional product cutoff, not an owner-calibrated probability. */
export const ORIGINAL_EDITORIAL_QUALITY_THRESHOLD = 0.75;
export const ORIGINAL_EDITORIAL_THRESHOLD = ORIGINAL_EDITORIAL_QUALITY_THRESHOLD;

export function breakoutTakeRankScore(
  assessment: EditorialAssessment,
  content = '',
  diagnosticCodes: string[] = [],
): number {
  const { voice, substance, interest, originality, conviction, shapeNovelty } = assessment.dimensions;
  if (voice.score < .78 || substance.score < .72 || interest.score < .60 || originality.score < .55) return -Infinity;
  const hedgePenalty = isPrescriptiveDraft(content) ? .15 : 0;
  const shapePenalty = diagnosticCodes.includes('shape_repeat') ? .08 : 0;
  return .26 * interest.score + .22 * originality.score + .18 * (conviction?.score ?? assessment.editorialScore)
    + .14 * voice.score + .12 * substance.score + .08 * (shapeNovelty?.score ?? originality.score)
    - hedgePenalty - shapePenalty;
}

export const groundedTakeTieBreak = breakoutTakeRankScore;

export function originalEditorialPreflightBlockers(codes: string[]): EditorialHardBlocker[] {
  return [...new Set(codes.flatMap((code): EditorialHardBlocker[] => {
    // Broad certainty and rolling opening-shape variety are soft ranking/critic signals,
    // not hard vetoes that strand whole generation batches. Hard boilerplate repeats
    // ("not X, but Y" pivots, "X says/claims") and explicit wishlists remain blocked.
    if (code === 'unearned_authority' || code === 'shape_repeat') return [];
    if (['blocked_copy_pattern', 'generic_product_wishlist', 'shape_repeat_not_x_pivot', 'shape_repeat_attributed_says', 'shape_repeat_formulaic_streak'].includes(code)) {
      return ['owner_restriction'];
    }
    if (code === 'operator_stripped_event_reintroduced') return ['unsupported_fact'];
    return deterministicEditorialBlockers([code]);
  }))];
}

export interface OriginalEditorialDecision {
  assessment: EditorialAssessment;
  threshold: number;
  contextHash: string;
  assessmentHash: string;
  requestKey: string;
  provider: 'openai' | 'anthropic' | 'google';
  model: string;
  policyVersion: string;
  criticVersion: string;
  /** Measured repeat eligibility from the same final editorial call, when available. */
  repetition?: OriginalRepetitionProof;
}

/** Trusted-store receipt consistency, never authorization for client-supplied JSON. */
export function isCurrentOriginalEditorialDecision(value: unknown): value is OriginalEditorialDecision {
  const decision = value as OriginalEditorialDecision;
  return Boolean(decision && decision.policyVersion === ORIGINAL_EDITORIAL_POLICY_VERSION
    && decision.criticVersion === ORIGINAL_EDITORIAL_CRITIC_VERSION
    && decision.threshold === ORIGINAL_EDITORIAL_QUALITY_THRESHOLD
    && /^[a-f0-9]{64}$/.test(decision.contextHash || '')
    && /^[a-f0-9]{64}$/.test(decision.requestKey || '')
    && ['openai', 'anthropic', 'google'].includes(decision.provider) && typeof decision.model === 'string' && decision.model.trim()
    && parseEditorialAssessment(decision.assessment)
    && Number.isFinite(breakoutTakeRankScore(decision.assessment))
    && (!decision.repetition || isValidOriginalRepetitionProof(decision.repetition))
    && editorialHash(decision.assessment) === decision.assessmentHash
    && candidateEditorialDecision(decision.assessment, decision.threshold).accepted);
}
