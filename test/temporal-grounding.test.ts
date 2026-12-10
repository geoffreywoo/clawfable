import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTENT_STYLE } from '@/lib/content-style';
import { deterministicEditorialBlockers } from '@/lib/editorial-contract';
import { preflightDraft } from '@/lib/generation-v2';
import { ORIGINAL_EDITORIAL_POLICY_VERSION } from '@/lib/original-editorial-policy';
import { assessTemporalGrounding, auditRuleTimeliness } from '@/lib/temporal-grounding';
import type { AccountAnalysis, SourceDocument } from '@/lib/types';

const TWEET_12994_TEXT =
  'if an agent can rebuild your software over a weekend, what is the cfo paying per seat for? my bet after mythos and spud is that you sell completed work or lose the customer to their own agent';

function makePreflightCase(
  content: string,
  options: {
    documents?: SourceDocument[];
    requestedTopic?: string;
    editorialSteering?: Array<{
      id: string;
      kind: 'topic' | 'take' | 'copy';
      instruction: string;
      scope: 'one_off' | 'standing';
      provenance: 'explicit_authenticated_owner';
      ownerUserId: string;
    }>;
  } = {},
): Parameters<typeof preflightDraft>[0] {
  const observedAt = '2026-12-09T18:00:00.000Z';
  const evidenceMode = options.documents?.length ? 'verified_source' : 'operator_opinion';
  const lineage = {
    schemaVersion: 2 as const,
    agentId: '13',
    generationRunId: 'test-run',
    storyClusterId: null,
    status: 'generated' as const,
    createdAt: observedAt,
    updatedAt: observedAt,
    evidenceIds: options.documents?.map((d) => d.id) || [],
    judgeScore: null,
    rejectionCodes: [],
  };

  return {
    brief: {
      id: 'subject-1',
      topic: 'software',
      title: 'Agent SaaS pricing',
      summary: 'Software seats face pressure as agents build faster.',
      authorOpportunity: 'State a mechanism.',
      sourceLane: evidenceMode === 'verified_source' ? 'trend_aligned_exploit' : 'manual_core_exploit',
      evidenceMode,
      storyClusterId: null,
      trendTopicId: null,
      trendHeadline: null,
      evidence:
        options.documents?.map((d) => ({
          sourceDocumentId: d.id,
          claimId: d.claims[0]?.id || 'claim-1',
          publisher: d.publisher,
          publishedAt: d.publishedAt,
          claim: d.excerpt,
        })) || [],
      evidenceIds: options.documents?.map((d) => d.id) || [],
      sourceDocumentIds: options.documents?.map((d) => d.id) || [],
      qualifiedClaimIds: [],
      sourceBrief: 'Test brief',
      identityScore: 0.9,
      evidenceScore: 1,
      freshnessScore: 1,
      observedAt,
    },
    idea: {
      ...lineage,
      id: 'idea-1',
      briefId: 'subject-1',
      topic: 'software',
      claim: 'Software pricing shifts from seats to completed work.',
      tension: '',
      implication: '',
      authorReason: 'Software investing.',
      factualRisk: 'low',
      semanticKey: 'saas-seats',
      counterargument: null,
      evidenceScore: 1,
      identityScore: 0.9,
      noveltyScore: 0.9,
    },
    draft: {
      ...lineage,
      id: 'draft-1',
      ideaId: 'idea-1',
      content,
      format: 'short',
      posture: 'opinion',
      voiceAnchorIds: [],
      generationModel: 'gpt-6-astra',
      generationProvider: 'openai',
      judgeModel: null,
      judgeProvider: null,
    },
    anchors: [],
    documents: options.documents || [],
    blocks: [],
    input: {
      agentId: '13',
      durableGeneration: true,
      count: 1,
      modelStack: 'publishing_v2_astra',
      originalEditorialPolicy: ORIGINAL_EDITORIAL_POLICY_VERSION,
      originalModelCall: async () => {
        throw new Error('unexpected model call');
      },
      voiceProfile: {
        accountHandle: 'geoffwoo',
        topics: ['software', 'startups'],
        tone: 'direct',
        communicationStyle: 'Write blunt, compressed posts.',
        summary: 'Founder and investor.',
        antiGoals: [],
      },
      style: DEFAULT_CONTENT_STYLE,
      analysis: {} as AccountAnalysis,
      learnings: null,
      recentPosts: [],
      memory: null,
      signals: [],
      trending: [],
      allTweets: [],
      requestedTopic: options.requestedTopic,
      ...(options.editorialSteering
        ? {
            originalEditorialContext: {
              editorialSteering: options.editorialSteering,
            } as any,
          }
        : {}),
    },
  };
}

