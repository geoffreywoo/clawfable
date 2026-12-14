import { describe, expect, it } from 'vitest';
import { editorialHash, editorialPrompt } from '@/lib/editorial-contract';
import {
  buildOriginalEditorialContext,
  contextForOriginalMode,
  EditorialContextError,
  originalAuthorIdentity,
  ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS,
  type OriginalVoiceExample,
} from '@/lib/original-editorial-context';
import type { VoiceProfile } from '@/lib/soul-parser';
import type { SubjectPacket } from '@/lib/subject-packet';
import { buildAntiFundPortfolioContext, getAntiFundPortfolioCompany } from '@/lib/antifund-portfolio';
import { buildOriginalRepetitionContext } from '@/lib/original-repetition';
import { originalModelContext } from '@/lib/original-prompts';
import { observeChoice } from '@/lib/editorial-preferences';
import { buildOriginalPremiseJudgePrompt } from '@/lib/original-premise-judgment';
import { parseSoulMd } from '@/lib/soul-parser';
import publicHistory from './fixtures/original-repetition-public-history-20261022.json';

const profile: VoiceProfile = { accountHandle: 'geoffwoo', summary: 'Founder and investor.', topics: ['AI', 'manufacturing'], tone: 'direct', communicationStyle: 'casual; fragments are fine', antiGoals: ['Never invent personal experience.'] };
const subject: SubjectPacket = { version: 'subject-packet-1', subject: 'Cognition agent pricing', sourceIds: ['source-a'], supportedFacts: ['Cognition says its agent costs $10.'], unverifiedContext: 'Unverified: adoption is growing.', permittedModes: ['opinion', 'prediction', 'factual_claim', 'observation'], observedAt: '2026-09-28T00:00:00Z', expiresAt: '2026-09-29T00:00:00Z', interest: { kind: 'research', relevance: .9 } };
const example = (id: string, overrides: Partial<OriginalVoiceExample> = {}): OriginalVoiceExample => ({ id, content: `A concrete owner example ${id}.`, provenance: 'operator_composed', dispositions: ['diction_anchor'], ...overrides });
const build = (overrides: Partial<Parameters<typeof buildOriginalEditorialContext>[0]> = {}) => buildOriginalEditorialContext({ voiceProfile: profile, subject, contentMode: 'opinion', voiceExamples: [example('a')], ...overrides });

describe('stable original author identity', () => {
  const coaching = (raw = 'Never disclose private revenue, except figures I have published.', lesson = 'Generated explanation') => [
    '## OPERATOR VOICE DIRECTIVES (permanent rules from coaching — follow these)',
    `1. Normalized rule.\n   Lesson: ${lesson}\n   Scope: topic / avoid: private revenue\n   Raw coaching: ${raw}`,
    'Note: Prefer the more recent rule when directives conflict.',
  ].join('\n');

  it('ignores only recognized generated appendices, their values and the excluded-section list', () => {
    const base = `${profile.communicationStyle}\n${coaching()}`;
    const first = { ...profile, communicationStyle: `${base}\n## PERSONALIZATION MEMORY\nold\n## NEVER DO THIS AGAIN\nold generated advice` };
    const fresh = { ...profile, communicationStyle: `${base}\n## PERSONALIZATION MEMORY\nnew derived state\n## HIGH-PERFORMING REFERENCE BANK\nnew examples` };
    expect(originalAuthorIdentity(first)).toEqual(originalAuthorIdentity(fresh));
    expect(originalAuthorIdentity(first)).toEqual(originalAuthorIdentity({ ...profile, communicationStyle: base }));
    expect(originalAuthorIdentity({ ...profile, communicationStyle: `${profile.communicationStyle}\nStyle analysis: one` }))
      .toEqual(originalAuthorIdentity({ ...profile, communicationStyle: `${profile.communicationStyle}\nStyle analysis: another` }));
  });

  it('preserves full raw coaching, exceptions and precedence while ignoring duplicate generated lessons', () => {
    const first = { ...profile, communicationStyle: `${profile.communicationStyle}\n${coaching()}` };
    const fresh = { ...profile, communicationStyle: `${profile.communicationStyle}\n${coaching(undefined, 'New model explanation')}` };
    const identity = originalAuthorIdentity(first);
    expect(identity).toEqual(originalAuthorIdentity(fresh));
    expect(JSON.stringify(identity)).toContain('Never disclose private revenue, except figures I have published.');
    expect(JSON.stringify(identity)).toContain('Prefer the more recent rule');
    expect(identity).not.toEqual(originalAuthorIdentity({ ...first,
      communicationStyle: `${profile.communicationStyle}\n${coaching('Never disclose private revenue, including published figures.')}` }));
  });

  it.each(['accountHandle', 'tone', 'summary', 'topics', 'antiGoals', 'communicationStyle'] as const)(
    'keeps genuine owner changes in %s incompatible', key => {
      const changed = { ...profile, [key]: Array.isArray(profile[key]) ? ['changed owner instruction'] : 'changed owner instruction' };
      expect(originalAuthorIdentity(changed)).not.toEqual(originalAuthorIdentity(profile));
    },
  );

  it('retains unknown profile fields and unknown owner sections without mutating them', () => {
    const custom = { ...profile, futureOwnerRestriction: 'No private customer names.',
      communicationStyle: `${profile.communicationStyle}\n## My custom boundary\nNever name private customers.` };
    const original = structuredClone(custom);
    const identity = originalAuthorIdentity(custom);
    expect(JSON.stringify(identity)).toContain('futureOwnerRestriction');
    expect(JSON.stringify(identity)).toContain('Never name private customers.');
    expect(identity).not.toEqual(originalAuthorIdentity({ ...custom, communicationStyle: `${profile.communicationStyle}\n## My custom boundary\nNever name any customers.` }));
    expect(custom).toEqual(original);
  });

  it('falls back to complete raw identity when coaching is unfamiliar or owner content is oversized', () => {
    for (const communicationStyle of [
      `${profile.communicationStyle}\n## OPERATOR VOICE DIRECTIVES\nAn unfamiliar owner instruction.`,
      `${profile.communicationStyle}\n## My custom boundary\n${'Complete owner instruction. '.repeat(100)}`,
    ]) {
      const unfamiliar = { ...profile, communicationStyle };
      expect(() => originalAuthorIdentity(unfamiliar)).not.toThrow();
      expect(originalAuthorIdentity(unfamiliar)).toEqual(unfamiliar);
      expect(originalAuthorIdentity({ ...unfamiliar, communicationStyle: `${communicationStyle} Changed restriction.` }))
        .not.toEqual(originalAuthorIdentity(unfamiliar));
    }
  });
});

