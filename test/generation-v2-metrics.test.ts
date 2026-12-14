import { describe, expect, it } from 'vitest';
import { buildGenerationV2Metrics } from '@/lib/generation-v2-metrics';
import type { DraftCandidate, GenerationRunTrace, LearningSignal, Tweet, TweetPerformance, VoiceCorpusSnapshot } from '@/lib/types';
import { PUBLISHING_V2_QUALITY_POLICY_VERSION } from '@/lib/publishing-quality-policy';

const now = new Date('2026-08-01T12:00:00.000Z');

function signal(tweetId: string, signalType: LearningSignal['signalType'], createdAt: string, metadata = {}) {
  return {
    id: `${tweetId}-${signalType}`,
    agentId: 'agent-1',
    tweetId,
    signalType,
    surface: 'queue',
    rewardDelta: signalType.startsWith('deleted') ? -0.75 : 0.8,
    createdAt,
    metadata: { pipelineVersion: 'v2', ...metadata },
  } as LearningSignal;
}

describe('Generation V2 metrics', () => {
  it('keeps real decisions, including those followed by refreshes, and excludes suspected removals', () => {
    const before = '2026-07-29T12:00:00.000Z';
    const after = '2026-07-30T12:00:00.000Z';
    const signals = [
      signal('kept', 'approved_without_edit', before),
      signal('kept', 'deleted_from_queue', after, { softArchive: true }),
      signal('posted', 'edited_before_queue', before, { evidenceCategory: 'selection' }),
      signal('posted', 'x_post_succeeded', after),
      signal('owner', 'deleted_from_queue', before, { feedbackReasonCode: 'bad_premise' }),
      signal('owner', 'deleted_from_queue', after, { evidenceCategory: 'operational' }),
      { ...signal('missing', 'deleted_from_x', after), inferred: true },
      { ...signal('removed', 'deleted_from_x', after, { verifiedRemoval: true }), inferred: true },
      ...Array.from({ length: 30 }, (_, index) => signal(String(index), 'deleted_from_queue', after, { softArchive: true })),
    ];
    const report = buildGenerationV2Metrics({ runs: [], ideas: [], drafts: [], tweets: [], signals, performance: [], now });
    expect(report.sample.terminalQueueDecisions).toBe(4);
    expect(report.gates.acceptanceSampleReady).toBe(false);
    expect(report.quality).toMatchObject({ cleanAcceptance: .5, userDeleteRate: .5, editRate: 0 });
    expect(report.quality.deleteReasons).toEqual({ bad_premise: 1, unclassified: 1 });
    expect(signals).toHaveLength(38);
  });

  it('reports no acceptance or deletion rate for a refresh-only window', () => {
    const report = buildGenerationV2Metrics({ runs: [], ideas: [], drafts: [], tweets: [], performance: [], now,
      signals: [signal('archived', 'deleted_from_queue', now.toISOString(), { softArchive: true })] });
    expect(report.sample.terminalQueueDecisions).toBe(0);
    expect(report.quality).toMatchObject({ cleanAcceptance: null, userDeleteRate: null, editRate: null });
    expect(report.quality.deleteReasons).toEqual({});
  });

  it('computes clean acceptance from terminal content decisions and excludes technical delivery failures', () => {
    const run = {
      schemaVersion: 2,
      id: 'run-1',
      agentId: 'agent-1',
      pipelineVersion: 'v2',
      mode: 'live',
      surface: 'original',
      qualityPolicyVersion: 'publishing-v2-hard-gates-test',
      voiceCorpusVersion: 'voice-corpus-test',
      requestedCount: 2,
      sourceDocumentIds: ['source-1', 'source-2'],
      storyClusterIds: ['story-1'],
      ideaCandidateIds: [],
      draftCandidateIds: ['draft-1', 'draft-2'],
      selectedDraftIds: ['draft-1', 'draft-2'],
      stageCounts: {
        sourceDocuments: 4,
        qualifiedStories: 4,
        researchBriefs: 4,
        operatorBriefs: 0,
        briefs: 4,
        ideasGenerated: 12,
        briefsWithEligibleIdeas: 3,
        ideasSelected: 3,
        draftsGenerated: 6,
        draftsEligible: 6,
        ideasWithEligibleDrafts: 2,
        draftsSelected: 2,
      },
      rejectionCounts: { recent_semantic_repeat: 1 },
      modelCalls: [{
        stage: 'idea_generation',
        provider: 'openai',
        model: 'test',
        inputTokens: 100,
        outputTokens: 50,
        estimatedCostUsd: 0.01,
        durationMs: 1000,
        succeeded: true,
        error: null,
        fallbackAttempts: [{
          provider: 'anthropic',
          model: 'fallback-test',
          reason: 'empty_text',
          stopReason: 'max_tokens',
          statusCode: null,
          errorType: null,
          inputTokens: 20,
          outputTokens: 5,
          estimatedCostUsd: 0.002,
          durationMs: 250,
        }],
      }],
      totalInputTokens: 120,
      totalOutputTokens: 55,
      estimatedCostUsd: 0.012,
      startedAt: '2026-07-30T10:00:00.000Z',
      completedAt: '2026-07-30T10:00:02.000Z',
      durationMs: 2000,
      status: 'completed',
      error: null,
    } satisfies GenerationRunTrace;
    const tweets = [{ id: 'tweet-1', pipelineVersion: 'v2', draftCandidateId: 'draft-1' }, { id: 'tweet-2', pipelineVersion: 'v2', draftCandidateId: 'draft-2' }] as Tweet[];
    const drafts = [
      { id: 'draft-1', generationRunId: 'run-1', status: 'posted' },
      { id: 'draft-2', generationRunId: 'run-1', status: 'deleted' },
    ] as DraftCandidate[];
    const signals = [
      signal('tweet-1', 'approved_without_edit', '2026-07-30T10:05:00.000Z'),
      signal('tweet-1', 'x_post_succeeded', '2026-07-30T11:00:00.000Z'),
      signal('tweet-2', 'deleted_from_queue', '2026-07-30T10:06:00.000Z', { feedbackReasonCode: 'bad_premise' }),
      signal('tweet-3', 'x_post_rejected', '2026-07-30T10:07:00.000Z', { errorClass: 'technical' }),
    ];
    const performance = [{
      tweetId: 'tweet-1',
      xTweetId: 'x-1',
      postedAt: '2026-07-30T11:00:00.000Z',
      checkedAt: '2026-07-31T12:00:00.000Z',
      performanceCheckpoint: 'full_24h',
      impressions: 1800,
      likes: 12,
    }] as TweetPerformance[];
    const previewRun = {
      ...run,
      id: 'run-preview',
      mode: 'preview',
      stageCounts: { sourceDocuments: 100, qualifiedStories: 100, researchBriefs: 100, briefs: 100 },
    } satisfies GenerationRunTrace;

    const report = buildGenerationV2Metrics({ runs: [run, previewRun], ideas: [], drafts, tweets, signals, performance, now });

    expect(report.conversions).toMatchObject({
      researchBriefsPerRun: 4,
      sourceDocumentsAvailablePerRun: 4,
      qualifiedStoriesAvailablePerRun: 4,
      briefToIdea: 0.75,
      ideaToDraft: 0.6667,
      draftToQueue: 0.3333,
      runsWithSelectionRate: 1,
      selectedDraftsPerRun: 2,
    });
    expect(report.quality).toMatchObject({
      cleanAcceptance: 0.5,
      userDeleteRate: 0.5,
      factualIncidentCount: 0,
      policyIncidentCount: 0,
      deleteReasons: { bad_premise: 1 },
    });
    expect(report.performance).toMatchObject({ medianImpressions: 1800, medianLikes: 12 });
    expect(report.compute).toMatchObject({
      modelCalls: 1,
      providerAttempts: 2,
      fallbackAttempts: 1,
      totalInputTokens: 120,
      totalOutputTokens: 55,
      estimatedCostUsd: 0.012,
      averageRunLatencyMs: 2000,
      modelCallsPerSelectedDraft: 0.5,
      inputTokensPerSelectedDraft: 60,
      outputTokensPerSelectedDraft: 27.5,
    });
    expect(report.sample.runs).toBe(1);
    expect(report.lineage[0]).toMatchObject({
      generationRunId: 'run-1',
      mode: 'live',
      surface: 'original',
      qualityPolicyVersion: 'publishing-v2-hard-gates-test',
      voiceCorpusVersion: 'voice-corpus-test',
      storyClusterIds: ['story-1'],
    });
  });

  it('derives rolling operator baselines from the corpus and scopes incidents to the active policy', () => {
    const currentTweet = {
      id: 'tweet-current',
      pipelineVersion: 'v2',
      qualityPolicyVersion: PUBLISHING_V2_QUALITY_POLICY_VERSION,
    } as Tweet;
    const oldTweet = {
      id: 'tweet-old',
      pipelineVersion: 'v2',
      qualityPolicyVersion: 'publishing-v2-hard-gates-old',
    } as Tweet;
    const operatorPerformance = {
      tweetId: '',
      xTweetId: 'operator-x-1',
      source: 'timeline',
      content: 'native operator post',
      postedAt: '2026-07-28T00:00:00.000Z',
      checkedAt: '2026-07-29T01:00:00.000Z',
      performanceCheckpoint: 'full_24h',
      impressions: 5000,
      likes: 40,
      hasMedia: false,
      isTextComplete: true,
    } as TweetPerformance;
    const currentPerformance = {
      ...operatorPerformance,
      tweetId: 'tweet-current',
      xTweetId: 'current-x-1',
      source: 'autopilot',
      content: 'current generated post',
      impressions: 3000,
      likes: 20,
    } as TweetPerformance;
    const voiceCorpus = {
      entries: [{
        xTweetId: 'operator-x-1',
        provenance: 'timeline_unmatched',
        authorshipConfidence: 0.82,
        dispositions: ['topic_signal', 'diction_anchor'],
      }],
    } as VoiceCorpusSnapshot;
    const signals = [
      signal('tweet-current', 'x_post_rejected', '2026-07-30T10:00:00.000Z', {
        qualityPolicyVersion: PUBLISHING_V2_QUALITY_POLICY_VERSION,
        feedbackReasonCode: 'factual_risk',
      }),
      signal('tweet-old', 'x_post_rejected', '2026-07-29T10:00:00.000Z', {
        qualityPolicyVersion: 'publishing-v2-hard-gates-old',
        feedbackReasonCode: 'factual_risk',
      }),
    ];

    const report = buildGenerationV2Metrics({
      runs: [],
      ideas: [],
      drafts: [],
      tweets: [currentTweet, oldTweet],
      signals,
      performance: [operatorPerformance, currentPerformance],
      voiceCorpus,
      now,
    });

    expect(report.sample).toMatchObject({ rollingOperatorPosts: 1, currentPolicyMaturePosts: 1 });
    expect(report.quality).toMatchObject({
      historicalFactualIncidentCount: 2,
      currentPolicyFactualIncidentCount: 1,
    });
    expect(report.performance).toMatchObject({
      rollingOperatorMedianImpressions: 5000,
      rollingOperatorMedianLikes: 40,
      currentPolicyMedianImpressions: 3000,
      currentPolicyMedianLikes: 20,
    });
    expect(report.gates.incidentFree).toBe(false);
  });
});
