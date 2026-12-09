import { createHash } from 'node:crypto';
import { EXPIRED_ORIGINAL_RECEIPT_MESSAGE } from './source-validity';
import type { Tweet } from './types';
import { isCurrentOriginalEditorialDecision } from './original-editorial-policy';
import {
  getPublishingV2AutopostQualityMargin,
  getPublishingV2FinalCriticVersion,
  getPublishingV2QualityPolicyVersion,
} from './publishing-quality-policy';
import {
  parseSourceCopyAssessment,
  sourceCopyFingerprint,
  type SourceCopyAssessment,
} from './source-copy-assessment';

type Receipt = NonNullable<Tweet['assessmentReceipt']> & {
  evidenceContextHash?: string;
  sourceCopyAssessment?: SourceCopyAssessment;
};
type ReceiptCandidate = Partial<Pick<Tweet,
  'agentId' | 'content' | 'pipelineVersion' | 'contentProvenance' | 'generationSurface'
  | 'generationRunId' | 'ideaId' | 'draftCandidateId' | 'qualityPolicyVersion'
  | 'generationProvider' | 'generationModel' | 'judgeProvider' | 'judgeModel'
  | 'voiceCorpusVersion' | 'finalCriticVersion' | 'finalCriticVerdict'
  | 'finalCriticProvider' | 'finalCriticModel' | 'finalCriticScores'
  | 'sourceEvidenceTexts' | 'generationEvidenceReferences' | 'evidenceReferences'
>> & { assessmentReceipt?: Receipt | null };

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Bind the exact factual packet stored with the post, independently of copy comparators. */
function evidenceContextHash(candidate: ReceiptCandidate, receipt: Receipt): string {
  return hash([
    candidate.sourceEvidenceTexts || [],
    candidate.generationEvidenceReferences || [],
    candidate.evidenceReferences || [],
    receipt.evidence || [],
  ]);
}

/** Bind the one editorial decision to its author, context and publishing lineage. */
function editorialBindingHash(candidate: ReceiptCandidate, receipt: Receipt): string {
  return hash([
    receipt.agentId, candidate.generationSurface, candidate.generationRunId,
    candidate.ideaId, candidate.draftCandidateId, candidate.voiceCorpusVersion,
    receipt.contentHash, receipt.policyVersion, receipt.criticVersion,
    receipt.assessedAt, receipt.validUntil || null, receipt.editorialDecision,
    ...(receipt.generationModel ? [receipt.generationProvider, receipt.generationModel, receipt.judgeProvider, receipt.judgeModel] : []),
    ...(receipt.tournamentComparison ? [receipt.tournamentComparison] : []),
  ]);
}

/** New receipts attest to one completed semantic assessment; legacy receipts stay legacy. */
export function createOriginalAssessmentReceipt(candidate: ReceiptCandidate, base: Receipt): Receipt {
  const assessment = candidate.finalCriticScores?.sourceCopyAssessment;
  const editorialDecision = base.editorialDecision || candidate.assessmentReceipt?.editorialDecision;
  if (!assessment && !editorialDecision) return base;
  const receipt: Receipt = {
    ...base,
    ...(editorialDecision && (candidate.generationProvider === 'openai' || candidate.generationProvider === 'anthropic' || candidate.generationProvider === 'google') && candidate.generationModel ? {
      generationProvider: candidate.generationProvider, generationModel: candidate.generationModel,
      judgeProvider: editorialDecision.provider, judgeModel: editorialDecision.model,
    } : {}),
    evidenceContextHash: evidenceContextHash(candidate, base),
    ...(editorialDecision ? { agentId: candidate.agentId || base.agentId, editorialDecision } : { sourceCopyAssessment: assessment }),
  };
  if (editorialDecision) receipt.editorialBindingHash = editorialBindingHash(candidate, receipt);
  const issue = getOriginalAssessmentReceiptIssue({ ...candidate, assessmentReceipt: receipt });
  if (issue) throw new Error(issue);
  return receipt;
}

