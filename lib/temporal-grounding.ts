export interface TemporalGroundingAssessment {
  ok: boolean;
  code: 'unsourced_model_reference' | null;
  ungroundedReferences: string[];
  issue: string | null;
}

export interface RuleTimelinessWarning {
  code:
    | 'stale_model_reference'
    | 'ephemeral_temporal_rule'
    | 'hardcoded_sample_counts'
    | 'stale_temporal_rule'
    | 'standing_rule_review_due';
  severity: 'high' | 'medium';
  message: string;
}

const VERSIONED_MODEL_PATTERN =
  /\b(?:gpt|claude|gemini|llama|grok|qwen|deepseek|mistral|sora|veo|codex|opus|sonnet|haiku|kimi)[-\s.]?\d+(?:\.\d+)?(?:[-.\w]*)\b/gi;
const REASONING_SERIES_MODEL_PATTERN = /\bo[134](?:-(?:mini|pro|preview|high))?\b/gi;
const UNAMBIGUOUS_MODEL_CODENAME_PATTERN = /\b(?:mythos|spud|gpt-?next|project\s+q\*?)\b/gi;
const CONTEXTUAL_CODENAME_PATTERN = /\b(?:strawberry|orion)\b/gi;
const AI_CONTEXT_PATTERN = /\b(?:ai|llm|llms|model|models|openai|anthropic|agent|agents|frontier|reasoning)\b/i;

