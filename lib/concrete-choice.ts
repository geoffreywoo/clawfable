/** Frozen on fresh original briefs. A paid job without this marker must
 * recreate its old model requests exactly. */
export const CONCRETE_CHOICE_POLICY = 'concrete-choice-1';

export const CHOICE_IDEAS = ' For opinion briefs marked concreteChoicePolicy, use one of the three ideas to explore what the author would actually choose if the insight were true. Find a specific moment, constraint or tradeoff, and a decision that would reveal it. This can be a label on a product, a default in software or a term in a deal. Make the judgment legible to the writer. Save the precise wording for the draft. Skip this angle if it would change the subject or require invented facts.';

export const CHOICE_WRITING = ' For an opinion with a natural decision, spend one of the three drafts showing the decision itself. For a consumer product, imagine the moment someone reaches for it. Try naming the product so the name alone gives away when or why they want it. In other fields try the exact default you would set or the clause you would put in a contract. Frame invented choices as hypothetical. Keep enough of the subject for the reader to infer the selected thought. End at the revealing detail. Cut the strategy explanation, sales pitch and closing moral. Test it privately: would the point disappear if you changed that detail? If the idea does not fit, write a different form. Keep the other drafts independent. Never borrow an example, assert a launch or imply brand involvement.';

export const CHOICE_JUDGMENT = ' For opinions, infer the judgment from the proposed choice itself. If a reader can recover the specific argument from a name, setting or deal term, give it full substance credit even when unstated. Prefer the revealing choice to a paraphrase explaining the market. If the detail could be swapped freely, it is decoration. A catchy label, short length or repeated formula alone earns no advantage. Distinguish a hypothetical proposal from a factual claim. Keep every evidence and attribution requirement.';

export const NAME_EDIT_LESSON = 'A shorter edit proposed a product name. Ask whether a specific choice lets the reader infer the use case. Transfer that idea only when it fits. Vary the form.';

/** The conditional must cover the whole statement, match subject and end
 * in a literal name. A proposed clock label may be written without quotes.
 * Never accept a dosage, date, statistic, handle or a second sentence. */
export function proposedProductName(text: string): 'clock' | 'words' | null {
  const match = /^if (i|we) were (?:launching|making|selling|building|starting) an? [a-z][a-z-]*(?: [a-z][a-z-]*){0,5},? \1(?:['’]d| would) (?:just )?(?:name|call) it (?:"([^"\n]{1,40})"|“([^“”\n]{1,40})”|([0-9]{1,2} ?[ap]m))\.?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[2] || match[3] || match[4];
  if (/^(?:1[0-2]|[1-9]) ?[ap]m$/i.test(name)) return 'clock';
  return /^[a-z][a-z-]*(?: [a-z][a-z-]*){0,3}$/i.test(name) ? 'words' : null;
}

/** Only describe the observed transformation. A recorded operator edit
 * supplies no evidence of personal authorship or audience response. */
export function proposedNameEdit(before: string, after: string) {
  return after.length < before.length * 0.85 && after.length <= 180
    && proposedProductName(after) !== null
    && !/\b(?:name|call) (?:it|the [a-z -]{2,28}) /i.test(before);
}
