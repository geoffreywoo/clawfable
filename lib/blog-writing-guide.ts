import { isGeoffreyAccount } from './account-taste';
import type { OriginalOwnerGuidance } from './original-editorial-context';
import type { AgentLearnings, BlogEssayReference, BlogWritingGuide, StyleFingerprint } from './types';

export const GEOFFREY_BLOG_SITE_URL = 'https://www.geoffreywoo.com/';
export const GEOFFREY_BLOG_RSS_URL = 'https://www.geoffreywoo.com/essays/rss/';

const MAX_RSS_BYTES = 512 * 1024;
const DEFAULT_RSS_TIMEOUT_MS = 10_000;

const CORPORATE_FILLER_PATTERN = /\b(?:synerg(?:y|ies)|paradigm|holistic|thought\s+leader(?:ship)?|best-in-class|unlock\s+value|key\s+imperative|moving\s+forward)\b/i;

const CORE_CRAFT_PRINCIPLES = [
  'Open cold with the direct thesis or contradiction; never warm up with background framing or polite throat-clearing.',
  'Use concrete economic and status analogies (waitlists, lotteries, hourly rates, bottlenecks) rather than abstract buzzwords.',
  'Write anti-performative, high-agency prose: call out consensus theater without softening into balanced advice.',
  'Shift casing naturally across stakes: lowercase for candid, unpolished takes; standard casing for explicit frameworks.',
];

const CORE_WORLDVIEW_FRAMES = [
  'Track where scarcity rotates next as execution gets cheaper: people, proprietary data, physical bottlenecks, trust.',
  'Sit deeply with frontier tech trees across software, robotics, applied biology, and physical manufacturing rather than chasing consensus.',
  'Favor speed and ruthless focus on 1-3 real actions over busywork.',
];

const CORE_CADENCE_NOTES = [
  'Vary sentence length cleanly between short punchy declarations and tighter analytical beats.',
  'Compress essay depth into one or two sharp X beats; never paste LP greetings or long-form setups.',
  'Use direct first person ("i" / "we") without em-dash chains, hashtags, or closing slogans.',
];

