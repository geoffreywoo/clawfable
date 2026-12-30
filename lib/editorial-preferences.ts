/** Only topical labels, user-supplied reasons and bounded observations reach the writer.
 * Raw choices remain private. A chosen feature is observable; its motive is unknown. */
export type EditorialDimension = 'premise' | 'wording';
export type EditorialChoice = 'A' | 'B' | 'neither';
export interface SelectedTraits {
  dimension: EditorialDimension;
  topic: string;
  observed: string[];
}
export interface EditorialComparisonGuidance {
  id: string;
  topicA: string;
  topicB?: string;
  premise?: EditorialChoice;
  wording?: EditorialChoice;
  reason?: string;
  chosenTraits?: SelectedTraits[];
}

export const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function observeChoice(dimension: EditorialDimension, topic: string, text: string): SelectedTraits {
  const observed: string[] = [];
  if (dimension === 'premise') {
    if (/\b(capture[sd]?|retains?|owns?|earns?|keeps?)\b.{0,45}\b(value|upside|profit|returns?|margin|benefits?)\b/i.test(text))
      observed.push('who captures the economic benefit');
    if (/\b(while|even as|despite|although|yet|but)\b/i.test(text)) observed.push('contrasting outcomes');
    if (/\b(hire[sd]?|fir(?:e[sd]?|ing)|layoffs?|workers?|employees?|managers?)\b/i.test(text)) observed.push('a workforce consequence');
    if (/\b(incentives?|pays?|costs?|revenue|pricing|salary|salaries|wages?)\b/i.test(text)) observed.push('an economic incentive or cost');
    if (/\b(if|unless|assuming)\b/i.test(text)) observed.push('conditional premise');
    if (/\b(will|predict|forecast|my bet)\b/i.test(text)) observed.push('forecast');
    if (/\d/.test(text)) observed.push('quantified premise');
    if (!observed.length && text.includes('?')) observed.push('question');
  } else {
    // A challenge to a selective standard carries meaning beyond its casing.
    // This describes the line, without guessing the owner's reason for choosing it.
    if (/\b(?:you|your)\b/i.test(text) && /\b(?:only|except|exempt|spares?|unless)\b/i.test(text)
      && /\b(?:protect\w*|defend\w*|hierarchy|privilege\w*|hypocrisy|double standard)\b/i.test(text))
      observed.push('challenges who gets protected by a selective standard');
    observed.push(text.length <= 140 ? 'compact' : text.length <= 280 ? 'single tweet length' : 'extended');
    if (/^if\b/i.test(text.trim())) observed.push('conditional opening');
    if (/\b(you|your|yours)\b/i.test(text)) observed.push('direct address');
    if (/\b(i|me|my)\b/i.test(text)) observed.push('first person');
    if (/\n\s*\n/.test(text)) observed.push('paragraph breaks');
    if (text.includes('?')) observed.push('question');
    if (/[a-z]/.test(text) && !/[A-Z]/.test(text)) observed.push('lowercase');
  }
  return { dimension, topic, observed: observed.slice(0, 4) };
}

// Only a specific whole term or phrase may extend a match beyond an exact
// category. In particular, a preference tagged "AI" cannot span all AI topics.
function matches(topic: string, query: string, subject: string) {
  const key = normalized(topic);
  if (!key) return false;
  if (key === normalized(query)) return true;
  const tokens = (s: string) => normalized(s).match(/[\p{L}\p{N}]+/gu) || [];
  const words = tokens(key);
  if (!words.length || (words.length === 1 && words[0].length < 3)) return false;
  const phrase = ' ' + words.join(' ') + ' ';
  return [query, subject].some(s => (' ' + tokens(s).join(' ') + ' ').includes(phrase));
}

export function preferenceForBrief(row: EditorialComparisonGuidance, topic: string, subject: string) {
  const exact = [row.topicA, row.topicB].some(t => t && normalized(t) === normalized(topic));
  const reason = exact && row.reason?.trim() && row.reason.length <= 280 ? row.reason : undefined;
  const chosenTraits = row.chosenTraits?.filter(t => t.observed.length && matches(t.topic, topic, subject)).slice(0, 2);
  if (!reason && !chosenTraits?.length) return null;
  // Discard the unrelated arm of a cross-topic comparison when there is no
  // explicit explanation to interpret. Never turn a "neither" into a choice.
  return {
    id: row.id, topicA: reason ? row.topicA : chosenTraits![0].topic,
    ...(reason ? { topicB: row.topicB, premise: row.premise, wording: row.wording, reason } : {}),
    ...(chosenTraits?.length ? { chosenTraits } : {}),
  };
}
