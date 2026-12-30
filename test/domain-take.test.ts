import { describe, expect, it } from 'vitest';
import { NAME_EDIT_LESSON } from '@/lib/concrete-choice';
import { buildOriginalEditorialContext, type OriginalEditorialContext } from '@/lib/original-editorial-context';
import { buildOriginalIdeationPrompt, buildOriginalWritingPrompt, originalModelContext } from '@/lib/original-prompts';
import { buildOriginalPremiseJudgePrompt } from '@/lib/original-premise-judgment';

function context(subject: string, editorialTopic?: string, accountHandle = 'geoffwoo') {
  return buildOriginalEditorialContext({
    voiceProfile: { accountHandle, summary: 'Founder.', tone: 'direct', communicationStyle: 'direct',
      topics: ['AI', 'venture capital', 'robotics'], antiGoals: [] },
    subject: { version: 'subject-packet-1', subject, sourceIds: [], supportedFacts: [],
      unverifiedContext: 'AI startup investing in robots', permittedModes: ['opinion', 'prediction'],
      interest: { kind: 'research', relevance: .8 },
      observedAt: '2026-12-29T00:00:00Z', expiresAt: '2026-12-30T00:00:00Z' },
    editorialTopic, contentMode: 'opinion', voiceExamples: [],
  });
}
const ideas = (...contexts: OriginalEditorialContext[]) =>
  buildOriginalIdeationPrompt(contexts.map((context, i) => ({ briefId: String(i), context })));
const thought = { id: 'idea', briefId: '0', topic: 'Venture funds', claim: 'What changes with the fund size?',
  publicMove: 'What changes with the fund size?', contentMode: 'opinion' as const, evidenceIds: [] };
const judge = (editorialContext: OriginalEditorialContext) => buildOriginalPremiseJudgePrompt(
  [{ id: '0', editorialContext, evidenceMode: 'operator_opinion' }], [thought]);
const write = (context: OriginalEditorialContext) => buildOriginalWritingPrompt({ context, idea: thought });

describe('subject-specific premise discovery', () => {
  it.each([
    ['Seed round valuations', 'investing', 'Hold the business outcome fixed'],
    ['Public markets', 'investing', 'opposite side of the trade'],
    ['Hedge-fund fees', 'investing', 'opposite side of the trade'],
    ['finance_investing', 'investing', 'opposite side of the trade'],
    ['ai_compute', 'ai', 'authority, blame'],
    ['Model serving', 'ai', 'authority, blame'],
    ['Agentic software', 'ai', 'authority, blame'],
    ['Machine vision', 'robotics', 'physical job'],
    ['Autonomous manipulation', 'robotics', 'physical job'],
    ['Venture funds', 'investing', 'opposite side of the trade'],
    ['Artificial intelligence', 'ai', 'the other side got the same tool'],
    ['LLM inference costs', 'ai', 'authority, blame'],
    ['Humanoid robot economics', 'robotics', 'physical job'],
    ['Self-driving trucks', 'robotics', 'awkward exception'],
  ])('selects questions without a canned answer for %s', (topic, domain, question) => {
    const ctx = context(topic);
    expect(ctx.domainTake).toEqual({ version: 'domain-take-1', domains: [domain] });
    const request = ideas(ctx);
    expect(request.system).toContain(question);
    expect(request.system).toContain('Leave the third idea open');
    expect(request.jsonSchema).toMatchObject({ properties: { ideas: { minItems: 3, maxItems: 3 } } });
    expect(request.system.includes('second-order AGI bets')).toBe(domain === 'ai');
    expect(judge(ctx).system).toContain('who bears the cost');
    expect(judge(ctx).system).not.toContain('management jargon');
    expect(write(ctx).system).toContain('words you would actually text');
    expect(write(ctx).system).toContain('Vary the openings');
    for (const stage of [request, judge(ctx), write(ctx)]) {
      expect(stage.system + stage.prompt).not.toMatch(/someone who would decline|product name|name, setting|3pm|defending the hierarchy|captures more of the upside/i);
    }
  });

  it('handles overlap, limits routing to the brief, and keeps the product path and old checkpoints intact', () => {
    const combined = context('AI for industrial robots', 'Venture capital');
    expect(combined.domainTake?.domains).toEqual(['investing', 'ai', 'robotics']);
    expect(context('AI for robots', undefined, 'other').domainTake).toBeUndefined();
    const consumer = context('Airport energy drinks in stock at multiple stores');
    expect(consumer.domainTake).toBeUndefined();
    expect(ideas(consumer).system).toContain('purchase that currently never happens');
    const mixed = ideas(combined, consumer);
    expect(mixed.system).toMatch(/Subject 1 only: Hold.*authority.*physical job.*Subject 2 only: For an opinion, try a person/);
    expect(JSON.parse(mixed.prompt).subjects.map((s: any) => s.context.domainTake))
      .toEqual([combined.domainTake, undefined]);
    const { domainTake, ...legacy } = combined;
    expect(ideas(legacy).system).toBe(ideas(consumer).system);
    expect(judge(legacy).system).toBe(judge(consumer).system);
    expect(write(legacy).system).toBe(write(consumer).system);
    expect(originalModelContext(legacy)).not.toHaveProperty('domainTake');
  });

  it('keeps a rejected brief from changing another subject’s rubric', () => {
    const ai = context('AI coding agents');
    const prompt = buildOriginalPremiseJudgePrompt([ai, context('Hedge funds')].map((editorialContext, i) =>
      ({ id: String(i), editorialContext, evidenceMode: 'operator_opinion' })), [{ ...thought, topic: 'AI coding agents' }]);
    expect(prompt.system).toBe(judge(ai).system);
    expect(prompt.system).toContain('second-order AGI bet');
  });

  it('transfers only the implicit lesson from a naming edit and preserves explicit owner reasons and raw records', () => {
    const ctx = context('Venture funds');
    const edit = { before: 'private before', after: 'private after', signalId: 'test', createdAt: '',
      transformation: 'proposed_name' as const, lesson: NAME_EDIT_LESSON };
    ctx.acceptedEdits = [edit, { ...edit, lesson: 'Keep the disagreement.' }];
    const projected = originalModelContext(ctx).acceptedEdits!;
    expect(projected[0].lesson).toContain('infer the judgment');
    expect(projected[1]).toEqual({ lesson: 'Keep the disagreement.' });
    expect(JSON.stringify(projected)).not.toMatch(/product name|private before|private after/);
    expect(ctx.acceptedEdits[0].lesson).toBe(NAME_EDIT_LESSON);
    expect(originalModelContext({ ...ctx, domainTake: undefined }).acceptedEdits![0]).toEqual({ lesson: NAME_EDIT_LESSON });
  });
});