describe('one original editorial context', () => {
  it('keeps each complete owner restriction, including the fifth, or fails before a paid call', () => {
    const source = '# SOUL.md\n## Voice\nOpen on a decision. Leave the question open.\n## Anti-goals\n'
      + '- Never A.\n- Never B.\n- Never C.\n- Never D.\n- Never share ' + 'a private '.repeat(40) + 'detail.';
    const parsed = parseSoulMd('Geoffrey', source);
    const model = originalModelContext(build({ voiceProfile: parsed }));
    expect(model.ownerRestrictions).toEqual(parsed.antiGoals);
    expect(model.ownerRestrictions[4]).toMatch(/detail\.$/);
    expect(model.stylePreferences).toContain('Open on a decision. Leave the question open.');
    expect(() => build({ voiceProfile: parseSoulMd('Geoffrey', source + 'x'.repeat(1600)) }))
      .toThrow('original_editorial_context_limit:guidance.soul:anti-goal:4');
  });

  it('isolates the real enriched-profile shape from legacy rubrics, example banks and model lessons', () => {
    const enrichedStyle = [
      'casual; fragments are fine',
      'Style analysis: generated style analysis that is not owner coaching',
      '## OPERATOR VOICE REFERENCE (manual/operator-written tweets are high-signal — match voice)',
      `Voice anchors: ${'unfiltered historical premise '.repeat(180)}`,
      '## OPERATOR VOICE DIRECTIVES (permanent rules from coaching — follow these)',
      '1. Avoid disclosing private data.\n   Lesson: generated duplicate lesson\n   Scope: topic / avoid: private revenue\n   Raw coaching: Never disclose private revenue, except numbers I have already published.',
      '2. Lead directly.\n   Lesson: generated duplicate lesson\n   Scope: hook / prefer: company judgment\n   Raw coaching: Lead with the company judgment; use one fact as support.',
      'Note: If any directives seem contradictory, prefer the MORE RECENT ones (higher numbers).',
      '## PERSONALIZATION MEMORY\n## NEVER DO THIS AGAIN',
      '- Model criticism: every AI opinion must have a frontierLead score of 0.9.',
      '## OPERATOR HIDDEN PREFERENCES\n- Mandatory 6-12 month forecast rubric.',
      `## HIGH-PERFORMING REFERENCE BANK\n${'another historical premise '.repeat(180)}`,
      '## IDENTITY CONSTRAINTS\n- Generated duplicate of coaching.',
    ].join('\n');
    const context = build({ voiceProfile: { ...profile, communicationStyle: enrichedStyle } });
    const serialized = JSON.stringify(context);
    expect(enrichedStyle.length).toBeGreaterThan(10_000);
    expect(serialized.length).toBeLessThan(7000);
    expect(context.stylePreferences.find(rule => rule.id === 'soul:style:1')?.text).toBe('casual; fragments are fine');
    expect(context.ownerRestrictions.map(rule => rule.text)).toContain('1. Never disclose private revenue, except numbers I have already published.');
    expect(context.stylePreferences.map(rule => rule.text)).toContain('2. Lead with the company judgment; use one fact as support.');
    expect(context.ownerGuidance.join(' ')).toContain('higher numbers');
    expect(serialized).not.toMatch(/unfiltered historical premise|another historical premise|frontierLead|6-12|generated duplicate|generated style analysis/i);
    expect(context.voiceExamples).toEqual([example('a').content]);
    expect(context.excludedApplicationSections).toContain('OPERATOR VOICE REFERENCE');
    expect(context.supportedFacts).toEqual(subject.supportedFacts);
  });

  it('preserves unknown owner sections and fails closed on unfamiliar coaching formats', () => {
    const context = build({ voiceProfile: { ...profile, communicationStyle: 'terse\n\n## My custom boundary\nNever name private customers.' } });
    expect(context.stylePreferences.map(rule => rule.text).join(' ')).toContain('Never name private customers.');
    expect(() => build({ voiceProfile: { ...profile, communicationStyle: 'terse\n\n## OPERATOR VOICE DIRECTIVES\nNever expose private revenue.' } }))
      .toThrow('original_editorial_directive_format_unrecognized');
    try {
      build({ voiceProfile: { ...profile, communicationStyle: 'terse\n\n## OPERATOR VOICE DIRECTIVES\nNever expose private revenue.' } });
    } catch (error) {
      expect(error).toBeInstanceOf(EditorialContextError);
      expect((error as EditorialContextError).code).toBe('editorial_context_invalid');
    }
  });

  it('bounds complete fields and the total contract without cutting restrictions or evidence', () => {
    const restriction = `Never disclose ${'private '.repeat(230)}unless the owner approves.`;
    expect(() => build({ voiceProfile: { ...profile, antiGoals: [restriction] } })).toThrow('original_editorial_context_limit:guidance.soul:anti-goal:0');
    expect(() => build({ subject: { ...subject, supportedFacts: [`Claim with attribution ${'evidence '.repeat(300)}`] } })).toThrow('original_editorial_context_limit:supportedFact');
    expect(() => build({ subject: { ...subject, supportedFacts: Array.from({ length: 30 }, (_, index) => `Source ${index} says: ${'evidence '.repeat(100)}`) } }))
      .toThrow(`original_editorial_context_limit:total:${ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS}`);
    const context = build({ subject: { ...subject, supportedFacts: ['Company says revenue is $10m; this is unaudited.'] } });
    expect(context.supportedFacts[0]).toBe('Company says revenue is $10m; this is unaudited.');
  });

  it('preserves the exact context for ideas, writing, judgment and repair', () => {
    const context = build();
    const hash = editorialHash(context);
    const idea = editorialPrompt('idea', context), writer = editorialPrompt('writing', context), judge = editorialPrompt('final', context);
    const repair = editorialPrompt('writing', context);
    for (const stage of [idea, writer, judge, repair]) {
      expect(stage.context).toMatchObject(context);
      expect(stage.context.supportedFacts).toEqual(['Cognition says its agent costs $10.']);
      expect(stage.context.unresolvedClaims).toEqual(['Unverified: adoption is growing.']);
      expect(stage.context.voiceExamples).toEqual(context.voiceExamples);
    }
    expect(editorialHash(context)).toBe(hash);
    expect(context.subject.expiresAt).toBe(subject.expiresAt);
    expect(context.exampleUse).toContain('no facts, personal experience or new premises');
    expect(context.exampleUse).toContain('Sharing a topic or informal rhythm alone is not a duplicate');
  });

  it('separates hard owner restrictions from style preferences without expanding preferences into vetoes', () => {
    const context = build({ ownerGuidance: [
      { id: 'owner:no-numbers', text: 'Do not disclose private revenue.', kind: 'restriction', source: 'owner_directive' },
      { id: 'owner:brief', text: 'Prefer short opinions.', kind: 'preference', source: 'owner_directive' },
    ] });
    expect(context.ownerRestrictions.map(rule => rule.text)).toContain('Do not disclose private revenue.');
    expect(context.ownerRestrictions.map(rule => rule.text)).toContain('Never invent personal experience.');
    expect(context.stylePreferences.map(rule => rule.text)).toContain('Prefer short opinions.');
    expect(context.ownerRestrictions.some(rule => rule.text.includes('Prefer short'))).toBe(false);
    expect(context.ownerGuidance).toContain('Style preference, assessed editorially: Prefer short opinions.');
  });

  it('keeps Geoffrey policies in account context including portfolio boundaries', () => {
    const portfolio = buildAntiFundPortfolioContext(getAntiFundPortfolioCompany('cognition')!, 'live_development');
    const context = build({ portfolioCompanyContext: portfolio });
    const restrictions = context.ownerRestrictions.map(rule => rule.text).join(' ');
    expect(restrictions).toContain('Do not autonomously amplify Cursor');
    expect(restrictions).toContain('Do not publish sports');
    expect(restrictions).toContain('Do not promote Natural');
    expect(restrictions).toContain('OpenAI and Cognition');
    expect(restrictions).toContain('Keep Cognition as the named subject');
    expect(restrictions).toContain('constructive, company-specific conviction');
    expect(restrictions).toContain('Do not disparage');
    expect(restrictions).toContain('does not establish personal experience');
    const other = build({ voiceProfile: { ...profile, accountHandle: 'anotherowner', summary: 'Another author.' } });
    expect(other.ownerRestrictions.some(rule => rule.id.startsWith('account:'))).toBe(false);
  });

  it('uses at most six relevant, provenance-checked examples with traceable identities', () => {
    const context = build({ voiceExamples: [
      example('generated', { provenance: 'known_clawfable_generated', relevance: 100 }),
      example('unknown', { provenance: 'unknown' }),
      example('unattested', { provenance: 'timeline_unmatched' }),
      example('external-missing', { provenance: 'attested_owner_external', relevance: 100 }),
      example('external-blank', { provenance: 'attested_owner_external', authorshipAttestationId: '  ', relevance: 100 }),
      example('timeline-blank', { provenance: 'timeline_unmatched', authorshipAttestationId: '  ', relevance: 100 }),
      example('negative', { dispositions: ['negative', 'diction_anchor'] }),
      example('copied', { copied: true }),
      example('holdout', { reservedForEvaluation: true }),
      example('mechanics', { dispositions: ['mechanics_only', 'diction_anchor'] }),
      example('nonanchor', { dispositions: ['topic_signal'] }),
      example('too-long', { content: 'x'.repeat(801) }),
      example('low', { relevance: .1 }),
      example('attested', { provenance: 'timeline_unmatched', authorshipAttestationId: 'owner-attestation', relevance: .9 }),
      example('best', { relevance: 1 }),
      example('best', { content: 'Different text with the same identity.', relevance: .8 }),
      example('same-text', { content: '  A concrete OWNER example best. ', relevance: .7 }),
      example('middle', { relevance: .5 }),
      example('verified', { provenance: 'attested_owner_external', authorshipAttestationId: 'external-attestation', relevance: .45 }),
      example('sixth', { relevance: .05 }), example('outside', { relevance: .01 }),
    ] });
    expect(context.exampleRefs.map(ref => ref.id)).toEqual(['best', 'attested', 'middle', 'verified', 'low', 'sixth']);
    expect(context.exampleRefs[1].authorshipAttestationId).toBe('owner-attestation');
    expect(context.exampleRefs[3].authorshipAttestationId).toBe('external-attestation');
    expect(context.voiceExamples).toHaveLength(6);
    expect(context.supportedFacts.some(fact => fact.includes('owner example'))).toBe(false);
  });

  it('limits forecast expectations to prediction mode regardless of AI subject', () => {
    const opinion = build();
    expect(opinion.forecastExpectations).toEqual([]);
    expect(opinion.modeGuidance).toContain('complete on its own');
    expect(JSON.stringify(opinion)).not.toMatch(/6-12|frontierLead|aiBullishness|ahead-of-consensus/);
    const prediction = build({ contentMode: 'prediction' });
    expect(prediction.forecastExpectations).toHaveLength(2);
    expect(prediction.forecastExpectations.join(' ')).toContain('never an established fact');
    expect(prediction.supportedFacts).toEqual(opinion.supportedFacts);
    expect(() => build({ subject: { ...subject, permittedModes: ['opinion'] }, contentMode: 'factual_claim' })).toThrow('subject_content_mode_not_permitted');
  });

  it('derives a permitted selected mode while changing only its three mode fields', () => {
    const original = build();
    const prediction = contextForOriginalMode(original, 'prediction');
    const modeFields = new Set(['contentMode', 'modeGuidance', 'forecastExpectations']);
    for (const key of Object.keys(original) as Array<keyof typeof original>) {
      if (!modeFields.has(key)) expect(prediction[key]).toBe(original[key]);
    }
    expect(original.contentMode).toBe('opinion');
    expect(original.forecastExpectations).toEqual([]);
    expect(prediction.contentMode).toBe('prediction');
    expect(prediction.forecastExpectations).toHaveLength(2);
    const backToOpinion = contextForOriginalMode(prediction, 'opinion');
    expect(backToOpinion).toEqual(original);
    expect(() => contextForOriginalMode({ ...original, subject: { ...original.subject, permittedModes: ['opinion'] } }, 'prediction')).toThrow('subject_content_mode_not_permitted');
  });

  it('keeps verified handles and bounded premise memory in the same payload without mutating inputs', () => {
    const original = JSON.stringify(subject);
    const context = build({ previousPremises: Array.from({ length: 20 }, (_, i) => `Prior thought ${i}`), verifiedEntityMentions: [
      { entity: 'Cognition', handle: 'cognition', role: 'company', source: 'curated_registry' },
    ] });
    expect(context.previousPremises).toHaveLength(12);
    expect(context.ownerRestrictions.find(rule => rule.id === 'account:verified-mentions')?.text).toContain('Cognition = @cognition');
    expect(JSON.stringify(subject)).toBe(original);
    context.subject.sourceIds.push('another');
    expect(subject.sourceIds).toEqual(['source-a']);
  });

  it('carries dated reuse history separately from legacy blanket premise exclusions', () => {
    const repetitionHistory = buildOriginalRepetitionContext({ tweets: [], performance: [], query: subject.subject,
      now: Date.parse(subject.observedAt) });
    const before = structuredClone(repetitionHistory);
    const context = build({ previousPremises: ['An old take is not automatically banned forever.'], repetitionHistory });
    expect(context.repetitionHistory).toEqual(before);
    expect(context.repetitionHistory).not.toBe(repetitionHistory);
    expect(context.previousPremises).toEqual([]);
    expect(contextForOriginalMode(context, 'prediction').repetitionHistory).toEqual(before);
    expect(context.supportedFacts).not.toContain(JSON.stringify(repetitionHistory));
    expect(repetitionHistory).toEqual(before);
    expect(build({ previousPremises: ['Legacy frozen premise.'] })).not.toHaveProperty('repetitionHistory');
  });

  it('keeps complete owner steering and accepted edits ahead of a large repetition history', () => {
    const now = Date.parse(subject.observedAt);
    const repetitionHistory = buildOriginalRepetitionContext({
      tweets: Array.from({ length: 20 }, (_, index) => ({ id: `prior-${index}`, agentId: '13', type: 'original', status: 'posted',
        xTweetId: `x-prior-${index}`, postedAt: new Date(now - (index + 1) * 86_400_000).toISOString(),
        content: `A complete prior comparison ${index}: `.padEnd(900, 'word '),
      })) as any,
      performance: [], query: subject.subject, now,
    });
    const originalHistory = structuredClone(repetitionHistory);
    const editorialSteering = Array.from({ length: 4 }, (_, index) => ({ id: `steering-${index}`, kind: 'take' as const,
      instruction: `Preserve the owner's complete preference ${index}. `.repeat(5), scope: 'standing' as const,
      provenance: 'explicit_authenticated_owner' as const, ownerUserId: 'owner' }));
    const acceptedEdits = Array.from({ length: 2 }, (_, index) => ({ signalId: `edit-${index}`,
      before: `Complete before ${index}: `.padEnd(180, 'before '), after: `Complete after ${index}: `.padEnd(180, 'after '),
      lesson: 'Keep the complete edit pair.', createdAt: subject.observedAt }));
    const inputs = { voiceProfile: { ...profile, antiGoals: Array.from({ length: 4 }, (_, index) => `Owner boundary ${index}: `.padEnd(1000, 'boundary ')) },
      subject: { ...subject, supportedFacts: Array.from({ length: 3 }, (_, index) => `Complete source fact ${index}: `.padEnd(900, 'fact ')) },
      editorialSteering, acceptedEdits };
    const baseline = build(inputs);
    const context = build({ ...inputs, repetitionHistory });
    expect(context.editorialSteering).toEqual(editorialSteering);
    expect(context.acceptedEdits).toEqual(acceptedEdits);
    expect(context.ownerRestrictions).toEqual(baseline.ownerRestrictions);
    expect(context.supportedFacts).toEqual(baseline.supportedFacts);
    expect(JSON.stringify(originalModelContext(context)).length).toBeLessThanOrEqual(ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS);
    expect(originalModelContext(context).repetitionHistory!.comparators.length).toBeLessThanOrEqual(8);
    expect(context.voiceExamples.length).toBe(originalModelContext(context).voiceExamples.length);
    for (const row of context.repetitionHistory!.comparators) {
      expect(row).toEqual(originalHistory.comparators.find(original => original.tweetId === row.tweetId));
    }
    expect(repetitionHistory).toEqual(originalHistory);
  });

  it('retains all 24 server comparators and all 6 voice examples while slimming the writer projection', () => {
    const now = Date.parse('2026-10-22T03:59:03.444Z');
    const repetitionHistory = buildOriginalRepetitionContext({
      tweets: publicHistory.posts.filter(post => post.id !== '12673').map(post => ({ ...post, agentId: '13', type: 'original', status: 'posted' })) as any,
      performance: [], query: "paying for ai shouldn't mean buying its agreement. if my plan is bad, i want the product to push back on me.", now,
    });
    const originalHistory = structuredClone(repetitionHistory);
    expect(repetitionHistory.comparators).toHaveLength(24);
    const editorialSteering = Array.from({ length: 4 }, (_, index) => ({ id: `complete-steering-${index}`, kind: 'take' as const,
      instruction: `Preserve the owner's complete preference ${index}. `.repeat(5), scope: 'standing' as const,
      provenance: 'explicit_authenticated_owner' as const, ownerUserId: 'owner' }));
    const acceptedEdits = Array.from({ length: 2 }, (_, index) => ({ signalId: `complete-edit-${index}`,
      before: `Complete before ${index}: `.padEnd(450, 'before '), after: `Complete after ${index}: `.padEnd(450, 'after '),
      lesson: 'Keep every word of the accepted pair.', createdAt: subject.observedAt }));
    const voiceAnchors = Array.from({ length: 6 }, (_, index) => example(`v-${index}`, { content: `Voice anchor example ${index}.` }));
    const calibrationFlops = [{ id: 'flop-1', text: 'i want a cleaner workflow.', likes: 2, reposts: 0 }];
    const context = build({ repetitionHistory, editorialSteering, acceptedEdits, calibrationFlops, voiceExamples: voiceAnchors,
      voiceProfile: { ...profile, antiGoals: Array.from({ length: 4 }, (_, index) => `Owner boundary ${index}: `.padEnd(500, 'boundary ')) },
      subject: { ...subject, supportedFacts: Array.from({ length: 3 }, (_, index) => `Complete source fact ${index}: `.padEnd(500, 'fact ')) } });
    expect(JSON.stringify(context).length).toBeGreaterThan(ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS);
    const writerModelContext = originalModelContext(context);
    expect(JSON.stringify(writerModelContext).length).toBeLessThanOrEqual(ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS);
    expect(context.repetitionHistory).toEqual(originalHistory);
    expect(context.voiceExamples).toHaveLength(6);
    expect(writerModelContext.voiceExamples).toHaveLength(6);
    expect(writerModelContext).not.toHaveProperty('calibrationFlops');
    expect(context.calibrationFlops).toEqual(calibrationFlops);
    expect(context.editorialSteering).toEqual(editorialSteering);
    expect(context.acceptedEdits).toEqual(acceptedEdits);
    expect(writerModelContext.repetitionHistory!.comparators.length).toBeLessThanOrEqual(8);
    expect(originalModelContext(context, { fullRepetition: true }).repetitionHistory!.comparators).toHaveLength(24);
    expect(context.repetitionHistory!.comparators.some(row => row.tweetId === '12582')).toBe(true);
    expect(repetitionHistory).toEqual(originalHistory);
  });
});

