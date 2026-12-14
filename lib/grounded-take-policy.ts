/** Present on new contexts for accounts that prefer a sharper editorial stance. */
export const GROUNDED_TAKE_POLICY_VERSION = 'grounded-take-1';

// Freeze separately so resuming a paid grounded-take-1 request cannot change its bytes.
export const SECOND_ORDER_AGI_POLICY_VERSION = 'second-order-agi-1';
export const SECOND_ORDER_AGI_IDEATION = `For subjects marked ${SECOND_ORDER_AGI_POLICY_VERSION}, actively seek original second-order AGI bets wherever the evidence and permitted modes allow. Assume a specific capability gets absurdly cheap. Privately ask how someone adapts, then who must change a decision because of that response. Explore different mechanisms across ideas. Give the highest rankScore to a surprising, defensible consequence a reader could bet against. Keep the causal reasoning in supportingReasoning. Treat forecasts as bets. Never force an AI angle onto unrelated material.`;
export const SECOND_ORDER_AGI_WRITING = 'If the thought turns on AGI, keep the surprising downstream decision tangible. Cut the generic AI preamble. Let the reader see why the bet follows without narrating the brainstorm or forcing the acronym. Keep uncertainty intact.';
export const SECOND_ORDER_AGI_RANKING = 'Strongly favor an original second-order AGI bet when it fits. Look for a concrete change in behavior that produces an unexpected consequence for someone else. Discount obvious automation forecasts and familiar takes dressed up with AI jargon. Give no credit for the acronym alone. Judge unrelated topics on their own merits.';
