import { readLearnedSoul } from './learned-soul-section';
import { auditRuleTimeliness, type RuleTimelinessWarning } from './temporal-grounding';
/**
 * SOUL.md parser
 * Takes raw SOUL.md text and extracts a structured voice profile.
 */

export interface VoiceProfile {
  /** Authenticated account identity when the profile was built for a live agent. */
  accountHandle?: string | null;
  /** Owner's point of view, independent of the display summary and learned appendix. */
  ownerThesis?: string;
  tone: string;
  topics: string[];
  antiGoals: string[];
  learnedVoiceGuidance?: string;
  communicationStyle: string;
  summary: string;
}

export interface SoulParseAudit {
  parsedSections: string[];
  ignoredSections: string[];
  unheadedLabelBlocks: string[];
  truncatedItems: string[];
  usedInlineAntiGoalFallback: boolean;
  learnedSectionPresent: boolean;
  temporalWarnings: RuleTimelinessWarning[];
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

function ownerRestrictions(body: string): string[] {
  return body.split(/\n\s*\n/).flatMap(paragraph => {
    // Keep a prose rule's subordinate checklist with it. For a list, carry
    // wrapped lines into each complete rule rather than losing qualifications.
    const bullet = /^(?:[-*+]|\d+[.)])\s+/;
    const text = paragraph.trim();
    const items = bullet.test(text) ? text.split(/\n(?=(?:[-*+]|\d+[.)])\s+)/) : [text];
    return items.map(item => item.replace(bullet, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  });
}

/**
 * Parse a SOUL.md document and return both the structured voice profile and a
 * diagnostic audit of consumed/ignored sections, truncations, and temporal warnings.
 */
export function parseSoulMdWithAudit(
  agentName: string,
  soulMd: string,
  accountHandle?: string | null,
): { profile: VoiceProfile; audit: SoulParseAudit } {
  const rawSoulMd = soulMd;
  const { core, guidance } = readLearnedSoul(soulMd);
  const learnedSectionPresent = Boolean(guidance?.trim());
  soulMd = core;
  const lines = soulMd.split('\n');

  // ─── Extract sections ────────────────────────────────────────────────────
  const sections: Record<string, string> = {};
  const truncatedItems: string[] = [];
  let currentSection = '';
  let currentContent: string[] = [];
  let preambleKey = '';
  const saveSection = () => {
    if (!currentSection) return;
    const key = currentSection.toLowerCase();
    sections[key] = [sections[key], currentContent.join('\n').trim()].filter(Boolean).join('\n\n');
  };

  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)/);
    if (heading) {
      saveSection();
      currentSection = heading[1].trim();
      if (!preambleKey) preambleKey = currentSection.toLowerCase();
      currentContent = [];
    } else {
      currentContent.push(line);
    }
  }
  saveSection();

  const findSectionEntry = (...needles: string[]): [string, string] | null => (
    Object.entries(sections).find(([key]) => needles.some((needle) => key.includes(needle))) ?? null
  );
  const identityEntry = findSectionEntry('identity');
  const commsEntry = findSectionEntry('communication', 'protocol', 'style', 'voice');
  const objectiveEntry = Object.entries(sections).find(([k]) =>
    (k.includes('objective') || k.includes('goal')) && !isNegativeHeading(k),
  ) ?? null;
  const antiEntries = Object.entries(sections).filter(([key]) => /anti[- ]?goal|avoid|\bnever\b/.test(key));

  const identitySection = identityEntry?.[1] || '';
  const commsSection = commsEntry?.[1] || '';
  // The body under the document title ("# SOUL.md ...") usually carries the
  // one-line identity statement, so it counts as identity evidence for tone.
  const preambleSection = preambleKey ? sections[preambleKey] || '' : '';

  const parsedSectionKeys = new Set<string>(
    [
      preambleKey,
      identityEntry?.[0],
      commsEntry?.[0],
      objectiveEntry?.[0],
      ...antiEntries.map(([key]) => key),
    ].filter((value): value is string => Boolean(value)),
  );
  const parsedSections = [...parsedSectionKeys];
  const ignoredSections = Object.keys(sections).filter((key) => !parsedSectionKeys.has(key));
  const unheadedLabelBlocks = [...new Set(
    [...parsedSectionKeys].flatMap((key) =>
      (sections[key] || '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /^[A-Z][A-Za-z0-9\s-]{2,40}:$/.test(line)),
    ),
  )];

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
  const nonNegativeSectionsText = Object.entries(sections)
    .filter(([key]) => !isNegativeHeading(key))
    .map(([, body]) => body)
    .join('\n')
    .toLowerCase();
  const topicSourceText = Object.keys(sections).length > 0 ? nonNegativeSectionsText : allText;
  // Whole-word matching only, and skip negative/anti-goal sections so banned
  // topics like "Never write about crypto" never become topic interests.
  for (const kw of topicKeywords) {
    if (topicKeywordPattern(kw).test(topicSourceText)) {
      topics.push(kw);
    }
  }

  // Objective/goal headings feed the topic agenda; anti-goal and avoid
  // headings are boundaries, never subjects to write about.
  const objectiveSection = objectiveEntry?.[1] || '';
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
  if (topics.length > 8) {
    truncatedItems.push(`topics capped at 8 (${topics.length} matched; dropped: ${topics.slice(8).join(', ')})`);
  }

  // ─── Extract anti-goals ───────────────────────────────────────────────────
  // Validate size against the actual durable prompt, never by silently cutting a restriction.
  const antiGoals = antiEntries.flatMap(([, body]) => ownerRestrictions(body));

  let usedInlineAntiGoalFallback = false;
  if (antiGoals.length === 0) {
    const avoidMatches = soulMd.match(/\b(?:do not|avoid|never)\s+(?:[^.!?\n]|\.(?=\d))+/gi) || [];
    usedInlineAntiGoalFallback = avoidMatches.length > 0;
    antiGoals.push(...avoidMatches.map(rule => rule.trim()));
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
  const antiClauseRaw = antiGoals.length > 0
    ? antiGoals[0].split(/[.!?]/)[0].trim()
    : 'Avoid optimizing for optics over outcomes';
  const antiSummary = antiClauseRaw.length <= 120
    ? antiClauseRaw
    : antiClauseRaw.slice(0, 120).replace(/\s+\S*$/, '').trim() || antiClauseRaw.slice(0, 120);
  const communicationSummary = /^write\b/i.test(communicationStyle)
    ? `You ${communicationStyle}`
    : `Your communication style is ${communicationStyle}`;

  const summary =
    `You are ${agentName}. Your voice is ${tone}. ${topicClause}` +
    `${communicationSummary}. ${antiSummary}.`;

  const ownerThesis = [identitySection, objectiveSection].filter(Boolean).join('\n\n');
  const profile: VoiceProfile = {
    ...(accountHandle ? { accountHandle } : {}),
    tone,
    topics: topics.slice(0, 8),
    ...(ownerThesis ? { ownerThesis } : {}),
    antiGoals,
    communicationStyle: commsSection || communicationStyle,
    ...(guidance ? { learnedVoiceGuidance: guidance } : {}),
    summary,
  };

  return {
    profile,
    audit: {
      parsedSections,
      ignoredSections,
      unheadedLabelBlocks,
      truncatedItems,
      usedInlineAntiGoalFallback,
      learnedSectionPresent,
      temporalWarnings: auditRuleTimeliness(rawSoulMd),
    },
  };
}

/**
 * Parse a SOUL.md document and return a structured voice profile.
 */
export function parseSoulMd(agentName: string, soulMd: string, accountHandle?: string | null): VoiceProfile {
  return parseSoulMdWithAudit(agentName, soulMd, accountHandle).profile;
}
