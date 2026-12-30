import type { editorialExamplesForTopic } from './editorial-performance';
type ObservedLessons = ReturnType<typeof editorialExamplesForTopic>;
import { classifyDraftShapeSignature, getSaturatedShapes } from './shape-signature';
import type { EditorialContext } from './editorial-contract';
import type { VoiceProfile } from './soul-parser';
import type { SubjectPacket } from './subject-packet';
import type { PortfolioCompanyGenerationContext, VoiceCorpusAuthorshipProvenance, VoiceCorpusDisposition } from './types';
import type { VerifiedEntityMention } from './entity-mentions';
import { isGeoffreyVoiceProfile } from './account-taste';
import { GEOFFREY_SUPPRESSED_AUTONOMOUS_COMPANIES, GEOFFREY_PREFERRED_AUTONOMOUS_COMPANIES } from './geoffrey-company-amplification';
import { preferenceForBrief, type EditorialComparisonGuidance } from './editorial-preferences';
import type { EditorialSteeringGuidance } from './editorial-steering';
import type { ApprovedEditExample } from './learning-loop';
import type { EditorialSpreadComparison } from './editorial-topic-learning';
import type { AudienceLearning } from './original-audience';
import type { OriginalRepetitionContext } from './original-repetition';
import { originalModelContext } from './original-prompts';
import { AUTHORED_VOICE_POLICY_VERSION } from './authored-voice-policy';
import { GROUNDED_TAKE_POLICY_VERSION, SECOND_ORDER_AGI_POLICY_VERSION } from './grounded-take-policy';
import { EDITORIAL_STEERING_GUIDANCE_LIMIT } from './editorial-steering-policy';
import { domainTakeForSubject, type DomainTake } from './domain-take';
import { CONCRETE_CHOICE_POLICY } from './concrete-choice';
import { PREMISE_RECOVERY_POLICY, type PremiseRecoveryPolicy } from './premise-recovery';
import { PREMISE_DISCOVERY_POLICY, type PremiseDiscoveryPolicy } from './premise-discovery';

export const ORIGINAL_EDITORIAL_CONTEXT_VERSION = 'original-editorial-context-5';
export const SUPPORTED_ORIGINAL_CONTEXT_VERSIONS = ['original-editorial-context-2', 'original-editorial-context-3', 'original-editorial-context-4', ORIGINAL_EDITORIAL_CONTEXT_VERSION] as const;
export const ORIGINAL_VOICE_EXAMPLE_LIMIT = 6;
export const MIN_ORIGINAL_VOICE_EXAMPLES = 3;
export const ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS = 20_000;

export class EditorialContextError extends Error {
  readonly code = 'editorial_context_invalid' as const;

  constructor(message: string) {
    super(message);
    this.name = 'EditorialContextError';
  }
}

export interface OriginalOwnerGuidance {
  id: string;
  text: string;
  kind: 'restriction' | 'preference';
  source: 'owner_directive' | 'account_policy';
}

export interface OriginalVoiceExample {
  id: string;
  content: string;
  provenance: VoiceCorpusAuthorshipProvenance;
  dispositions: VoiceCorpusDisposition[];
  /** External voice references must identify the owner's attestation. */
  authorshipAttestationId?: string | null;
  copied?: boolean;
  /** Frozen evaluation examples cannot also become prompt examples. */
  reservedForEvaluation?: boolean;
  relevance?: number;
  topic?: string;
  selectionReason?: 'subject_register' | 'cross_topic_diction' | 'authored_range' | 'breakout';
}

