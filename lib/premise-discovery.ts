import { CONCRETE_CHOICE_POLICY } from './concrete-choice';
import type { OriginalEditorialContext } from './original-editorial-context';

/** A frozen request without this marker keeps the earlier idea and judge prompts. */
export const PREMISE_DISCOVERY_POLICY = 'premise-discovery-1';

export function usePremiseDiscovery(contexts: OriginalEditorialContext[]) {
  return contexts.every(c => c.premiseDiscoveryPolicy === PREMISE_DISCOVERY_POLICY && c.concreteChoicePolicy === CONCRETE_CHOICE_POLICY)
    && contexts.some(c => c.subject.permittedModes.includes('opinion'));
}

export const PREMISE_DISCOVERY_IDEAS = ' For each brief permitting opinions, make the three bets independent. Could one be wrong while the other two hold? Replace paraphrases. For the decision idea, start with someone who would decline. What do they do instead, including doing nothing? Find the small change in circumstances that would make the same person choose differently. Put the decisive detail in publicMove so the judgment survives without supportingReasoning. Keep imagined behavior hypothetical. Skip this angle if it requires an invented fact or a change of subject.';

export const PREMISE_DISCOVERY_JUDGMENT = ' For a proposed choice, ask what the person would otherwise do. Would removing the decisive detail change the choice? Reward an unexpected, plausible answer visible in the premise itself. A conditional, a particular format or an extra detail earns no bonus on its own. Judge other kinds of ideas on their own merits.';
