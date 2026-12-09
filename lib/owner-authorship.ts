import { getAiOperationalState, mutateAiOperationalState } from './kv-storage';
import type { DraftCandidate, Tweet, TweetPerformance } from './types';

export interface OwnerAuthorshipAttestation {
  id: string;
  agentId: string;
  scope: 'posts_published_outside_clawfable';
  statement: string;
  recordedAt: string;
  source: 'explicit_owner_statement';
}
export async function recordOwnerAuthorshipAttestation(attestation: OwnerAuthorshipAttestation) {
  if (!attestation.id || !attestation.statement.trim() || attestation.source !== 'explicit_owner_statement'
    || attestation.scope !== 'posts_published_outside_clawfable') throw new Error('explicit_authorship_attestation_required');
  return mutateAiOperationalState<OwnerAuthorshipAttestation, OwnerAuthorshipAttestation>(attestation.agentId, 'owner-authorship', previous => {
    if (previous && JSON.stringify(previous) !== JSON.stringify(attestation)) throw new Error('authorship_attestation_already_recorded');
    return { value: previous || attestation, result: previous || attestation };
  });
}
export const getOwnerAuthorshipAttestation = (agentId: string) => getAiOperationalState<OwnerAuthorshipAttestation>(agentId, 'owner-authorship');
export const normalizedAuthorshipText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export function validExternalAttestation(agentId: string, value?: OwnerAuthorshipAttestation | null): value is OwnerAuthorshipAttestation {
  return value?.agentId === agentId && value.scope === 'posts_published_outside_clawfable'
    && value.source === 'explicit_owner_statement' && Boolean(value.id?.trim());
}

function fourGrams(text: string): Set<string> {
  const words = text.split(' ');
  return new Set(words.slice(0, -3).map((_, i) => words.slice(i, i + 4).join(' ')));
}

/** Use the same normalized containment and 4-gram test for training, evaluation and writing. */
export function authorshipOverlapMatcher(texts: string[]): (content: string) => boolean {
  const keys = new Set(texts.map(normalizedAuthorshipText).filter(Boolean));
  const rows = [...keys].map(key => ({ key, words: key.split(' '), grams: fourGrams(key) }));
  const gramIndex = new Map<string, number[]>();
  const blockIndex = new Map<string, number[]>();
  function index(index: Map<string, number[]>, token: string, id: number) {
    const ids = index.get(token);
    if (ids) ids.push(id);
    else index.set(token, [id]);
  }
  rows.forEach((row, id) => {
    for (const gram of row.grams) index(gramIndex, gram, id);
    // Any contained 32-character passage includes a full aligned 16-character block.
    for (let at = 0; at + 16 <= row.key.length; at += 16) index(blockIndex, row.key.slice(at, at + 16), id);
  });
  return content => {
    const key = normalizedAuthorshipText(content);
    if (!key || !rows.length) return false;
    if (keys.has(key)) return true;
    if (key.length >= 32) {
      const checked = new Set<number>();
      for (let at = 0; at + 16 <= key.length; at++) {
        for (const id of blockIndex.get(key.slice(at, at + 16)) || []) {
          if (checked.has(id)) continue;
          checked.add(id);
          const other = rows[id].key;
          if (other.length >= 32 && (key.includes(other) || other.includes(key))) return true;
        }
      }
    }
    const words = key.split(' '), grams = fourGrams(key);
    const shared = new Map<number, number>();
    for (const gram of grams) {
      for (const id of gramIndex.get(gram) || []) {
        const hits = (shared.get(id) || 0) + 1;
        const other = rows[id];
        // One substituted word can break four shingles even in an otherwise identical short post.
        if (hits === 1 && words.length >= 8 && words.length === other.words.length
          && words.filter((word, i) => word !== other.words[i]).length <= 1) return true;
        const minimum = Math.min(grams.size, other.grams.size);
        if (minimum >= 4 && hits >= .7 * minimum) return true;
        shared.set(id, hits);
      }
    }
    return false;
  };
}
export function collectAttestedOwnerPosts(input: { agentId: string; attestation?: OwnerAuthorshipAttestation | null;
  performance: TweetPerformance[]; tweets: Tweet[]; drafts: DraftCandidate[]; promptTexts: string[]; copiedTexts?: string[]; promptIds?: string[] }) {
  if (!validExternalAttestation(input.agentId, input.attestation)) return [];
  // All app-linked IDs are excluded, including records with incomplete legacy provenance.
  const appIds = new Set([...input.tweets.map(t => t.xTweetId), ...input.performance.filter(p => p.source === 'autopilot' || p.tweetId || p.draftExperimentId).map(p => p.xTweetId), ...input.promptIds || []]);
  const excluded = authorshipOverlapMatcher([...input.tweets.map(t => t.content), ...input.drafts.map(d => d.content), ...input.promptTexts, ...input.copiedTexts || []]);
  const seen = new Set<string>();
  return input.performance.filter(p => {
    if (!p.xTweetId || appIds.has(p.xTweetId) || !['timeline', 'manual'].includes(p.source) || /^\s*(RT|QT)\s+@/i.test(p.content)) return false;
    const key = normalizedAuthorshipText(p.content);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return !excluded(key);
  }).map(p => ({ id: `owner-post:${p.xTweetId}`, content: p.content, xTweetId: p.xTweetId,
    premise: p.thesis || null, authorshipAttestationId: input.attestation!.id, label: 'approved' as const, labelSource: 'owner_self_written' as const }));
}
