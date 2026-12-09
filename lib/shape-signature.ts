import type { Tweet } from './types';

export type DraftOpeningClass = 'first_person_wishlist' | 'first_person_bet' | 'first_person_preference'
  | 'imperative_prescription' | 'declarative_thesis' | 'conditional_either' | 'question' | 'attributed_news'
  | 'colon_list' | 'short_punch';
export type DraftLineShape = 'one_liner' | 'single_paragraph' | 'two_beat' | 'multi_beat';

export const PRODUCT_WISHLIST_TEMPLATE = /\b(?:product idea\s*:|product i(?:['’]d| would) like\s*:|my dream product\s*:|feature request for\b|i want an? ai\b|i(?:['’]d|\s+would)\s+(?:(?:happily\s+|gladly\s+|easily\s+)?pay\s+(?:[^.!?\n]{0,28}?\s+)?for\s+(?:[\w-]+\s+){0,5}(?:agent|app|product|tool|platform|bot|queue|pager|desk|feature|dashboard|software|subscription|api|model|assistant|service|workflow|alarm|clipboard|tracker|copilot)s?\b|include\s+(?:an?\s+(?:manual|override|feature|mode|button|dashboard|toggle)|[^.!?\n]{0,40}\s+(?:feature|mode|override|dashboard|widget|in\s+(?:an?|the|my)\s+(?:ai\s+)?(?:app|product|tool|agent|platform|stack|build|roadmap))))\b|i wish someone would build\b|someone (?:should|needs to) build\b)/i;
const preferenceOpening = /^(?:i\s+(?:want|wish|don['’]t\s+want|just\s+want)|i(?:['’]d| would)\s+(?:like|love|give|prefer))\b/i;
const midPrescriptiveClause = /(?:^|\n|[.!?,]\s+)(?:i\s+(?:want|wish|don['’]t\s+want|just\s+want)|i(?:['’]d| would)\s+(?:like|love|give|prefer))\b/i;
const imperativePrescriptionOpening = /^(?:put|build|give|make|add|ship|stop|start|don['’]t|let['’]s|show|keep|charge|force|require|ban)\b/i;
const imperativeLineStart = /(?:^|\n)\s*(?:put|build|give|make|add|ship|stop|start|don['’]t|let['’]s|show|keep|charge|force|require|ban)\b/i;
const vocativeColonImperative = /(?:^|\n)[^\S\n]*[^.!?\n:]{1,60}:\s*(?:put|build|give|make|add|ship|stop|start|don['’]t|let['’]s|show|keep|charge|force|require|ban)\b/i;
const attributedSays = /(?:@\w{1,15}|\b(?:the\s+)?(?:company|report|filing|paper|openai|anthropic|nvidia|google|meta|apple|microsoft|amazon|aws|tesla))\s+(?:says|claims|reports|states)\b/i;
function openingClass(text: string): DraftOpeningClass {
  if (PRODUCT_WISHLIST_TEMPLATE.exec(text)?.index === 0
    || /^(?:[\w-]+\s+){0,2}product (?:idea|i['’]d like)\s*:/i.test(text)) return 'first_person_wishlist';
  if (preferenceOpening.test(text)) return 'first_person_preference';
  if (/^(?:i(?:['’]d|['’]ll| would| will)? (?:bet|buy|sell|take|back|expect)|i(?:'m|’m| am) (?:betting|long|short)|my bet)\b/i.test(text)) return 'first_person_bet';
  if (imperativePrescriptionOpening.test(text)) return 'imperative_prescription';
  if (/^(?:either|if|unless|suppose|assuming)\b/i.test(text)) return 'conditional_either';
  if (attributedSays.exec(text)?.index === 0 || /^(?:per @|from @|@\w{1,15}(?:['’]s\s+|\s+just\s+))/i.test(text)) return 'attributed_news';
  if (/^[^.!?\n]+\?/.test(text)) return 'question';
  if (/^[^.!?:\n]{1,100}:/.test(text)) return 'colon_list';
  if (text.length < 100 && text.split(/\s+/).length <= 9 && !/[.!?]\s+\S/.test(text)) return 'short_punch';
  return 'declarative_thesis';
}

function classifyLineShape(text: string): DraftLineShape {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length <= 1) return text.length < 140 ? 'one_liner' : 'single_paragraph';
  return lines.length === 2 ? 'two_beat' : 'multi_beat';
}

function isShortStackedTemplate(text: string, lineShape: DraftLineShape): boolean {
  return (lineShape === 'two_beat' || lineShape === 'multi_beat') && text.length <= 280;
}

export function isPrescriptiveDraft(content: string): boolean {
  const text = content.trim();
  const opening = openingClass(text);
  if (opening === 'first_person_wishlist'
    || opening === 'first_person_preference'
    || PRODUCT_WISHLIST_TEMPLATE.test(text)
    || midPrescriptiveClause.test(text)
    || vocativeColonImperative.test(text)) {
    return true;
  }
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const multiBeat = lines.length >= 2 || /[.!?]\s+\S/.test(text);
  return multiBeat && (opening === 'imperative_prescription' || imperativeLineStart.test(text));
}

export function classifyDraftShapeSignature(content: string) {
  const text = content.trim();
  const opening = openingClass(text);
  const lineShape = classifyLineShape(text);
  const hasNotXPivot = /,\s*not\s+(?!yet\b|sure\b|really\b|necessarily\b|quite\b|always\b|even\b)(?:an?|the|just|[a-z][a-z0-9-]{2,})\b|\bisn['’]t\b[^.!?\n]{1,60}[.!]\s+it['’]s\b|\bnot\s+[^,.\n]{2,40},\s*but\b/i.test(text);
  const hasAttributedSaysBoilerplate = attributedSays.test(text);
  return { openingClass: opening, lineShape, hasNotXPivot, hasAttributedSaysBoilerplate,
    signature: [opening, lineShape, ...(hasNotXPivot ? ['not_x_pivot'] : []), ...(hasAttributedSaysBoilerplate ? ['attributed_says'] : [])].join('+') };
}

/** Most recent first. Exclude replies, removed posts and reservations already in quarantine. */
export function recentOriginalShapeContents(tweets: Tweet[]): string[] {
  return tweets.filter(tweet => tweet.type !== 'reply' && !tweet.followupForTweetId && !tweet.quarantinedAt
    && (tweet.status === 'posted' || tweet.status === 'queued') && tweet.content?.trim())
    .sort((a, b) => (b.postedAt || b.createdAt || '').localeCompare(a.postedAt || a.createdAt || ''))
    .slice(0, 5).map(tweet => tweet.content);
}

export function getSaturatedShapes(recentContents: string[]): string[] {
  const recentTrimmed = recentContents.slice(0, 5).map(item => item.trim());
  const recentShapes = recentTrimmed.map(classifyDraftShapeSignature);
  const saturated = new Set<string>();
  const openingCounts = new Map<DraftOpeningClass, number>();
  for (const shape of recentShapes) {
    openingCounts.set(shape.openingClass, (openingCounts.get(shape.openingClass) || 0) + 1);
  }
  for (const [opening, count] of openingCounts) {
    if (opening === 'declarative_thesis' || opening === 'short_punch') continue;
    const saturationFloor = opening === 'first_person_wishlist' ? 1 : 2;
    if (count >= saturationFloor) saturated.add(opening);
  }
  if (recentShapes.filter((shape, index) => isShortStackedTemplate(recentTrimmed[index], shape.lineShape)).length >= 3) {
    saturated.add('two_beat');
  }
  if (recentShapes.some(shape => shape.hasNotXPivot)) saturated.add('not_x_pivot');
  if (recentShapes.some(shape => shape.hasAttributedSaysBoilerplate)) saturated.add('attributed_says');
  return [...saturated];
}

export function assessRollingShapeDiversity(content: string, recentContents: string[]) {
  const text = content.trim();
  const shape = classifyDraftShapeSignature(text);
  const recentTrimmed = recentContents.slice(0, 5).map(item => item.trim());
  const recentShapes = recentTrimmed.map(classifyDraftShapeSignature);
  const diagnosticCodes: string[] = [];
  if (shape.hasNotXPivot && recentShapes.some(prior => prior.hasNotXPivot)) {
    diagnosticCodes.push('shape_repeat_not_x_pivot');
  }
  if (shape.hasAttributedSaysBoilerplate && recentShapes.some(prior => prior.hasAttributedSaysBoilerplate)) {
    diagnosticCodes.push('shape_repeat_attributed_says');
  }
  const sameOpeningCount = recentShapes.filter(prior => prior.openingClass === shape.openingClass).length;
  const formulaic = shape.openingClass !== 'declarative_thesis' && shape.openingClass !== 'short_punch';
  if (formulaic && sameOpeningCount >= 4) {
    diagnosticCodes.push('shape_repeat_formulaic_streak');
  }
  const openingRepeated = formulaic && sameOpeningCount >= 2 && sameOpeningCount < 4;
  const twoBeatRepeated = isShortStackedTemplate(text, shape.lineShape)
    && recentShapes.filter((prior, index) => isShortStackedTemplate(recentTrimmed[index], prior.lineShape)).length >= 3;
  if (openingRepeated || twoBeatRepeated) {
    diagnosticCodes.push('shape_repeat');
  }
  return { shape, recentShapes, diagnosticCodes };
}
