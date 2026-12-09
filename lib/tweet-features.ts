import type {
  CandidateFeatureTags,
  TweetHookType,
  TweetSpecificityType,
  TweetStructureType,
  TweetToneType,
} from './types';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'has',
  'have', 'if', 'in', 'into', 'is', 'it', 'its', 'not', 'of', 'on', 'or', 'our',
  'that', 'the', 'their', 'there', 'these', 'they', 'this', 'to', 'was', 'we',
  'were', 'what', 'when', 'which', 'who', 'why', 'will', 'with', 'you', 'your',
]);

const HARD_TECH_DOMAINS: Array<{ label: string; terms: string[] }> = [
  { label: 'compute', terms: ['asic', 'hbm', 'memory bandwidth', 'interconnect', 'nvlink', 'pcie', 'reticle', 'lithography', 'wafer', 'inference chip', 'watts per token'] },
  { label: 'energy', terms: ['power density', 'substation', 'transformer', 'grid interconnect', 'cooling', 'thermal', 'megawatt', 'gigawatt', 'permitting'] },
  { label: 'nuclear', terms: ['reactor', 'fusion', 'fission', 'tritium', 'neutron', 'fuel cycle', 'tokamak', 'stellarator', 'plasma'] },
  { label: 'materials', terms: ['rare earth', 'neodymium', 'dysprosium', 'terbium', 'tungsten', 'tungsten carbide', 'ammonium paratungstate', 'antimony', 'gallium', 'germanium', 'graphite', 'spherical graphite', 'fluorspar', 'hydrofluoric acid', 'rhenium', 'beryllium', 'magnet', 'separation chemistry', 'tailings', 'ore grade', 'refining'] },
  { label: 'manufacturing', terms: ['yield', 'scrap', 'fixture', 'tolerance', 'metrology', 'cycle time', 'process window', 'qualification', 'factory'] },
  { label: 'robotics', terms: ['robotics', 'servo', 'actuator', 'end effector', 'gripper', 'motion planning', 'force control'] },
  { label: 'space', terms: ['launch', 'propellant', 'vacuum', 'radiation', 'thermal cycling', 'ground station', 'delta-v', 'payload'] },
  { label: 'industrial_capacity', terms: ['supply chain qualification', 'industrial base', 'capex', 'lead time', 'commissioning', 'procurement'] },
];

const LOW_STATUS_TEXTURE = [
  'slack',
  'support queue',
  'support ticket',
  'dashboard',
  'calendar invite',
  'workflow',
  'handoff',
  'zendesk',
  'loom',
];

const IDEA_LOW_SIGNAL_WORDS = new Set([
  'actually', 'apparently', 'ask', 'cares', 'clean', 'day', 'every', 'extremely',
  'first', 'getting', 'guys', 'immediately', 'love', 'loves', 'make', 'means',
  'next', 'put', 'really', 'room', 'same', 'still', 'thing', 'three', 'until',
  'whether',
]);

const IDEA_ENTITY_TERMS = [
  'asic', 'beryllium', 'dysprosium', 'gallium', 'germanium', 'graphite', 'hbm',
  'hydrofluoric acid', 'neodymium', 'nvlink', 'rhenium', 'stellarator', 'terbium',
  'tokamak', 'tritium', 'tungsten', 'tungsten carbide',
];