/** A single immutable-by-convention payload shared by idea, writer, judge and repair. */
export interface OriginalEditorialContext extends EditorialContext {
  priorWinningPostId?: string;
  contextVersion: typeof SUPPORTED_ORIGINAL_CONTEXT_VERSIONS[number];
  author: { accountHandle: string | null; summary: string; topics: string[]; ownerThesis?: string };
  /** Older paid jobs must replay the exact original premise comparison request. */
  premiseJudgePolicy?: 'owner-briefs-1';
  concreteChoicePolicy?: typeof CONCRETE_CHOICE_POLICY;
  domainTake?: DomainTake;
  premiseDiscoveryPolicy?: PremiseDiscoveryPolicy;
  premiseRecoveryPolicy?: PremiseRecoveryPolicy;
  subject: Pick<SubjectPacket, 'subject' | 'sourceIds' | 'observedAt' | 'expiresAt' | 'permittedModes'>;
  ownerRestrictions: OriginalOwnerGuidance[];
  stylePreferences: OriginalOwnerGuidance[];
  modeGuidance: string;
  forecastExpectations: string[];
  exampleUse: string;
  exampleRefs: Array<Pick<OriginalVoiceExample, 'id' | 'provenance' | 'authorshipAttestationId' | 'selectionReason'>>;
  /** Added only at context construction, never when replaying frozen contexts. */
  authoredVoicePolicy?: typeof AUTHORED_VOICE_POLICY_VERSION;
  groundedTakePolicy?: typeof GROUNDED_TAKE_POLICY_VERSION;
  secondOrderAgiPolicy?: typeof SECOND_ORDER_AGI_POLICY_VERSION;
  /** Optional owner preferences and whole accepted edits, frozen with this job. */
  editorialSteering?: EditorialSteeringGuidance[];
  acceptedEdits?: ApprovedEditExample[];
  ownerComparisons?: EditorialComparisonGuidance[];
  spreadEvidence?: EditorialSpreadComparison[];
  audienceLearning?: AudienceLearning;
  viralityLessons?: ObservedLessons['viralityLessons'];
  frontierForecastProfile?: ObservedLessons['frontierForecastProfile'];
  contrastiveRegister?: ObservedLessons['contrastiveRegister'];
  styleMode?: 'shitpoast';
  recentShapes?: ReturnType<typeof classifyDraftShapeSignature>[];
  saturatedShapes?: string[];
  calibrationFlops?: Array<{ id: string; text: string; likes: number; reposts: number }>;
  /** Prior public takes are comparison data, never voice anchors or factual evidence. */
  repetitionHistory?: OriginalRepetitionContext;
  /** Audit which generated appendices were kept out of the compact owner contract. */
  excludedApplicationSections: string[];
}

function unique(values: string[]): string[] {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))];
}

// These headings are emitted by generation-context / personalization-memory-prompt,
// not raw SOUL fields. Their examples, model criticism and derived performance
// advice have separate provenance-aware inputs. Unknown headings remain intact.
const APPLICATION_APPENDICES = new Set([
  'RECENT OPERATOR REJECTIONS', 'OPERATOR STYLE PREFERENCES', 'OPERATOR VOICE REFERENCE',
  'MANUAL TOPIC PRIORS', 'PERSONALIZATION MEMORY', 'ALWAYS DO MORE OF THIS',
  'NEVER DO THIS AGAIN', "WHAT'S WORKING RIGHT NOW", 'UNDER-TESTED FORMATS',
  'FOLLOWER TREND', 'RECENT REJECTED DRAFTS', 'OPERATOR HIDDEN PREFERENCES',
  'EDIT TRANSFORMATION MEMORY', 'HIGH-PERFORMING REFERENCE BANK', 'CONVERSATION LEARNING',
  'AUDIENCE SEGMENT LESSONS', 'PROMPT STRATEGY LESSONS', 'POST PORTFOLIO LESSONS',
  'MEDIA EXPERIMENT LESSONS', 'NETWORK CLUSTER LESSONS', 'RELATIONSHIP LESSONS',
  'VIRALITY POSTMORTEMS', 'REPLY-MINED IDEAS', 'OUTCOME FATIGUE MEMORY', 'MEMORY BUDGET',
  'IDENTITY CONSTRAINTS', 'SHITPOAST STYLE MODE', 'LONG-FORM WRITING GUIDE',
]);

/** Fail before buying work; never cut an exception, prohibition or evidence qualifier. */
function boundedText(value: string, field: string, maxChars: number): string {
  const text = value.trim();
  if (text.length > maxChars) throw new EditorialContextError(`original_editorial_context_limit:${field}:${maxChars}`);
  return text;
}

