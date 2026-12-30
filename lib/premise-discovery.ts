import { CONCRETE_CHOICE_POLICY } from './concrete-choice';
import type { OriginalEditorialContext } from './original-editorial-context';

/** A frozen request without this marker keeps the earlier idea and judge prompts. */
export const PREMISE_DISCOVERY_POLICY = 'premise-discovery-2';
export type PremiseDiscoveryPolicy = 'premise-discovery-1' | typeof PREMISE_DISCOVERY_POLICY;

export function usePremiseDiscovery(contexts: OriginalEditorialContext[]) {
  return contexts.every(c => (c.premiseDiscoveryPolicy === PREMISE_DISCOVERY_POLICY || c.premiseDiscoveryPolicy === 'premise-discovery-1')
      && c.concreteChoicePolicy === CONCRETE_CHOICE_POLICY)
    && contexts.some(c => c.subject.permittedModes.includes('opinion'));
}

export function useDecisionFirst(contexts: OriginalEditorialContext[]) {
  return usePremiseDiscovery(contexts) && contexts.every(c => c.premiseDiscoveryPolicy === PREMISE_DISCOVERY_POLICY);
}

// With the earlier optional cue, the model could label a market forecast
// a "decision" without ever identifying a person who would act differently.
export const DECISION_FIRST_IDEAS = ' For each opinion brief, make the three bets independent. Think at the scale of a single person. The FIRST idea must identify someone who would decline, the precise occasion or constraint that changes their mind, and what they choose instead. For a product, find a purchase that currently never happens. Put the decisive detail in publicMove. Use the second idea for a different decision the author could make about the subject. The third is open. Each publicMove should be one plain sentence short enough to say aloud. Do not pad it with invented dates, quantities, broad claims about what consumers want, analogies to past categories, or predictions about which brands win. A bet or hypothetical can stand on its own. For topics where no such decision is plausible, keep the subject and find another specific consequence.';
export const DECISION_FIRST_JUDGMENT = ' Check the choice in each opinion. Would removing the decisive detail change the choice? An author willing to make a specific decision for a surprising reason is stronger than a general claim about a category. Discount analogies that leave the reader guessing what anyone would actually do. A format, brevity or appearing first earns no bonus. Reward an equally sharp independent idea on its own merits.';

export const PREMISE_DISCOVERY_IDEAS = ' For each brief permitting opinions, make the three bets independent. Could one be wrong while the other two hold? Replace paraphrases. For the decision idea, start with someone who would decline. What do they do instead, including doing nothing? Find the small change in circumstances that would make the same person choose differently. Put the decisive detail in publicMove so the judgment survives without supportingReasoning. Keep imagined behavior hypothetical. Skip this angle if it requires an invented fact or a change of subject.';

export const PREMISE_DISCOVERY_JUDGMENT = ' For a proposed choice, ask what the person would otherwise do. Would removing the decisive detail change the choice? Reward an unexpected, plausible answer visible in the premise itself. A conditional, a particular format or an extra detail earns no bonus on its own. Judge other kinds of ideas on their own merits.';
