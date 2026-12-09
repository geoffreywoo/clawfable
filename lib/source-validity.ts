import type { SourceDocument } from './types';

export const EXPIRED_ORIGINAL_RECEIPT_MESSAGE = 'Subject evidence expired; reassessment with current evidence is required.';
export const FRESH_SOURCE_LIFETIME_MS = 24 * 3600_000;

/** Retrieval and clustering must not renew an observation's evidence lifetime. */
export function sourceEvidenceWindow(source: SourceDocument): { observedAt: number; expiresAt: number } {
  const observedAt = Date.parse(String(source.metadata.observedAt || source.fetchedAt));
  const explicitExpiry = source.metadata.expiresAt == null
    ? Infinity : Date.parse(String(source.metadata.expiresAt));
  const primaryPublication = source.isPrimary && ['arxiv', 'sec_edgar', 'github_releases', 'official', 'official_publications'].includes(source.sourceType);
  return { observedAt, expiresAt: Math.min(observedAt + (primaryPublication ? 36 * 3600_000 : FRESH_SOURCE_LIFETIME_MS), explicitExpiry) };
}

export function isCurrentSourceEvidence(source: SourceDocument, now = Date.now()): boolean {
  if (source.metadata.withdrawnAt || source.metadata.contradictedAt || source.metadata.withdrawn === true || source.metadata.contradicted === true) return false;
  const { observedAt, expiresAt } = sourceEvidenceWindow(source);
  return Number.isFinite(observedAt) && Number.isFinite(expiresAt)
    && observedAt <= now + 300_000 && expiresAt > now;
}

export function attributedSourceClaim(source: SourceDocument, claim: string): string {
  if (source.sourceType !== 'x' || !source.isPrimary || /\b(?:says|said|reports|reported|claims|according to)\b/i.test(claim)) return claim;
  return `${source.publisher} says: ${claim}`;
}