describe('independent premise comparison', () => {
  const brief = (id: string) => ({
    id, evidenceMode: 'operator_opinion' as const,
    editorialContext: build({
      voiceProfile: { ...profile, ownerThesis: 'Costs are falling faster than markets expect.' },
      editorialSteering: [
        { id: 'stop', instruction: 'Stop writing about airlines.', kind: 'topic', scope: 'standing', topic: 'airlines',
          ownerUserId: 'private-owner-id', provenance: 'explicit_authenticated_owner' },
        { id: 'prefer', instruction: 'Name the party paying for the delay.', kind: 'take', scope: 'one_off',
          ownerUserId: 'private-owner-id', provenance: 'explicit_authenticated_owner' },
      ],
      ownerGuidance: [{ id: 'local', kind: 'restriction', source: 'owner_directive', text: 'Never mention client ' + id + '.' }],
      voiceExamples: Array.from({ length: 6 }, (_, i) => example(id + i, { selectionReason: i === 5 ? 'breakout' : 'authored_range' })),
      acceptedEdits: [{ signalId: id, before: id + ' old phrasing', after: id + ' new phrasing', lesson: 'Shorter.', createdAt: '2026-12-12' }],
      subject: { ...subject, supportedFacts: [id + ' approved fact'] },
    }),
  });
  const idea = (briefId: string) => ({ id: 'idea-' + briefId, topic: 'AI', briefId, claim: 'Power prices constrain inference.' });

  it('binds all six examples, edits, restrictions and facts to the correct brief, with common steering once', () => {
    const subjects = [brief('first'), brief('second')];
    const { prompt, system } = buildOriginalPremiseJudgePrompt(subjects, [idea('second'), idea('first')]);
    const body = JSON.parse(prompt);
    expect(body.ownerThesis).toEqual(subjects[0].editorialContext.author.ownerThesis);
    expect(system).toContain('Owner restrictions bind');
    expect(body.editorialSteering.map((rule: any) => rule.instruction)).toEqual([
      'Stop writing about airlines.', 'Name the party paying for the delay.',
    ]);
    expect(prompt).not.toContain('private-owner-id');
    expect(body.premises.map((row: any) => row.briefId)).toEqual(['second', 'first']);
    expect(body.voiceExamples).toBeUndefined();
    for (const { id, editorialContext } of subjects) {
      const input = body.briefContexts[id];
      expect(input.voiceExamples).toEqual(editorialContext.voiceExamples);
      expect(input.acceptedEdits).toEqual(originalModelContext(editorialContext).acceptedEdits);
      expect(input.ownerRestrictions).toEqual(originalModelContext(editorialContext).ownerRestrictions);
      expect(input.supportedFacts).toEqual(editorialContext.supportedFacts);
    }
    const single = JSON.parse(buildOriginalPremiseJudgePrompt(subjects, [idea('second')]).prompt);
    expect(single.voiceExamples).toEqual(subjects[1].editorialContext.voiceExamples);
    expect(single.breakoutExampleIndices).toEqual([5]);
    expect(JSON.stringify(single)).not.toContain('first');
    expect(() => buildOriginalPremiseJudgePrompt(subjects, [idea('missing')])).toThrow('original_premise_context_missing');
  });

  it('scopes at most two owner explanations to matching topics and strips internal references from the judge', () => {
    const row = { id: 'private-pair-0', topicA: 'SALES', topicB: 'ai', premise: 'B' as const, wording: 'neither' as const, reason: 'test explanation' };
    const ownerComparisons = [{ ...row, reason: ' ' }, { ...row, reason: 'a'.repeat(281) },
      row, { ...row, id: 'private-pair-1' }, { ...row, id: 'private-pair-2' }];
    const context = build({ editorialTopic: 'AI', ownerComparisons });
    expect(context.ownerComparisons?.map(value => value.id)).toEqual(['private-pair-0', 'private-pair-1']);
    expect(build({ editorialTopic: 'retail', ownerComparisons }).ownerComparisons).toBeUndefined();
    expect(build({ editorialTopic: 'sales', ownerComparisons }).ownerComparisons).toHaveLength(2);
    const a = { ...brief('a'), editorialContext: context };
    const b = brief('b');
    const { prompt } = buildOriginalPremiseJudgePrompt([a, b], [idea('a'), idea('b')]);
    const { briefContexts } = JSON.parse(prompt);
    expect(briefContexts.a.ownerComparisons).toEqual(originalModelContext(context).ownerComparisons);
    expect(briefContexts.a.ownerComparisons[0]).toMatchObject({ premise: 'B', wording: 'neither', reason: 'test explanation' });
    expect(briefContexts.b.ownerComparisons).toBeUndefined();
    expect(prompt).not.toContain('private-pair-');
    expect(context.acceptedEdits).toBeUndefined();
    expect(context.supportedFacts).not.toContain('test explanation');
    expect(context.voiceExamples).not.toContain('test explanation');
  });

  it('projects independent owner choices only to matching subjects, without source text, inferred reasons or mixed dimensions', () => {
    const premise = 'The chain opens twenty branches while the landlord captures most of the profit.';
    const wording = 'if your cart is empty, you already voted';
    const ownerComparisons = [
      { id: 'private-premise', topicA: 'retail', chosenTraits: [observeChoice('premise', 'retail', premise)] },
      { id: 'private-wording', topicA: 'labor', chosenTraits: [observeChoice('wording', 'labor', wording)] },
    ];
    const context = build({ editorialTopic: 'economics', subject: { ...subject, subject: 'Labor incentives in retail' }, ownerComparisons });
    const writer = originalModelContext(context);
    expect(writer.ownerComparisons?.map(row => row.chosenTraits?.[0].dimension)).toEqual(['premise', 'wording']);
    expect(JSON.stringify(writer)).toContain('conditional opening');
    expect(JSON.stringify(writer)).toContain('who captures the economic benefit');
    for (const text of [premise, wording, 'private-premise', 'private-wording', '"reason":']) {
      expect(JSON.stringify(writer)).not.toContain(text);
    }
    expect(context.acceptedEdits).toBeUndefined();
    expect(context.supportedFacts).toEqual(subject.supportedFacts);
    const a = { ...brief('a'), editorialContext: context };
    const { prompt } = buildOriginalPremiseJudgePrompt([a], [idea('a')]);
    expect(prompt).toContain('who captures the economic benefit');
    expect(prompt).not.toContain('conditional opening');
    expect(build({ editorialTopic: 'laboratory productivity', ownerComparisons }).ownerComparisons).toBeUndefined();
    const onlyWording = build({ editorialTopic: 'labor', ownerComparisons });
    expect(onlyWording.ownerComparisons?.map(row => row.id)).toEqual(['private-wording']);
    expect(JSON.parse(buildOriginalPremiseJudgePrompt([{ ...a, editorialContext: onlyWording }], [idea('a')]).prompt).ownerComparisons)
      .toBeUndefined();
  });

  it('preserves the previous prompt for a frozen job without the new policy marker', () => {
    const entry = brief('old');
    delete entry.editorialContext.premiseJudgePolicy;
    const { system, prompt } = buildOriginalPremiseJudgePrompt([entry], [idea('old')]);
    expect(system).not.toContain('briefContexts');
    expect(prompt).toBe(JSON.stringify({
      authorSummary: profile.summary, voiceExamples: entry.editorialContext.voiceExamples.slice(0, 3),
      premises: [{ id: 'idea-old', topic: 'AI', thought: idea('old').claim, evidenceMode: entry.evidenceMode }],
    }));
  });
});


