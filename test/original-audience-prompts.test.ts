import { describe, expect, it } from 'vitest';
import { editorialAssessmentRequest } from '@/lib/editorial-contract';
import { originalAssessmentContext, originalMultiPremiseAssessmentContext } from '@/lib/generation-v2';
import { buildOriginalEditorialContext, type OriginalEditorialContext } from '@/lib/original-editorial-context';
import { buildOriginalPremiseJudgePrompt } from '@/lib/original-premise-judgment';
import { buildOriginalIdeationPrompt, buildOriginalWritingPrompt, originalModelContext } from '@/lib/original-prompts';

const base: Parameters<typeof buildOriginalEditorialContext>[0] = {
  voiceProfile: { accountHandle: 'geoffwoo', summary: 'Founder.', tone: 'direct', communicationStyle: 'casual',
    topics: ['software'], antiGoals: ['Keep customer contracts private.'] },
  subject: { version: 'subject-packet-1', subject: 'Software migration', sourceIds: ['source-a'],
    supportedFacts: ['Acme published its migration guide.'], unverifiedContext: '', permittedModes: ['opinion'],
    observedAt: '2026-12-19T00:00:00Z', expiresAt: '2026-12-20T00:00:00Z', interest: { kind: 'research', relevance: .9 } },
  contentMode: 'opinion',
  voiceExamples: ['i bet on the cheapest experiment', 'who gets the renewal check?'].map((content, index) => ({
    id: 'private-example-' + index, content, provenance: 'operator_composed', dispositions: ['diction_anchor'],
  })),
};
const legacy = buildOriginalEditorialContext(base);

const medians = {
  version: 'owner-outcomes-1' as const,
  owner: { posts: 8, medianImpressions: 3300, medianClicksPer1000: 10, medianLikesPer1000: 12 },
  generated: { posts: 30, medianImpressions: 1800, medianClicksPer1000: 5, medianLikesPer1000: 8 },
};
const frozen = (index: number) => ({
  ...legacy,
  audienceLearning: { ...medians, from: '2026-12-03', untilExclusive: '2026-12-17',
    ownerExampleId: legacy.exampleRefs[index].id, evidenceIds: [legacy.exampleRefs[index].id, 'private-measurement-2'] },
});
const brief = (id: string, editorialContext: OriginalEditorialContext) => ({ id, editorialContext, evidenceMode: 'operator_opinion' as const });
const idea = (briefId: string) => ({
  id: 'idea-' + briefId, briefId, topic: 'software', publicMove: 'I would pay for the rollback plan.',
  claim: 'I would pay for the rollback plan.', contentMode: 'opinion' as const, evidenceIds: ['source-a'],
});

function final(...contexts: OriginalEditorialContext[]) {
  const entries = contexts.map((context, i) => ({
    idea: idea(String(i)), brief: brief(String(i), context), sourceDocuments: [],
    draft: { id: 'draft-' + i, content: 'I would pay for the rollback plan.' },
  })) as unknown as Parameters<typeof originalMultiPremiseAssessmentContext>[0];
  return editorialAssessmentRequest({
    stage: 'final', model: 'offline', context: contexts[0],
    variants: entries.map(({ draft, idea }) => ({ id: draft.id, content: draft.content, ideaId: idea.id })),
    assessmentContext: entries.length > 1 ? originalMultiPremiseAssessmentContext(entries)
      : originalAssessmentContext(contexts[0], entries[0]),
  });
}

function readRequest(request: { system: string; prompt: string }) {
  expect(request.system).toContain('audienceLearning');
  expect(request.system).toMatch(/never publish metrics/i);
  expect(request.system + request.prompt).not.toMatch(/private-example-|private-measurement-|ownerExampleId/);
  return JSON.parse(request.prompt);
}

function checkLesson(value: unknown, ownerExampleIndex: number) {
  expect(value).toMatchObject({ ...medians, ownerExampleIndex });
  expect(value).not.toHaveProperty('evidenceIds');
  expect(value).not.toHaveProperty('ownerExampleId');
}

