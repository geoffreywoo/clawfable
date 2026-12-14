/**
 * Small, auditable tie signal, never a test of truth or eligibility. Look for
 * a decision with an object, or an action connected to a downstream change.
 * Numbers, topic labels and units of time alone are not consequences.
 */
export function hasConcreteConsequence(text: string): boolean {
  const line = text.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ');
  const action = /\b(?:hir(?:e[sd]?|ing)|fir(?:e[sd]?|ing)|replac(?:e[sd]?|ing)|lay(?:s|ing)? off|funds?|acquires?|promotes?|cuts?|outsources?|stop(?:s|ped)? (?:paying|hiring)|switch(?:es)? to|cancels?|sells?|owns?|loses?|skips?|drops?|(?:pay|bid|charge)s? for)\s+(?:(?:the|an?|my|our|your|their|its|more|fewer|all|another|every|first|last|next|new|\d+)\s+){0,4}([a-z]{3,})\b/.exec(line);
  if (action && !/^(?:and|are|the|that|this|them|anyone|future|world|game|market|day|power|signal|value|narrative|anything|something|everything|nothing|more|less|you|for|was|will|would|only|still|never|can|should|could)$/.test(action[1])) return true;
  const dependency = /\b(?:if|when|as soon as|once|after|while|even as|until|because|so that|instead of|without|rather than|for every)\b/;
  const transfer = /\b(?:captures?|collects?|keeps?|gets?|pockets?|loses?|takes?|earns?|raises?|cuts?|saves?|pays?|spends?|moves?|migrates?|shifts?|falls?|rises?|doubles?|halves?)\b/;
  const stake = /\b(?:margins?|upside|ownership|equity|returns?|revenue|profits?|rents?|prices?|pricing|costs?|wages?|fees?|payroll|budgets?|headcount|salary|salaries|jobs?|customers?|bottleneck|moat|votes?|hours?|days?|weeks?)\b/;
  return dependency.test(line) && transfer.test(line) && stake.test(line);
}

/** A commodity simile followed by an unnamed winner leaves the causal
 * step to the reader. An actual change of behavior can earn the metaphor. */
export function hasEmptyAnalogy(text: string): boolean {
  return /\b(?:like|as (?:cheap|common|free|abundant) as|the new) (?:air|water|oil|electricity|gold|oxygen|sand|dirt)\b/i.test(text)
    && /\b(?:whoever|whomever|the winners?|those who|the (?:real )?(?:edge|moat|arbitrage|opportunity))\b/i.test(text)
    && !hasConcreteConsequence(text);
}

/** Narrow factual presuppositions often missed by numeric claim checks.
 * An explicit hypothetical or an open question about whether a relationship
 * holds is different from asking why an asserted relationship holds.
 */
export function hasUnbackedPremise(content: string, supportedFacts?: string[] | null): boolean {
  const patterns = [
    /\b(?:pric(?:e[sd]?|ing)|valu(?:e[sd]?|ing)|count(?:s|ed|ing)?|set(?:s|ting)?|treat(?:s|ed|ing)?)\b[^.!?]{1,88}\b(?:at|as|to) (?:zero|nothing|worthless|free)\b/i,
    /\b(?:models?|measures?|accounts? for|considers?|ignores?) (?:every|all|no) (?:\w+ ){0,3}(?:risks?|benefits?|costs?|harms?)\b/i,
    /\b(?:the|is|are) (?:single )?(?:highest|lowest|best|worst)[ -](?:return(?:ing)?|yield(?:ing)?|performing|grossing) (?:asset|investment|sector|fund|stock|company|industry|business)\b/i,
  ];
  const normalize = (line: string) => line.toLowerCase().replace(/\s+/g, ' ').trim();
  // A shared predicate is insufficient. The actor, polarity and qualifiers
  // must match too. A question in a source is never affirmative evidence.
  const assertion = (text: string) => normalize(text).replace(/[.!]+$/, '');
  const facts = new Set((supportedFacts || []).filter(fact => typeof fact === 'string' && !fact.includes('?')).map(assertion));
  return normalize(content).split(/(?<=[.!?])\s+/).some(sentence => {
    if (facts.has(assertion(sentence))) return false;
    return patterns.some(pattern => {
      const match = pattern.exec(sentence);
      if (!match) return false;
      const before = sentence.slice(0, match.index);
      // Only exempt a conditional in the same clause. "If X, why does Y
      // ignore every cost?" still asserts something about Y.
      if (/\b(?:if|suppose|assuming|imagine|would|could|might|may|will)\b[^,;:]*$/.test(before.split(/\b(?:when|since|given|because|even though|despite)\b/).at(-1)!)) return false;
      if (/^(?:do|does|did|is|are|should|can|would|could)\b/.test(sentence) && sentence.endsWith('?')
        && !/\b(?:when|since|given|because|even though|despite|if in fact)\b/.test(before)) return false;
      return true;
    });
  });
}