const CURATED_BASELINE_ESSAYS: BlogEssayReference[] = [
  {
    title: 'purity of craft',
    url: 'https://www.geoffreywoo.com/purity-of-craft/',
    publishedAt: '2026-11-07T04:17:53.000Z',
    excerpt: 'Re-focus on sourcing, sector focus, value-add, and vc marketing across AI, robots, applied-AI bio, and manufacturing chokepoints.',
    wordCount: 740,
    lowercaseLeadRatio: 0.4,
    avgSentenceWords: 16.5,
    questionCount: 1,
  },
  {
    title: 'create, not chase',
    url: 'https://www.geoffreywoo.com/create-not-chase/',
    publishedAt: '2026-10-09T16:33:30.000Z',
    excerpt: 'As digital execution gets cheaper, scarcity rotates to bottlenecks; sit deeply with the technology tree instead of chasing consensus logos.',
    wordCount: 490,
    lowercaseLeadRatio: 0.55,
    avgSentenceWords: 15.8,
    questionCount: 3,
  },
  {
    title: 'born again.',
    url: 'https://www.geoffreywoo.com/born-again/',
    publishedAt: '2026-09-28T06:01:49.000Z',
    excerpt: 'Human behavior is reinforced, reflexive performance art; others only judge you through your actions.',
    wordCount: 540,
    lowercaseLeadRatio: 0.85,
    avgSentenceWords: 14.2,
    questionCount: 4,
  },
  {
    title: '[Anti Fund] August 2026: Scarcity',
    url: 'https://www.geoffreywoo.com/anti-fund-august-2026-scarcity/',
    publishedAt: '2026-08-20T02:31:38.000Z',
    excerpt: 'Value accrues to scarcity, and AI is transforming what is scarce toward people, trust, and atoms.',
    wordCount: 515,
    lowercaseLeadRatio: 0.15,
    avgSentenceWords: 15.4,
    questionCount: 2,
  },
  {
    title: 'API update: Don\'t do this',
    url: 'https://www.geoffreywoo.com/dont-do-this/',
    publishedAt: '2026-06-25T01:53:09.000Z',
    excerpt: 'Direct personal operating manual: explicit market clearing price on time and clear rules against performative outreach.',
    wordCount: 545,
    lowercaseLeadRatio: 0.1,
    avgSentenceWords: 14.1,
    questionCount: 2,
  },
  {
    title: 'programming an ai made me a better human',
    url: 'https://www.geoffreywoo.com/programming-an-ai-made-me-a-better-human/',
    publishedAt: '2026-02-21T20:52:07.000Z',
    excerpt: 'Most failure in real deployments happens in ambiguous instructions and unclear human intent rather than raw model size.',
    wordCount: 1120,
    lowercaseLeadRatio: 0.25,
    avgSentenceWords: 15.0,
    questionCount: 5,
  },
  {
    title: 'Live a life not in the training set',
    url: 'https://www.geoffreywoo.com/live-a-life-not-in-the-training-set/',
    publishedAt: '2025-12-29T01:57:20.000Z',
    excerpt: 'The rarest edge lives in nonlinear frontiers and peak lived experiences not yet compressed into the training set.',
    wordCount: 940,
    lowercaseLeadRatio: 0.1,
    avgSentenceWords: 15.6,
    questionCount: 3,
  },
  {
    title: 'VC is a lottery disguised as an ultra-high end luxury product',
    url: 'https://www.geoffreywoo.com/vc-is-a-lottery-disguised-as-an-ultra-high-end-luxury-product/',
    publishedAt: '2025-11-30T17:32:21.000Z',
    excerpt: 'Median startup outcomes lose money like lotteries, yet the best cap tables allocate like luxury waitlists.',
    wordCount: 1030,
    lowercaseLeadRatio: 0.05,
    avgSentenceWords: 15.2,
    questionCount: 2,
  },
  {
    title: 'AI is slop. Humans are sloppier.',
    url: 'https://www.geoffreywoo.com/ai-is-slop-humans-are-sloppier/',
    publishedAt: '2025-10-20T01:52:13.000Z',
    excerpt: 'Human organizational theater is expensive slop; blunt objection-and-rebuttal rhythm without corporate cushioning.',
    wordCount: 265,
    lowercaseLeadRatio: 0.05,
    avgSentenceWords: 12.1,
    questionCount: 3,
  },
  {
    title: 'Go faster',
    url: 'https://www.geoffreywoo.com/go-faster/',
    publishedAt: '2025-09-06T19:49:03.000Z',
    excerpt: 'Relentless speed and executing 1-3 real tasks beat busywork as AI drives white-collar median quality toward norms.',
    wordCount: 1510,
    lowercaseLeadRatio: 0.08,
    avgSentenceWords: 14.3,
    questionCount: 4,
  },
];

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&rsquo;|&lsquo;|&apos;/gi, '\'')
    .replace(/&rdquo;|&ldquo;|&quot;/gi, '"')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripTags(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTagContent(xmlBlock: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xmlBlock.match(new RegExp(`<${escaped}[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'i'));
  return match ? match[1].trim() : '';
}

function stripHtmlParagraphs(html: string): string[] {
  const blocks = [...html.matchAll(/<(?:p|h[1-4]|li|blockquote)[^>]*>([\s\S]*?)<\/(?:p|h[1-4]|li|blockquote)>/gi)]
    .map((match) => stripTags(match[1]))
    .filter((line) => line.length > 0);
  if (blocks.length > 0) return blocks;
  const fallback = stripTags(html);
  return fallback ? [fallback] : [];
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function analyzeEssayProse(paragraphs: string[]) {
  const joined = paragraphs.join(' ');
  const words = joined.split(/\s+/).filter(Boolean);
  const sentences = splitSentences(joined);
  const sentenceWordCounts = sentences.map((sentence) => sentence.split(/\s+/).filter(Boolean).length).filter((count) => count > 0);
  const avgSentenceWords = sentenceWordCounts.length > 0
    ? sentenceWordCounts.reduce((sum, count) => sum + count, 0) / sentenceWordCounts.length
    : 14.5;
  const lowercaseLeads = paragraphs.filter((para) => /^[a-z]/.test(para)).length;
  const lowercaseLeadRatio = paragraphs.length > 0 ? lowercaseLeads / paragraphs.length : 0;
  const questionCount = sentences.filter((sentence) => sentence.includes('?')).length;
  const usesNumberedFrameworks = /\(\s*(?:i|ii|iii|1|2|3)\s*\)|\b1\.\s|\b2\.\s/i.test(joined);
  const usesFirstPersonPlural = /\b(?:we|we're|we've|our)\b/i.test(joined);
  const hasCorporateFiller = CORPORATE_FILLER_PATTERN.test(joined);

  return {
    wordCount: words.length,
    lowercaseLeadRatio: Number(lowercaseLeadRatio.toFixed(3)),
    avgSentenceWords: Number(avgSentenceWords.toFixed(1)),
    questionCount,
    sentenceCount: sentences.length,
    usesNumberedFrameworks,
    usesFirstPersonPlural,
    hasCorporateFiller,
  };
}

function buildDynamicCraftAndCadence(params: {
  avgSentenceWords: number;
  directQuestionRate: number;
  usesNumberedFrameworks: boolean;
  usesFirstPersonPlural: boolean;
  avoidsCorporateFiller: boolean;
}) {
  const craftPrinciples = [
    CORE_CRAFT_PRINCIPLES[0],
    CORE_CRAFT_PRINCIPLES[1],
    params.usesNumberedFrameworks
      ? 'Keep analytical theses structured logically underneath, then strip visible labels on X into one sharp beat.'
      : CORE_CRAFT_PRINCIPLES[2],
    CORE_CRAFT_PRINCIPLES[3],
  ];
  const cadenceNotes = [
    `Observed essay rhythm averages ~${params.avgSentenceWords} words/sentence${params.directQuestionRate >= 5 ? ` with frequent direct questions (~${params.directQuestionRate}%)` : ''}; tighten further for X-native speed.`,
    params.usesFirstPersonPlural
      ? 'Use direct first person ("i" / "we") naturally without em-dash chains, hashtags, or closing slogans.'
      : CORE_CADENCE_NOTES[2],
    params.avoidsCorporateFiller
      ? 'Reject corporate filler cleanly; compress long-form conviction into one or two uneven X beats.'
      : CORE_CADENCE_NOTES[1],
  ];
  return { craftPrinciples, cadenceNotes };
}

/**
 * Curated deterministic fallback guide distilled from geoffreywoo.com essays.
 */
export function getDefaultGeoffreyBlogWritingGuide(now = new Date()): BlogWritingGuide {
  return {
    sourceUrl: GEOFFREY_BLOG_RSS_URL,
    siteUrl: GEOFFREY_BLOG_SITE_URL,
    fetchedAt: now.toISOString(),
    source: 'curated_baseline',
    essayCount: CURATED_BASELINE_ESSAYS.length,
    essays: CURATED_BASELINE_ESSAYS,
    styleSignature: {
      avgSentenceWords: 14.8,
      lowercaseLeadPct: 26,
      directQuestionRate: 8,
      usesNumberedFrameworks: true,
      usesFirstPersonPlural: true,
      avoidsCorporateFiller: true,
    },
    craftPrinciples: [...CORE_CRAFT_PRINCIPLES],
    worldviewFrames: [...CORE_WORLDVIEW_FRAMES],
    cadenceNotes: [...CORE_CADENCE_NOTES],
  };
}

/**
 * Parse Ghost blog RSS XML into structured writing craft, cadence, and worldview guidance.
 */
export function parseBlogWritingGuideFromRss(
  xml: string,
  options: { sourceUrl?: string; siteUrl?: string; now?: Date } = {},
): BlogWritingGuide | null {
  if (!xml || typeof xml !== 'string') return null;
  const itemMatches = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  if (itemMatches.length === 0) return null;

  const essays: BlogEssayReference[] = [];
  let totalSentenceWords = 0;
  let totalParagraphs = 0;
  let totalLowercaseParagraphs = 0;
  let totalSentences = 0;
  let totalQuestions = 0;
  let numberedCount = 0;
  let pluralCount = 0;
  let corporateFillerHits = 0;

  for (const match of itemMatches) {
    const block = match[1];
    const title = stripTags(extractTagContent(block, 'title'));
    const url = stripTags(extractTagContent(block, 'link')) || GEOFFREY_BLOG_SITE_URL;
    const rawPubDate = stripTags(extractTagContent(block, 'pubDate'));
    const parsedDate = Date.parse(rawPubDate);
    const publishedAt = Number.isFinite(parsedDate)
      ? new Date(parsedDate).toISOString()
      : (options.now || new Date()).toISOString();
    const rawBody = extractTagContent(block, 'content:encoded') || extractTagContent(block, 'description');
    const paragraphs = stripHtmlParagraphs(rawBody);
    if (!title || paragraphs.length === 0) continue;

    const metrics = analyzeEssayProse(paragraphs);
    const excerptSource = paragraphs.find((para) => para.length >= 40) || paragraphs[0];
    const excerpt = excerptSource.length <= 220
      ? excerptSource
      : `${excerptSource.slice(0, 217).trimEnd()}...`;

    essays.push({
      title,
      url,
      publishedAt,
      excerpt,
      wordCount: metrics.wordCount,
      lowercaseLeadRatio: metrics.lowercaseLeadRatio,
      avgSentenceWords: metrics.avgSentenceWords,
      questionCount: metrics.questionCount,
    });

    totalSentenceWords += metrics.avgSentenceWords;
    totalParagraphs += paragraphs.length;
    totalLowercaseParagraphs += Math.round(metrics.lowercaseLeadRatio * paragraphs.length);
    totalSentences += Math.max(1, metrics.sentenceCount);
    totalQuestions += metrics.questionCount;
    if (metrics.usesNumberedFrameworks) numberedCount += 1;
    if (metrics.usesFirstPersonPlural) pluralCount += 1;
    if (metrics.hasCorporateFiller) corporateFillerHits += 1;
  }

  if (essays.length === 0) return null;

  const avgSentenceWords = Number((totalSentenceWords / essays.length).toFixed(1));
  const lowercaseLeadPct = Math.round((totalLowercaseParagraphs / Math.max(1, totalParagraphs)) * 100);
  const directQuestionRate = Math.round((totalQuestions / Math.max(1, totalSentences)) * 100);
  const usesNumberedFrameworks = numberedCount > 0;
  const usesFirstPersonPlural = pluralCount > 0;
  const avoidsCorporateFiller = corporateFillerHits / essays.length < 0.25;
  const dynamic = buildDynamicCraftAndCadence({
    avgSentenceWords,
    directQuestionRate,
    usesNumberedFrameworks,
    usesFirstPersonPlural,
    avoidsCorporateFiller,
  });

  return {
    sourceUrl: options.sourceUrl || GEOFFREY_BLOG_RSS_URL,
    siteUrl: options.siteUrl || GEOFFREY_BLOG_SITE_URL,
    fetchedAt: (options.now || new Date()).toISOString(),
    source: 'live_rss',
    essayCount: essays.length,
    essays: essays.slice(0, 10),
    styleSignature: {
      avgSentenceWords,
      lowercaseLeadPct,
      directQuestionRate,
      usesNumberedFrameworks,
      usesFirstPersonPlural,
      avoidsCorporateFiller,
    },
    craftPrinciples: dynamic.craftPrinciples,
    worldviewFrames: [...CORE_WORLDVIEW_FRAMES],
    cadenceNotes: dynamic.cadenceNotes,
  };
}

/**
 * Fetch and parse geoffreywoo.com essays RSS with timeout and fallback to curated baseline.
 */
export async function refreshGeoffreyBlogWritingGuide(options: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: Date;
  fallback?: BlogWritingGuide | null;
} = {}): Promise<BlogWritingGuide> {
  const now = options.now || new Date();
  const fallback = options.fallback || getDefaultGeoffreyBlogWritingGuide(now);
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_RSS_TIMEOUT_MS);

  try {
    const response = await fetchImpl(GEOFFREY_BLOG_RSS_URL, {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: controller.signal,
    });
    if (!response.ok) return fallback;

    const declaredLength = Number(response.headers?.get?.('content-length') || 0);
    if (declaredLength > MAX_RSS_BYTES) return fallback;

    const text = await response.text();
    if (text.length > MAX_RSS_BYTES) return fallback;

    const parsed = parseBlogWritingGuideFromRss(text, { now });
    return parsed || fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the active writing guide for an agent, falling back to Geoffrey's curated guide.
 */
export function resolveAgentBlogWritingGuide(
  agentHandle: string | null | undefined,
  learnings: AgentLearnings | null | undefined,
): BlogWritingGuide | null {
  if (learnings?.blogWritingGuide) return learnings.blogWritingGuide;
  if (isGeoffreyAccount(agentHandle)) return getDefaultGeoffreyBlogWritingGuide();
  return null;
}

/**
 * Render an ultra-compact, X-native writing-guide block without em-dashes, quotes, or filler.
 */
export function formatBlogWritingGuideForPrompt(guide: BlogWritingGuide | null | undefined): string {
  if (!guide) return '';
  return [
    '## LONG-FORM WRITING GUIDE (geoffreywoo.com essays: craft and cadence only, compressed for X)',
    `- Essay craft (${guide.essayCount} essays, ~${guide.styleSignature.avgSentenceWords} avg words/sentence): ${guide.craftPrinciples[0]}`,
    `- Concrete voice: ${guide.craftPrinciples[1]} ${guide.craftPrinciples[2]}`,
    `- Cadence discipline: ${guide.cadenceNotes[guide.cadenceNotes.length - 1] || CORE_CADENCE_NOTES[2]}`,
  ].join('\n');
}

/**
 * Build compact style preference guidance for the durable OriginalEditorialContext writer.
 */
export function buildProductionVoiceStylePreferences({
  styleFingerprint,
  writingGuide,
}: {
  styleFingerprint?: StyleFingerprint | null;
  writingGuide?: BlogWritingGuide | null;
}): OriginalOwnerGuidance[] {
  const preferences: OriginalOwnerGuidance[] = [];

  if (styleFingerprint && styleFingerprint.avgLength > 0) {
    const parts: string[] = [
      `Target ~${styleFingerprint.avgLength} chars (${styleFingerprint.shortPct}% short under 200 chars)`,
    ];
    if (typeof styleFingerprint.avgWordsPerSentence === 'number' && styleFingerprint.avgWordsPerSentence > 0) {
      parts.push(`~${styleFingerprint.avgWordsPerSentence} words per sentence`);
    }
    if (typeof styleFingerprint.lowercaseStartPct === 'number' && styleFingerprint.lowercaseStartPct >= 25) {
      parts.push(`${styleFingerprint.lowercaseStartPct}% of strong manual posts open lowercase; match that unpolished directness on casual takes`);
    }
    if (typeof styleFingerprint.firstPersonPct === 'number' && styleFingerprint.firstPersonPct >= 30) {
      parts.push(`${styleFingerprint.firstPersonPct}% speak directly in first person ("i" / "we")`);
    }
    if (styleFingerprint.punctuationSignature) {
      parts.push(`punctuation: ${styleFingerprint.punctuationSignature}`);
    }
    if (styleFingerprint.avoidsEmDashes) {
      parts.push('avoid em-dashes');
    }
    if (styleFingerprint.avoidsHashtags) {
      parts.push('avoid hashtags');
    }
    preferences.push({
      id: 'learned:manual-style-fingerprint',
      text: `Manual post cadence: ${parts.join('; ')}.`,
      kind: 'preference',
      source: 'owner_directive',
    });
  }

  if (writingGuide) {
    const principle = writingGuide.craftPrinciples[0] || 'Open cold with the direct thesis without warm-up framing.';
    const cadence = writingGuide.cadenceNotes[0] || 'Keep X sentences tight and concrete.';
    preferences.push({
      id: 'learned:blog-writing-guide',
      text: `Essay craft guide (${writingGuide.siteUrl}, ${writingGuide.essayCount} essays, ~${writingGuide.styleSignature.avgSentenceWords} avg words/sentence): ${principle} ${cadence}`,
      kind: 'preference',
      source: 'owner_directive',
    });
  }

  return preferences;
}
