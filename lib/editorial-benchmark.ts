import { editorialHash } from './editorial-contract';
import { continuousSelectionScore, premiseSelectionScore } from './editorial-selection-score';
import { normalized, type EditorialChoice, type EditorialDimension } from './editorial-preferences';
import type { DraftCandidate, IdeaCandidate } from './types';

export type BenchmarkArm = {
  draftId: string; ideaId: string; topic: string; premise: string; wording: string; assessmentHash: string;
  selectionEvidence?: import('./audience-ranking').SelectionEvidence;
  premiseRanking: IdeaCandidate['premiseRanking'] | null;
  editorial: number; outcome: number | null; calibrated: boolean; belowThreshold: boolean; diagnostics: string[];
};
type Prediction = Record<EditorialDimension, EditorialChoice | null>;
export type BenchmarkPair = {
  id: string; runId: string; requestKey: string; A: BenchmarkArm; B: BenchmarkArm;
  frozen: Prediction; holdout: boolean; release?: string;
};
type Answered = { pair: BenchmarkPair; premise: EditorialChoice; wording: EditorialChoice };

export function benchmarkArm(idea: IdeaCandidate, draft: DraftCandidate): BenchmarkArm {
  const decision = draft.editorialDecision!;
  return {
    draftId: draft.id, ideaId: idea.id, topic: idea.topic, premise: idea.publicMove || idea.claim,
    wording: draft.content, assessmentHash: decision.assessmentHash, premiseRanking: idea.premiseRanking || null,
    editorial: decision.assessment.editorialScore, outcome: Number.isFinite(draft.rewardPrediction) ? draft.rewardPrediction! : null,
    ...(draft.scoreProvenance?.selectionEvidence ? { selectionEvidence: draft.scoreProvenance.selectionEvidence } : {}),
    calibrated: (draft.scoreProvenance?.calibration?.calibrationWeight || 0) > 0,
    belowThreshold: draft.rejectionCodes.includes('editorial_below_threshold'),
    diagnostics: draft.diagnosticCodes || draft.scoreProvenance?.editorialDiagnostics || [],
  };
}

// This is a two-way rank check on the displayed alternatives. A different
// candidate may have won the full tournament. Missing data and ties abstain.
function predict(A: BenchmarkArm, B: BenchmarkArm, replay: boolean): Prediction {
  const pick = (a?: number, b?: number): EditorialChoice | null =>
    !Number.isFinite(a) || !Number.isFinite(b) || a === b ? null : a! > b! ? 'A' : 'B';
  const premiseScore = (arm: BenchmarkArm) => arm.premiseRanking && replay
    ? premiseSelectionScore(arm.premiseRanking) : arm.premiseRanking?.score;
  const copyScore = (arm: BenchmarkArm) => arm.outcome == null ? undefined : continuousSelectionScore(
    arm.editorial, arm.outcome, arm.wording, arm.diagnostics, A.calibrated && B.calibrated, arm.selectionEvidence,
  ).selectionScore;
  return {
    premise: pick(premiseScore(A), premiseScore(B)),
    wording: A.belowThreshold ? B.belowThreshold ? 'neither' : 'B' : B.belowThreshold ? 'A' : pick(copyScore(A), copyScore(B)),
  };
}

export function benchmarkPair(binding: string[], runId: string, requestKey: string, A: BenchmarkArm, B: BenchmarkArm, release?: string): BenchmarkPair {
  const frozen = predict(A, B, false);
  // Split whole judgments before the answer. Never use the holdout vote to
  // steer generation, even when the owner supplies an explicit reason.
  const holdout = parseInt(requestKey.slice(0, 8), 16) % 5 === 0;
  const cohort = release && /^(?:[a-f0-9]{12}|mixed)$/.test(release) ? release : 'unknown';
  const id = editorialHash([binding, runId, requestKey, A, B, frozen, holdout, cohort]);
  return { id, runId, requestKey, A, B, frozen, holdout, release: cohort };
}

function measure(rows: Answered[], dimension: EditorialDimension, replay: boolean) {
  let matched = 0, scored = 0, neither = 0;
  for (const row of rows) {
    const { A, B, frozen } = row.pair;
    const predicted = (replay ? predict(A, B, true) : frozen)[dimension];
    if (row[dimension] === 'neither') neither++;
    if (!predicted) continue;
    scored++;
    if (predicted === row[dimension]) matched++;
  }
  return { matched, scored, abstained: rows.length - scored, ownerNeither: neither, agreement: scored ? matched / scored : null };
}

export function summarizeBenchmark(rows: Answered[], singles: { dimension: EditorialDimension; text: string }[], totalVotes: number) {
  const summarize = (input: Answered[], replay = false) => ({
    pairs: input.length, premise: measure(input, 'premise', replay), wording: measure(input, 'wording', replay),
  });
  const content = ({ pair: { A, B } }: Answered) => [A.premise, B.premise, A.wording, B.wording].map(normalized);
  // Exact repeats of an imported choice or a learning pair cannot serve as
  // independent test items. Also count a repeated holdout text only once.
  const seen = new Set([...singles.map(choice => normalized(choice.text)), ...rows.filter(row => !row.pair.holdout).flatMap(content)]);
  const withheld = rows.filter(row => row.pair.holdout);
  const unseen = withheld.filter(row => {
    const texts = content(row);
    if (texts.some(key => seen.has(key))) return false;
    texts.forEach(key => seen.add(key));
    return true;
  });
  return {
    version: 'editorial-benchmark-1', votes: totalVotes, missingSnapshot: totalVotes - rows.length,
    oneSidedEvidence: {
      premise: singles.filter(row => row.dimension === 'premise').length,
      wording: singles.filter(row => row.dimension === 'wording').length,
    },
    blindAtVote: summarize(rows),
    holdout: {
      withheld: withheld.length, overlapExcluded: withheld.length - unseen.length,
      frozen: summarize(unseen), replay: summarize(unseen, true),
      // Attribute prospective results to the writer that produced the texts,
      // not the release running the report or the date of the operator's vote.
      byRelease: [...new Set(unseen.map(row => row.pair.release || 'unknown'))].map(release => ({
        release, ...summarize(unseen.filter(row => (row.pair.release || 'unknown') === release)),
      })),
    },
    scope: 'Blind agreement measures the two displayed options. Replay applies current ranking formulas to frozen inputs. It cannot measure new prompts or model responses. One-sided choices are excluded.',
  };
}
