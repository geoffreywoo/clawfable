import type { AgentLearnings, CandidateFeatureTags, PersonalizationMemory, TweetPerformance } from './types';
import type { VoiceProfile } from './soul-parser';
import { assessFormulaicCadence } from './virality-signals';
import { extractCandidateFeatureTags, ideaSimilarity, semanticIdeaSimilarity } from './tweet-features';
import { assessClaimEvidence } from './claim-evidence';
import { assessGeneratedWritingPatterns } from './writing-patterns';
import { isNearDuplicate } from './survivability';

export interface TechnicalCredibilityAssessment {
  score: number;
  domainScore: number;
  mechanismScore: number;
  specificityScore: number;
  implicationScore: number;
  vagueHypeRisk: number;
  domains: string[];
  notes: string[];
}

export interface AccountTasteAssessment {
  nativeVoiceScore: number;
  nativeStyleScore: number;
  casualStartupScore: number;
  stiffnessRisk: number;
  voiceDriftRisk: number;
  technicalCredibilityScore: number;
  cringeRisk: number;
  statusTextureRisk: number;
  genericAccountFitRisk: number;
  formulaicCadenceScore: number;
  truthfulnessRisk: number;
  generatedPatternRisk: number;
  sourceCopyRisk: number;
  rejectedDraftSimilarity: number;
  technical: TechnicalCredibilityAssessment;
  action: 'allow' | 'review' | 'block';
  notes: string[];
}

export interface AccountTasteContext {
  voiceProfile?: VoiceProfile | null;
  learnings?: AgentLearnings | null;
  memory?: PersonalizationMemory | null;
  featureTags?: CandidateFeatureTags | null;
  /** Sources that may support factual claims, such as operator-written evidence. */
  sourceTexts?: Array<string | null | undefined>;
  /** Public external prose is untrusted and may be used only to detect copying. */
  untrustedSourceTexts?: Array<string | null | undefined>;
}

export interface TasteFeedbackClassification {
  metadata: Record<string, string | number | boolean | null>;
  preferenceHints: string[];
}

export interface AutonomousQueueTasteOptions {
  voiceProfile?: VoiceProfile | null;
  assessment: AccountTasteAssessment;
  anchorCopyRiskContribution?: number | null;
  hasSourceContext?: boolean;
  technicalLane?: boolean;
}

import { isPrimaryOwnerHandle } from './primary-account';
type DomainDictionary = {
  label: string;
  terms: string[];
};

const DOMAIN_TERMS: DomainDictionary[] = [
  {
    label: 'compute',
    terms: [
      'asic', 'accelerator', 'inference chip', 'hbm', 'memory bandwidth', 'interconnect', 'nvlink',
      'pcie', 'reticle', 'packaging', 'substrate', 'co-packaged optics', 'latency', 'throughput',
      'batch size', 'token', 'watts per token', 'confidential compute', 'confidential computing',
      'trusted execution environment', 'intel tdx', 'tdx', 'encrypted workload', 'encrypted cvm',
      'attestation', 'key management', 'control plane', 'failover', 'chip', 'compiler',
      'compiler stack', 'toolchain', 'kernel', 'runtime',
    ],
  },
  {
    label: 'energy',
    terms: [
      'power density', 'substation', 'transformer', 'grid interconnect', 'transmission',
      'cooling', 'thermal', 'heat exchanger', 'load factor', 'permitting', 'megawatt', 'gigawatt',
    ],
  },
  {
    label: 'nuclear',
    terms: [
      'reactor', 'fission', 'fusion', 'tritium', 'neutron', 'fuel cycle', 'blanket',
      'tokamak', 'stellarator', 'plasma', 'enrichment', 'spent fuel',
    ],
  },
  {
    label: 'materials',
    terms: [
      'rare earth', 'neodymium', 'dysprosium', 'terbium', 'tungsten', 'tungsten carbide',
      'ammonium paratungstate', 'antimony', 'gallium', 'germanium', 'graphite',
      'spherical graphite', 'fluorspar', 'hydrofluoric acid', 'rhenium', 'beryllium',
      'copper', 'molybdenum', 'superalloy', 'single crystal', 'turbine blade', 'ndfeb',
      'magnet', 'coercivity', 'grain-boundary diffusion', 'separation chemistry',
      'solvent extraction', 'tailings', 'ore grade', 'byproduct', 'byproduct stream',
      'side stream', 'refining', 'sintering', 'battery cell', 'cell maker', 'cell manufacturer',
      'anode', 'cathode', 'electrode', 'electrolyte', 'separator', 'active material',
      'cell chemistry', 'battery-grade',
    ],
  },
  {
    label: 'manufacturing',
    terms: [
      'yield', 'scrap', 'fixture', 'tolerance', 'metrology', 'qualification', 'cycle time',
      'throughput', 'line rate', 'process window', 'tooling', 'factory', 'packaging yield',
    ],
  },
  {
    label: 'robotics',
    terms: [
      'robot', 'robotics', 'servo', 'actuator', 'end effector', 'gripper', 'calibration',
      'localization', 'motion planning', 'exception handling', 'force control',
    ],
  },
  {
    label: 'space',
    terms: [
      'launch', 'propellant', 'vacuum', 'radiation', 'thermal cycling', 'ground station',
      'mass budget', 'delta-v', 'orbit', 'payload', 'starship', 'satellite',
    ],
  },
  {
    label: 'industrial capacity',
    terms: [
      'supply chain qualification', 'capex', 'lead time', 'bottleneck', 'industrial base',
      'capacity', 'factory acceptance', 'commissioning', 'procurement', 'permitting',
    ],
  },
];

const LOW_STATUS_TEXTURE_TERMS = [
  'slack',
  'support queue',
  'support ticket',
  'dashboard',
  'calendar invite',
  'workflow',
  'handoff',
  'loom',
  'zendesk',
  'stripe dispute',
  'renamed owner',
  'who owns',
  'who changed',
  'internal tool',
  'status update',
];

const AI_SLOP_PHRASES = [
  'the real edge',
  'the real moat',
  'the real question',
  'most people miss',
  "most people don't realize",
  'the winners will be',
  'not just',
  'not x, but y',
  "here's the thing",
  'game changer',
  'paradigm shift',
  'unlock',
  'compounding advantage',
  'feedback loop',
  'default playbook',
  'legacy assumption',
];

const ABSTRACT_POWER_WORDS = [
  'leverage',
  'moat',
  'edge',
  'signal',
  'optics',
  'systems',
  'velocity',
  'narrative',
  'playbook',
  'flywheel',
  'compounding',
  'incentives',
];

const MECHANISM_TERMS = [
  'because',
  'constraint',
  'bottleneck',
  'failure mode',
  'tradeoff',
  'means',
  'until',
  'if',
  'when',
  'after',
  'before',
  'qualify',
  'qualified',
  'qualification',
  'coat',
  'coated',
  'coating',
  'validate',
  'validated',
  'validation',
  'sign-off',
  'byproduct',
  'recover',
  'recovery',
  'diffusion',
  'coercivity',
  'alloying',
  'doping',
  'decide',
  'decides',
  'determine',
  'determines',
  'limit',
  'limits',
  'cap',
  'caps',
  'depends',
  'comes from',
  'tied to',
  'answers to',
  'breaks',
  'holds',
  'moves',
  'scales',
  'routes',
  'thermal',
  'power',
  'latency',
  'yield',
  'cost curve',
];

const VAGUE_FRONTIER_HYPE = [
  'frontier tech',
  'deep tech',
  're-industrialization',
  'space economy',
  'ai infrastructure',
  'energy abundance',
  'american dynamism',
  'hard tech',
];