describe('expressing an opinion through a specific decision', () => {
  it('guides fresh briefs and both final comparison paths while preserving existing jobs', () => {
    const { concreteChoicePolicy, ...prior } = legacy;
    expect(concreteChoicePolicy).toBe('concrete-choice-1');
    const write = (context: OriginalEditorialContext) => buildOriginalWritingPrompt({ context, idea: idea('a') });
    const ideate = (context: OriginalEditorialContext) => buildOriginalIdeationPrompt([{ briefId: 'a', context }]);
    expect(ideate(legacy).system).toContain('decision that would reveal it');
    expect(write(legacy).system).toContain('one of the three drafts');
    expect(write(legacy).system).not.toMatch(/3pm|@ketone/i);
    expect(write(legacy).jsonSchema).toEqual(write(prior).jsonSchema);
    for (const request of [final(legacy), final(legacy, legacy)]) {
      expect(request.system).toContain('the specific argument from a name');
      expect(request.system).toContain('alone earns no advantage');
    }
    for (const request of [write(prior), ideate(prior), final(prior), final(prior, prior)]) {
      expect(request.system + request.prompt).not.toMatch(/concreteChoicePolicy|one of the three drafts|the specific argument from a name/);
    }
    expect(() => final(legacy, prior)).toThrow(/mixed_editorial_policy/);
    const prediction: OriginalEditorialContext = { ...legacy, contentMode: 'prediction',
      subject: { ...legacy.subject, permittedModes: ['prediction'] } };
    expect(buildOriginalWritingPrompt({ context: prediction, idea: { ...idea('a'), contentMode: 'prediction' } }).system)
      .not.toContain('one of the three drafts');
  });

  it('keeps the original edit on the frozen record and projects only its lesson into model requests', () => {
    const edit = { signalId: 'private-edit-id', before: 'before-private', after: 'after-private',
      createdAt: base.subject.observedAt, transformation: 'proposed_name' as const, lesson: 'Infer the use case.' };
    const context = buildOriginalEditorialContext({ ...base, acceptedEdits: [edit] });
    expect(context.acceptedEdits).toEqual([edit]);
    for (const request of [buildOriginalIdeationPrompt([{ briefId: 'a', context }]),
      buildOriginalWritingPrompt({ context, idea: idea('a') }), final(context), final(context, context)]) {
      expect(request.prompt).toContain(edit.lesson);
      expect(request.prompt).not.toMatch(/private-edit-id|before-private|after-private/);
    }
  });
});