const EPHEMERAL_RULE_CUE_PATTERN =
  /\b(?:models? to watch|upcoming models?|next release|this quarter|right now only|prefer\s+[“"'`]?[a-z0-9-]+)\b/i;
const HARDCODED_SAMPLE_COUNTS_PATTERN =
  /\b(?:\d+\s+stories\s+(?:versus|against)\s+\d+\s+hot\s+takes|all\s+(?:eight|8)\s+listed\s+bottom\s+examples|across\s+\d+\s+tweets)\b/i;

function normalizeRefToken(value: string): string {
  return value.toLowerCase().replace(/[\s._-]+/g, ' ').trim();
}

function collectModelAndCodenameRefs(content: string): string[] {
  const found = new Map<string, string>();
  const record = (match: string) => {
    const cleaned = match.trim();
    if (!cleaned) return;
    const key = normalizeRefToken(cleaned);
    if (!found.has(key)) found.set(key, cleaned);
  };

  for (const match of content.matchAll(VERSIONED_MODEL_PATTERN)) {
    record(match[0]);
  }
  for (const match of content.matchAll(REASONING_SERIES_MODEL_PATTERN)) {
    record(match[0]);
  }
  for (const match of content.matchAll(UNAMBIGUOUS_MODEL_CODENAME_PATTERN)) {
    record(match[0]);
  }
  if (AI_CONTEXT_PATTERN.test(content)) {
    for (const match of content.matchAll(CONTEXTUAL_CODENAME_PATTERN)) {
      record(match[0]);
    }
  }
  return [...found.values()];
}

function collectStaleFutureYearRefs(content: string, asOfYear: number): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const futureYearPattern =
    /(?:\b(?:upcoming|next|by|this\s+year(?:'s)?)\s+(202\d)\b|\b(202\d)\s+(?:roadmap|release|launch\s+is\s+coming)\b)/gi;
  for (const match of content.matchAll(futureYearPattern)) {
    const yearStr = match[1] || match[2];
    const year = Number(yearStr);
    if (Number.isFinite(year) && year < asOfYear && !seen.has(yearStr)) {
      seen.add(yearStr);
      refs.push(match[0].trim());
    }
  }
  return refs;
}

function referenceGroundedInCorpus(reference: string, normalizedCorpus: string): boolean {
  if (!normalizedCorpus) return false;
  const escaped = reference
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[\s._-]+/g, '[\\s._-]+');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(normalizedCorpus);
}

/**
 * Checks whether specific AI model versions, leaked codenames, or stale future-year
 * references in a draft are grounded in current supported facts or active steering.
 */
export function assessTemporalGrounding(
  content: string,
  options: {
    asOfDate?: string;
    supportTexts?: string[];
    activeSteeringTexts?: string[];
  } = {},
): TemporalGroundingAssessment {
  const parsedAsOfYear = options.asOfDate ? Number(options.asOfDate.slice(0, 4)) : NaN;
  const asOfYear = Number.isFinite(parsedAsOfYear) && parsedAsOfYear >= 2024
    ? parsedAsOfYear
    : new Date().getUTCFullYear();

  const rawRefs = [
    ...collectModelAndCodenameRefs(content),
    ...collectStaleFutureYearRefs(content, asOfYear),
  ];
  if (rawRefs.length === 0) {
    return { ok: true, code: null, ungroundedReferences: [], issue: null };
  }

  const normalizedCorpus = [
    ...(options.supportTexts || []),
    ...(options.activeSteeringTexts || []),
  ]
    .filter((text): text is string => typeof text === 'string' && text.trim().length > 0)
    .join('\n')
    .toLowerCase();

  const ungroundedReferences = rawRefs.filter((ref) => !referenceGroundedInCorpus(ref, normalizedCorpus));
  if (ungroundedReferences.length === 0) {
    return { ok: true, code: null, ungroundedReferences: [], issue: null };
  }

  return {
    ok: false,
    code: 'unsourced_model_reference',
    ungroundedReferences,
    issue: `Unsourced or potentially stale model/temporal reference (${ungroundedReferences.join(', ')}) not grounded in current supported facts or active steering.`,
  };
}

/**
 * Audits standing rules (SOUL.md, voice directives, editorial steering) for
 * stale model references, ephemeral phrasing, hardcoded sample counts, or age rot.
 */
export function auditRuleTimeliness(
  text: string,
  options: {
    createdAt?: string | null;
    expiresAt?: string | null;
    now?: number;
  } = {},
): RuleTimelinessWarning[] {
  const warnings: RuleTimelinessWarning[] = [];
  const trimmed = text.trim();
  if (!trimmed) return warnings;

  const modelRefs = collectModelAndCodenameRefs(trimmed);
  const nonNegatedModelRefs = modelRefs.filter((ref) => {
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Allow negative prohibitions like "never reference GPT-4" ONLY when the rule
    // does not simultaneously endorse specific upcoming/watch-list codenames.
    const negatedOnly = new RegExp(`\\b(?:never|do not|don't|avoid)\\s+(?:reference|mention|name|use)\\b[^.\\n]*\\b${escaped}\\b`, 'i').test(trimmed);
    return !negatedOnly || /\b(?:prefer|watch|upcoming)\b/i.test(trimmed);
  });

  if (nonNegatedModelRefs.length > 0) {
    warnings.push({
      code: 'stale_model_reference',
      severity: 'high',
      message: `Standing rule names specific model version/codename (${nonNegatedModelRefs.join(', ')}); remove hardcoded models so prompts stay timely.`,
    });
  }

  if (EPHEMERAL_RULE_CUE_PATTERN.test(trimmed)) {
    warnings.push({
      code: 'ephemeral_temporal_rule',
      severity: 'high',
      message: 'Standing rule uses time-bound phrasing ("upcoming", "models to watch", "next release"); move temporal priorities into expiring steering.',
    });
  }

  if (HARDCODED_SAMPLE_COUNTS_PATTERN.test(trimmed)) {
    warnings.push({
      code: 'hardcoded_sample_counts',
      severity: 'medium',
      message: 'Rule embeds static historical tweet counts that go stale as new posts arrive.',
    });
  }

  const now = options.now ?? Date.now();
  const createdMs = options.createdAt ? Date.parse(options.createdAt) : NaN;
  const hasExpiry = Boolean(options.expiresAt && Number.isFinite(Date.parse(options.expiresAt)));
  if (Number.isFinite(createdMs) && !hasExpiry) {
    const ageDays = Math.max(0, (now - createdMs) / 86_400_000);
    const hasTemporalCue = modelRefs.length > 0 || EPHEMERAL_RULE_CUE_PATTERN.test(trimmed) || /\b202\d\b/.test(trimmed);
    if (ageDays > 30 && hasTemporalCue) {
      warnings.push({
        code: 'stale_temporal_rule',
        severity: 'high',
        message: `Unexpiring rule with temporal cues is ${Math.round(ageDays)}d old (>30d); retire or add an expiry date.`,
      });
    } else if (ageDays > 60) {
      warnings.push({
        code: 'standing_rule_review_due',
        severity: 'medium',
        message: `Unexpiring standing rule is ${Math.round(ageDays)}d old (>60d); review whether it still reflects current priorities.`,
      });
    }
  }

  return warnings;
}
