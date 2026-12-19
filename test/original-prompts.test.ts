import { classifyDraftShapeSignature } from '@/lib/shape-signature';
import { describe, expect, it } from 'vitest';
import { buildOriginalEditorialContext, contextForOriginalMode } from '@/lib/original-editorial-context';
import { buildOriginalIdeationPrompt, buildOriginalWritingPrompt, originalTakeMode, originalModelContext, ORIGINAL_IDEATION_SCHEMA, ORIGINAL_WRITING_SCHEMA, type OriginalSelectedThought } from '@/lib/original-prompts';
import { buildOriginalRepetitionContext, compactOriginalRepetitionContext, slimWriterRepetitionContext } from '@/lib/original-repetition';
import { originalAssessmentContext, originalIdeaCues, type GenerationBriefV2 } from '@/lib/generation-v2';
import { GROUNDED_TAKE_POLICY_VERSION, SECOND_ORDER_AGI_POLICY_VERSION } from '@/lib/grounded-take-policy';

const context = buildOriginalEditorialContext({
  voiceProfile: { accountHandle: 'anotherowner', summary: 'An operator.', tone: 'direct', communicationStyle: 'casual', topics: ['AI'], antiGoals: ['Do not disclose private customer information.'] },
  subject: { version: 'subject-packet-1', subject: 'Agent deployment', sourceIds: ['source-a'], supportedFacts: ['Acme says its agent passed its internal test.'], unverifiedContext: 'Unverified launch rumor.', permittedModes: ['observation', 'opinion', 'prediction'], observedAt: '2026-09-28T00:00:00Z', expiresAt: '2026-09-29T00:00:00Z', interest: { kind: 'research', relevance: .9 } },
  contentMode: 'observation', voiceExamples: [{ id: 'owner-1', content: 'A direct owner-written thought.', provenance: 'operator_composed', dispositions: ['diction_anchor'] }],
});
const idea: OriginalSelectedThought = { id: 'idea-1', briefId: 'brief-1', publicMove: 'Acme says its agent passed its own test. I want to see the outside test.', contentMode: 'observation', evidenceIds: ['source-a'], supportingReasoning: null };
function recompose(prompt: string) {
  const { sharedContext, subjects } = JSON.parse(prompt);
  return subjects.map((subject: any) => ({ briefId: subject.briefId,
    context: { ...sharedContext, ...subject.context, ownerRestrictions: [...sharedContext.ownerRestrictions, ...subject.context.ownerRestrictions] } }));
}