/** These are consistency receipts in trusted storage, not signatures for client-supplied JSON. */
export function getOriginalAssessmentReceiptIssue(candidate: ReceiptCandidate, now = Date.now()): string | null {
  const receipt = candidate.assessmentReceipt;
  if (!receipt) return null;
  if (receipt.evaluationOnly) return 'Evaluation assessments cannot authorize publishing.';
  if (typeof candidate.content !== 'string' || receipt.contentHash !== hash(candidate.content)
    || receipt.policyVersion !== candidate.qualityPolicyVersion || receipt.criticVersion !== candidate.finalCriticVersion) {
    return 'Generated copy changed after assessment; reassessment is required.';
  }
  if (receipt.validUntil && (!Number.isFinite(Date.parse(receipt.validUntil)) || Date.parse(receipt.validUntil) <= now)) {
    return EXPIRED_ORIGINAL_RECEIPT_MESSAGE;
  }
  if (!receipt.sourceCopyAssessment && !receipt.editorialDecision) return null;
  if (candidate.generationSurface !== 'original' || candidate.pipelineVersion !== 'v2'
    || candidate.contentProvenance !== 'generated_v2') return 'Original assessment requires generated original provenance.';
  if (receipt.editorialDecision) {
    const decision = receipt.editorialDecision;
    if (receipt.agentId !== '13' || (candidate.agentId && candidate.agentId !== receipt.agentId)) {
      return 'Original editorial assessment belongs to another account.';
    }
    if (!isCurrentOriginalEditorialDecision(decision)
      || (receipt.generationModel && (receipt.generationModel !== candidate.generationModel
        || receipt.generationProvider !== candidate.generationProvider || receipt.judgeProvider !== decision.provider
        || receipt.judgeModel !== decision.model || receipt.judgeProvider !== (candidate.judgeProvider ?? candidate.finalCriticProvider)
        || receipt.judgeModel !== (candidate.judgeModel ?? candidate.finalCriticModel)))
      || (decision.repetition && decision.repetition.contentHash !== receipt.contentHash)
      || decision.policyVersion !== candidate.qualityPolicyVersion || decision.criticVersion !== candidate.finalCriticVersion
      || candidate.finalCriticVerdict !== 'allow' || decision.provider !== candidate.finalCriticProvider
      || decision.model !== candidate.finalCriticModel
      || !candidate.generationRunId || !candidate.ideaId || !candidate.draftCandidateId || !candidate.voiceCorpusVersion
      || !Number.isFinite(Date.parse(receipt.assessedAt))
      || receipt.editorialBindingHash !== editorialBindingHash(candidate, receipt)) {
      return 'Original editorial assessment is missing, changed or not approved; reassessment is required.';
    }
  } else {
    const assessment = receipt.sourceCopyAssessment!;
    if (!Array.isArray(assessment.sources)) return 'Source-copy assessment inputs are unavailable; reassessment is required.';
    const parsed = parseSourceCopyAssessment(assessment, sourceCopyFingerprint(candidate.content, assessment.sources));
    if (!parsed || parsed.verdict !== 'clear' || !candidate.finalCriticScores?.sourceCopyAssessment
      || hash(assessment) !== hash(candidate.finalCriticScores?.sourceCopyAssessment)) {
      return 'Source-copy assessment is missing, changed or not clear; reassessment is required.';
    }
  }
  if (receipt.evidenceContextHash !== evidenceContextHash(candidate, receipt)) {
    return 'Assessed factual evidence changed; reassessment is required.';
  }
  const sourceIds = new Set([
    ...(candidate.evidenceReferences || []).map(reference => reference.sourceDocumentId),
    ...(candidate.generationEvidenceReferences || []).map(reference => reference.sourceDocumentId),
  ].filter(Boolean));
  if (sourceIds.size && (!receipt.validUntil || !receipt.evidence?.length
    || [...sourceIds].some(id => !receipt.evidence!.some(source => source.sourceDocumentId === id && Boolean(source.contentHash?.trim()))))) {
    return 'Assessed source evidence requires its hashes and expiration; reassessment is required.';
  }
  if ((candidate.generationEvidenceReferences || []).some(reference => reference.expiresAt
    && (!Number.isFinite(Date.parse(reference.expiresAt)) || Date.parse(reference.expiresAt) <= now))) {
    return EXPIRED_ORIGINAL_RECEIPT_MESSAGE;
  }
  return null;
}

/** Current production approval replaces scalar quality and style vetoes for this account. */
export function hasCurrentProductionEditorialReceipt(candidate: ReceiptCandidate, options: {
  agentId?: string; now?: number;
} = {}): boolean {
  return Boolean(candidate.assessmentReceipt?.editorialDecision
    && (candidate.agentId || options.agentId || candidate.assessmentReceipt.agentId) === '13'
    && !getOriginalAssessmentReceiptIssue({ ...candidate, agentId: candidate.agentId || options.agentId }, options.now));
}

/** Reuse only this account's completed original judgment; live evidence/history checks remain mandatory. */
export function hasCurrentOriginalAssessmentReceipt(candidate: ReceiptCandidate, options: {
  agentId?: string; accountHandle?: string; now?: number;
} = {}): boolean {
  if (hasCurrentProductionEditorialReceipt(candidate, options)) return true;
  if ((candidate.agentId || options.agentId) !== '13' || candidate.generationSurface !== 'original'
    || !candidate.assessmentReceipt?.sourceCopyAssessment
    || getOriginalAssessmentReceiptIssue(candidate, options.now)) return false;
  return candidate.qualityPolicyVersion === getPublishingV2QualityPolicyVersion('original', options.accountHandle)
    && candidate.finalCriticVersion === getPublishingV2FinalCriticVersion('original', options.accountHandle)
    && Boolean(candidate.generationRunId && candidate.ideaId && candidate.draftCandidateId && candidate.voiceCorpusVersion)
    && candidate.finalCriticVerdict === 'allow'
    && Boolean(candidate.finalCriticProvider && candidate.finalCriticModel)
    && typeof candidate.finalCriticScores?.qualityMargin === 'number'
    && candidate.finalCriticScores.qualityMargin >= getPublishingV2AutopostQualityMargin(options.accountHandle || 'geoffwoo');
}
