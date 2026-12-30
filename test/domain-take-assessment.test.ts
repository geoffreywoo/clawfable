import { describe, expect, it } from 'vitest';
import { editorialBatchRequest } from '@/lib/editorial-batch';
import { editorialAssessmentRequest } from '@/lib/editorial-contract';
import { originalAssessmentContext, originalMultiPremiseAssessmentContext } from '@/lib/generation-v2';
import { buildOriginalEditorialContext, type OriginalEditorialContext } from '@/lib/original-editorial-context';

const cost = 'who bears the cost';
const naming = 'the specific argument from a name';

// Hold the subject fixed when replaying a pre-policy job. Assessment must
// respect the stored marker even when the topic would qualify today.
function frozen(subject: string) {
  return buildOriginalEditorialContext({
    voiceProfile: { accountHandle: 'geoffwoo', summary: 'Founder.', tone: 'direct',
      communicationStyle: 'casual', topics: [], antiGoals: [] },
    subject: { version: 'subject-packet-1', subject, sourceIds: [], supportedFacts: [],
      unverifiedContext: '', permittedModes: ['opinion'], interest: { kind: 'research', relevance: .9 },
      observedAt: '2026-12-19T00:00:00Z', expiresAt: '2026-12-20T00:00:00Z' },
    contentMode: 'opinion', voiceExamples: [],
  });
}

function requests(...contexts: OriginalEditorialContext[]) {
  const entries = contexts.map((editorialContext, i) => {
    const topic = editorialContext.subject.subject;
    const content = 'I would ask who pays for ' + topic;
    return {
      idea: { id: 'idea-' + i, briefId: String(i), topic, publicMove: content, claim: content,
        contentMode: 'opinion', evidenceIds: [] },
      brief: { id: String(i), editorialContext, evidenceMode: 'operator_opinion' }, sourceDocuments: [],
      draft: { id: 'draft-' + i, content },
    };
  }) as unknown as Parameters<typeof originalMultiPremiseAssessmentContext>[0];
  const items = entries.map((entry, i) => ({
    id: entry.draft.id, content: entry.draft.content, context: originalAssessmentContext(contexts[i], entry),
  }));
  const final = editorialAssessmentRequest({
    stage: 'final', context: contexts[0], model: 'offline',
    variants: entries.map(({ draft, idea }) => ({ id: draft.id, content: draft.content, ideaId: idea.id })),
    assessmentContext: entries.length === 1 ? items[0].context : originalMultiPremiseAssessmentContext(entries),
  });
  return { final, batch: editorialBatchRequest(items, 'offline') };
}

describe('frozen domain policy in final assessments', () => {
  const ai = frozen('AI agents');
  const legacy = structuredClone(ai);
  delete legacy.domainTake;
  const robotics = frozen('Investing in robotics');

  it('uses the domain rubric only for marked jobs and binds the policy to each request key', () => {
    const before = requests(legacy), after = requests(ai);
    for (const path of ['final', 'batch'] as const) {
      expect(before[path].system).toContain(naming);
      expect(before[path].system).not.toContain(cost);
      expect(before[path].prompt).not.toContain('domainTake');
      expect(after[path].system).toContain(cost);
      expect(after[path].system).toContain('management jargon');
      expect(after[path].system).not.toContain(naming);
      expect(after[path].requestKey).not.toBe(before[path].requestKey);
    }
    expect(JSON.parse(after.final.prompt).originalEditorialContext.domainTake)
      .toEqual({ version: 'domain-take-1', domains: ['ai'] });
    expect(requests(legacy)).toEqual(before);
  });

  it('shares the marker for identical domains without restoring the legacy rubric', () => {
    const { final, batch } = requests(ai, ai);
    for (const request of [final, batch]) {
      expect(request.system).toContain(cost);
      expect(request.system).not.toContain(naming);
    }
    expect(JSON.parse(final.prompt).sharedContext.domainTake).toEqual(ai.domainTake);
  });

  it('keeps each marker on its own premise in both orders, including a frozen unmarked brief', () => {
    expect(robotics.domainTake?.domains).toEqual(['investing', 'robotics']);
    for (const other of [robotics, legacy]) {
      for (const pair of [[ai, other], [other, ai]]) {
        const { final, batch } = requests(...pair);
        const { sharedContext, premiseContexts } = JSON.parse(final.prompt);
        const { candidates } = JSON.parse(batch.prompt);
        expect(sharedContext).not.toHaveProperty('domainTake');
        for (const [i, context] of pair.entries()) {
          expect(premiseContexts['idea-' + i].domainTake).toEqual(context.domainTake);
          expect(candidates[i].context.domainTake).toEqual(context.domainTake);
        }
        for (const request of [final, batch]) {
          expect(request.system).toContain(cost);
          if (other === legacy) {
            expect(request.system).toMatch(/For domainTake only:.*who bears the cost.*Only for subjects without domainTake:.*the specific argument from a name/);
          } else expect(request.system).not.toContain(naming);
        }
      }
    }
  });
});