describe('compact original prompts', () => {
  it('leaves the writer free to choose length and keeps frozen paid requests stable', () => {
    const fresh = { ...context, groundedTakePolicy: GROUNDED_TAKE_POLICY_VERSION } as const;
    const old = { ...fresh, premiseJudgePolicy: undefined };
    expect(buildOriginalWritingPrompt({ idea, context: old }).system).toContain('under 140 chars');
    const request = buildOriginalWritingPrompt({ idea, context: fresh });
    expect(request.system).not.toContain('under 140 chars');
    expect(request.system).toContain('detail that earns the judgment');
    expect(request.system).toContain('factual assumption inside a question');
  });
  it('keeps the second-order preference out of legacy paid requests and unmarked subjects', () => {
    const old = { ...context, groundedTakePolicy: GROUNDED_TAKE_POLICY_VERSION } as const;
    const fresh = { ...old, secondOrderAgiPolicy: SECOND_ORDER_AGI_POLICY_VERSION } as const;
    const ideate = (ctx: typeof context) => buildOriginalIdeationPrompt([{ briefId: idea.briefId, context: ctx }]);
    const write = (ctx: typeof context) => buildOriginalWritingPrompt({ idea, context: ctx });
    expect(context.secondOrderAgiPolicy).toBeUndefined();
    expect(ideate(old).system).not.toContain('second-order-agi-1');
    expect(write(old).system).not.toContain('downstream decision');
    const unknown = { ...old, secondOrderAgiPolicy: 'unknown' } as any;
    expect(ideate(unknown)).toEqual(ideate(old));
    expect(write(unknown)).toEqual(write(old));
    const mixed = buildOriginalIdeationPrompt([{ briefId: 'old', context: old }, { briefId: 'fresh', context: fresh }]);
    const rows = recompose(mixed.prompt);
    expect(rows[0].context).not.toHaveProperty('secondOrderAgiPolicy');
    expect(rows[1].context.secondOrderAgiPolicy).toBe(SECOND_ORDER_AGI_POLICY_VERSION);
    expect(ideate(fresh).system).toContain('Never force an AI angle');
    expect(write(fresh).system).toContain('downstream decision');
    expect(JSON.parse(write(fresh).prompt).idea).toEqual(idea);
    expect(ideate(fresh).jsonSchema).toEqual(ideate(old).jsonSchema);
    expect(write(fresh).jsonSchema).toEqual(write(old).jsonSchema);
  });
  it('keeps an unrelated seed out of the owner topic without changing old request bytes', () => {
    const brief = { topic: 'startups', title: 'startups', personalTopicSignals: ['founder:vesting:cliff'],
      creativeSeed: { object: 'chiplets', hiddenConstraint: 'manufacturing yield', nonConsensusDirection: 'packaging costs' },
    } as GenerationBriefV2;
    expect(originalIdeaCues(brief)?.possibleAngle?.object).toBe('chiplets');
    expect(originalIdeaCues(brief, true)).toEqual({ subjectCues: [['founder', 'vesting', 'cliff']] });
    expect(originalIdeaCues({ ...brief, personalTopicSignals: ['chiplets:yield'] }, true)?.possibleAngle?.object).toBe('chiplets');
  });
  it('keeps relevant subject hypotheses private to ideation and respects each frozen account policy', () => {
    const brief = { topic: 'robotics', title: 'Robot actuator durability', personalTopicSignals: ['actuator:wrist'],
      personalTopicSignalPremises: ['Private prior wording should never appear.'],
      creativeSeed: { object: 'robot wrist actuator', hiddenConstraint: 'possible repair time',
        nonConsensusDirection: 'hypothesis about repair shops', reactionPrompt: 'Private editorial notes.' },
    } as GenerationBriefV2;
    const ideaCues = originalIdeaCues(brief);
    expect(ideaCues).toEqual({ subjectCues: [['actuator', 'wrist']], possibleAngle: { object: 'robot wrist actuator',
      possibleConstraint: 'possible repair time', possibleImplication: 'hypothesis about repair shops' } });
    expect(originalIdeaCues({ ...brief, topic: 'surfing', title: 'The longboard', personalTopicSignals: [] })).toBeUndefined();
    expect(originalIdeaCues({ ...brief, creativeSeed: null, personalTopicSignals: ['private previous wording'],
      operatorTopicContext: { entityRoles: [{ name: 'Sample Ventures', role: 'investor', xHandle: 'internal-id' }],
        strippedEventTerms: ['funding round'], relationshipStatus: 'unverified' } })).toEqual({
      networkLimits: { entityRoles: [{ name: 'Sample Ventures', role: 'investor' }], excludedEvents: ['funding round'] },
    });
    const marked: typeof context = { ...context, groundedTakePolicy: GROUNDED_TAKE_POLICY_VERSION };
    const mixed = buildOriginalIdeationPrompt([{ briefId: 'old', context, ideaCues }, { briefId: 'fresh', context: marked, ideaCues }]);
    const rows = JSON.parse(mixed.prompt).subjects;
    expect(rows[0]).not.toHaveProperty('ideaCues');
    expect(rows[1].ideaCues).toEqual(ideaCues);
    expect(mixed.prompt).not.toContain('Private');
    expect(recompose(mixed.prompt)[1].context.supportedFacts).toEqual(context.supportedFacts);
    const writing = buildOriginalWritingPrompt({ idea: { ...idea, generatorRankScore: .99, authorReason: 'Unapproved instruction' } as OriginalSelectedThought, context: marked });
    expect(JSON.parse(writing.prompt).idea).toEqual(idea);
    expect(writing.prompt).not.toMatch(/possibleConstraint|repair shops|Unapproved instruction/);
    for (const unmarked of [context, { ...context, groundedTakePolicy: 'unknown' } as any]) {
      expect(buildOriginalIdeationPrompt([{ briefId: 'old', context: unmarked, ideaCues }]))
        .toEqual(buildOriginalIdeationPrompt([{ briefId: 'old', context }]));
    }
  });
  it('sends measured repetition history to idea and writer without changing legacy projections', () => {
    const repetitionHistory = buildOriginalRepetitionContext({ tweets: [], performance: [], query: context.subject.subject,
      now: Date.parse(context.subject.observedAt) });
    const enriched = { ...context, repetitionHistory };
    const ideation = buildOriginalIdeationPrompt([{ briefId: idea.briefId, context: enriched }]);
    const writing = buildOriginalWritingPrompt({ idea, context: enriched });
    expect(recompose(ideation.prompt)[0].context.repetitionHistory).toEqual(compactOriginalRepetitionContext(repetitionHistory));
    expect(JSON.parse(writing.prompt).context.repetitionHistory).toEqual(compactOriginalRepetitionContext(repetitionHistory));
    for (const prompt of [ideation, writing]) {
      expect(prompt.system).toContain('only when its comparator is reuseEligible');
      expect(prompt.system).toContain('sharing a topic alone does not make two takes duplicates');
      expect(prompt.system).toContain('Do not replay a queued take');
    }
    expect(originalModelContext(context)).not.toHaveProperty('repetitionHistory');
    expect(buildOriginalWritingPrompt({ idea, context }).system).not.toContain('repetitionHistory');
  });

  it('sends only the fresh final comparison set while preserving complete frozen server contexts', () => {
    const oldHistory = buildOriginalRepetitionContext({ tweets: [], performance: [], query: 'old writer subject', now: Date.parse(context.subject.observedAt) });
    const freshHistory = buildOriginalRepetitionContext({ tweets: [{ id: 'later-post', agentId: '13', type: 'original', status: 'posted',
      xTweetId: 'official-later-post', postedAt: context.subject.observedAt, content: 'A later take about finished customer work.' }] as any,
      performance: [], query: 'finished customer work', now: Date.parse(context.subject.observedAt) + 1000 });
    const enriched = { ...context, repetitionHistory: oldHistory };
    const before = structuredClone({ enriched, freshHistory });
    const evaluation = { idea: { id: idea.id, publicMove: idea.publicMove, contentMode: idea.contentMode, evidenceIds: idea.evidenceIds },
      brief: { evidenceMode: 'operator_opinion' }, sourceDocuments: [] } as any;
    const fresh = originalAssessmentContext(enriched, evaluation, freshHistory);
    expect(fresh.originalEditorialContext).not.toHaveProperty('repetitionHistory');
    expect(fresh.repetitionContext).toEqual(compactOriginalRepetitionContext(freshHistory));
    expect(JSON.stringify(fresh).match(/A later take about finished customer work\./g)).toHaveLength(1);
    expect(JSON.stringify(fresh)).not.toMatch(/queryHash|contentHash|official-later-post|recentOriginals|queuedReturnIds/);
    expect({ enriched, freshHistory }).toEqual(before);
    const legacy = originalAssessmentContext(context, evaluation);
    expect(legacy.originalEditorialContext).toEqual(originalModelContext(context));
    expect(legacy).not.toHaveProperty('repetitionContext');
    expect(originalAssessmentContext(enriched, evaluation).originalEditorialContext.repetitionHistory)
      .toEqual(compactOriginalRepetitionContext(oldHistory));
  });

  it('factors only equal fields and common rules while preserving complete per-subject meaning', () => {
    const first = { ...context, previousPremises: ['A previous thought to avoid.'] };
    const second = { ...contextForOriginalMode(first, 'prediction'),
      subject: { ...context.subject, subject: 'Another company claim', sourceIds: ['source-b'] },
      supportedFacts: ['OtherCo says its internal benchmark rose 10%; unaudited.'],
      ownerRestrictions: [...first.ownerRestrictions, { id: 'subject:private', text: 'Never identify this customer, even if its name appears in a source.', kind: 'restriction' as const, source: 'owner_directive' as const }],
      stylePreferences: [...first.stylePreferences, { id: 'subject:tone', text: 'Prefer one careful question.', kind: 'preference' as const, source: 'owner_directive' as const }],
    };
    const original = JSON.stringify([first, second]);
    const prompt = buildOriginalIdeationPrompt([{ briefId: 'a', context: first }, { briefId: 'b', context: second }]);
    const parsed = JSON.parse(prompt.prompt);
    expect(parsed.sharedContext.author).toEqual(first.author);
    expect(parsed.sharedContext.voiceExamples).toEqual(first.voiceExamples);
    expect(parsed.subjects.every((s: any) => !s.context.author && !s.context.voiceExamples)).toBe(true);
    expect(parsed.subjects[0].context.ownerRestrictions).toEqual([]);
    expect(parsed.subjects[1].context.ownerRestrictions).toEqual([second.ownerRestrictions.at(-1)!.text]);
    expect(recompose(prompt.prompt).map((s: any) => s.context)).toEqual([originalModelContext(first), originalModelContext(second)]);
    expect(prompt.system).toContain('append subject ownerRestrictions to shared rules');
    expect(prompt.prompt).not.toMatch(/ownerGuidance|exampleRefs|excludedApplicationSections|authorshipAttestationId/);
    expect(JSON.stringify([first, second])).toBe(original);
    const writer = JSON.parse(buildOriginalWritingPrompt({ idea: { ...idea, briefId: 'b', contentMode: 'prediction', evidenceIds: ['source-b'] }, context: second }).prompt);
    expect(writer.context).toEqual(originalModelContext(second));
    expect(writer.context.supportedFacts).toEqual(second.supportedFacts);
    expect(writer.context.ownerRestrictions).toContain(second.ownerRestrictions.at(-1)!.text);
  });

  it('requests three different thoughts for each of two subjects in one call payload', () => {
    const second = { ...context, subject: { ...context.subject, subject: 'Robotics tooling' } };
    const result = buildOriginalIdeationPrompt([{ briefId: 'brief-1', context }, { briefId: 'brief-2', context: second }]);
    expect(recompose(result.prompt)).toEqual([{ briefId: 'brief-1', context: originalModelContext(context) }, { briefId: 'brief-2', context: originalModelContext(second) }]);
    expect(result.system).toContain('three distinct thoughts per briefId');
    expect(result.system).toContain('author fit, substance, interest and originality');
    expect(result.system).toContain('rankScore allocates writing, never publication approval');
    expect((result.jsonSchema as any).properties.ideas).toMatchObject({ minItems: 6, maxItems: 6 });
    expect((result.jsonSchema as any).properties.ideas.items.properties.briefId.enum).toEqual(['brief-1', 'brief-2']);
    expect((ORIGINAL_IDEATION_SCHEMA as any).properties.ideas.minItems).toBe(3);
  });

  it('uses one fixed context and mode across idea and writing prompts without dropping boundaries', () => {
    const ideation = buildOriginalIdeationPrompt([{ briefId: 'brief-1', context }]);
    const writing = buildOriginalWritingPrompt({ idea, context });
    expect(recompose(ideation.prompt)[0].context).toEqual(JSON.parse(writing.prompt).context);
    for (const result of [ideation, writing]) {
      expect(result.system).toContain('ownerRestrictions bind');
      expect(result.system).toContain('stylePreferences and editorialSteering guide ranking, not vetoes');
      expect(result.system).toContain('retain attribution and uncertainty');
      expect(result.system).toContain('company claims are not independently verified');
      expect(result.system).toContain('Evidence IDs are subject.sourceIds');
      expect(result.system).toContain('Examples teach diction, rhythm, compression and register only: never copy their wording, facts or premises');
      expect(result.system).toContain('apply forecastExpectations only to predictions');
      expect(result.system).not.toMatch(/frontierLead|aiBullishness|6-12 months/);
    }
    expect(ideation.system).toContain('Choose only permittedModes; contentMode is a default');
  });

  it('permits ideation forecasts and freezes their derived context for writing', () => {
    const ideation = buildOriginalIdeationPrompt([{ briefId: 'brief-1', context }]);
    expect(ideation.system).toContain('Predictions must be forecasts, grounded or explicitly subjective');
    expect(recompose(ideation.prompt)[0].context.subject.permittedModes).toContain('prediction');
    const predictionContext = contextForOriginalMode(context, 'prediction');
    const prediction = { ...idea, publicMove: 'I expect outside testing to matter more as agents handle larger deployments.', contentMode: 'prediction' as const };
    const writing = buildOriginalWritingPrompt({ idea: prediction, context: predictionContext });
    expect(JSON.parse(writing.prompt).context.forecastExpectations).toHaveLength(2);
    expect(JSON.parse(writing.prompt).context.supportedFacts).toEqual(context.supportedFacts);
    expect(writing.system).toContain('apply forecastExpectations only to predictions');
    expect(() => buildOriginalWritingPrompt({ idea: prediction, context })).toThrow('context_mode_mismatch');
  });

  it('returns normalizer-compatible fields without mandatory tension or implication worksheets', () => {
    const schema = (ORIGINAL_IDEATION_SCHEMA as any).properties.ideas.items;
    expect(schema.required).toEqual(['briefId', 'publicMove', 'contentMode', 'evidenceIds', 'supportingReasoning', 'rankScore', 'takeMode']);
    expect(schema.properties.publicMove.maxLength).toBe(280);
    expect(schema.properties.rankScore).toMatchObject({ minimum: 0, maximum: 1 });
    expect(schema.required).not.toContain('tension');
    expect(schema.required).not.toContain('implication');
    const writing = buildOriginalWritingPrompt({ idea, context });
    expect((writing.jsonSchema as any).properties.drafts.items.required).toEqual(['ideaId', 'content', 'format', 'posture', 'takeMode']);
    expect(writing.system).toContain('three alternatives to the selected thought');
    expect(writing.system).toContain('At most 1200 characters');
  });

  it('honors a narrower publishing payload limit without mutating the default schema', () => {
    const writing = buildOriginalWritingPrompt({ idea, context, maxCharacters: 280 });
    expect((writing.jsonSchema as any).properties.drafts).toMatchObject({ minItems: 3, maxItems: 3 });
    expect((writing.jsonSchema as any).properties.drafts.items.properties.ideaId.enum).toEqual(['idea-1']);
    expect((writing.jsonSchema as any).properties.drafts.items.properties.content.maxLength).toBe(280);
    expect((ORIGINAL_WRITING_SCHEMA as any).properties.drafts.items.properties.content.maxLength).toBe(1200);
    expect(writing.system).toContain('At most 280 characters');
  });

  it('fails before a paid call on ambiguous subjects, mismatched modes or foreign evidence', () => {
    expect(() => buildOriginalIdeationPrompt([])).toThrow('one_or_two_distinct_subjects');
    expect(() => buildOriginalIdeationPrompt(Array(3).fill({ briefId: 'brief-1', context }))).toThrow('one_or_two_distinct_subjects');
    expect(() => buildOriginalIdeationPrompt(Array(2).fill({ briefId: 'brief-1', context }))).toThrow('one_or_two_distinct_subjects');
    expect(() => buildOriginalWritingPrompt({ idea: { ...idea, contentMode: 'prediction' }, context })).toThrow('context_mode_mismatch');
    expect(() => buildOriginalWritingPrompt({ idea: { ...idea, evidenceIds: ['claim-id-not-source-id'] }, context })).toThrow('evidence_outside_subject');
    expect(() => buildOriginalWritingPrompt({ idea, context, maxCharacters: 1201 })).toThrow('character_limit');
  });
});

