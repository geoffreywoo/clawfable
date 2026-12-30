import { observeChoice, type EditorialComparisonGuidance, type EditorialDimension } from './editorial-preferences';
import { hasConcreteConsequence } from './editorial-specificity';
import { median } from './performance-signals';

// Predeclared features. Never learn from a word unique to a winner, or compare
// owner reach against generated reach to infer the effect of a writing choice.
const features = {
  compact: (text: string) => Array.from(text.trim()).length <= 140,
  forecastLabel: (text: string) => /\b(?:bets?|betting|predict|prediction)\b/i.test(text),
  question: (text: string) => text.includes('?'),
  consequence: hasConcreteConsequence,
};
type Feature = keyof typeof features;
type Observation = { text: string; impressions: number; clicks: number; likes: number; bookmarks: number | null };

function summarize(rows: Observation[]) {
  const rate = (key: 'likes' | 'clicks' | 'bookmarks') =>
    median(rows.map(row => 1000 * row[key]! / row.impressions), 0);
  return { posts: rows.length, reach: median(rows.map(row => row.impressions), 0),
    profileClicksPer1000: rate('clicks'), likesPer1000: rate('likes'), bookmarksPer1000: rate('bookmarks') };
}
type Summary = ReturnType<typeof summarize>;
type Contrast = { feature: Feature; present: Summary; absent: Summary; adjustment: number };
export type AudienceRanking = { version: 'audience-ranking-1'; posts: number; contrasts: Contrast[] };

// Median reach and per-post profile interest must agree. Do not favor a group
// that loses over a fifth of its median like or bookmark rate. Shrink by the
// smaller sample and cap even a very strong result at three ranking points.
function adjustment(a: Summary, b: Summary) {
  const gap = (x: number, y: number) => (x - y) / (x + y || 1);
  const reach = gap(a.reach, b.reach);
  const clicks = gap(a.profileClicksPer1000, b.profileClicksPer1000);
  if (reach * clicks <= 0) return 0;
  const [better, worse] = reach > 0 ? [a, b] : [b, a];
  if (better.likesPer1000 < .8 * worse.likesPer1000 || better.bookmarksPer1000 < .8 * worse.bookmarksPer1000)
    return 0;
  const n = Math.min(a.posts, b.posts);
  const lift = Math.min(1, 3 * Math.min(Math.abs(reach), Math.abs(clicks)));
  return Number((Math.sign(reach) * .03 * lift * n / (n + 10)).toFixed(6));
}

/** Only pass the study's generated, exact-copy, matched-age training rows.
 * Missing bookmark counts never turn into zeroes. No example text is frozen. */
export function buildAudienceRanking(generated: Observation[]): { ranking?: AudienceRanking } {
  const rows = generated.filter(row => row.impressions >= 100 && Number.isSafeInteger(row.impressions)
    && [row.bookmarks, row.likes, row.clicks].every(n => Number.isSafeInteger(n) && n! >= 0 && n! <= row.impressions));
  const contrasts: Contrast[] = [];
  for (const feature of Object.keys(features) as Feature[]) {
    const yes: Observation[] = [], no: Observation[] = [];
    for (const row of rows) (features[feature](row.text) ? yes : no).push(row);
    if (Math.min(yes.length, no.length) < 5) continue;
    const present = summarize(yes), absent = summarize(no);
    contrasts.push({ feature, present, absent, adjustment: adjustment(present, absent) });
  }
  return contrasts.length ? { ranking: { version: 'audience-ranking-1', posts: rows.length, contrasts } } : {};
}

export type SelectionEvidence = {
  audience?: AudienceRanking;
  preference?: { dimension: EditorialDimension; matchedTraits: string[] };
};

/** Comparisons have already been scoped to the frozen brief. A selected
 * combination is a weak hint. Never infer a penalty for an unchosen feature. */
export function selectionEvidence(text: string, dimension: EditorialDimension,
  comparisons?: EditorialComparisonGuidance[], ranking?: AudienceRanking): SelectionEvidence | undefined {
  const evidence: SelectionEvidence = {};
  if (dimension === 'wording' && ranking?.version === 'audience-ranking-1') {
    const contrasts = ranking.contrasts.filter(c => features[c.feature](text));
    if (contrasts.length) evidence.audience = { ...ranking, contrasts };
  }
  for (const choice of comparisons || []) {
    for (const trait of choice.chosenTraits || []) {
      if (trait.dimension !== dimension) continue;
      const observed = observeChoice(dimension, trait.topic, text).observed;
      const matchedTraits = trait.observed.filter(t => observed.includes(t));
      if (matchedTraits.length < 2 || matchedTraits.length !== trait.observed.length) continue;
      evidence.preference = { dimension, matchedTraits };
      return evidence;
    }
  }
  return evidence.audience ? evidence : undefined;
}

export function selectionAdjustment(evidence: SelectionEvidence, dimension: EditorialDimension) {
  // Repeated, correlated features cannot stack. Opposing evidence offsets.
  const weights = dimension === 'wording' && evidence.audience?.version === 'audience-ranking-1'
    ? evidence.audience.contrasts.map(c => c.adjustment).filter(n => Number.isFinite(n) && Math.abs(n) <= .03) : [];
  return { audienceAdjustment: Math.max(0, ...weights) + Math.min(0, ...weights),
    preferenceAdjustment: evidence.preference?.dimension === dimension ? .008 : 0 };
}