function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function significantTokens(input: string): string[] {
  return normalizeWhitespace(input)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function canonicalIdeaToken(token: string): string {
  if (/^(aerospace|blade|engine|rocket|superalloy|turbine)/.test(token)) return 'aerospace-chain';
  if (/^(asset)/.test(token)) return 'asset';
  if (/^(approv)/.test(token)) return 'approval';
  if (/^(batter)/.test(token)) return 'battery';
  if (/^(backlog|demand|forecast|order)/.test(token)) return 'demand';
  if (/^(byproduct|recover|stream)/.test(token)) return 'byproduct-supply';
  if (/^(buyer|customer|lender)/.test(token)) return 'counterparty';
  if (/^(capacity|output|supply|availab)/.test(token)) return 'supply';
  if (/^(cell|anode)/.test(token)) return 'battery-cell';
  if (/^(aggress|celebrat|hostil|laugh|mock|pray|resent|root|spite)/.test(token)) return 'schadenfreude';
  if (/^(coat)/.test(token)) return 'coating';
  if (/^(compar|mark|resale|valu|worth)/.test(token)) return 'valuation';
  if (/^(digg|mine|mining|mined|ore)/.test(token)) return 'extraction';
  if (/^(industr|manufactur|production)/.test(token)) return 'industrial';
  if (/^(downfall|fail|failure|losing|setback)/.test(token)) return 'failure';
  if (/^(insecur|unsafe)/.test(token)) return 'vulnerability';
  if (/^(maint)/.test(token)) return 'maintenance';
  if (/^(moly)/.test(token)) return 'molybdenum';
  if (/^(morph|particle|shape)/.test(token)) return 'morphology';
  if (/^(people|person)/.test(token)) return 'people';
  if (/^(purif|purity)/.test(token)) return 'purification';
  if (/^(qualif)/.test(token)) return 'qualification';
  if (token.length > 5 && token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function fullIdeaTokens(input: string): Set<string> {
  return new Set(
    significantTokens(input)
      .filter((token) => !IDEA_LOW_SIGNAL_WORDS.has(token))
      .map(canonicalIdeaToken),
  );
}

function ideaEntityTerms(input: string): Set<string> {
  const normalized = ` ${input.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  return new Set(IDEA_ENTITY_TERMS.filter((term) => normalized.includes(` ${term} `)));
}

export function extractHookType(content: string): TweetHookType {
  const trimmed = content.trim();
  const firstLine = trimmed.split('\n')[0]?.trim() || trimmed;
  const lower = firstLine.toLowerCase();

  if (!firstLine) return 'unknown';
  if (firstLine.endsWith('?') || /^(why|what|how|when|should|can|does|is|are)\b/i.test(firstLine)) return 'question';
  if (/^\d+[%x]?\b/.test(firstLine) || /\b\d+[%x]?\b/.test(firstLine.slice(0, 60))) return 'data_point';
  if (/\b(i was|i used to|last year|yesterday|once|when i)\b/i.test(firstLine)) return 'story';
  if (/\b(everyone|most people|founders|operators|investors)\b.+\b(wrong|misread|underestimate|overrate)\b/i.test(lower)) return 'contrarian';
  if (/^(stop|never|always|build|ship|hire|raise|write)\b/i.test(firstLine)) return 'callout';
  if (/^(prediction|bet|my bet|hot take|take:)\b/i.test(lower) || /\bwill\b/.test(firstLine)) return 'prediction';
  if (/^(here'?s|three|five|7|10)\b/i.test(lower) || /^\d+\./.test(firstLine)) return 'listicle';
  if (/\b(i think|the thing is|what changed is|the real move is)\b/i.test(lower)) return 'bold_claim';
  if (/\bnoticed|realized|keep seeing|watching\b/i.test(lower)) return 'observation';
  if (/\bconfession|honestly|truth is\b/i.test(lower)) return 'confession';
  if (/\bhow to\b/i.test(lower)) return 'how_to';
  return 'bold_claim';
}

export function extractToneType(content: string): TweetToneType {
  const lower = content.toLowerCase();
  const questionCount = (content.match(/\?/g) || []).length;
  const exclamationCount = (content.match(/!/g) || []).length;
  const hasNumbers = /\b\d+[%x]?\b/.test(content);
  const lineBreaks = (content.match(/\n/g) || []).length;

  if (/\b(lol|lmao|funny|wild)\b/.test(lower)) return 'playful';
  if (/\b(stupid|insane|delusional|ridiculous|cope)\b/.test(lower)) return 'provocative';
  if (/\b(should|need to|must|right now|urgent)\b/.test(lower) || exclamationCount >= 2) return 'urgent';
  if (/\b(because|therefore|distribution|margin|market|model|incentive|mechanism)\b/.test(lower) || hasNumbers) return 'analytical';
  if (/\b(how to|here'?s how|lesson|framework|playbook)\b/.test(lower)) return 'educational';
  if (/\b(i think|i care|i want|i believe|i've learned)\b/.test(lower)) return 'earnest';
  if (questionCount > 0 && lineBreaks === 0) return 'casual';
  if (/\b(obviously|sure|of course)\b/.test(lower)) return 'sarcastic';
  return 'casual';
}

export function extractSpecificityType(content: string): TweetSpecificityType {
  const lower = content.toLowerCase();
  const hasNumbers = /\b\d+[%x]?\b|\b(?:trillions?|billions?|millions?)\b/i.test(content);
  const hasProperNouns = /\b(?:[A-Z][a-z]{2,}|[A-Z]{2,5})\b|@\w{2,}/.test(content)
    || /\b(?:claude|gpt|gemini|anthropic|openai|cognition|devin|cursor|vercel|stripe|tesla|spacex|anduril|palantir|meta|google|deepmind|apple|amazon|aws|microsoft|xai|grok|antifund|founders fund|a16z|yc|sam altman|elon|dario|jensen|tpus?|gpus?|h100|b200|nuclear|smr|humanoids?|f-35|darpa|taiwan|tsmc|asml|san francisco|new york|miami|tokyo|twitter|crypto|china|sf|silicon valley|real estate|military|hegemony|bitcoin|nvidia|saas|agi|asi|robotics|pentagon|washington)\b/i.test(content);
  const tacticalMarkers = /\b(ship|hire|raise|price|distribution|gtm|roadmap|metrics|runway|ltv|cac)\b/.test(lower);
  const storyMarkers = /\b(i |we |last |once |when )\b/.test(lower);

  if (hasNumbers) return 'data_driven';
  if (storyMarkers && content.length > 180) return 'story_led';
  if (tacticalMarkers) return 'tactical';
  if (hasProperNouns || /\bexample|specific|concrete\b/.test(lower)) return 'concrete';
  return 'abstract';
}

export function extractStructureType(content: string): TweetStructureType {
  const lines = content.split('\n').map((line) => line.trim()).filter(Boolean);
  const firstLine = lines[0] || content.trim();

  if (lines.length >= 4) return 'stacked_lines';
  if (lines.length >= 3 && lines.every((line) => line.length < 140)) return 'list';
  if (firstLine.endsWith('?')) return 'question_led';
  if (/\bvs\b| versus | compared to /i.test(content)) return 'comparison';
  if (/\b(i was|once|last year|yesterday|when i)\b/i.test(content)) return 'story_arc';
  if (content.length >= 380) return 'argument';
  if (lines.length >= 2 && lines[0].length < 120) return 'manifesto';
  return 'single_punch';
}

export function extractRiskFlags(content: string): string[] {
  const lower = content.toLowerCase();
  const flags: string[] = [];

  if (/https?:\/\//.test(content) || /(?:x|twitter)\.com\//i.test(content)) flags.push('link');
  if (/#\w+/.test(content)) flags.push('hashtag');
  if ((content.match(/\b[A-Z]{4,}\b/g) || []).length >= 2) flags.push('shouty_caps');
  if ((content.match(/!/g) || []).length >= 2) flags.push('overexcited');
  if (/\b(sign up|buy now|subscribe|dm me|join now)\b/.test(lower)) flags.push('salesy');
  if (/\b(always|never|everyone|nobody)\b/.test(lower)) flags.push('absolute_claim');
  if (content.length < 25) flags.push('thin');

  return unique(flags);
}

export function extractDomainTags(content: string): string[] {
  const lower = content.toLowerCase();
  return HARD_TECH_DOMAINS
    .filter((domain) => domain.terms.some((term) => lower.includes(term)))
    .map((domain) => domain.label);
}

export function scoreTechnicalDepth(content: string): number {
  const lower = content.toLowerCase();
  const domainHits = HARD_TECH_DOMAINS.reduce((sum, domain) =>
    sum + domain.terms.filter((term) => lower.includes(term)).length,
  0);
  const mechanismHits = (lower.match(/\b(constraint|bottleneck|failure mode|tradeoff|yield|thermal|latency|power|qualification|tolerance|throughput|cycle time)\b/g) || []).length;
  const hasTechnicalUnit = /\b\d+([.,]\d+)?\s?(nm|kw|mw|gw|w|v|kv|amps?|%|x|mm|kg|tons?|tokens?|ms|ghz)\b/i.test(content);
  return Math.max(0, Math.min(1, (domainHits * 0.1) + (mechanismHits * 0.08) + (hasTechnicalUnit ? 0.18 : 0)));
}

export function scoreStatusTextureRisk(content: string): number {
  const lower = content.toLowerCase();
  const hits = LOW_STATUS_TEXTURE.filter((term) => lower.includes(term)).length;
  if (hits === 0) return 0;
  return Math.max(0, Math.min(1, hits * 0.18 - scoreTechnicalDepth(content) * 0.12));
}

export function extractThesis(content: string, topic?: string | null): string {
  const normalized = normalizeWhitespace(content)
    .split(/[.!?]/)
    .map((part) => part.trim())
    .filter(Boolean)[0] || normalizeWhitespace(content);
  const tokens = unique(significantTokens(normalized)).slice(0, 8);
  if (tokens.length === 0) return topic?.trim() || 'general';
  return tokens.join(' ');
}

export function buildCoverageCluster(
  content: string,
  topic?: string | null,
  thesisHint?: string | null,
): string {
  const thesis = thesisHint?.trim() || extractThesis(content, topic);
  const normalizedTopic = (topic || 'general').trim().toLowerCase();
  return `${normalizedTopic}:${thesis}`;
}

export function extractCandidateFeatureTags(
  content: string,
  options: {
    topic?: string | null;
    thesisHint?: string | null;
  } = {},
): CandidateFeatureTags {
  const thesis = options.thesisHint?.trim() || extractThesis(content, options.topic);
  return {
    hook: extractHookType(content),
    tone: extractToneType(content),
    specificity: extractSpecificityType(content),
    structure: extractStructureType(content),
    thesis,
    riskFlags: extractRiskFlags(content),
    domainTags: extractDomainTags(content),
    technicalDepth: Number(scoreTechnicalDepth(content).toFixed(3)),
    statusTextureRisk: Number(scoreStatusTextureRisk(content).toFixed(3)),
  };
}

export function ideaSimilarity(
  left: { content: string; thesis?: string | null; topic?: string | null },
  right: { content: string; thesis?: string | null; topic?: string | null },
): number {
  const a = new Set(significantTokens(left.thesis || extractThesis(left.content, left.topic)));
  const b = new Set(significantTokens(right.thesis || extractThesis(right.content, right.topic)));
  if (a.size === 0 || b.size === 0) return 0;

  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) overlap++;
  }

  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : overlap / union;
}

/**
 * Concept-level similarity for recent queue and rejection memory. Unlike
 * `ideaSimilarity`, this reads the full text and normalizes common industrial
 * synonyms so a rejected premise cannot return with only the nouns swapped.
 */
export function semanticIdeaSimilarity(
  left: { content: string; thesis?: string | null; topic?: string | null },
  right: { content: string; thesis?: string | null; topic?: string | null },
): number {
  const a = fullIdeaTokens([left.topic, left.thesis, left.content].filter(Boolean).join(' '));
  const b = fullIdeaTokens([right.topic, right.thesis, right.content].filter(Boolean).join(' '));
  if (a.size === 0 || b.size === 0) return 0;

  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) overlap++;
  }

  // The wording around another person's failure varies widely, but this
  // two-concept combination is specific enough to identify the same premise.
  const competitorDownfallMatch = a.has('schadenfreude')
    && b.has('schadenfreude')
    && a.has('failure')
    && b.has('failure');
  if (overlap < 3) return competitorDownfallMatch ? 0.68 : 0;

  const containment = overlap / Math.min(a.size, b.size);
  const union = new Set([...a, ...b]).size;
  const jaccard = union === 0 ? 0 : overlap / union;
  const domainOverlap = extractDomainTags(left.content)
    .some((domain) => extractDomainTags(right.content).includes(domain));
  const leftEntities = ideaEntityTerms([left.topic, left.thesis, left.content].filter(Boolean).join(' '));
  const rightEntities = ideaEntityTerms([right.topic, right.thesis, right.content].filter(Boolean).join(' '));
  const entityOverlap = [...leftEntities].some((entity) => rightEntities.has(entity));
  const similarity = Math.max(0, Math.min(1,
    (containment * 0.82)
    + (jaccard * 0.18)
    + (domainOverlap ? 0.04 : 0)
    + (entityOverlap ? 0.24 : 0),
  ));
  return competitorDownfallMatch ? Math.max(0.68, similarity) : similarity;
}