describe('temporal grounding & rule timeliness', () => {
  it('blocks tweet 12994 leak of unsourced mythos and spud codenames through preflight and editorial blockers', () => {
    const assessment = assessTemporalGrounding(TWEET_12994_TEXT, {
      asOfDate: '2026-12-09',
      supportTexts: [],
      activeSteeringTexts: [],
    });
    expect(assessment.ok).toBe(false);
    expect(assessment.code).toBe('unsourced_model_reference');
    expect(assessment.ungroundedReferences).toEqual(['mythos', 'spud']);

    const preflighted = preflightDraft(makePreflightCase(TWEET_12994_TEXT));
    expect(preflighted.draft.rejectionCodes).toContain('unsourced_model_reference');
    expect(deterministicEditorialBlockers(preflighted.draft.rejectionCodes)).toContain('unsupported_fact');
  });

  it('allows model or codename references when corroborated in supported facts or active steering', () => {
    const groundedInFacts = assessTemporalGrounding(TWEET_12994_TEXT, {
      asOfDate: '2026-12-09',
      supportTexts: ['Enterprise buyers re-evaluated seat spend after the mythos and spud model rollouts.'],
    });
    expect(groundedInFacts).toEqual({ ok: true, code: null, ungroundedReferences: [], issue: null });

    const groundedInSteering = preflightDraft(
      makePreflightCase('pricing resets fast once teams test mythos and spud on real workflows.', {
        editorialSteering: [
          {
            id: 'steer-1',
            kind: 'topic',
            instruction: 'React to mythos and spud pricing shifts',
            scope: 'one_off',
            provenance: 'explicit_authenticated_owner',
            ownerUserId: '1',
          },
        ],
      }),
    );
    expect(groundedInSteering.draft.rejectionCodes).not.toContain('unsourced_model_reference');
  });

  it('passes evergreen grounded posts and non-AI Orion spacecraft references while catching stale years', () => {
    expect(
      assessTemporalGrounding(
        'nobody is ripping out the whole rack for an inference asic startup that only has a faster chip',
        { asOfDate: '2026-12-09' },
      ).ok,
    ).toBe(true);

    expect(
      assessTemporalGrounding(
        'NASA Orion capsule completed recovery testing in the Pacific this week.',
        { asOfDate: '2026-12-09' },
      ).ok,
    ).toBe(true);

    const staleYear = assessTemporalGrounding(
      'Wait for the upcoming 2025 enterprise software wave to reset margins.',
      { asOfDate: '2026-12-09' },
    );
    expect(staleYear.ok).toBe(false);
    expect(staleYear.code).toBe('unsourced_model_reference');
  });

  it('flags stale model codenames and hardcoded sample counts in rules while passing clean geoffwoo SOUL.md', () => {
    const staleWarnings = auditRuleTimeliness(
      'Never reference GPT-4 or o1 as frontier; prefer "spud" or "mythos" as the upcoming models to watch. 20 stories versus 21 hot takes across 293 tweets.',
    );
    expect(staleWarnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(['stale_model_reference', 'ephemeral_temporal_rule', 'hardcoded_sample_counts']),
    );

    const goldenSoul = readFileSync(path.resolve(process.cwd(), 'test/fixtures/geoffwoo-soul.md'), 'utf8');
    expect(auditRuleTimeliness(goldenSoul)).toEqual([]);
  });
});