it('keeps whole bounded learning examples auditable and separate from evidence and restrictions', () => {
  const acceptedEdits = [
    { signalId: 'large', before: 'x'.repeat(1201), after: 'short', lesson: 'Keep concise.', createdAt: '2026-10-02T00:00:00Z' },
    ...['a', 'b', 'c'].map(id => ({ signalId: id, before: `generic ${id}`, after: `a strange concrete phrase ${id}`, lesson: 'Preserve the owner’s unusual words.', createdAt: '2026-10-02T00:00:00Z' })),
  ];
  const editorialSteering = [{ id: 'steering-a', kind: 'take' as const, instruction: 'Prefer a surprising mechanism.', scope: 'standing' as const,
    provenance: 'explicit_authenticated_owner' as const, ownerUserId: 'owner' }];
  const context = build({ acceptedEdits, editorialSteering });
  expect(context.acceptedEdits?.map(row => row.signalId)).toEqual(['a', 'b']);
  expect(context.editorialSteering).toEqual(editorialSteering);
  expect(JSON.stringify(context.supportedFacts)).not.toContain('strange concrete');
  expect(JSON.stringify(context.ownerRestrictions)).not.toContain('surprising mechanism');
  expect(editorialHash(context)).not.toBe(editorialHash(build()));
  expect(JSON.stringify(context).length).toBeLessThanOrEqual(ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS);
});

it('retains explicit guidance while omitting optional learned preferences that exceed either budget', () => {
  const style = (id: string, text: string) => ({ id, text, kind: 'preference' as const, source: 'account_policy' as const });
  const owner = { id: 'owner', text: 'Do not publish embargoed figures.', kind: 'restriction' as const, source: 'owner_directive' as const };
  const optional = Array.from({ length: 20 }, (_, i) => style('learned:' + i, String(i) + 'x'.repeat(1450)));
  const baseline = build({ ownerGuidance: [owner] });
  const built = build({ ownerGuidance: [owner, style('guide', 'x'.repeat(1700)), ...optional] });
  expect(built.ownerRestrictions).toEqual(baseline.ownerRestrictions);
  expect(built.stylePreferences.map(rule => rule.id)).toContain('learned:0');
  expect(built.stylePreferences.map(rule => rule.id)).not.toContain('guide');
  expect(built.stylePreferences.map(rule => rule.id)).not.toContain('learned:19');
  expect(JSON.stringify(originalModelContext(built)).length).toBeLessThanOrEqual(ORIGINAL_EDITORIAL_CONTEXT_MAX_CHARS);
});