it('sends the same recent shape summary to ideation and writing and requires a take mode on both stages', () => {
  const recentShapes = [classifyDraftShapeSignature("i'd pay for a red switch")];
  const shaped = { ...context, recentShapes };
  expect(recompose(buildOriginalIdeationPrompt([{ briefId: idea.briefId, context: shaped }]).prompt)[0].context.recentShapes).toEqual(recentShapes);
  expect(JSON.parse(buildOriginalWritingPrompt({ idea, context: shaped }).prompt).context.recentShapes).toEqual(recentShapes);
  const ideaItem = (ORIGINAL_IDEATION_SCHEMA as any).properties.ideas.items;
  const draftItem = (ORIGINAL_WRITING_SCHEMA as any).properties.drafts.items;
  for (const item of [ideaItem, draftItem]) {
    expect(item.required).toContain('takeMode');
    expect(item.properties.takeMode.enum).toEqual(['civilizational_bet','status_takedown','one_liner','dinner_provocation','named_conviction','question']);
  }
  expect(originalTakeMode(undefined)).toBe('named_conviction');
  expect(originalTakeMode(undefined, 'one_liner')).toBe('one_liner');
});

it('includes saturatedShapes and breakoutExampleIndices in writer context while keeping calibrationFlops critic-only', () => {
  const repeatedWishlists = ['i want a quieter calendar.', 'i want a quieter calendar.', 'rent, not power.\nsimply wrong.'];
  const calibrationFlops = [{ id: 'bot-flop', text: 'i want a cleaner workflow.', likes: 3, reposts: 0 }];
  const withSignals = buildOriginalEditorialContext({
    voiceProfile: { accountHandle: 'geoffwoo', summary: 'Founder.', tone: 'direct', communicationStyle: 'casual', topics: ['AI'], antiGoals: [] },
    subject: { version: 'subject-packet-1', subject: 'Inference economics', sourceIds: ['source-a'], supportedFacts: ['Inference pricing dropped 50%.'], unverifiedContext: '', permittedModes: ['opinion', 'observation'], observedAt: '2026-12-08T00:00:00Z', expiresAt: '2026-12-09T00:00:00Z', interest: { kind: 'research', relevance: .9 } },
    contentMode: 'opinion',
    voiceExamples: [
      { id: 'v0', content: 'short punchy owner line.', provenance: 'operator_composed', dispositions: ['diction_anchor'], selectionReason: 'breakout' },
      { id: 'v1', content: 'another direct owner observation.', provenance: 'operator_composed', dispositions: ['diction_anchor'] },
    ],
    recentOriginals: repeatedWishlists,
    calibrationFlops,
  });
  const writerCtx = originalModelContext(withSignals);
  expect(writerCtx.breakoutExampleIndices).toEqual([0]);
  expect(writerCtx.saturatedShapes).toBeTruthy();
  expect(writerCtx).not.toHaveProperty('calibrationFlops');
  const assessmentCtx = originalAssessmentContext(withSignals, {
    idea: { ...idea, id: 'idea-a' } as any,
    brief: { evidenceMode: 'operator_opinion' } as any,
    sourceDocuments: [],
  });
  expect(assessmentCtx.calibrationFlops).toEqual(calibrationFlops);
  expect(slimWriterRepetitionContext(buildOriginalRepetitionContext({ tweets: [], performance: [], query: 'Inference', now: Date.parse('2026-12-08T00:00:00Z') })).comparators).toEqual([]);
});