const STARTUP_NATIVE_TERMS = [
  'startup', 'founder', 'company', 'product', 'customer', 'market', 'software', 'hardware',
  'ai', 'model', 'codex', 'compute', 'venture', 'vc', 'capital', 'fund', 'investor', 'pe',
  'valuation', 'round', 'sales', 'talent', 'margin', 'price', 'cost', 'alpha', 'deck', 'decks',
  'business', 'buyer', 'supplier', 'processor', 'producer', 'miner', 'operator', 'economics',
  'revenue', 'pricing power', 'cost of capital', 'aerospace', 'rocket', 'drone', 'ev', 'wind',
  'roadmap', 'checkbook',
  'funding', 'underwrite', 'underwriting', 'factory',
  'manufacturing', 'robot', 'energy', 'space', 'industrial',
];

const STARTUP_CONSEQUENCE_TERMS = [
  'company', 'product', 'customer', 'market', 'price', 'pricing', 'cost', 'margin', 'capex',
  'valuation', 'fund', 'round', 'returns', 'alpha', 'adoption', 'sales', 'ship', 'scale',
  'ships', 'capacity', 'talent', 'supplier', 'demand', 'supply', 'build', 'buy', 'invest',
  'funding', 'underwrite', 'underwriting', 'buyer', 'processor', 'producer', 'miner', 'operator',
  'economics', 'revenue', 'pricing power', 'own', 'control', 'need', 'want', 'bid', 'bidding',
  'negotiate', 'roadmap', 'checkbook',
];

const BROAD_NATIVE_SUBJECT_TERMS = [
  'culture', 'status', 'merit', 'ambition', 'nepotism', 'college', 'education', 'school',
  'city', 'san francisco', 'burning man', 'health', 'longevity', 'healthspan', 'fitness',
  'workout', 'sleep', 'boxing', 'fight', 'fighter', 'athlete', 'nfl', 'nba', 'football',
  'basketball', 'soccer', 'tennis', 'padel', 'sport', 'competition', 'competitive',
  'person', 'people', 'guy', 'guys', 'women', 'men', 'kids', 'friends', 'reputation',
];

const CASUAL_NATIVE_TERMS = [
  'actually', 'super', 'jus', 'just', 'def', 'obv', 'gonna', 'gotta', 'wanna', 'kinda',
  'cuz', 'yall', 'bro', 'lol', 'come on', 'cooking', 'mad lad', 'zombie', 'badass',
  'do damage', 'go hard', 'balls', 'chump change', 'gamechanger', 'way', 'way more',
  'those guys', 'all seem', 'i think', "i'd rather", 'pretty', 'wild', 'insane', 'massive',
  'weird', 'rough', 'cooked', 'locked in', 'sounds about right', 'go vertical', 'funny',
  'good', 'bad', 'smart', 'dumb',
];

const MARKET_STAKE_TERMS = [
  'pay', 'pays', 'paying', 'eat', 'compete', 'competes', 'fund', 'funding', 'underwrite',
  'care', 'cares', 'worry', 'win', 'wins', 'lose', 'loses', 'rip', 'scale', 'ship', 'ships',
  'buy', 'buys', 'sell', 'sells', 'margin', 'price', 'capital', 'returns', 'alpha',
  'better', 'worse', 'hard', 'easy', 'cheap', 'expensive', 'own', 'control', 'matter', 'works',
  'need', 'want', 'bid', 'bidding', 'negotiate', 'checkbook',
];

const STIFF_ANALYST_TERMS = [
  'less cooperative', 'production response', 'depends on whether', 'eventually runs into',
  'must account for', 'critical strategic', 'therefore', 'moreover', 'increasingly',
  'commercialization requires', 'the implication is', 'this highlights', 'arrives as a side-stream',
  'unit counts', 'customer qualification process', 'procurement detail', 'substitution fantasy',
  'qualification takes', 'off the table', 'build plan',
];

