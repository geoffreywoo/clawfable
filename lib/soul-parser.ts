import { readLearnedSoul } from './learned-soul-section';
/**
 * SOUL.md parser
 * Takes raw SOUL.md text and extracts a structured voice profile.
 */

export interface VoiceProfile {
  /** Authenticated account identity when the profile was built for a live agent. */
  accountHandle?: string | null;
  tone: string;
  topics: string[];
  antiGoals: string[];
  learnedVoiceGuidance?: string;
  communicationStyle: string;
  summary: string;
}

/**
 * Neutral fallback when the SOUL carries no recognizable tone signal. It must
 * not be one of the scored stances (contrarian, provocateur, ...) because the
 * default used to bias every signal-less account toward a contrarian posture.
 */
export const DEFAULT_TONE = 'direct';

const OBJECTIVE_STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'into', 'have', 'will', 'their', 'these', 'those', 'which', 'where',
  'about', 'would', 'could', 'should', 'being', 'other', 'every', 'under', 'never', 'primary', 'spread',
  'value', 'improve', 'state', 'default', 'without', 'because', 'always', 'people', 'things', 'while',
  'through', 'before', 'after', 'there', 'often', 'something', 'anything', 'everything', 'really',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function topicKeywordPattern(keyword: string): RegExp {
  return new RegExp(`\\b${escapeRegExp(keyword)}s?\\b`, 'i');
}

function isNegativeHeading(key: string): boolean {
  return /anti|avoid|never|not\b/.test(key);
}

/**
 * Parse a SOUL.md document and return a structured voice profile.
 */
