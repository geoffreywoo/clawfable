import { hasConcreteConsequence, hasEmptyAnalogy } from './editorial-specificity';
import type { IdeaCandidate } from './types';

// Both live selection and the private benchmark use these pure functions.
// A replay freezes model estimates, evidence and history at generation time.
type PremiseInputs = Omit<NonNullable<IdeaCandidate['premiseRanking']>, 'score'>;
export function premiseSelectionScore({ generator, novelty, consequence, steering, topicP90, prescriptivePenalty = 0,
  diagnosticPenalty = 0, freshSourceBoost = 0, comparison }: PremiseInputs) {
  const local = Math.max(0, Math.min(1,
    .30 * generator + .24 * novelty + .23 * consequence + .15 * steering + .08 * topicP90
    - prescriptivePenalty - diagnosticPenalty + freshSourceBoost,
  ));
  return comparison === undefined ? local : .60 * local + .40 * comparison;
}

/** Selection is separate from the prediction and its training features. With
 * no validated outcome model, avoid treating a small prior difference as
 * evidence of a better post. Use the same scale for the entire tournament. */
export function continuousSelectionScore(editorial: number, outcome: number, content: string, diagnostics: string[], calibrated: boolean) {
  const editorialWeight = calibrated ? .20 : .45;
  const consequenceBonus = hasConcreteConsequence(content) ? .025 : 0;
  // Count a canned line once, even when both checks detect the same problem.
  // A single noisy classifier flag cannot demote an otherwise native joke.
  const canned = diagnostics.includes('generated_writing_pattern') && diagnostics.includes('final_cringe_risk');
  const diagnosticPenalty = hasEmptyAnalogy(content) || canned ? .055 : 0;
  const selectionScore = editorialWeight * editorial + (1 - editorialWeight) * outcome + consequenceBonus - diagnosticPenalty;
  return { selectionScore, editorialWeight, consequenceBonus, diagnosticPenalty };
}
