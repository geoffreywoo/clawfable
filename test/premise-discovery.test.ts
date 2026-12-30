import { describe, expect, it } from 'vitest';
import { buildOriginalEditorialContext, type OriginalEditorialContext } from '@/lib/original-editorial-context';
import { buildOriginalIdeationPrompt, buildOriginalWritingPrompt, originalModelContext } from '@/lib/original-prompts';
import { buildOriginalPremiseJudgePrompt } from '@/lib/original-premise-judgment';
import { PREMISE_DISCOVERY_IDEAS, PREMISE_DISCOVERY_JUDGMENT } from '@/lib/premise-discovery';

function context(accountHandle = 'geoffwoo', contentMode: 'opinion' | 'prediction' = 'opinion') {
  return buildOriginalEditorialContext({
    voiceProfile: { accountHandle, summary: 'Founder.', tone: 'direct', communicationStyle: 'casual', topics: [], antiGoals: [] },
    subject: { version: 'subject-packet-1', subject: 'Customer retention', sourceIds: [], supportedFacts: [],
      unverifiedContext: '', permittedModes: [contentMode], interest: { kind: 'research', relevance: .8 },
      observedAt: '2026-12-19T00:00:00Z', expiresAt: '2026-12-20T00:00:00Z' },
    contentMode, voiceExamples: [],
  });
}

const thought = { id: 'idea', briefId: '0', topic: 'Customer retention', claim: 'I would pay for a longer warranty.',
  publicMove: 'I would pay for a longer warranty.', contentMode: 'opinion' as const, evidenceIds: [] };
const ideas = (...contexts: OriginalEditorialContext[]) =>
  buildOriginalIdeationPrompt(contexts.map((context, i) => ({ briefId: String(i), context })));
const judge = (...contexts: OriginalEditorialContext[]) => buildOriginalPremiseJudgePrompt(
  contexts.map((editorialContext, i) => ({ id: String(i), editorialContext, evidenceMode: 'operator_opinion' })), [thought]);

describe('premise discovery', () => {
  it('explores three independent bets and makes the change of decision visible to the premise judge', () => {
    const fresh = context();
    expect(fresh.premiseDiscoveryPolicy).toBe('premise-discovery-2');
    const request = ideas(fresh);
    expect(request.system).toContain('make the three bets independent');
    expect(request.system).toContain('someone who would decline');
    expect(request.system).toContain('decisive detail in publicMove');
    expect(request.system).toContain('purchase that currently never happens');
    const item = (request.jsonSchema as any).properties.ideas.items;
    expect(Object.keys(item.properties).slice(0,3)).toEqual(['briefId','supportingReasoning','publicMove']);
    expect(item.required).toEqual(Object.keys(item.properties));
    expect(request.jsonSchema).toMatchObject({ properties: { ideas: { minItems: 3, maxItems: 3 } } });
    expect(judge(fresh).system).toContain('Would removing the decisive detail change the choice?');
    expect(judge(fresh).system).toContain('earns no bonus');
  });

  it('limits the new instructions to idea generation and premise comparison on fresh marked batches', () => {
    const fresh = { ...context(), premiseDiscoveryPolicy: 'premise-discovery-1' as const };
    const { premiseDiscoveryPolicy: _, ...prior } = fresh;
    const write = (context: OriginalEditorialContext) => buildOriginalWritingPrompt({ idea: thought, context });
    expect(originalModelContext(fresh)).toEqual(originalModelContext(prior));
    expect(originalModelContext(fresh)).not.toHaveProperty('premiseDiscoveryPolicy');
    expect(write(fresh)).toEqual(write(prior));
    expect(write(context())).toEqual(write(prior));
    expect(judge(context()).system).toContain('Discount analogies');
    expect(ideas(fresh).system).not.toContain('purchase that currently never happens');
    for (const [build, instruction] of [[ideas, PREMISE_DISCOVERY_IDEAS], [judge, PREMISE_DISCOVERY_JUDGMENT]] as const) {
      const marked = build(fresh, fresh);
      expect(marked.system).toContain(instruction);
      expect({ ...marked, system: marked.system.replace(instruction, '') }).toEqual(build(prior, prior));
      expect(build(fresh, prior)).toEqual(build(prior, prior));
      expect(build(context('geoffwoo', 'prediction')).system).not.toContain(instruction);
      expect(build(context('other')).system).not.toContain(instruction);
    }
  });
});
