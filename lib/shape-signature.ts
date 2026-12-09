import type { Tweet } from './types';

export type DraftOpeningClass = 'first_person_wishlist' | 'first_person_bet' | 'declarative_thesis'
  | 'conditional_either' | 'question' | 'attributed_news' | 'colon_list' | 'short_punch';

export const PRODUCT_WISHLIST_TEMPLATE = /\b(?:product idea\s*:|product i(?:['’]d| would) like\s*:|my dream product\s*:|feature request for\b|i want an? ai\b|i(?:['’]d|\s+would)\s+(?:(?:happily\s+|gladly\s+|easily\s+)?pay\s+(?:[^.!?\n]{0,28}?\s+)?for\s+(?:[\w-]+\s+){0,5}(?:agent|app|product|tool|platform|bot|queue|pager|desk|feature|dashboard|software|subscription|api|model|assistant|service|workflow|alarm|clipboard|tracker|copilot)s?\b|include\s+(?:an?\s+(?:manual|override|feature|mode|button|dashboard|toggle)|[^.!?\n]{0,40}\s+(?:feature|mode|override|dashboard|widget|in\s+(?:an?|the|my)\s+(?:ai\s+)?(?:app|product|tool|agent|platform|stack|build|roadmap))))\b|i wish someone would build\b|someone (?:should|needs to) build\b)/i;
const wishlistOpening = /^(?:i\s+(?:want|wish)|i(?:['’]d| would)\s+like)\b/i;
const attributedSays = /(?:@\w{1,15}|\b(?:the\s+)?(?:company|report|filing|paper|openai|anthropic|nvidia|google|meta|apple|microsoft|amazon|aws|tesla))\s+(?:says|claims|reports|states)\b/i;
function openingClass(text: string): DraftOpeningClass {
  if (PRODUCT_WISHLIST_TEMPLATE.exec(text)?.index === 0 || wishlistOpening.test(text)
    || /^(?:[\w-]+\s+){0,2}product (?:idea|i['’]d like)\s*:/i.test(text)) return 'first_person_wishlist';
  if (/^(?:i(?:['’]d|['’]ll| would| will)? (?:bet|buy|sell|take|back|expect)|i['’]m (?:betting|long|short)|my bet)\b/i.test(text)) return 'first_person_bet';
  if (/^(?:either|if|unless|suppose|assuming)\b/i.test(text)) return 'conditional_either';
  if (attributedSays.exec(text)?.index === 0 || /^(?:per @|from @|@\w{1,15}(?:['’]s\s+|\s+just\s+))/i.test(text)) return 'attributed_news';
  if (/^[^.!?\n]+\?/.test(text)) return 'question';
  if (/^[^.!?:\n]{1,100}:/.test(text)) return 'colon_list';
  if (text.length < 100 && text.split(/\s+/).length <= 9 && !/[.!?]\s+\S/.test(text)) return 'short_punch';
  return 'declarative_thesis';
}

export function classifyDraftShapeSignature(content: string) {
  const text = content.trim();
  const opening = openingClass(text);
  const hasNotXPivot = /,\s*not\s+(?!yet\b|sure\b|really\b|necessarily\b|quite\b|always\b|even\b)(?:an?|the|just|[a-z][a-z0-9-]{2,})\b|\bisn['’]t\b[^.!?\n]{1,60}[.!]\s+it['’]s\b|\bnot\s+[^,.\n]{2,40},\s*but\b/i.test(text);
  const hasAttributedSaysBoilerplate = attributedSays.test(text);
  return { openingClass: opening, hasNotXPivot, hasAttributedSaysBoilerplate,
    signature: [opening, ...(hasNotXPivot ? ['not_x_pivot'] : []), ...(hasAttributedSaysBoilerplate ? ['attributed_says'] : [])].join('+') };
}

/** Most recent first. Exclude replies, removed posts and reservations already in quarantine. */
export function recentOriginalShapeContents(tweets: Tweet[]): string[] {
  return tweets.filter(tweet => tweet.type !== 'reply' && !tweet.followupForTweetId && !tweet.quarantinedAt
    && (tweet.status === 'posted' || tweet.status === 'queued') && tweet.content?.trim())
    .sort((a, b) => (b.postedAt || b.createdAt || '').localeCompare(a.postedAt || a.createdAt || ''))
    .slice(0, 5).map(tweet => tweet.content);
}

export function assessRollingShapeDiversity(content: string, recentContents: string[]) {
  const shape = classifyDraftShapeSignature(content);
  const recentShapes = recentContents.slice(0, 5).map(classifyDraftShapeSignature);
  const openingLimit = shape.openingClass === 'declarative_thesis' || shape.openingClass === 'short_punch' ? 4 : 2;
  const repeated = recentShapes.filter(prior => prior.openingClass === shape.openingClass).length >= openingLimit
    || shape.hasNotXPivot && recentShapes.some(prior => prior.hasNotXPivot)
    || shape.hasAttributedSaysBoilerplate && recentShapes.some(prior => prior.hasAttributedSaysBoilerplate);
  return { shape, recentShapes, diagnosticCodes: repeated ? ['shape_repeat'] : [] };
}
