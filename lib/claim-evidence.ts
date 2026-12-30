import { proposedProductName } from './concrete-choice';

export interface ClaimEvidenceAssessment {
  risk: number;
  hasPersonalExperienceClaim: boolean;
  personalExperienceSupported: boolean;
  unsupportedNumbers: string[];
  crossClaimNumbers: string[];
  unsupportedEvidenceConcepts: string[];
  unsupportedQuotes: string[];
  issue: string | null;
}

export interface ClaimEvidenceOptions {
  /** False only when replaying a frozen original from before this policy. */
  allowProposedNames?: boolean;
  lockEvidenceConcepts?: boolean | 'asserted';
  allowForecastTimingNumbers?: boolean;
}

const PERSONAL_EXPERIENCE_PATTERNS = [
  /\b(?:i|we)(?:['’]ve|\s+have)?\s+(?:recently\s+)?(?:saw|seen|heard|watched|met|spoke|spoken|talked|visited|tested|measured|ran|run|built|bought|sold|funded|invested|backed|read|used|tried|hired|fired|remember|learned|had a call|got a demo)\b/i,
  /\b(?:i|we)(?:['’]ve|\s+have)?\s+(?:recently\s+)?passed\s+on\b[^.!?\n]{1,80}\bat\s+(?:(?:the\s+)?(?:pre[- ]?)?seed|series\s+[a-z])\b/i,
  /\b(?:i|we)\s+(?:always|usually|never)\s+(?:ask|check|photograph|look|visit|tour|measure|test|write|save)\b/i,
  /\b(?:showed|told|telling|sent|walked)\s+(?:me|us)\b|\bheard\s+from\b/i,
  /\b(?:a|my|our)\s+friend\s+(?:at|inside)\s+@?[\w-]+(?:\s+[\w-]+){0,2}\s+(?:says|said|tells|told|claims)\b/i,
  /\b(?:a|an|one|this)\s+(?:[a-z][a-z-]*\s+){0,3}(?:founder|owner|engineer|operator|customer|buyer|manager|technician|scientist|investor|machinist)\s+(?:showed|told|sent|walked|said|asked|called|emailed|replaced|ran|built)\b/i,
  /^(?:personal|my|house)\s+rule\s*:/im,
];

/** A counterfactual role with a matching conditional action asserts no work
 * history. Mask only its verb for experience detection; keep the full text
 * for measurements, quotes and any other personal or factual assertion. */
export function withoutHypotheticalOperatorRole(content: string): string {
  return content.replace(
    /((?:^|[.!?]\s+|\n)\s*if\s+)(i|we)\s+ran(?=\s+a\s+(?:restaurant|factory|fund|business|company|startup|shop|school|hospital)\b,?\s+\2(?:['’]d|\s+would)\s+\w)/gi,
    '$1$2 were running',
  );
}

const SUPPORT_STOPWORDS = new Set([
  'about', 'after', 'again', 'against', 'because', 'before', 'being', 'between', 'could', 'founder',
  'from', 'have', 'into', 'just', 'more', 'owner', 'said', 'showed', 'some', 'that', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'told', 'walked', 'what', 'when', 'where', 'which', 'while',
  'with', 'would', 'your',
]);

const NON_QUANTITATIVE_NUMBER_PREFIX_RE = /\b(?:hut|gpt|claude|llama|gemini|qwen|mistral|iphone|pixel|windows)\s*$/i;
const COUNTERFACTUAL_REPEAT_FRAME_RE = /\b(?:if\s+(?:you|we|they|someone|a\s+\w+)|should|would|could|imagine|hypothetical(?:ly)?|building\s+the\s+same|build\s+the\s+same|repeat(?:ing)?\s+the\s+same|rather\s+than)\b/i;
const PROPOSAL_INTENT_RE = /\b(?:should|ought\s+to|propos(?:e|ed|ing|al)|recommend|suggest|my\s+ideal|i\s+want|i(?:'d|\s+would)\s+(?:rather|like|prefer|offer|give|let|set|price)|if\s+(?:i|we|you)\s+(?:ran|built|designed|structured|priced|offered|let)|let['’]?s\s+(?:offer|give|price|set))\b/i;
const FACTUAL_MARKET_CLAIM_RE = /\b(?:charged|raised|traded|sold\s+for|priced\s+at\s+\$|valued\s+at|reported|closed\s+at)\b/i;
const PROPOSAL_ONLY_PRICING_RE = /\bpric(?:e|ed|es|ing)\b/i;
const FACTUAL_PRICING_TERMS_RE = /\b(?:valu(?:e|ed|ation)|margin(?:s)?|revenue)\b/i;
const PROPOSAL_ONLY_CAPITAL_RE = /\bliquidity\b/i;
const FACTUAL_CAPITAL_TERMS_RE = /\b(?:redemption(?:s|\s+window)?|illiquidity|mark[- ]to[- ]market|daily\s+mark|covenants?|duration|multiples?|dilution|cash\s*flow|capex|project\s+finance|return\s+profile|regulated\s+bonds?|securities)\b/i;

function sentenceForOffset(content: string, index: number): string {
  const before = content.slice(0, index);
  const after = content.slice(index);
  const startMatch = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n'));
  const relEnd = after.search(/[.!?\n]/);
  const end = relEnd === -1 ? content.length : index + relEnd;
  return content.slice(startMatch + 1, end).trim();
}

function isNormativeProposalSentence(sentence: string): boolean {
  if (/\$\s*\d|\d\s*%/i.test(sentence)) return false;
  if (FACTUAL_MARKET_CLAIM_RE.test(sentence)) return false;
  return PROPOSAL_INTENT_RE.test(sentence);
}

const INSIDER_SOURCING = /\b(?:people|folks|sources|insiders|engineers|employees|execs|friends?)\s+(?:inside|at)\b/i;
const COMPARATIVE_MARKET_CLAIM = /\b(?:highest|lowest|biggest|largest|smallest|fastest|slowest|leading|beating|outpacing|ahead\s+of|above|below)\b.{0,40}\b(?:margins?|revenue|valuation|multiples?|market\s+share|usage|growth|capex|burn|profit|ebitda)\b|\b(?:margins?|revenue|valuation|multiples?|market\s+share|usage|growth|capex|burn|profit|ebitda)\b.{0,40}\b(?:is|are|was|were)\s+(?:the\s+)?(?:highest|lowest|biggest|largest|smallest|fastest|slowest|leading|ahead|above|below)\b/i;
const EVIDENCE_LOCKED_CONCEPTS = [
  { name: 'insider sourcing', pattern: INSIDER_SOURCING },
  { name: 'comparative financial or market claim', pattern: COMPARATIVE_MARKET_CLAIM },
  { name: 'processing or refining', pattern: /\b(?:process(?:ing|ed)?|refin(?:e|ed|ing|ery|eries)|smelt(?:ed|ing|er|ers))\b/i },
  { name: 'industrial infrastructure', pattern: /\b(?:industrial\s+(?:capacity|infrastructure)|manufacturing\s+(?:capacity|base)|logistics\s+(?:network|capacity))\b/i },
  { name: 'pricing or valuation', pattern: /\b(?:pric(?:e|ed|es|ing)|valu(?:e|ed|ation)|margin(?:s)?|revenue)\b/i },
  { name: 'substitution or alternative sourcing', pattern: /\b(?:substitut(?:e|ed|es|ing|ion|ability)|alternative\s+sourc(?:e|es|ing)|friend-?shor(?:e|ing))\b/i },
  { name: 'geopolitical or policy mechanism', pattern: /\b(?:geopolitic(?:al|s)?|policy\s+lever|export\s+(?:ban|control|restriction)|sanction(?:s|ed)?)\b/i },
  { name: 'downstream semiconductor or defense use', pattern: /\b(?:semiconductor(?:s)?|defen[cs]e|military|ai\s+hardware|clean[- ]energy)\b/i },
  { name: 'market demand or adoption', pattern: /\b(?:market\s+demand|buyer\s+behavior|customer\s+behavior|adoption\s+(?:rate|curve)|sales\s+growth)\b/i },
  { name: 'supply timeline', pattern: /\b(?:near[- ]term|longer[- ]duration|supply\s+timeline|time\s+to\s+(?:build|qualify|scale))\b/i },
  { name: 'capital-market mechanism', pattern: /\b(?:redemption(?:s|\s+window)?|illiquidity|liquidity|mark[- ]to[- ]market|daily\s+mark|covenants?|duration|multiples?|dilution|cash\s*flow|capex|project\s+finance|return\s+profile|regulated\s+bonds?|securities)\b/i },
] as const;

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9.$%+/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function evidenceTokens(value: string): Set<string> {
  return new Set(
    normalizeText(value)
      .split(' ')
      .filter((token) => token.length >= 4 && !SUPPORT_STOPWORDS.has(token) && !/^\d/.test(token)),
  );
}

function personalClaimIsSupported(content: string, supportTexts: string[]): boolean {
  const candidateTokens = evidenceTokens(content);
  if (candidateTokens.size === 0) return false;

  for (const source of supportTexts) {
    const sourceAssertions = withoutHypotheticalOperatorRole(source);
    if (!PERSONAL_EXPERIENCE_PATTERNS.some((pattern) => pattern.test(sourceAssertions))) continue;
    const sourceTokens = evidenceTokens(source);
    const shared = [...candidateTokens].filter((token) => sourceTokens.has(token)).length;
    const denominator = Math.max(1, Math.min(candidateTokens.size, sourceTokens.size));
    if (shared >= 4 && shared / denominator >= 0.5) return true;
  }

  return false;
}

// Mask just the subjunctive launch verb and clock label, leaving the rest
// for standard claim checks, including spelled-out quantities.
export function productNameAssertions(content: string): string {
  const kind = proposedProductName(content);
  if (!kind) return content;
  const assertion = content.replace(/^(\s*if (?:i|we) were )launching\b/i, '$1considering');
  return kind === 'clock' ? assertion.replace(/\d{1,2} ?[ap]m/i, 'label') : assertion;
}

function numericClaims(content: string): string[] {
  const claims: string[] = [];
  const pattern = /(?:[$£€]\s*)?\d[\d,]*(?:\.\d+)?\s*(?:(?:-?fold\b|percentage\s+points?|percent(?:age)?|million|billion|trillion|minutes?|hours?|days?|weeks?|months?|years?|cycles?|parts?|points?|pages?|clips?|hooks?|languages?|tokens?|tons?|api\s+calls?|customers?|users?|plants?|factories?|lines?|suppliers?|samples?|models?|sensors?|chips?|racks?|boards?|incidents?|failures?|defects?|kwh|mwh|gwh|ghz|gb|tb|amps?|nm|mm|cm|kg|mg|mcg|milligrams?|micrograms?|kw|mw|gw|kv|ms|us|ns|hz|bn|%|x|k|m|b|w|v)(?![a-z]))?/gi;
  const normalizedContent = content.replace(
    /(\d[\d,]*(?:\.\d+)?)\s*([–—-])\s*(\d[\d,]*(?:\.\d+)?)\s*(percentage\s+points?|percent(?:age)?|%)/gi,
    '$1$4$2$3$4',
  );

  for (const match of normalizedContent.matchAll(pattern)) {
    const matchIndex = match.index || 0;
    const before = normalizedContent.slice(Math.max(0, matchIndex - 2), matchIndex);
    // A model identifier can contain a hyphenated number. A measured
    // dose still needs support when prefixed by a qualifier like "sub-".
    const dose = /(?:mg|mcg|milligrams?|micrograms?)$/i.test(match[0]);
    if ((!dose && /[a-z0-9]-$/i.test(before)) || /[a-z]$/i.test(before)) continue;
    const namePrefix = normalizedContent.slice(Math.max(0, matchIndex - 24), matchIndex);
    if (NON_QUANTITATIVE_NUMBER_PREFIX_RE.test(namePrefix)) continue;

    const raw = match[0].trim();
    if (!raw) continue;
    const digits = raw.replace(/[^0-9.]/g, '');
    if (!digits) continue;
    const numeric = Number(digits);
    if (/^20\d{2},?$/.test(raw)) continue;
    const lineStart = match.index === 0 || normalizedContent.slice(0, match.index).endsWith('\n');
    const after = normalizedContent.slice((match.index || 0) + raw.length);
    if (lineStart && /^\d{1,2}$/.test(raw) && /^\.?\s+/.test(after) && numeric >= 1 && numeric <= 20) continue;
    if (!/[$£€%]/.test(raw) && /^\d+$/.test(raw) && /^\s+times\b/i.test(after)) {
      const sentence = sentenceForOffset(normalizedContent, matchIndex);
      if (COUNTERFACTUAL_REPEAT_FRAME_RE.test(sentence)) continue;
    }
    // The numeric match starts at the digits; retain an attached minus for a
    // multiplier so -35-fold cannot become evidence for positive 35x.
    const negativeMultiplier = /(?:fold|x)$/i.test(raw) && /[-−]$/.test(before);
    claims.push(canonicalNumericClaim(negativeMultiplier ? `-${raw}` : raw));
  }

  const wordValues: Record<string, string> = {
    one: '1',
    two: '2',
    three: '3',
    four: '4',
    five: '5',
    six: '6',
    seven: '7',
    eight: '8',
    nine: '9',
    ten: '10',
  };
  const wordPattern = /\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+(api\s+calls?|customers?|users?|plants?|factories?|lines?|suppliers?|parts?|samples?|models?|sensors?|chips?|racks?|boards?|minutes?|hours?|days?|weeks?|months?|years?|shifts?|incidents?|failures?|defects?)\b/gi;
  for (const match of content.matchAll(wordPattern)) {
    const value = wordValues[match[1].toLowerCase()];
    const unit = match[2].toLowerCase().replace(/\s+/g, '');
    claims.push(`${value}${unit}`);
  }

  return [...new Set(claims)];
}

function forecastTimingClaims(content: string): Set<string> {
  const claims = new Set<string>();
  const pattern = /\b(?:next|within|in)\s+(?:the\s+next\s+)?(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s*(?:-|to)\s*(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve))?\s+(?:months?|years?)\b/gi;
  for (const match of content.matchAll(pattern)) {
    for (const claim of numericClaims(match[0])) claims.add(claim);
  }
  return claims;
}

function canonicalNumericClaim(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s,]+/g, '')
    .replace(/milligrams?$/, 'mg')
    .replace(/micrograms?$/, 'mcg')
    // Normalize an explicit multiplier unit, never a bare number or percent.
    .replace(/-?fold$/, 'x')
    .replace(/percentagepoints?/g, 'pp')
    .replace(/percent(?:age)?/g, '%')
    .replace(/trillion/g, 't')
    .replace(/billion|bn/g, 'b')
    .replace(/million/g, 'm');
}

function numericClaimSupported(claim: string, supportTexts: string[]): boolean {
  const canonical = claim.replace(/[$£€]/g, '');
  if (!/[0-9]/.test(canonical)) return false;
  return supportTexts.some((source) => numericClaims(source).some((sourceClaim) =>
    sourceClaim.replace(/[$£€]/g, '') === canonical
  ));
}

function crossClaimNumbers(content: string, supportTexts: string[]): string[] {
  const claims = numericClaims(content);
  if (claims.length < 2 || claims.some((claim) => !numericClaimSupported(claim, supportTexts))) return [];
  const completeSupport = supportTexts.some((source) => {
    const sourceClaims = new Set(numericClaims(source).map((claim) => claim.replace(/[$£€]/g, '')));
    return claims.every((claim) => sourceClaims.has(claim.replace(/[$£€]/g, '')));
  });
  return completeSupport ? [] : claims;
}

function isProposalConceptExempt(content: string, concept: (typeof EVIDENCE_LOCKED_CONCEPTS)[number]): boolean {
  if (concept.name !== 'pricing or valuation' && concept.name !== 'capital-market mechanism') {
    return false;
  }
  const matchingSentences = content
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0 && concept.pattern.test(sentence));
  if (matchingSentences.length === 0) return false;
  return matchingSentences.every((sentence) => {
    if (!isNormativeProposalSentence(sentence)) return false;
    if (concept.name === 'pricing or valuation') {
      return PROPOSAL_ONLY_PRICING_RE.test(sentence) && !FACTUAL_PRICING_TERMS_RE.test(sentence);
    }
    return PROPOSAL_ONLY_CAPITAL_RE.test(sentence) && !FACTUAL_CAPITAL_TERMS_RE.test(sentence);
  });
}

const OPERATOR_JUDGMENT_POSTURE = /\b(?:i\s+do\s+(?:want|prefer)|would\s+make\s+me\s+prefer|i(?:['’]d| would|['’]ll| will| can| prefer| rather| trust| distrust| discount| want| care| choose| take| accept| avoid| refuse| own| buy| sell| long| short| judge| rate| treat| believe| think)|i(?:['’]m|\s+am)\s+(?:in|out|long|short)|my (?:rule|preference|preferred|test|view|default|philosophy)|give me|should\s+(?:buy|sell|pay|be|hire|fire|acquire)|deserves?|is\s+(?:a\s+)?(?:good|bad|great|terrible|overpriced|underpriced)|(?:more|less)\s+interesting|(?:sounds?|feels?|looks?)\s+(?:miserable|great|terrible|good|bad|expensive|cheap|interesting|boring|awkward)|worth\s+(?:caring|buying|owning|watching|backing|funding))\b/i;

/** Topic words such as "military" or "multiples" do not establish that a fact was asserted. */
export function assertsExternalMechanism(sentence: string): boolean {
  if (INSIDER_SOURCING.test(sentence) || COMPARATIVE_MARKET_CLAIM.test(sentence)
    || /\b(?:say|says|tell|telling|claim|claims|heard\s+from|ahead\s+of\s+plan|behind\s+plan)\b/i.test(sentence)) return true;
  if (/\b(?:priced at|traded at|reached|crossed|doubled|increased|decreased|rose|fell|grew|processed|refined|imposed|banned)\b/i.test(sentence)) return true;
  if (OPERATOR_JUDGMENT_POSTURE.test(sentence) || /\b(?:if|could|would|will|might|should|expect|forecast)\b/i.test(sentence)) return false;
  return /\b(?:only when|changes? when|result(?:s|ed) in|led to|driven by|caused|depends? on|requires?|has already|have already|currently|was|were)\b/i.test(sentence)
    || /\bbecause\b/i.test(sentence) && !/\b(?:is|are) (?:dead|obsolete|absurd|pointless)\b/i.test(sentence);
}

function unsupportedEvidenceConcepts(content: string, supportTexts: string[]): string[] {
  const combinedSupport = supportTexts.join(' ');
  return EVIDENCE_LOCKED_CONCEPTS
    .filter((concept) => (
      concept.pattern.test(content)
      && !concept.pattern.test(combinedSupport)
      && !isProposalConceptExempt(content, concept)
    ))
    .map((concept) => concept.name);
}

function quotedClaims(content: string): string[] {
  const claims: string[] = [];
  const pattern = /["“]([^"”\n]{4,220})["”]/g;
  for (const match of content.matchAll(pattern)) {
    const quote = match[1].replace(/\s+/g, ' ').trim();
    const wordCount = (quote.match(/[a-z0-9]+(?:'[a-z0-9]+)?/gi) || []).length;

    const index = match.index || 0;
    const beforeLine = content.slice(content.lastIndexOf('\n', Math.max(0, index - 1)) + 1, index);
    const afterIndex = index + match[0].length;
    const nextNewline = content.indexOf('\n', afterIndex);
    const afterLine = content.slice(afterIndex, nextNewline >= 0 ? nextNewline : content.length);
    const standaloneLine = beforeLine.trim().length === 0 && afterLine.trim().length === 0;
    const nearbyAttribution = /\b(?:said|says|asked|asks|called|calls|quote|put\s+it|(?:told|telling)\s+(?:me|us))\s*[:,]?\s*$/i.test(beforeLine);
    if ((standaloneLine && wordCount >= 3) || (nearbyAttribution && wordCount > 0)) claims.push(quote);
  }
  return [...new Set(claims)];
}

function quoteIsSupported(quote: string, supportTexts: string[]): boolean {
  const normalizedQuote = normalizeText(quote);
  return supportTexts.some((source) => normalizeText(source).includes(normalizedQuote));
}

export function assessClaimEvidence(
  content: string,
  supportTexts: Array<string | null | undefined> = [],
  options: ClaimEvidenceOptions = {},
): ClaimEvidenceAssessment {
  const cleanSupport = supportTexts.map((text) => String(text || '').trim()).filter(Boolean);
  const assertions = withoutHypotheticalOperatorRole(content);
  const hasPersonalExperienceClaim = PERSONAL_EXPERIENCE_PATTERNS.some((pattern) => pattern.test(assertions));
  const personalExperienceSupported = !hasPersonalExperienceClaim || personalClaimIsSupported(content, cleanSupport);
  const numericContent = options.allowProposedNames === false ? content : productNameAssertions(content);
  const numericSupport = options.allowProposedNames === false ? cleanSupport : cleanSupport.map(productNameAssertions);
  const allowedForecastTiming = options.allowForecastTimingNumbers
    ? forecastTimingClaims(content)
    : new Set<string>();
  const unsupportedNumbers = numericClaims(numericContent).filter((claim) => (
    !allowedForecastTiming.has(claim) && !numericClaimSupported(claim, numericSupport)
  ));
  const crossClaimNumericSynthesis = crossClaimNumbers(numericContent, numericSupport);
  const conceptClaims = options.lockEvidenceConcepts === 'asserted'
    ? content.split(/(?<=[.!?])\s+|\n+/).filter(assertsExternalMechanism).join(' ') : content;
  const unsupportedConcepts = options.lockEvidenceConcepts ? unsupportedEvidenceConcepts(conceptClaims, cleanSupport) : [];
  const unsupportedQuotes = quotedClaims(content).filter((quote) => !quoteIsSupported(quote, cleanSupport));

  const risk = clamp(
    (!personalExperienceSupported ? 0.82 : 0)
    + (unsupportedNumbers.length > 0 ? 0.48 + Math.min(0.42, unsupportedNumbers.length * 0.1) : 0)
    + (crossClaimNumericSynthesis.length > 0 ? 0.72 : 0)
    + (unsupportedConcepts.length > 0 ? 0.74 : 0)
    + (unsupportedQuotes.length > 0 ? 0.64 : 0),
  );

  const reasons: string[] = [];
  if (!personalExperienceSupported) reasons.push('personal anecdote is not present in supplied source evidence');
  if (unsupportedNumbers.length > 0) reasons.push(`unsupported numeric claim${unsupportedNumbers.length === 1 ? '' : 's'}: ${unsupportedNumbers.slice(0, 4).join(', ')}`);
  if (crossClaimNumericSynthesis.length > 0) reasons.push(`numeric comparison combines separate evidence claims: ${crossClaimNumericSynthesis.slice(0, 5).join(', ')}`);
  if (unsupportedConcepts.length > 0) reasons.push(`evidence does not establish: ${unsupportedConcepts.join(', ')}`);
  if (unsupportedQuotes.length > 0) reasons.push(`unsupported staged quote${unsupportedQuotes.length === 1 ? '' : 's'}: ${unsupportedQuotes.slice(0, 2).map((quote) => `"${quote}"`).join(', ')}`);

  return {
    risk: Number(risk.toFixed(3)),
    hasPersonalExperienceClaim,
    personalExperienceSupported,
    unsupportedNumbers,
    crossClaimNumbers: crossClaimNumericSynthesis,
    unsupportedEvidenceConcepts: unsupportedConcepts,
    unsupportedQuotes,
    issue: reasons.length > 0 ? `Claim evidence gate: ${reasons.join('; ')}.` : null,
  };
}
