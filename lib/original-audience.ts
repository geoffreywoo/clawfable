import { authorPerformance } from './author-performance';
import { verifiedHumanOriginal } from './human-spread';
import { median } from './performance-signals';
import { selectRegisterMatchedDictionAnchors } from './voice-anchor-selection';
import type { Tweet, TweetPerformance } from './types';
import { buildAudienceRanking, type AudienceRanking } from './audience-ranking';
import { createHash } from 'node:crypto';

type Observation = { id: string; text: string; impressions: number; clicks: number; likes: number; bookmarks: number | null };
function medians(rows: Observation[]) {
  const rate = (key: 'likes' | 'clicks') => median(rows.map(r => 1000 * r[key] / r.impressions), 0);
  return { posts: rows.length, medianImpressions: median(rows.map(r => r.impressions), 0),
    medianClicksPer1000: rate('clicks'), medianLikesPer1000: rate('likes') };
}
type Summary = ReturnType<typeof medians>;
export interface AudienceLearning {
  version: 'owner-outcomes-1';
  ranking?: AudienceRanking;
  decisionTrial?: 'control-v1' | 'decision-v1';
  from: string;
  untilExclusive: string;
  owner: Summary;
  generated: Summary;
  evidenceIds: string[];
  ownerExampleId: string;
  conditionalOpenings?: { conditional: Summary; other: Summary };
}
export type AudienceStudy = Omit<AudienceLearning, 'ownerExampleId'> & { winners: Map<string, string> };

function excluded(row: TweetPerformance | Tweet) {
  const flags = row as { copied?: boolean; reservedForEvaluation?: boolean; holdout?: boolean; evaluationOnly?: boolean };
  return row.experimentHoldout || flags.holdout || flags.reservedForEvaluation || flags.copied || flags.evaluationOnly;
}

/** Reuse the report's exact-copy join and observation window. Training is stricter
 * than reporting. A later clean checkpoint cannot undo an exclusion on that ID. */
export function buildOriginalAudienceStudy(input: {
  agentId: string; tweets: Tweet[]; performance: TweetPerformance[]; now: number;
}): AudienceStudy | null {
  const { agentId, performance, tweets } = input;
  const { current } = authorPerformance(input);
  const disallowed = new Set<string>();
  const checks = new Map<string, TweetPerformance>();
  for (const post of tweets) {
    if (post.xTweetId && (post.agentId !== agentId || post.status !== 'posted' || post.quarantinedAt
      || post.assessmentReceipt?.evaluationOnly || excluded(post))) disallowed.add(post.xTweetId);
  }
  for (const row of performance) {
    if (excluded(row) || row.agentId && row.agentId !== agentId
      || row.voiceCorpusDispositions?.some(d => d === 'excluded' || d === 'negative')) disallowed.add(row.xTweetId);
    const key = row.xTweetId + ':' + row.checkedAt;
    const prior = checks.get(key);
    if (prior && (prior.impressions !== row.impressions || prior.likes !== row.likes || prior.bookmarks !== row.bookmarks
      || prior.profileClicks !== row.profileClicks || prior.authorshipProvenance !== row.authorshipProvenance))
      disallowed.add(row.xTweetId);
    checks.set(key, row);
  }
  const owner: Observation[] = [], generated: Observation[] = [];
  for (const { xTweetId: id, author, metrics } of current.rows) {
    if (!metrics || disallowed.has(id) || metrics.impressions < 100
      || metrics.likes == null || metrics.profileClicks == null
      || ![metrics.impressions, metrics.likes, metrics.profileClicks].every(Number.isSafeInteger)
      || metrics.likes > metrics.impressions || metrics.profileClicks > metrics.impressions) continue;
    const row = checks.get(id + ':' + metrics.checkedAt);
    if (!row?.content?.trim()) continue;
    const observation = { id, text: row.content, impressions: metrics.impressions, clicks: metrics.profileClicks,
      likes: metrics.likes, bookmarks: metrics.bookmarks ?? null };
    if (author === 'owner' && verifiedHumanOriginal(row) && row.voiceCorpusDispositions?.includes('diction_anchor')) {
      owner.push(observation);
    } else if (author === 'generated' && row.authorshipProvenance === 'known_clawfable_generated'
      && (row.source === 'autopilot' || row.source === 'manual')) {
      // Regular production drafts also have experiment and batch IDs.
      // Their measurements are useful as a baseline, never as voice examples.
      generated.push(observation);
    }
  }
  if (owner.length < 5 || generated.length < 10) return null;
  const baseline = medians(generated);
  const winners = new Map(owner.filter(r => r.impressions > baseline.medianImpressions && r.clicks >= 5
    && r.clicks * 1000 / r.impressions > baseline.medianClicksPer1000
    && r.likes * 1000 / r.impressions >= baseline.medianLikesPer1000).map(r => [r.id, r.text]));
  const conditional: Observation[] = [], other: Observation[] = [];
  for (const row of generated) {
    const bucket = /^(?:if|when|once)\s/i.test(row.text.trimStart()) ? conditional : other;
    bucket.push(row);
  }
  const openings = conditional.length >= 5 && other.length >= 5
    ? { conditional: medians(conditional), other: medians(other) } : null;
  return { version: 'owner-outcomes-1', from: current.from, untilExclusive: current.untilExclusive,
    ...buildAudienceRanking(generated),
    owner: medians(owner), generated: baseline, winners, evidenceIds: [...owner, ...generated].map(r => r.id).sort(),
    ...(openings && openings.conditional.medianImpressions < .8 * openings.other.medianImpressions
      && openings.conditional.medianClicksPer1000 < openings.other.medianClicksPer1000
      ? { conditionalOpenings: openings } : {}) };
}

/** Only highlight an exact, independently eligible owner example already in the
 * six-example packet. Never freeze the text pool or project its IDs to a model. */
export function freezeAudienceLearning(study: AudienceStudy | null | undefined,
  examples: { id: string; content: string; topic?: string }[], subjectTexts: string[] = [], runId?: string): AudienceLearning | undefined {
  if (!study) return;
  const matches = examples.filter(e => study.winners.get(e.id) === e.content);
  const match = selectRegisterMatchedDictionAnchors(matches, subjectTexts)[0] || matches[0];
  if (!match) return;
  const { winners, ...summary } = study;
  // Random job UUIDs give a stable split. Group the entire tournament so
  // contenders sharing an ideation request never get opposing instructions.
  const decisionTrial = runId?.startsWith('generation-job-') && !runId.startsWith('generation-job-regenerate-')
    ? (createHash('sha256').update('decision-v1/' + runId).digest()[0] < 128 ? 'control-v1' : 'decision-v1')
    : undefined;
  return { ...summary, ownerExampleId: match.id, ...(decisionTrial ? { decisionTrial } : {}) };
}