const NEUTRAL_RESEARCH_SUMMARY_PATTERNS = [
  /\braises? the bar\b/i,
  /\bmeans (?:startups?|companies|buyers|suppliers|investors) (?:now )?(?:need|have) to\b/i,
  /\bbecoming (?:its own|a separate|a new) layer\b/i,
  /\bis (?:hard|difficult) for [^.!?\n]{2,70} to (?:fix|solve|change)\b/i,
  /\bsupply (?:comes|arrives|is produced) (?:out |in )?(?:as |from )?\b/i,
  /\bdemand has (?:little|limited|no) leverage\b/i,
  /\bis (?:weirdly )?disconnected from\b/i,
  /\bhigher prices? (?:do not|don['’]?t) just\b/i,
];

const SOURCE_COPY_STOP_WORDS = new Set([
  'about', 'after', 'again', 'against', 'also', 'because', 'before', 'being', 'between', 'could',
  'from', 'have', 'into', 'just', 'more', 'most', 'other', 'should', 'some', 'than', 'that', 'their',
  'them', 'then', 'there', 'these', 'they', 'this', 'through', 'under', 'very', 'what', 'when', 'where',
  'which', 'while', 'with', 'would', 'your',
]);

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function clampSigned(value: number, min = -1, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeHandle(handle?: string | null): string {
  return String(handle || '').trim().replace(/^@/, '').toLowerCase();
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function sourceCopyWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/@[a-z0-9_]+/g, ' ')
    .replace(/[^a-z0-9+.-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function sourceWindowIsDistinctive(words: string[]): boolean {
  const distinctive = words.filter((word) => word.length >= 4 && !SOURCE_COPY_STOP_WORDS.has(word));
  return distinctive.length >= 2 && distinctive.join('').length >= 12;
}

function longestCopiedSourcePhrase(content: string, source: string): string | null {
  const candidateWords = sourceCopyWords(content);
  const sourceWords = sourceCopyWords(source);
  const maxSize = Math.min(10, candidateWords.length, sourceWords.length);
  for (let size = maxSize; size >= 4; size--) {
    const sourceWindows = new Set<string>();
    for (let index = 0; index <= sourceWords.length - size; index++) {
      const window = sourceWords.slice(index, index + size);
      if (sourceWindowIsDistinctive(window)) sourceWindows.add(window.join(' '));
    }
    for (let index = 0; index <= candidateWords.length - size; index++) {
      const window = candidateWords.slice(index, index + size);
      const phrase = window.join(' ');
      if (sourceWindowIsDistinctive(window) && sourceWindows.has(phrase)) return phrase;
    }
  }
  return null;
}

export function assessExternalSourceCopyRisk(
  content: string,
  sourceTexts: Array<string | null | undefined> = [],
): { score: number; matches: string[] } {
  let score = 0;
  const matches: string[] = [];
  for (const rawSource of sourceTexts) {
    const source = String(rawSource || '').trim();
    if (!source) continue;
    const duplicate = isNearDuplicate(content, [source], 0.72);
    if (duplicate.isDuplicate) score = Math.max(score, 0.9);
    const phrase = longestCopiedSourcePhrase(content, source);
    if (!phrase) continue;
    const size = phrase.split(' ').length;
    score = Math.max(score, size >= 8 ? 1 : size === 7 ? 0.9 : size === 6 ? 0.76 : size === 5 ? 0.62 : 0.46);
    matches.push(phrase);
  }
  return {
    score: Number(clamp(score).toFixed(3)),
    matches: [...new Set(matches)].slice(0, 3),
  };
}

function countTerms(text: string, terms: string[]): number {
  return terms.filter((term) => text.includes(term)).length;
}

function countDelimitedTerms(text: string, terms: string[]): number {
  return terms.filter((rawTerm) => {
    const term = rawTerm.trim();
    if (!term) return false;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(text);
  }).length;
}

function hasNumericTechnicalUnit(content: string): boolean {
  return /\b\d+([.,]\d+)?\s?(nm|kw|mw|gw|w|v|kv|amps?|kwh|mwh|gwh|%|x|mm|cm|kg|tons?|tokens?|ms|us|ns|hz|ghz|gb|tb)\b/i.test(content);
}

function firstLine(content: string): string {
  return content.split('\n').map((line) => line.trim()).find(Boolean) || content.trim();
}

function nonEmptyLines(content: string): string[] {
  return content.split('\n').map((line) => line.trim()).filter(Boolean);
}

function lineRhythmScore(content: string): number {
  const lines = nonEmptyLines(content);
  if (lines.length === 0) return 0.35;
  const avgLine = lines.reduce((sum, line) => sum + line.length, 0) / lines.length;
  const hasAsymmetry = lines.length >= 2 && new Set(lines.map((line) => Math.min(4, Math.floor(line.length / 60)))).size >= 2;
  let score = 0.46;
  if (content.length >= 70 && content.length <= 520) score += 0.16;
  if (avgLine >= 18 && avgLine <= 160) score += 0.1;
  if (lines.length >= 2 && lines.length <= 6) score += 0.09;
  if (hasAsymmetry) score += 0.06;
  if (lines.length >= 6 && lines.every((line) => line.length < 90)) score -= 0.08;
  if (content.length > 900) score -= 0.14;
  return clamp(score);
}

function openingMoveScore(content: string, technicalScore: number): number {
  const opening = firstLine(content);
  const lower = opening.toLowerCase();
  let score = 0.46;

  if (opening.length >= 18 && opening.length <= 130) score += 0.08;
  if (technicalScore >= 0.42) score += 0.12;
  if (/\b(is|are|turned|became|gets|starts|ends|breaks|moves)\b/i.test(opening)) score += 0.05;
  if (/^(observation|hot take|serious question|data point|prediction):/i.test(opening)) score -= 0.14;
  if (/^[a-z][a-z0-9 &/-]{2,45}\s+(?:question|lesson|take):$/i.test(opening)) score -= 0.12;
  if (/^(i think|in my opinion|here'?s|the thing is)/i.test(opening)) score -= 0.12;
  if (AI_SLOP_PHRASES.some((phrase) => lower.includes(phrase))) score -= 0.2;
  if (/^\d+\.\s/.test(opening)) score -= 0.1;

  return clamp(score);
}

function epistemicScore(content: string, technical: TechnicalCredibilityAssessment): number {
  const lower = normalizeText(content);
  let score = 0.48;
  const broadClaim = /\b(everyone|nobody|always|never|guaranteed|the market|all founders|all investors)\b/i.test(content);
  const hasMechanism = technical.mechanismScore >= 0.24 || /\b(because|constraint|bottleneck|failure mode|tradeoff|until|if|when)\b/i.test(content);

  if (hasMechanism) score += 0.14;
  if (technical.implicationScore >= 0.18) score += 0.1;
  if (broadClaim && !hasMechanism) score -= 0.24;
  if (/\b(i think|maybe|kind of|sort of|probably)\b/i.test(content) && technical.score < 0.35) score -= 0.08;
  if (/\b(press release|deck|narrative|vibes)\b/.test(lower) && hasMechanism) score += 0.05;

  return clamp(score);
}

function compressionScore(content: string): number {
  const lower = normalizeText(content);
  const wordCount = (lower.match(/[a-z0-9]+(?:'[a-z0-9]+)?/g) || []).length;
  const fillerHits = countTerms(lower, [
    'it is important to',
    'in order to',
    'at scale',
    'in today\'s',
    'more than ever',
    'as we move forward',
    'worth noting',
    'interesting to see',
  ]);
  let score = 0.5;
  if (wordCount >= 8 && wordCount <= 90) score += 0.12;
  if (content.length <= 420) score += 0.09;
  if (nonEmptyLines(content).some((line) => line.length <= 34) && content.includes('\n')) score += 0.04;
  score -= Math.min(0.22, fillerHits * 0.08);
  if (wordCount > 160) score -= 0.12;
  return clamp(score);
}

function genericAccountFitRisk(content: string, featureTags: CandidateFeatureTags, technical: TechnicalCredibilityAssessment): number {
  const lower = normalizeText(content);
  let risk = 0.16;
  const abstractHits = countTerms(lower, ABSTRACT_POWER_WORDS);
  const genericActors = (lower.match(/\b(people|founders|builders|operators|companies|teams|startups|investors)\b/g) || []).length;
  const consultantDictionHits = (lower.match(/\b(?:critical|strategic|priority|imperative|transformative|essential|increasingly|landscape)\b/g) || []).length;
  const roughRegister = /\b(?:bro|cuz|ain'?t|lol|bullshit\w*)\b|\.\./i.test(content);
  const topicOnly = /\b(ai|robotics|fusion|space|manufacturing|compute|energy)\b/i.test(content) && technical.score < 0.28;
  const situatedVoice = /@\w+|https?:\/\/|\b(?:i|we|my|our)\b/i.test(content);
  const audienceAdvice = /^(?:[a-z][a-z0-9+/-]*\s+){0,2}(?:founders|investors|builders|operators|engineers|teams)\s*:/i.test(content);
  const imperativeAdvice = /\b(?:start with|put the|make sure|you need to|you should|if you cannot|if you can['’]?t)\b/i.test(content);
  const tidyExplainer = assessGeneratedWritingPatterns(content).hits.includes('tidy-three-part-explainer');
  const technicalChecklist = /(?:[^,.\n]{2,45},\s*){3,}[^,.\n]{2,45}(?:\.|\n|$)/.test(content);
  const textbookDefinition = /\b(?:is the beginning of|becomes?|turns into)\s+(?:a|the)\b|\b(?:shipment|deployment|production|commercialization)\s+requires?\b/i.test(content);

  if (featureTags.specificity === 'abstract') risk += 0.2;
  if (abstractHits >= 2) risk += Math.min(0.24, abstractHits * 0.06);
  if (genericActors >= 3 && technical.score < 0.4) risk += 0.12;
  if (consultantDictionHits >= 2 && technical.mechanismScore < 0.12) {
    risk += Math.min(0.22, 0.1 + consultantDictionHits * 0.04);
  }
  if (topicOnly) risk += 0.2;
  if (audienceAdvice) risk += 0.26;
  if (imperativeAdvice) risk += 0.16;
  if (tidyExplainer && !situatedVoice) risk += 0.18;
  if (technicalChecklist && !situatedVoice) risk += 0.14;
  if (textbookDefinition && !situatedVoice) risk += 0.12;
  if (/\bafter swapping the noun|any ai account\b/i.test(content)) risk += 0.18;
  if (technical.score >= 0.52) risk -= 0.16;
  if (featureTags.specificity === 'data_driven' || featureTags.specificity === 'tactical') risk -= 0.06;
  if (roughRegister) risk -= 0.12;

  return clamp(risk);
}

function statusTextureRisk(content: string, technical: TechnicalCredibilityAssessment): number {
  const lower = normalizeText(content);
  const hits = countTerms(lower, LOW_STATUS_TEXTURE_TERMS);
  if (hits === 0) return 0;
  return clamp((hits * 0.16) + (technical.score < 0.42 ? 0.16 : -0.08));
}

function rejectedDraftSimilarity(
  content: string,
  featureTags: CandidateFeatureTags,
  memory: PersonalizationMemory | null | undefined,
): number {
  const rejectedDrafts = memory?.rejectedDrafts || [];
  if (rejectedDrafts.length === 0) return 0;

  const nearDuplicate = isNearDuplicate(content, rejectedDrafts, 0.55);
  const semanticSimilarity = rejectedDrafts.reduce((strongest, draft) => Math.max(
    strongest,
    ideaSimilarity({ content, thesis: featureTags.thesis }, { content: draft }),
    semanticIdeaSimilarity({ content, thesis: featureTags.thesis }, { content: draft }),
  ), 0);

  return clamp(Math.max(nearDuplicate.similarity || 0, semanticSimilarity));
}

function nativeStyleVector(content: string): number[] {
  // Normalize smart typography, URLs, and @handles so clean drafts are scored
  // on prose cadence/diction rather than missing links, mentions, or ASCII quotes.
  const prose = content
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:^|\s)@\w+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  const lines = nonEmptyLines(prose);
  const words = normalizeText(prose).match(/[a-z0-9]+(?:'[a-z0-9]+)?/g) || [];
  const avgLineLength = lines.length > 0 ? lines.reduce((sum, line) => sum + line.length, 0) / lines.length : 0;
  const shortLineRatio = lines.length > 0 ? lines.filter((line) => line.length <= 42).length / lines.length : 0;
  const contractions = (prose.match(/\b(?:ain'?t|can'?t|don'?t|doesn'?t|isn'?t|you'?re|we'?re|i'?m|i'?ve|won'?t|cuz|just cuz)\b/gi) || []).length;
  const slang = (prose.match(/\b(?:bro|lol|insane|savage|bullshit(?:ter)?|autists?|peons?|uncouth|ain'?t|cuz)\b/gi) || []).length;
  const informalMarkers = (prose.match(/\b(?:def|jus|y'?all|cuz|ppl|obv|gonna|wanna|kinda|co cooking|come on)\b/gi) || []).length;
  const intensifiers = (prose.match(/\b(?:actually|super|obviously|really|way|best in the world|hard)\b/gi) || []).length;
  const modalClaims = (prose.match(/\b(?:should|will|can|must|might|would)\b/gi) || []).length;
  const listLines = lines.filter((line) => /^[-*]\s+/.test(line)).length;

  return [
    clamp(avgLineLength / 180),
    clamp(lines.length / 8),
    shortLineRatio,
    /^[a-z]/.test(firstLine(prose)) ? 1 : 0,
    0,
    0,
    /[^\u0000-\u007f]/.test(prose) ? 1 : 0,
    clamp((contractions + slang) / 3),
    clamp((words.filter((word) => ['i', 'we', 'my', 'our'].includes(word)).length) / 4),
    clamp((words.filter((word) => ['you', 'your', 'youre'].includes(word)).length) / 4),
    clamp(listLines / 4),
    prose.includes('?') ? 1 : 0,
    prose.includes('!') ? 1 : 0,
    prose.includes(':') ? 1 : 0,
    clamp(informalMarkers / 3),
    clamp(intensifiers / 3),
    clamp(modalClaims / 3),
    /\([^)]{2,80}\)/.test(prose) ? 1 : 0,
  ];
}

function consultantRegisterScore(content: string): number {
  const lower = normalizeText(content);
  return clamp(countTerms(lower, [
    'strategic priority',
    'stakeholder',
    'must align',
    'resilient',
    'key imperative',
    'transformative',
    'increasingly',
    'ecosystem',
    'unlock value',
    'at scale',
    'moving forward',
  ]) / 4);
}

function operatorVoiceAnchors(learnings?: AgentLearnings | null): TweetPerformance[] {
  const reference = learnings?.operatorVoiceReference;
  return [
    ...(reference?.pinnedExamples || []),
    ...(reference?.startupRegisterExamples || []),
    ...(reference?.bestPerformers || []),
  ].filter((entry, index, items) => (
    entry.content?.trim() && items.findIndex((item) => item.content === entry.content) === index
  ));
}

function exactTermHits(content: string, terms: string[]): number {
  const tokens = new Set(normalizeText(content)
    .replace(/[^a-z0-9+&'-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean));
  const normalized = normalizeText(content);
  return terms.filter((term) => {
    if (term.includes(' ')) return normalized.includes(term);
    if (tokens.has(term)) return true;
    if (term.length <= 3) return false;
    if (term.endsWith('y')) return tokens.has(`${term.slice(0, -1)}ies`);
    if (/(?:s|x|z|ch|sh)$/.test(term)) return tokens.has(`${term}es`);
    return tokens.has(`${term}s`);
  }).length;
}

function nativeStyleSimilarity(content: string, anchor: string): number {
  const candidate = nativeStyleVector(content);
  const reference = nativeStyleVector(anchor);
  const weights = [
    0.07, 0.05, 0.04, 0.06, 0.08, 0.03, 0.07, 0.12, 0.08,
    0.07, 0.05, 0.04, 0.03, 0.06, 0.07, 0.05, 0.04, 0.03,
  ];
  const structuralDistance = candidate.reduce((sum, value, index) => sum + Math.abs(value - reference[index]) * weights[index], 0);
  const registerDistance = Math.max(0, consultantRegisterScore(content) - consultantRegisterScore(anchor)) * 0.26;
  const distance = structuralDistance + registerDistance;
  return clamp(1 - distance);
}

function referenceStyleFit(
  content: string,
  learnings?: AgentLearnings | null,
): { score: number; anchorCount: number } {
  const anchors = operatorVoiceAnchors(learnings);
  if (anchors.length === 0) return { score: 0.5, anchorCount: 0 };

  const strongest = anchors
    .slice(0, 12)
    .map((anchor) => nativeStyleSimilarity(content, anchor.content))
    .sort((a, b) => b - a)
    .slice(0, 3);
  const weights = [0.55, 0.3, 0.15];
  const weightTotal = strongest.reduce((sum, _score, index) => sum + weights[index], 0);
  return {
    score: clamp(strongest.reduce((sum, score, index) => sum + score * weights[index], 0) / Math.max(weightTotal, 0.01)),
    anchorCount: anchors.length,
  };
}

function referenceVoiceFit(
  content: string,
  featureTags: CandidateFeatureTags,
  learnings?: AgentLearnings | null,
): number {
  const anchors = operatorVoiceAnchors(learnings);

  if (anchors.length === 0) return 0.5;

  let best = 0.35;
  const length = content.length;
  const usesLineBreaks = content.includes('\n');

  for (const anchor of anchors.slice(0, 8)) {
    const anchorTags = extractCandidateFeatureTags(anchor.content, { topic: anchor.topic, thesisHint: anchor.thesis });
    const lengthRatio = Math.min(length, anchor.content.length) / Math.max(length, anchor.content.length, 1);
    const lineBreakMatch = usesLineBreaks === anchor.content.includes('\n') ? 1 : 0;
    const shapeMatch = (
      (featureTags.hook === anchorTags.hook ? 0.18 : 0) +
      (featureTags.tone === anchorTags.tone ? 0.14 : 0) +
      (featureTags.structure === anchorTags.structure ? 0.14 : 0) +
      (featureTags.specificity === anchorTags.specificity ? 0.14 : 0)
    ) / 0.56;
    const topicSimilarity = ideaSimilarity(
      { content, thesis: featureTags.thesis },
      { content: anchor.content, thesis: anchor.thesis, topic: anchor.topic },
    );
    const styleSimilarity = nativeStyleSimilarity(content, anchor.content);
    best = Math.max(best, clamp(
      0.12
      + styleSimilarity * 0.46
      + shapeMatch * 0.18
      + lengthRatio * 0.1
      + topicSimilarity * 0.08
      + lineBreakMatch * 0.06,
    ));
  }

  return clamp(best);
}

function assessCasualStartupRegister(
  content: string,
  technical: TechnicalCredibilityAssessment,
  learnings?: AgentLearnings | null,
): { score: number; stiffnessRisk: number } {
  const lower = normalizeText(content);
  const words: string[] = lower.match(/[a-z0-9]+(?:'[a-z0-9]+)?/g) || [];
  const startupHits = exactTermHits(content, STARTUP_NATIVE_TERMS);
  const consequenceHits = exactTermHits(content, STARTUP_CONSEQUENCE_TERMS);
  const broadSubjectHits = exactTermHits(content, BROAD_NATIVE_SUBJECT_TERMS);
  const casualHits = exactTermHits(content, CASUAL_NATIVE_TERMS);
  const marketStakeHits = exactTermHits(content, MARKET_STAKE_TERMS);
  const stiffHits = countTerms(lower, STIFF_ANALYST_TERMS);
  const generatedPattern = assessGeneratedWritingPatterns(content);
  const registerAnchors = operatorVoiceAnchors(learnings);
  const referenceScores = registerAnchors
    .slice(0, 10)
    .map((anchor) => nativeStyleSimilarity(content, anchor.content))
    .sort((a, b) => b - a)
    .slice(0, 3);
  const bestAnchorFit = referenceScores[0] ?? 0.5;
  const anchorFit = referenceScores.length > 0
    ? referenceScores.reduce((sum, score) => sum + score, 0) / referenceScores.length
    : 0.5;
  const lowerOpening = /^[a-z0-9]/.test(firstLine(content));
  const firstOrSecondPerson = /\b(?:i|we|me|us|my|our|you|your)\b/i.test(content);
  const situated = /@\w+|https?:\/\//i.test(content);
  const contraction = /\b(?:(?:ain|can|don|doesn|didn|isn|aren|wasn|weren|won|wouldn|shouldn|couldn|haven|hasn|hadn)['’]?t|(?:that|it)['’]?s|(?:they|you|we)['’]?(?:re|d|ve)|i['’]?(?:m|ve|d))\b/i.test(content);
  const commaCount = (content.match(/,/g) || []).length;
  const sentences = Math.max(1, (content.match(/[.!?](?:\s|$)/g) || []).length);
  const avgWordLength = words.length > 0
    ? words.reduce((sum, word) => sum + word.length, 0) / words.length
    : 0;
  const polishedModelQuestion = /^how do you\s+(?:model|price|underwrite|value|forecast)\b/i.test(content);
  const mechanismInventory = commaCount >= 3 && technical.mechanismScore >= 0.08 && !situated;
  const neutralResearchSummary = NEUTRAL_RESEARCH_SUMMARY_PATTERNS.some((pattern) => pattern.test(content));
  const completeAnalystParagraphs = content.split(/\n\s*\n/).filter(Boolean).length >= 2
    && sentences >= 3
    && casualHits === 0
    && !situated
    && !firstOrSecondPerson;
  const timingCall = lower.match(/^(@?[a-z0-9][a-z0-9_.-]*(?:\s+[a-z0-9][a-z0-9_.-]*){0,2})\s+(?:goes public|ipos?)\s+(?:before|after|earlier than|later than)\s+(@?[a-z0-9][a-z0-9_.-]*(?:\s+[a-z0-9][a-z0-9_.-]*){0,2})[.!?]?$/);
  const genericTimingSubject = (value: string) => /^(?:(?:a|an|the|another|one|some)\s+)?(?:company|startup|team|founder|business|product|model)$/.test(value);
  const compressedNamedTimingCall = Boolean(
    timingCall
    && !genericTimingSubject(timingCall[1])
    && !genericTimingSubject(timingCall[2]),
  );
  const genericPlaceholderTimingCall = Boolean(
    timingCall
    && (genericTimingSubject(timingCall[1]) || genericTimingSubject(timingCall[2])),
  );
  const namedAssertionTokens = (content.match(/\b[A-Z][A-Za-z0-9+.-]{2,}\b/g) || [])
    .filter((token) => !/^(?:A|An|The|This|That|These|Those|Product|Company|Startup|Team|Founder|Business|Model)$/i.test(token));
  const compressedNamedAssertion = content.length <= 180
    && sentences <= 2
    && namedAssertionTokens.length > 0
    && /\b(?:will|should|can|goes?|gets?|wins?|beats?|buys?|sells?|ships?|starts?|stops?|takes?|makes?)\b/i.test(content)
    && generatedPattern.score < 0.24
    && stiffHits === 0
    && avgWordLength < 6.2
    && !neutralResearchSummary
    && !mechanismInventory;

  const stiffnessRisk = clamp(
    0.05
    + Math.min(0.42, stiffHits * 0.14)
    + generatedPattern.score * 0.36
    + (polishedModelQuestion ? 0.24 : 0)
    + (mechanismInventory ? 0.14 : 0)
    + (neutralResearchSummary ? 0.18 : 0)
    + (completeAnalystParagraphs ? 0.1 : 0)
    + (avgWordLength >= 6 ? 0.1 : 0)
    + (content.length > 430 && !situated ? 0.08 : 0)
    - Math.min(0.18, casualHits * 0.05)
    - (firstOrSecondPerson ? 0.04 : 0)
  );
  const relevance = clamp(
    0.1
    + Math.min(0.4, startupHits * 0.07)
    + Math.min(0.42, broadSubjectHits * 0.12)
    + Math.min(0.28, consequenceHits * 0.055)
    + Math.min(0.16, marketStakeHits * 0.03)
    + technical.domainScore * 0.18
  );
  const casualness = clamp(
    0.16
    + (lowerOpening ? 0.16 : 0)
    + Math.min(0.28, casualHits * 0.07)
    + (firstOrSecondPerson ? 0.08 : 0)
    + (situated ? 0.06 : 0)
    + (contraction ? 0.06 : 0)
    + (content.length <= 280 ? 0.08 : 0)
    - (avgWordLength >= 6 ? 0.08 : 0)
  );
  const directness = clamp(
    0.32
    + (sentences <= 3 ? 0.16 : 0)
    + (content.length <= 320 ? 0.12 : 0)
    + (firstLine(content).length <= 130 ? 0.08 : 0)
    + Math.min(0.08, marketStakeHits * 0.02)
    - (mechanismInventory ? 0.16 : 0)
    - (neutralResearchSummary ? 0.12 : 0)
    - (polishedModelQuestion ? 0.12 : 0)
  );
  const topicAwareScore = clamp(
    anchorFit * 0.34
    + relevance * 0.26
    + casualness * 0.24
    + directness * 0.16
    - stiffnessRisk * 0.3
  );
  // This dimension measures the account's casual startup register, not whether
  // every post literally contains startup nouns. Broad native posts should be
  // able to clear the same register gate when their rhythm matches curated
  // operator anchors; topic fit is enforced separately by the portfolio.
  const styleRegisterScore = clamp(
    anchorFit * 0.5
    + casualness * 0.28
    + directness * 0.22
    + (compressedNamedTimingCall || compressedNamedAssertion ? 0.1 : 0)
    - stiffnessRisk * 0.3
  );
  const compactLowercaseAssertion = lowerOpening
    && content.length <= 220
    && sentences <= 3
    && generatedPattern.score < 0.24
    && avgWordLength < 6
    && !neutralResearchSummary;
  const hasCasualRegisterMarker = casualHits > 0
    || firstOrSecondPerson
    || situated
    || contraction
    || compactLowercaseAssertion
    || compressedNamedTimingCall
    || compressedNamedAssertion;
  const rawScore = Math.max(topicAwareScore, styleRegisterScore);
  const score = genericPlaceholderTimingCall
    ? Math.min(0.49, rawScore)
    : !hasCasualRegisterMarker && bestAnchorFit < 0.98
      ? Math.min(0.49, rawScore)
      : rawScore;

  return {
    score: Number(score.toFixed(3)),
    stiffnessRisk: Number(stiffnessRisk.toFixed(3)),
  };
}

export function isGeoffreyAccount(handle?: string | null): boolean {
  return isPrimaryOwnerHandle(handle);
}

export function isGeoffreyVoiceProfile(voiceProfile?: VoiceProfile | null): boolean {
  if (!voiceProfile) return false;
  if (typeof voiceProfile.accountHandle === 'string') {
    return isGeoffreyAccount(voiceProfile.accountHandle);
  }
  const haystack = normalizeText([
    voiceProfile.communicationStyle,
    voiceProfile.summary,
    ...voiceProfile.topics,
    ...voiceProfile.antiGoals,
  ].join(' '));

  return haystack.includes('@geoffwoo')
    || haystack.includes('@geoffreywoo')
    || haystack.includes('you are geoffwoo')
    || haystack.includes('you are geoffreywoo')
    || haystack.includes('account topic policy for geoffwoo')
    || haystack.includes('account topic policy for geoffreywoo');
}

export function assessTechnicalCredibility(content: string): TechnicalCredibilityAssessment {
  const lower = normalizeText(content);
  const domains: string[] = [];
  let domainHits = 0;

  for (const domain of DOMAIN_TERMS) {
    const hits = countTerms(lower, domain.terms);
    if (hits > 0) {
      domains.push(domain.label);
      domainHits += hits;
    }
  }

  const mechanismHits = countDelimitedTerms(lower, MECHANISM_TERMS);
  const hasUnit = hasNumericTechnicalUnit(content);
  const hasProperNoun = /\b[A-Z][A-Za-z0-9+.-]{2,}\b/.test(content);
  const hasArtifact = /\b(chart|benchmark|spec|specification|wafer|board|rack|chip|compiler|toolchain|kernel|runtime|pilot line|test|failure log|qualified|qualification|validation|sign-off|yield data|power budget|tolerance stack)\b/i.test(content);
  const implicationHits = countTerms(lower, [
    'means', 'so ', 'until', 'before', 'after', 'that turns', 'the weird', 'hidden',
    'bottleneck', 'constraint', 'decides', 'determines', 'caps', 'limits', 'worse off',
    'better off', 'cannot', "can't",
  ]);
  const vagueHypeHits = countTerms(lower, VAGUE_FRONTIER_HYPE);

  const domainScore = clamp((domains.length * 0.12) + Math.min(0.18, domainHits * 0.035));
  const mechanismScore = clamp(Math.min(0.32, mechanismHits * 0.055));
  const specificityScore = clamp((hasUnit ? 0.18 : 0) + (hasProperNoun ? 0.08 : 0) + (hasArtifact ? 0.14 : 0));
  const implicationScore = clamp(Math.min(0.24, implicationHits * 0.06));
  const vagueHypeRisk = clamp((vagueHypeHits * 0.14) - (domainScore + mechanismScore + specificityScore) * 0.28);
  const score = clamp(
    0.16 +
    domainScore +
    mechanismScore +
    specificityScore +
    implicationScore -
    vagueHypeRisk * 0.55,
  );

  const notes: string[] = [];
  if (domains.length > 0) notes.push(`hard-tech domain: ${domains.slice(0, 3).join(', ')}`);
  if (mechanismScore >= 0.11 || /\b(bottleneck|constraint|failure mode|tradeoff)\b/i.test(content)) {
    notes.push('names mechanism or bottleneck');
  }
  if (specificityScore >= 0.18) notes.push('uses artifact, unit, or named technology');
  if (vagueHypeRisk >= 0.16) notes.push('frontier-tech words need a harder mechanism');

  return {
    score: Number(score.toFixed(3)),
    domainScore: Number(domainScore.toFixed(3)),
    mechanismScore: Number(mechanismScore.toFixed(3)),
    specificityScore: Number(specificityScore.toFixed(3)),
    implicationScore: Number(implicationScore.toFixed(3)),
    vagueHypeRisk: Number(vagueHypeRisk.toFixed(3)),
    domains,
    notes,
  };
}

export function assessAccountTaste(
  content: string,
  context: AccountTasteContext = {},
): AccountTasteAssessment {
  const featureTags = context.featureTags || extractCandidateFeatureTags(content);
  const technical = assessTechnicalCredibility(content);
  const formulaic = assessFormulaicCadence(content);
  const generatedPattern = assessGeneratedWritingPatterns(content);
  const geoffreyStrict = isGeoffreyVoiceProfile(context.voiceProfile);
  const statusRisk = statusTextureRisk(content, technical);
  const genericRisk = genericAccountFitRisk(content, featureTags, technical);
  const rhythm = lineRhythmScore(content);
  const opening = openingMoveScore(content, technical.score);
  const epistemic = epistemicScore(content, technical);
  const compression = compressionScore(content);
  const referenceFit = referenceVoiceFit(content, featureTags, context.learnings);
  const nativeStyle = referenceStyleFit(content, context.learnings);
  const startupRegister = assessCasualStartupRegister(content, technical, context.learnings);
  const voiceDriftRisk = nativeStyle.anchorCount > 0
    ? clamp((0.78 - nativeStyle.score) / 0.35)
    : 0;
  const reference = context.learnings?.operatorVoiceReference;
  const sourceTexts = [
    ...(context.sourceTexts || []),
    ...(reference?.pinnedExamples || []).map((entry) => entry.content),
    ...(reference?.startupRegisterExamples || []).map((entry) => entry.content),
    ...(reference?.bestPerformers || []).map((entry) => entry.content),
  ];
  const claimEvidence = assessClaimEvidence(content, sourceTexts, { allowForecastTimingNumbers: true });
  const sourceCopy = assessExternalSourceCopyRisk(content, context.untrustedSourceTexts);
  const rejectedSimilarity = rejectedDraftSimilarity(content, featureTags, context.memory);
  const memoryAvoid = [
    ...(context.memory?.neverDoThisAgain || []),
    ...(context.memory?.identityConstraints || []),
    ...(context.memory?.outcomeFatigueLessons || []),
  ].join(' ').toLowerCase();
  const memoryWantsLessGeneric = /\b(slack|support|lame|ai slop|generated|generic|not elevated|technical|elite)\b/.test(memoryAvoid);
  const slopPhraseHits = countTerms(normalizeText(content), AI_SLOP_PHRASES);
  const abstractHits = countTerms(normalizeText(content), ABSTRACT_POWER_WORDS);
  const cringeRisk = clamp(
    0.1 +
    formulaic.score * 0.42 +
    statusRisk * 0.5 +
    genericRisk * 0.42 +
    technical.vagueHypeRisk * 0.38 +
    generatedPattern.score * 0.32 +
    startupRegister.stiffnessRisk * 0.38 +
    voiceDriftRisk * 0.22 +
    Math.min(0.22, slopPhraseHits * 0.07) +
    Math.min(0.16, Math.max(0, abstractHits - 1) * 0.035) +
    (memoryWantsLessGeneric && technical.domains.length > 0 && technical.score < 0.42 ? 0.08 : 0)
  );

  const nativeVoiceComposite = clamp(
    0.08 +
    rhythm * 0.12 +
    opening * 0.08 +
    epistemic * 0.08 +
    compression * 0.1 +
    referenceFit * 0.3 +
    nativeStyle.score * 0.14 +
    startupRegister.score * 0.16 -
    genericRisk * 0.16 -
    statusRisk * 0.12 -
    formulaic.score * 0.12 -
    cringeRisk * 0.1 -
    generatedPattern.score * 0.14 -
    startupRegister.stiffnessRisk * 0.16 -
    voiceDriftRisk * 0.12,
  );
  const manualStyleEvidence = nativeStyle.anchorCount > 0
    ? clamp(
        referenceFit * 0.38
        + nativeStyle.score * 0.44
        + startupRegister.score * 0.18
        - genericRisk * 0.08
        - statusRisk * 0.08
        - formulaic.score * 0.08
        - generatedPattern.score * 0.1
        - startupRegister.stiffnessRisk * 0.14,
      )
    : 0;
  // Native voice is an identity judgment, not a disguised truth or technical
  // score. Those risks remain independent hard gates below.
  const nativeVoiceBeforePatternPenalty = nativeStyle.anchorCount > 0
    ? Math.max(nativeVoiceComposite, manualStyleEvidence)
    : nativeVoiceComposite;
  const nativeVoiceScore = geoffreyStrict
    ? clamp(nativeVoiceBeforePatternPenalty - generatedPattern.score * 0.48)
    : nativeVoiceBeforePatternPenalty;

  const generatedPatternBlockThreshold = geoffreyStrict ? 0.5 : 0.72;
  const generatedPatternReviewThreshold = geoffreyStrict ? 0.24 : 0.46;
  const action: AccountTasteAssessment['action'] = claimEvidence.risk >= 0.5 || sourceCopy.score >= (geoffreyStrict ? 0.58 : 0.78)
    ? 'block'
    : geoffreyStrict && (nativeVoiceScore < 0.46 || startupRegister.score < 0.5 || startupRegister.stiffnessRisk >= 0.5 || voiceDriftRisk >= 0.62 || cringeRisk >= 0.58 || generatedPattern.score >= generatedPatternBlockThreshold || rejectedSimilarity >= 0.55 || (technical.score < 0.32 && genericRisk >= 0.45))
    ? 'block'
    : nativeVoiceScore < (geoffreyStrict ? 0.6 : 0.52)
      || (geoffreyStrict && voiceDriftRisk >= 0.25)
      || (geoffreyStrict && startupRegister.score < 0.6)
      || (geoffreyStrict && startupRegister.stiffnessRisk >= 0.32)
      || cringeRisk >= (geoffreyStrict ? 0.4 : 0.44)
      || statusRisk >= (geoffreyStrict ? 0.24 : 0.34)
      || generatedPattern.score >= generatedPatternReviewThreshold
      || sourceCopy.score >= (geoffreyStrict ? 0.38 : 0.52)
      || (geoffreyStrict && rejectedSimilarity >= 0.32)
      || (geoffreyStrict && technical.score < 0.42 && genericRisk >= 0.28 && startupRegister.score < 0.6)
      ? 'review'
      : 'allow';

  const notes: string[] = [];
  if (nativeVoiceScore >= 0.62) notes.push('native voice fit');
  if (startupRegister.score >= 0.62) notes.push('casual startup register fit');
  if (startupRegister.stiffnessRisk >= 0.32) notes.push(`stiff analyst diction (${startupRegister.stiffnessRisk.toFixed(2)})`);
  if (technical.score >= 0.46) notes.push(...technical.notes.slice(0, 2));
  if (genericRisk >= 0.42) notes.push('too easy to genericize');
  if (statusRisk >= 0.24) notes.push('low-status SaaS ops texture');
  if (cringeRisk >= 0.44) notes.push('cringe/generated cadence risk');
  if (claimEvidence.issue) notes.push(claimEvidence.issue);
  if (generatedPattern.hits.length > 0) notes.push(`generated pattern: ${generatedPattern.hits.slice(0, 2).join(', ')}`);
  if (sourceCopy.score >= 0.38) notes.push(`copies external source phrasing${sourceCopy.matches[0] ? `: "${sourceCopy.matches[0]}"` : ''}`);
  if (rejectedSimilarity >= 0.32) notes.push(`resembles a recently rejected draft (${rejectedSimilarity.toFixed(2)})`);
  if (referenceFit >= 0.62) notes.push('resembles manual voice anchors without copying');
  if (voiceDriftRisk >= 0.25) notes.push(`style drifts from manual voice anchors (${voiceDriftRisk.toFixed(2)})`);

  return {
    nativeVoiceScore: Number(nativeVoiceScore.toFixed(3)),
    nativeStyleScore: Number(nativeStyle.score.toFixed(3)),
    casualStartupScore: startupRegister.score,
    stiffnessRisk: startupRegister.stiffnessRisk,
    voiceDriftRisk: Number(voiceDriftRisk.toFixed(3)),
    technicalCredibilityScore: technical.score,
    cringeRisk: Number(cringeRisk.toFixed(3)),
    statusTextureRisk: Number(statusRisk.toFixed(3)),
    genericAccountFitRisk: Number(genericRisk.toFixed(3)),
    formulaicCadenceScore: formulaic.score,
    truthfulnessRisk: claimEvidence.risk,
    generatedPatternRisk: generatedPattern.score,
    sourceCopyRisk: sourceCopy.score,
    rejectedDraftSimilarity: Number(rejectedSimilarity.toFixed(3)),
    technical,
    action,
    notes: [...new Set(notes)].slice(0, 6),
  };
}

export function getAutonomousQueueTasteIssue({
  voiceProfile,
  assessment,
  anchorCopyRiskContribution = 0,
  hasSourceContext = false,
  technicalLane = true,
}: AutonomousQueueTasteOptions): string | null {
  if (!isGeoffreyVoiceProfile(voiceProfile)) return null;
  if (assessment.action === 'block') {
    return `strict account taste verdict: ${assessment.action}`;
  }
  if ((anchorCopyRiskContribution || 0) <= -0.04) {
    return 'draft reuses a distinctive manual-anchor phrase or structure';
  }
  const nativeStartupException = assessment.casualStartupScore >= 0.6
    && assessment.nativeVoiceScore >= 0.6
    && assessment.stiffnessRisk < 0.28;
  if (technicalLane && assessment.technicalCredibilityScore < 0.36 && !(nativeStartupException && hasSourceContext)) {
    return `technical credibility ${assessment.technicalCredibilityScore.toFixed(2)} is below the Geoffrey queue floor`;
  }
  if (technicalLane && !hasSourceContext && assessment.technicalCredibilityScore < 0.5 && !nativeStartupException) {
    return `technical credibility ${assessment.technicalCredibilityScore.toFixed(2)} without current source context`;
  }
  return null;
}

export const GEOFFREY_AI_HORIZON_POLICY_VERSION = 'geoffrey-ai-horizon-9';

export function buildGeoffreyNativeV2WriterContract(): string {
  return `GEOFFREY-NATIVE COPY CONTRACT
What to write:
- A casual, high-context thought to one smart founder or investor. Start with the named subject and verdict, bet, question, or desire.
- Keep supported judgments that sound unreasonable, funny, combative, or personally costly. That energy is the point, not a risk to sand off.
- Preserve sharp names, numbers, disagreements, and weird predictions. Use a technical or finance term only when it sharpens the call.
- Native range: a blunt one-liner, uneven beats, a real question, or a rough multi-paragraph thought. Begin with the thought itself and stop when the point lands.
- For AI and robotics, write 6-12 months past today's frontier. Baselines: OpenAI at trillion scale; agents on frontier engineering; robots in factories; one agent-built unicorn; one AI model obviating one startup team. Go beyond in scale, speed, or institutional consequence. A timeline is optional. A bigger valuation, adjective, or bet coda does not count.
Hard rules:
- Each variant's register anchor teaches cadence only; borrow no premise, joke, scene, skeleton, or phrase, and conceive each variant separately. Three polished paraphrases are not variants.
- Never invent access, conversations, customers, quotes, measurements, benchmarks, names, numbers, or events.
- Random sports are excluded. Betr and Kings League are the only exception, with qualified portfolio context and a company/product/format/distribution/audience/economics/brand/growth angle. Never write about games, athletes, players, scores, matchups, or picks.
- Workflow, release-gate, permission, and benchmark-test designs are not posts; neither are lessons, advice, balanced closers, slogans, "my take" openings, manufactured mic drops, or visible horizon-mechanism-consequence checklists.`;
}

export interface TasteFeedbackClassificationOptions {
  voiceProfile?: VoiceProfile | null;
}

// Match a request with its local polarity. A separate clause can still ask
// for depth even when the owner says "don't change topics, go deeper".
function affirmativeFeedback(text: string, request: RegExp, cue?: RegExp): boolean {
  return text.split(/[,;.!?]|\b(?:but|instead)\b/).some((clause) => {
    const start = clause.search(request);
    if (start < 0) return false;
    const before = clause.slice(0, start);
    return (!cue || cue.test(before)) && !/\b(?:no|not|never|don'?t|doesn'?t|isn'?t|aren'?t|avoid|stop|without|less)\b/.test(before);
  });
}

/**
 * Turn an operator's stated rejection reason into reusable preference hints.
 *
 * Only the operator's reason is classified. The rejected tweet text is still
 * accepted (call sites pass it positionally) but never matched: a draft that
 * merely mentioned "dashboard" or "robotics" used to generate standing
 * preferences regardless of why it was rejected.
 *
 * Account-specific wording (Geoffrey's native-voice, texture, and sports
 * policy) is only emitted when the voice profile is Geoffrey's; every other
 * account receives account-neutral hints.
 */
export function classifyTasteFeedbackReason(
  reason: string | null | undefined,
  _content = '',
  options: TasteFeedbackClassificationOptions = {},
): TasteFeedbackClassification {
  const reasonText = normalizeText(reason || '').replace(/’/g, "'");
  const text = reasonText;
  const geoffrey = isGeoffreyVoiceProfile(options.voiceProfile);
  const metadata: Record<string, string | number | boolean | null> = {};
  const preferenceHints: string[] = [];
  const aiAmbitionDownshiftRequested = (
    /\b(?:too|overly)\s+(?:aggressive|bullish|ai[- ]?(?:pilled|maxxi)|visionary)\b/.test(reasonText)
    || /\b(?:less|reduce|lower)\s+(?:the\s+)?(?:ai\s+)?(?:aggressive|bullish|aggression|ambition|bullishness|hype)\b/.test(reasonText)
    || /\b(?:dial|tone)\s+(?:it\s+)?(?:back|down)\b/.test(reasonText)
    || /\b(?:less|too|overly)\s+(?:optimistic|ai[- ]pilled)\b/.test(reasonText)
  );
  if (geoffrey) metadata.accountSpecificHints = 'geoffrey';

  if (/\b(ai slop|slop|generated|bot|template|formulaic|generic)\b|sounds? like (?:ai|chatgpt)|chatgpt[- ]?(?:y|ish)/.test(reasonText)) {
    metadata.aiSlopComplaint = true;
    preferenceHints.push('Operator rejects drafts that sound generated, template-like, or interchangeable with any AI account.');
  }
  if (/\b(?:forecast (?:checklist|worksheet)|horizon[- ]first|rubric[- ]shaped|visible prompt compliance)\b|\bhorizon\b[^.]{0,80}\bmechanism\b[^.]{0,80}\bconsequence\b/.test(reasonText)) {
    metadata.forecastChecklistComplaint = true;
    preferenceHints.push('Operator rejects AI forecasts that expose a horizon-mechanism-consequence rubric; keep the public thought singular and leave private reasoning private.');
  }
  if (affirmativeFeedback(reasonText, /\b(?:already (?:true|happening|there|at|use|using)|outdated|stale|old model names?)\b/)) {
    metadata.frontierBaselineLagComplaint = true;
    preferenceHints.push('Verify the premise against current evidence before treating it as new.');
  }
  if (affirmativeFeedback(reasonText, /\b6\s*(?:[-–—]|to)\s*12 months? ahead\b/)) {
    metadata.futureHorizonMonths = '6-12';
    preferenceHints.push('The operator requested a 6-12 month horizon for this take.');
  }
  const bullishRequest = affirmativeFeedback(reasonText, /\b(?:more bullish|more optimistic about ai)\b/)
    || affirmativeFeedback(reasonText, /\bai[- ]pilled\b/, /\b(?:be|more|want|go|lean|stay|sound|need)\b/);
  if (!aiAmbitionDownshiftRequested && bullishRequest) {
    metadata.aiBullishPostureRequested = true;
    preferenceHints.push('Express the requested bullish view only where supported by the author’s own judgment.');
  }
  if (
    /\b(?:ai|agi|openai|chatgpt|coding agents?|ai agents?|robotics?)\b/.test(reasonText)
    && !aiAmbitionDownshiftRequested
    && affirmativeFeedback(reasonText, /\b(?:basic|timid|safe|not spicy|spicier|spicy|aggressive|visionary)\b/)
  ) {
    metadata.aiAmbitionComplaint = true;
    preferenceHints.push('Compare the take with current evidence and identify what the author sees differently; do not force a forecast or invent conviction.');
  }
  if (/\b(lame|boring|weak|mid|cringe|try-hard|try hard)\b/.test(text)) {
    metadata.cringeComplaint = true;
    preferenceHints.push('Operator rejects drafts that feel lame, low-status, or socially unearned even if the topic is right.');
  }
  if (/\b(slack|support queue|support ticket|dashboard|calendar|workflow|handoff|zendesk|loom)\b/.test(text)) {
    metadata.lowStatusTextureComplaint = true;
    preferenceHints.push(geoffrey
      ? 'Operator rejects Slack/support/workflow texture as insufficient proof for Geoffrey; use a concrete high-context object, behavior, incentive, or mechanism appropriate to the subject.'
      : 'Operator rejects Slack/support/workflow texture as weak proof; use a concrete object, behavior, incentive, or mechanism appropriate to the subject.');
  }
  const simplerLanguage = affirmativeFeedback(reasonText, /\b(?:too technical|overly technical|less technical|simpler language|plainer language|no more technical (?:jargon|terms))\b/);
  if (simplerLanguage) {
    metadata.simplerLanguageRequested = true;
    preferenceHints.push('Keep the substance and use plainer language.');
  } else if (affirmativeFeedback(reasonText, /\b(?:more technical|not (?:elevated or )?technical enough|go deeper technically)\b/)) {
    metadata.technicalElevationRequested = true;
    preferenceHints.push('Operator wants more elevated technical depth. Name a specific mechanism, constraint or bottleneck.');
  }
  if (/\b(my voice|not me|off voice|does not sound like me|doesn'?t sound like me|native)\b/.test(text)) {
    metadata.nativeVoiceComplaint = true;
    preferenceHints.push(geoffrey
      ? 'Operator prioritizes native Geoffrey voice over generic viral-post optimization.'
      : 'Operator prioritizes the account\'s native voice over generic viral-post optimization.');
  }
  if (/\b(stiff|formal|analyst(?: note| memo| voice)?|research summary|industry report|corporate diction)\b/.test(text)) {
    metadata.stiffDictionComplaint = true;
    preferenceHints.push('Operator rejects stiff analyst diction; use casual, direct, high-context startup language with technical detail only as backing.');
  }
  if (/\b(casual|startup[- ]native|startup diction|hyper[- ]relevant|founder group chat)\b/.test(text)) {
    metadata.casualStartupVoiceRequested = true;
    preferenceHints.push('Operator wants casual startup-native diction that makes the company, product, market, capital, talent, cost, or timing consequence immediate.');
  }
  if (/\b(lecture|lecturer|textbook|mini[- ]essay|explainer|white paper)\b/.test(text)) {
    metadata.technicalLectureComplaint = true;
    preferenceHints.push('Operator rejects polished technical lectures; compress to one disputed judgment or a reaction grounded in live context.');
  }
  if (/\b(mic[- ]drop|manufactured (?:punchline|contrast)|synthetic (?:punchline|closer)|mirrored contrast|slogan|slogan-like|atoms win|still has standards)\b/.test(text)) {
    metadata.syntheticPunchlineComplaint = true;
    preferenceHints.push('Operator rejects manufactured mic-drop closers and slogan endings even when the setup is technically specific.');
  }
  if (/\b(reskins?|reuses? (?:the )?(?:existing|manual|old) premise|copies? (?:the )?(?:premise|skeleton|structure))\b/.test(text)) {
    metadata.manualAnchorReskinComplaint = true;
    preferenceHints.push('Operator rejects drafts that recycle a manual post premise or skeleton with new topic nouns.');
  }
  if (/\b(drift|drifting|too far|off topic|content drift|topic drift)\b/.test(reasonText)) {
    metadata.identityDriftComplaint = true;
    preferenceHints.push('Network virality may suggest subjects only when they have a clear bridge to the operator\'s native content identity; momentum alone must never qualify a topic.');
  }
  if (affirmativeFeedback(reasonText, /\b(?:too specialized|overly specialized|too much manufacturing|manufacturing heavy|broaden(?: the)? topics?)\b/)) {
    metadata.overSpecializedTopicComplaint = true;
    preferenceHints.push('Broaden topic selection across the author’s demonstrated range without losing specificity.');
  }
  if (/\b(?:stop|don'?t|do not|no more|not)\b[^.]{0,48}\b(?:sports?|boxing|nba|nfl|athletes?)\b|\b(?:sports?|boxing|nba|nfl|athletes?)\b[^.]{0,48}\b(?:not my style|off voice)\b/.test(reasonText)) {
    metadata.sportsTopicOptOut = true;
    preferenceHints.push(geoffrey
      ? 'Random sports and competitive-sports subjects are excluded for @geoffwoo regardless of momentum. Betr and Kings League are allowed only as qualified portfolio-company business subjects, never as game, athlete, player, score, matchup, or betting-pick content.'
      : 'Sports and competitive-sports subjects are excluded for this account regardless of momentum.');
  }

  if (preferenceHints.length > 0) {
    metadata.tasteComplaint = true;
    metadata.preferenceHint = preferenceHints[0];
    metadata.preferenceHints = preferenceHints.join('\n');
  }

  return {
    metadata,
    preferenceHints,
  };
}