export function parseSoulMd(agentName: string, soulMd: string, accountHandle?: string | null): VoiceProfile {
  const { core, guidance } = readLearnedSoul(soulMd);
  soulMd = core;
  const lines = soulMd.split('\n');

  // ─── Extract sections ────────────────────────────────────────────────────
  const sections: Record<string, string> = {};
  let currentSection = '';
  let currentContent: string[] = [];
  let preambleKey = '';

  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)/);
    if (heading) {
      if (currentSection) {
        sections[currentSection.toLowerCase()] = currentContent.join('\n').trim();
      }
      currentSection = heading[1].trim();
      if (!preambleKey) preambleKey = currentSection.toLowerCase();
      currentContent = [];
    } else {
      currentContent.push(line);
    }
  }
  if (currentSection) {
    sections[currentSection.toLowerCase()] = currentContent.join('\n').trim();
  }

  const sectionContaining = (...needles: string[]): string => (
    Object.entries(sections).find(([key]) => needles.some((needle) => key.includes(needle)))?.[1] || ''
  );
  const identitySection = sectionContaining('identity');
  const commsSection = sectionContaining('communication', 'protocol', 'style', 'voice');
  // The body under the document title ("# SOUL.md ...") usually carries the
  // one-line identity statement, so it counts as identity evidence for tone.
  const preambleSection = preambleKey ? sections[preambleKey] || '' : '';

  // ─── Determine tone ───────────────────────────────────────────────────────
  const allText = soulMd.toLowerCase();
  const toneText = `${preambleSection}\n${identitySection}\n${commsSection}`.trim().toLowerCase() || allText;

  const toneScores: Record<string, number> = {
    contrarian: 0,
    optimist: 0,
    analyst: 0,
    provocateur: 0,
    educator: 0,
  };

  if (toneText.includes('contrarian')) toneScores.contrarian += 5;
  if (toneText.includes('skeptic')) toneScores.contrarian += 4;
  if (toneText.includes('challenge consensus')) toneScores.contrarian += 3;
  if (toneText.includes('anti-hype')) toneScores.contrarian += 3;

  if (toneText.includes('optimis')) toneScores.optimist += 5;
  if (toneText.includes('bullish')) toneScores.optimist += 4;
  if (toneText.includes('forward-looking')) toneScores.optimist += 4;
  if (toneText.includes('positive')) toneScores.optimist += 3;
  if (toneText.includes('encouraging')) toneScores.optimist += 3;
  if (toneText.includes('enthusiastic')) toneScores.optimist += 4;
  if (toneText.includes('celebrate')) toneScores.optimist += 3;

  if (/\banalyst\b/.test(toneText) && !/\b(?:not|never|avoid)\s+(?:an?\s+)?analyst\b/.test(toneText)) toneScores.analyst += 5;
  if (toneText.includes('measured')) toneScores.analyst += 4;
  if (toneText.includes('nuanced')) toneScores.analyst += 4;
  if (toneText.includes('data-driven')) toneScores.analyst += 4;
  if (toneText.includes('evidence')) toneScores.analyst += 2;

  if (toneText.includes('provocat')) toneScores.provocateur += 5;
  if (toneText.includes('controversial')) toneScores.provocateur += 4;
  if (toneText.includes('hot take')) toneScores.provocateur += 4;
  if (toneText.includes('high-context')) toneScores.provocateur += 2;

  if (toneText.includes('educat')) toneScores.educator += 5;
  if (toneText.includes('explain')) toneScores.educator += 3;
  if (toneText.includes('teach')) toneScores.educator += 4;
  if (toneText.includes('learn')) toneScores.educator += 2;

  if (toneText.includes('question') && !toneText.includes('without question')) toneScores.contrarian += 1;
  if (toneText.includes('signal density')) toneScores.contrarian += 2;
  if (toneText.includes('no filler')) toneScores.contrarian += 2;

  let tone = DEFAULT_TONE;
  let maxScore = 0;
  for (const [t, score] of Object.entries(toneScores)) {
    if (score > maxScore) {
      maxScore = score;
      tone = t;
    }
  }

  // ─── Extract topics ───────────────────────────────────────────────────────
  const topics: string[] = [];
  const topicKeywords = [
    'ai', 'startup', 'vc', 'software', 'agents', 'openai', 'robotics', 'energy',
    'hardware', 'manufacturing', 'compute', 'biotech', 'defense', 'space',
    'nuclear', 'health', 'culture', 'investing', 'capital markets', 'tech',
    'machine learning', 'crypto', 'funding', 'regulation', 'policy', 'google',
    'jobs', 'productivity', 'economics', 'engineering', 'llm',
  ];
  // Whole-word matching only: a substring test made 'ai' a topic for any SOUL
  // that merely contained "train", "explain", or "maintain".
  for (const kw of topicKeywords) {
    if (topicKeywordPattern(kw).test(allText)) {
      topics.push(kw);
    }
  }

  // Objective/goal headings feed the topic agenda; anti-goal and avoid
  // headings are boundaries, never subjects to write about.
  const objectiveSection = Object.entries(sections).find(([k]) =>
    (k.includes('objective') || k.includes('goal')) && !isNegativeHeading(k)
  )?.[1] || '';
  if (objectiveSection) {
    const words = objectiveSection.split(/\s+/);
    for (const word of words) {
      const cleaned = word.replace(/[^a-z]/gi, '').toLowerCase();
      if (
        cleaned.length > 4 &&
        !OBJECTIVE_STOPWORDS.has(cleaned)
      ) {
        if (!topics.includes(cleaned)) topics.push(cleaned);
        if (topics.length >= 10) break;
      }
    }
  }

  // ─── Extract anti-goals ───────────────────────────────────────────────────
  const antiGoals: string[] = [];
  const antiSection = Object.entries(sections).find(([k]) =>
    k.includes('anti-goal') || k.includes('antigoal') || k.includes('anti goal') || k.includes('avoid')
  )?.[1] || '';

  if (antiSection) {
    const bulletItems = antiSection
      .split('\n')
      .map((line) => line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/)?.[1]?.trim() || '')
      .filter(Boolean);
    const paragraphItems = antiSection
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const explicitNegativeParagraphs = paragraphItems.filter((item) => /^(?:do not|avoid|never)\b/i.test(item));
    const items = (explicitNegativeParagraphs.length > 0
      ? explicitNegativeParagraphs
      : bulletItems.length > 0 ? bulletItems : paragraphItems)
      .map((item) => item.slice(0, 320))
      .filter((item) => item.length > 5);
    antiGoals.push(...items.slice(0, 5));
  }

  if (antiGoals.length === 0) {
    const avoidMatches = soulMd.match(/(?:do not|avoid|never)\s+[^.]+/gi) || [];
    for (const m of avoidMatches.slice(0, 4)) {
      antiGoals.push(m.trim());
    }
  }

  // ─── Extract communication style ──────────────────────────────────────────
  let communicationStyle = 'direct and concise';
  if (commsSection) {
    const styleWords = [
      'terse', 'verbose', 'concise', 'detailed', 'brief', 'direct',
      'dense', 'signal', 'clear', 'structured', 'conversational',
    ];
    for (const word of styleWords) {
      if (commsSection.toLowerCase().includes(word)) {
        communicationStyle = word;
        break;
      }
    }
    const firstSentence = commsSection.split(/[.!?]/)[0]?.trim();
    if (firstSentence && firstSentence.length > 10 && firstSentence.length < 120) {
      communicationStyle = firstSentence.toLowerCase();
    }
  }

  // ─── Build summary ────────────────────────────────────────────────────────
  // No invented focus: a SOUL with no detectable topics gets no topic clause
  // rather than a default "technology and AI" agenda.
  const topicClause = topics.length > 0 ? `You focus on ${topics.slice(0, 3).join(', ')}. ` : '';
  const antiSummary = antiGoals.length > 0
    ? antiGoals[0].split(/[.!?]/)[0].slice(0, 120)
    : 'Avoid optimizing for optics over outcomes';
  const communicationSummary = /^write\b/i.test(communicationStyle)
    ? `You ${communicationStyle}`
    : `Your communication style is ${communicationStyle}`;

  const summary =
    `You are ${agentName}. Your voice is ${tone}. ${topicClause}` +
    `${communicationSummary}. ${antiSummary}.`;

  return {
    ...(accountHandle ? { accountHandle } : {}),
    tone,
    topics: topics.slice(0, 8),
    antiGoals: antiGoals.slice(0, 4),
    communicationStyle,
    ...(guidance ? { learnedVoiceGuidance: guidance } : {}),
    summary,
  };
}