describe('matched audience learning in original prompts', () => {
  it('leaves control requests byte-identical and limits the experiment to ideas and copy', () => {
    const context = frozen(0);
    const arm = (decisionTrial: 'control-v1' | 'decision-v1') => ({ ...context, audienceLearning: {
      ...context.audienceLearning, decisionTrial, ranking: { version:'audience-ranking-1' as const, posts:20, contrasts:[] },
    } });
    const write = (c: OriginalEditorialContext) => buildOriginalWritingPrompt({ idea:idea('a'),context:c });
    const ideate = (c: OriginalEditorialContext) => buildOriginalIdeationPrompt([{ briefId:'a',context:c }]);
    expect(write(arm('control-v1'))).toEqual(write(context));
    expect(ideate(arm('control-v1'))).toEqual(ideate(context));
    expect(write(arm('decision-v1')).system).toContain('uncomfortable implication');
    expect(ideate(arm('decision-v1')).system).toContain('who gets paid');
    expect(write(arm('decision-v1')).prompt).toEqual(write(context).prompt);
    expect(final(arm('decision-v1'))).toEqual(final(arm('control-v1')));
    expect(JSON.stringify(final(arm('decision-v1')))).not.toMatch(/decision-v1|audience-ranking-1/);
  });
  it('only carries an exact eligible example into the frozen context and tracks its position after sorting', () => {
    const { audienceLearning } = frozen(1);
    const reordered = buildOriginalEditorialContext({ ...base, audienceLearning,
      voiceExamples: base.voiceExamples.map((example, i) => ({ ...example, relevance: i })),
    });
    expect(reordered.audienceLearning).toEqual(audienceLearning);
    expect(reordered.voiceExamples[0]).toBe(legacy.voiceExamples[1]);
    checkLesson(originalModelContext(reordered).audienceLearning, 0);
    const withheld = buildOriginalEditorialContext({ ...base, audienceLearning,
      voiceExamples: base.voiceExamples.map((example, i) => ({ ...example, reservedForEvaluation: i === 1 })),
    });
    expect(withheld.audienceLearning).toBeUndefined();
    expect(final(withheld).prompt).not.toContain(legacy.voiceExamples[1]);
  });

  it('uses the exact anchor index without promoting measurements into facts or changing frozen evidence', () => {
    const context = frozen(1);
    const before = structuredClone(context);
    const model = originalModelContext(context);
    const writer = readRequest(buildOriginalWritingPrompt({ idea: idea('a'), context }));
    const critic = readRequest(final(context));
    for (const projected of [model, writer.context, critic.originalEditorialContext]) {
      checkLesson(projected.audienceLearning, 1);
      expect(projected.voiceExamples[1]).toBe(legacy.voiceExamples[1]);
      expect(projected.supportedFacts).toEqual(legacy.supportedFacts);
      expect(projected.ownerRestrictions).toContain('Keep customer contracts private.');
    }
    expect(writer.idea.evidenceIds).toEqual(['source-a']);
    expect(critic.selectedThought.evidenceIds).toEqual(['source-a']);
    expect(context).toEqual(before);
  });

  it('only exposes optional opening comparisons as aggregate measurements', () => {
    const measured = frozen(0);
    const context = { ...measured, audienceLearning: { ...measured.audienceLearning, conditionalOpenings: {
      conditional: { ...medians.generated, posts: 10, medianClicksPer1000: 2.33333, medianImpressions: 990 },
      other: { ...medians.generated, posts: 20 },
    } } };
    const projected = readRequest(buildOriginalWritingPrompt({ idea: idea('a'), context })).context.audienceLearning;
    expect(projected.conditionalOpenings.ifWhenOnce).toMatchObject({ posts: 10, medianClicksPer1000: 2.33 });
    expect(projected.conditionalOpenings.other).toMatchObject({ posts: 20, medianClicksPer1000: 5 });
    expect(originalModelContext(measured).audienceLearning).not.toHaveProperty('conditionalOpenings');
  });

  it('scopes different anchors to their briefs through ideation, independent ranking and blind judgment', () => {
    const a = frozen(0), b = frozen(1);
    const ideation = readRequest(buildOriginalIdeationPrompt([{ briefId: 'a', context: a }, { briefId: 'b', context: b }]));
    const ranking = readRequest(buildOriginalPremiseJudgePrompt([brief('a', a), brief('b', b)], [idea('b'), idea('a')]));
    const critic = readRequest(final(a, b));
    for (const shared of [ideation.sharedContext, ranking, critic.sharedContext]) expect(shared).not.toHaveProperty('audienceLearning');
    for (const [i, id] of ['a', 'b'].entries()) {
      checkLesson(ideation.subjects[i].context.audienceLearning, i);
      checkLesson(ranking.briefContexts[id].audienceLearning, i);
      checkLesson(critic.premiseContexts['idea-' + i].audienceLearning, i);
    }
  });

  it('does not lend an outcome to a second premise that has no learning', () => {
    const critic = readRequest(final(legacy, frozen(1)));
    checkLesson(critic.premiseContexts['idea-1'].audienceLearning, 1);
    expect(critic.sharedContext).not.toHaveProperty('audienceLearning');
    expect(critic.premiseContexts['idea-0']).not.toHaveProperty('audienceLearning');
  });

  it('binds the final assessment to visible medians while keeping private evidence out of the paid request', () => {
    const a = frozen(1), b = frozen(1);
    b.audienceLearning.evidenceIds[1] = 'another-private-id';
    const initial = final(a, b);
    checkLesson(readRequest(initial).sharedContext.audienceLearning, 1);
    expect(initial.requestKey).toBe(final(a, a).requestKey);
    const updated = structuredClone(b);
    updated.audienceLearning.owner.medianImpressions += 120;
    expect(final(a, updated).requestKey).not.toBe(initial.requestKey);
  });

  it('keeps new coaching and measurements out of all pre-existing paid request paths', () => {
    expect(originalModelContext(legacy)).not.toHaveProperty('audienceLearning');
    for (const request of [
      buildOriginalIdeationPrompt([{ briefId: 'a', context: legacy }]),
      buildOriginalPremiseJudgePrompt([brief('a', legacy)], [idea('a')]),
      buildOriginalWritingPrompt({ idea: idea('a'), context: legacy }), final(legacy), final(legacy, legacy),
    ]) expect(request.system + request.prompt).not.toMatch(/audienceLearning|owner-outcomes-1/);
  });

  it('does not silently retarget a missing anchor or apply an unknown policy', () => {
    const stale = frozen(1);
    stale.audienceLearning.ownerExampleId = 'missing-id';
    const unknown = frozen(1);
    Object.assign(unknown.audienceLearning, { version: 'unsupported' });
    for (const context of [stale, unknown]) {
      expect(originalModelContext(context)).toEqual(originalModelContext(legacy));
      expect(buildOriginalWritingPrompt({ idea: idea('a'), context }))
        .toEqual(buildOriginalWritingPrompt({ idea: idea('a'), context: legacy }));
      expect(final(context).requestKey).toBe(final(legacy).requestKey);
    }
  });
});