function compactOwnerStyle(communicationStyle: string): {
  baseStyle: string; directives: OriginalOwnerGuidance[]; excluded: string[];
} {
  // Same section boundary as buildVoiceGuidanceV2, including immediately nested
  // personalization headings. Importing that parser here would create a cycle.
  const chunks = communicationStyle.split(/\n+(?=##\s+)/);
  const base = chunks.shift() || '';
  const analysisAt = base.indexOf('\nStyle analysis:');
  const kept = [analysisAt < 0 ? base : base.slice(0, analysisAt)];
  const excluded = analysisAt < 0 ? [] : ['Style analysis'];
  const directives: OriginalOwnerGuidance[] = [];
  for (const chunk of chunks) {
    const [headingLine, ...lines] = chunk.trim().split('\n');
    const heading = headingLine.replace(/^##\s+/, '').replace(/\s+\([^\n]*$/, '').trim().toUpperCase();
    if (APPLICATION_APPENDICES.has(heading)) { excluded.push(heading); continue; }
    if (heading !== 'OPERATOR VOICE DIRECTIVES') { kept.push(chunk); continue; }
    const body = lines.join('\n');
    // formatVoiceDirectiveRule supplies Raw coaching and Scope. Preserve the raw
    // instruction in full; discard its duplicate normalized rule and AI lesson.
    const note = body.match(/(?:^|\n)(Note:[^\n]*)\s*$/i)?.[1];
    const blocks = (note ? body.slice(0, body.lastIndexOf(note)) : body).trim().split(/\n(?=\d+\.\s)/);
    for (const block of blocks.filter(Boolean)) {
      const index = block.match(/^(\d+)\.\s/)?.[1];
      const raw = block.match(/(?:^|\n)\s*Raw coaching:\s*([\s\S]+)/i)?.[1]?.trim();
      const scope = block.match(/(?:^|\n)\s*Scope:\s*([^\n]+)/i)?.[1];
      if (!index || !raw) throw new EditorialContextError('original_editorial_directive_format_unrecognized');
      directives.push({ id: `owner:coaching:${index}`, text: `${index}. ${raw}`,
        kind: scope && /\/\s*(?:avoid|ban|require|limit)\b/i.test(scope) ? 'restriction' : 'preference', source: 'owner_directive' });
    }
    if (note) directives.push({ id: 'owner:coaching-precedence', text: note, kind: 'preference', source: 'owner_directive' });
  }
  return { baseStyle: boundedText(kept.filter(Boolean).join('\n\n'), 'baseStyle', 1200), directives, excluded: unique(excluded) };
}

/** Stable author input for durable identity, independent of generated learning appendices. */
export function originalAuthorIdentity(profile: VoiceProfile | null | undefined) {
  if (!profile) return profile;
  try {
    const { baseStyle, directives } = compactOwnerStyle(profile.communicationStyle || '');
    // Keep every other profile field and complete owner coaching. The list of
    // excluded application sections is diagnostic, not part of author identity.
    const { learnedVoiceGuidance: _weekly, ...ownerProfile } = profile;
    return { ...ownerProfile, communicationStyle: { baseStyle, directives } };
  } catch {
    // Unknown or oversized owner material must not disappear from identity.
    // The editorial builder still enforces its existing contract separately.
    return { ...profile };
  }
}

function accountRestrictions(profile: VoiceProfile, portfolio?: PortfolioCompanyGenerationContext | null): OriginalOwnerGuidance[] {
  const rules: Array<[string, string]> = [];
  if (isGeoffreyVoiceProfile(profile)) {
    rules.push(
      ['sports', 'Do not publish sports or competitive-sports content, except a qualified Anti Fund portfolio-company business post.'],
      ['suppressed-companies', `Do not autonomously amplify ${GEOFFREY_SUPPRESSED_AUTONOMOUS_COMPANIES.join(', ')}.`],
      ['portfolio-exclusions', 'Do not promote Natural. Portfolio-company posts must satisfy the current approved portfolio context and company eligibility.'],
      ['portfolio-promotion', `Standing autonomous portfolio-company conviction is limited to ${GEOFFREY_PREFERRED_AUTONOMOUS_COMPANIES.join(' and ')}. Other eligible companies require a qualified live development.`],
      ['portfolio-treatment', 'Do not disparage an Anti Fund portfolio company. Never invent access, investment disclosures, customer experience or private relationships; do not write advertisements.'],
    );
  }
  if (portfolio) {
    rules.push(
      ['portfolio-subject', `Keep ${portfolio.companyName} as the named subject and express constructive, company-specific conviction within the supplied facts. Do not drop the company or introduce a different company.`],
      ['portfolio-boundary', 'Portfolio membership does not establish personal experience or permission to disclose the relationship. Use only the supplied factual packet.'],
    );
  }
  return rules.map(([id, text]) => ({ id: `account:${id}`, text, kind: 'restriction', source: 'account_policy' }));
}

export function eligibleOriginalVoiceExamples(examples: OriginalVoiceExample[]): OriginalVoiceExample[] {
  const seenIds = new Set<string>(), seenText = new Set<string>();
  return examples.filter(example => {
    const human = example.provenance === 'operator_composed'
      || ((example.provenance === 'attested_owner_external' || example.provenance === 'timeline_unmatched')
        && Boolean(example.authorshipAttestationId?.trim()));
    return human && example.id.trim() && example.content.trim() && example.content.length <= 800
      && example.dispositions.includes('diction_anchor')
      && !example.dispositions.some(disposition => ['mechanics_only', 'negative', 'excluded'].includes(disposition))
      && !example.copied && !example.reservedForEvaluation;
  }).map((example, index) => ({ example, index }))
    .sort((a, b) => (Number.isFinite(b.example.relevance) ? b.example.relevance! : 0)
      - (Number.isFinite(a.example.relevance) ? a.example.relevance! : 0) || a.index - b.index)
    .map(({ example }) => example)
    .filter(example => {
      const normalized = example.content.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
      if (seenIds.has(example.id) || seenText.has(normalized)) return false;
      seenIds.add(example.id); seenText.add(normalized); return true;
    });
}

function modeGuidance(contentMode: EditorialContext['contentMode']) {
  return {
    contentMode,
    modeGuidance: contentMode === 'prediction'
      ? 'Express one grounded forecast in the account’s voice.'
      : contentMode === 'opinion'
        ? 'A specific subjective view or question can be complete on its own. Do not turn unresolved claims into factual premises or append a mandatory future implication.'
        : 'Express a supported fact or observation with its attribution and uncertainty. A clear worthwhile point can be complete without an additional future implication.',
    forecastExpectations: contentMode === 'prediction'
      ? ['State the forecast as a forecast, never an established fact.', 'Use a supported mechanism or explicitly subjective expectation; retain any approved timing and uncertainty.']
      : [],
  };
}

/** The selected thought may change mode, never its evidence, owner rules or examples. */
export function contextForOriginalMode(context: OriginalEditorialContext, contentMode: EditorialContext['contentMode']): OriginalEditorialContext {
  if (!context.subject.permittedModes.includes(contentMode)) throw new EditorialContextError('subject_content_mode_not_permitted');
  return { ...context, ...modeGuidance(contentMode) };
}

export function buildOriginalEditorialContext(input: {
  editorialTopic?: string;
  priorWinningPostId?: string | null;
  voiceProfile: VoiceProfile;
  subject: SubjectPacket;
  contentMode: EditorialContext['contentMode'];
  ownerGuidance?: OriginalOwnerGuidance[];
  voiceExamples: OriginalVoiceExample[];
  editorialSteering?: EditorialSteeringGuidance[];
  acceptedEdits?: ApprovedEditExample[];
  ownerComparisons?: EditorialComparisonGuidance[];
  spreadEvidence?: EditorialSpreadComparison[];
  audienceLearning?: AudienceLearning;
  viralityLessons?: ObservedLessons['viralityLessons'];
  frontierForecastProfile?: ObservedLessons['frontierForecastProfile'];
  contrastiveRegister?: ObservedLessons['contrastiveRegister'];
  styleMode?: 'shitpoast';
  previousPremises?: string[];
  recentOriginals?: string[];
  calibrationFlops?: Array<{ id: string; text: string; likes: number; reposts: number }>;
  repetitionHistory?: OriginalRepetitionContext;
  portfolioCompanyContext?: PortfolioCompanyGenerationContext | null;
  verifiedEntityMentions?: VerifiedEntityMention[];
}): OriginalEditorialContext {
  if (!input.subject.permittedModes.includes(input.contentMode)) throw new EditorialContextError('subject_content_mode_not_permitted');
  const profile = input.voiceProfile;
  const compactStyle = compactOwnerStyle(profile.communicationStyle || '');
  const guidance: OriginalOwnerGuidance[] = [
    ...accountRestrictions(profile, input.portfolioCompanyContext),
    ...profile.antiGoals.map((text, index): OriginalOwnerGuidance => ({ id: `soul:anti-goal:${index}`, text, kind: 'restriction', source: 'owner_directive' })),
    ...compactStyle.directives,
    ...(profile.learnedVoiceGuidance ? [{ id: 'learned:weekly', text: profile.learnedVoiceGuidance, kind: 'preference' as const, source: 'account_policy' as const }] : []),
    ...(input.ownerGuidance || []),
  ].filter(rule => rule.text.trim()).map(rule => ({ ...rule, text: rule.text.trim() }));
  if (input.verifiedEntityMentions?.length) {
    guidance.push({ id: 'account:verified-mentions', kind: 'restriction', source: 'account_policy',
      text: `When naming these entities, use their verified handle at the first natural mention: ${input.verifiedEntityMentions.map(mention => `${mention.entity} = @${mention.handle.replace(/^@/, '')}`).join('; ')}. Do not invent handles or start a post with a handle.` });
  }
  const optionalStyle = guidance.filter(rule => rule.kind === 'preference' && rule.source === 'account_policy');
  const requiredGuidance = guidance.filter(rule => !optionalStyle.includes(rule));
  for (const rule of requiredGuidance) {
    rule.id = boundedText(rule.id, 'guidance.id', 160);
    rule.text = boundedText(rule.text, `guidance.${rule.id}`, 1600);
  }
  const ownerRestrictions = guidance.filter(rule => rule.kind === 'restriction');
  const stylePreferences: OriginalOwnerGuidance[] = [
    ...[boundedText(profile.tone, 'tone', 160), compactStyle.baseStyle].filter(Boolean).map((text, index): OriginalOwnerGuidance => ({ id: `soul:style:${index}`, text, kind: 'preference', source: 'owner_directive' })),
    ...requiredGuidance.filter(rule => rule.kind === 'preference'),
  ];
  const examples = eligibleOriginalVoiceExamples(input.voiceExamples).slice(0, ORIGINAL_VOICE_EXAMPLE_LIMIT);
  const saturatedShapes = input.recentOriginals?.length ? getSaturatedShapes(input.recentOriginals) : [];
  const calibrationFlops = (input.calibrationFlops || []).slice(0, 2).map(flop => ({ ...flop }));
  const domainTake = domainTakeForSubject(input.subject, input.editorialTopic);
  const context: OriginalEditorialContext = {
    contextVersion: ORIGINAL_EDITORIAL_CONTEXT_VERSION,
    premiseJudgePolicy: 'owner-briefs-1',
    ...(input.styleMode === 'shitpoast' ? { styleMode: input.styleMode } : {}),
    ...(input.priorWinningPostId ? { priorWinningPostId: input.priorWinningPostId } : {}),
    authoredVoicePolicy: AUTHORED_VOICE_POLICY_VERSION,
    ...(isGeoffreyVoiceProfile(profile) ? {
      groundedTakePolicy: GROUNDED_TAKE_POLICY_VERSION,
      concreteChoicePolicy: CONCRETE_CHOICE_POLICY,
      premiseDiscoveryPolicy: PREMISE_DISCOVERY_POLICY,
      ...(domainTake ? { domainTake } : {}),
      premiseRecoveryPolicy: PREMISE_RECOVERY_POLICY,
      secondOrderAgiPolicy: SECOND_ORDER_AGI_POLICY_VERSION,
    } : {}),
    author: { accountHandle: profile.accountHandle ? boundedText(profile.accountHandle, 'accountHandle', 160) : null,
      ...(profile.ownerThesis?.trim() ? { ownerThesis: profile.ownerThesis.trim() } : {}),
      summary: boundedText(profile.summary, 'summary', 900), topics: unique(profile.topics).map(topic => boundedText(topic, 'topic', 120)) },
    subject: { subject: boundedText(input.subject.subject, 'subject', 1600), sourceIds: input.subject.sourceIds.map(id => boundedText(id, 'sourceId', 160)), observedAt: input.subject.observedAt,
      expiresAt: input.subject.expiresAt, permittedModes: [...input.subject.permittedModes] },
    ...modeGuidance(input.contentMode),
    ...(input.recentOriginals?.length ? { recentShapes: input.recentOriginals.slice(0, 5).map(classifyDraftShapeSignature) } : {}),
    ...(saturatedShapes.length ? { saturatedShapes } : {}),
    ...(calibrationFlops.length ? { calibrationFlops } : {}),
    ownerRestrictions,
    stylePreferences,
    ownerGuidance: [...ownerRestrictions.map(rule => `Restriction: ${rule.text}`), ...stylePreferences.map(rule => `Style preference, assessed editorially: ${rule.text}`)],
    supportedFacts: unique(input.subject.supportedFacts).map(fact => boundedText(fact, 'supportedFact', 2400)),
    unresolvedClaims: input.subject.unverifiedContext?.trim() ? [boundedText(input.subject.unverifiedContext, 'unverifiedContext', 2400)] : [],
    // New contexts carry relevant, dated history and explicit reuse eligibility.
    // Keep the legacy projection byte-stable for already purchased old contexts.
    previousPremises: input.repetitionHistory ? []
      : unique(input.previousPremises || []).slice(0, 12).map(premise => boundedText(premise, 'previousPremise', 1200)),
    voiceExamples: examples.map(example => example.content),
    exampleRefs: examples.map(example => ({ id: example.id, provenance: example.provenance,
      ...(example.authorshipAttestationId ? { authorshipAttestationId: example.authorshipAttestationId } : {}),
      ...(example.selectionReason ? { selectionReason: example.selectionReason } : {}) })),
    exampleUse: 'Examples demonstrate diction, rhythm, compression and register only. They supply no facts, personal experience or new premises. Do not copy their wording, scene, metaphor or underlying claim. Sharing a topic or informal rhythm alone is not a duplicate.',
    excludedApplicationSections: compactStyle.excluded,
  };
  // Bound the actual semantic payload, not server-only provenance and proof
  // metadata. The latter remain frozen in full for auditing and live checks.
  const modelCharacters = (value: OriginalEditorialContext) => JSON.stringify(originalModelContext(value)).length;
  if (modelCharacters(context) > ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS)
    throw new EditorialContextError(`original_editorial_context_limit:total:${ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS}`);
  // Omit oversized whole examples rather than truncate an owner's correction
  // or turn a full optional memory into a new production blocker.
  for (const guidance of (input.editorialSteering || []).slice(0, EDITORIAL_STEERING_GUIDANCE_LIMIT)) {
    if (guidance.provenance !== 'explicit_authenticated_owner' || !guidance.instruction.trim()) continue;
    const next = [...context.editorialSteering || [], structuredClone(guidance)];
    if (modelCharacters({ ...context, editorialSteering: next }) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS)
      context.editorialSteering = next;
  }
  for (const edit of input.acceptedEdits || []) {
    if ((context.acceptedEdits?.length || 0) >= 2) break;
    if (!edit.before.trim() || !edit.after.trim() || edit.before === edit.after
      || edit.before.length > 1200 || edit.after.length > 1200 || edit.lesson.length > 500) continue;
    const next = [...context.acceptedEdits || [], structuredClone(edit)];
    if (modelCharacters({ ...context, acceptedEdits: next }) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS)
      context.acceptedEdits = next;
  }
  const topic = (input.editorialTopic || input.subject.subject).trim().toLowerCase();
  // Keep the scope local to the brief, never borrowing details from the
  // unchosen arm. No raw comparison enters voice anchors or supported facts.
  for (const row of input.ownerComparisons || []) {
    if ((context.ownerComparisons?.length || 0) >= 2) break;
    const scoped = preferenceForBrief(row, topic, input.subject.subject);
    if (!scoped) continue;
    const next = [...context.ownerComparisons || [], scoped];
    if (modelCharacters({ ...context, ownerComparisons: next }) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS)
      context.ownerComparisons = next;
  }
  const insights = {
    ...(input.audienceLearning && examples.some(e => e.id === input.audienceLearning?.ownerExampleId)
      ? { audienceLearning: structuredClone(input.audienceLearning) } : {}),
    ...(input.viralityLessons?.length ? { viralityLessons: input.viralityLessons.slice(0, 3) } : {}),
    ...(input.frontierForecastProfile?.length ? { frontierForecastProfile: input.frontierForecastProfile.slice(0, 3) } : {}),
    ...(input.contrastiveRegister && (context.acceptedEdits || []).filter(edit => edit.topic?.toLowerCase() === topic).length < 2
      ? { contrastiveRegister: input.contrastiveRegister } : {}),
  };
  const popUnpinnedComparator = (target: OriginalRepetitionContext) => {
    for (let index = target.comparators.length - 1; index >= 0; index -= 1) {
      if (target.comparators[index].tweetId === input.priorWinningPostId) continue;
      target.comparators.splice(index, 1);
      target.history.omittedComparatorCount += 1;
      return true;
    }
    return false;
  };
  if (input.repetitionHistory) {
    // Owner guidance and facts keep their existing budget priority. Trim whole
    // history rows rather than lose explicit coaching or stop generation. The
    // final judgment gets its own independently frozen current comparison set.
    const history = structuredClone(input.repetitionHistory);
    const protectedCount = Math.min(4, history.comparators.filter(post => post.reuseEligible).length);
    while (history.comparators.length > protectedCount && modelCharacters({ ...context, repetitionHistory: history }) > ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS) {
      if (!popUnpinnedComparator(history)) break;
    }
    // Never evict owner voice examples to fit repetition history; trim excess comparators instead.
    while (history.comparators.length > 0 && modelCharacters({ ...context, repetitionHistory: history }) > ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS) {
      if (!popUnpinnedComparator(history)) break;
    }
    if (modelCharacters({ ...context, repetitionHistory: history }) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS)
      context.repetitionHistory = history;
    else context.excludedApplicationSections.push('REPETITION HISTORY (context budget)');
  }
  // Exchange low-priority comparisons for verified measurements without dropping protected winners or edits.
  for (const [key, value] of Object.entries(insights)) {
    const next = { ...context, [key]: value };
    if (next.repetitionHistory) {
      next.repetitionHistory = structuredClone(next.repetitionHistory);
      while (next.repetitionHistory.comparators.length > 4 && modelCharacters(next) > ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS) {
        if (!popUnpinnedComparator(next.repetitionHistory)) break;
      }
    }
    if (modelCharacters(next) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS) Object.assign(context, next);
    else if (key === 'audienceLearning') context.excludedApplicationSections.push('AUDIENCE LEARNING (context budget)');
  }
  // Measured shape comparisons are optional and have lower priority than the owner's examples and novelty history.
  for (const comparison of (input.spreadEvidence || []).slice(0, 2)) {
    const spreadEvidence = [...context.spreadEvidence || [], structuredClone(comparison)];
    if (modelCharacters({ ...context, spreadEvidence }) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS)
      context.spreadEvidence = spreadEvidence;
  }
  for (const rule of optionalStyle) {
    if (rule.id.length > 160 || rule.text.length > 1600) continue;
    const next = [...context.stylePreferences, rule];
    if (modelCharacters({ ...context, stylePreferences: next }) <= ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS) {
      context.stylePreferences = next;
      context.ownerGuidance.push(`Style preference, assessed editorially: ${rule.text}`);
    }
  }
  return context;
}
