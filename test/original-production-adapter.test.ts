import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateOriginalProduction, rankOriginalPremises, validateOriginalSubjects } from '@/lib/original-production-adapter';
import { runOriginalProduction } from '@/lib/original-production';
import { AiBudgetError } from '@/lib/ai-budget';
import { acknowledgeGenerationQueue, claimGenerationJob, GenerationJobSession, getGenerationJob } from '@/lib/generation-job';
import { createTweet, getGenerationRuns, getDraftCandidates, getLearningSignals, mutateAiOperationalState, upsertDraftCandidates, upsertSourceDocuments } from '@/lib/kv-storage';
import { ORIGINAL_PAID_RECOVERY_KEY, type OriginalPaidRecovery } from '@/lib/original-paid-recovery';
import { ORIGINAL_EDITORIAL_CONTEXT_VERSION } from '@/lib/original-editorial-context';
import { editorialRejectionCodes } from '@/lib/candidate-disposition';
import { getGeneratedPublishIssue } from '@/lib/generation-origin';
import { createOriginalAssessmentReceipt } from '@/lib/original-assessment-receipt';
import { getPublishingV2AutopostQualityMargin, getPublishingV2FinalCriticVersion, getPublishingV2QualityPolicyVersion } from '@/lib/publishing-quality-policy';
import type { GenerateTextOptions } from '@/lib/ai';
import { generateTweetBatchV2, type GenerateTweetBatchV2Input, type GenerationBriefV2 } from '@/lib/generation-v2';
import type { SourceDocument, TweetPerformance } from '@/lib/types';
import { buildBanditPolicy } from '@/lib/bandit';
import { ORIGINAL_EDITORIAL_POLICY_VERSION, ORIGINAL_EDITORIAL_CRITIC_VERSION } from '@/lib/original-editorial-policy';
import { EDITORIAL_DIMENSIONS } from '@/lib/editorial-contract';
import { saveEditorialSteering, getEditorialSteering } from '@/lib/editorial-steering';
import * as comparisonStore from '@/lib/editorial-comparison';
import * as steeringStore from '@/lib/editorial-steering';
import * as storageStore from '@/lib/kv-storage';
import * as owner from '@/lib/owner-authorship';
import * as generation from '@/lib/generation-v2';
import { compactOriginalRepetitionContext } from '@/lib/original-repetition';
import * as editorialContextStore from '@/lib/original-editorial-context';
import { AUTHORED_VOICE_POLICY_VERSION } from '@/lib/authored-voice-policy';

const harness = vi.hoisted(() => ({
  generate: vi.fn(), finalOverall: .99, malformed: false, copyVerdict: 'clear', firstCopyUncertain: false,
  rejectAllPreflight: false, rejectSecondaryIdeas: false, preflightCalls: [] as any[], normalizationCalls: [] as any[], changePublicMove: false,
  normalizedIdPrefix: 'idea', briefRequests: [] as Array<string | undefined>, blockedTopic: '', network: false,
  repetitionInputs: [] as any[], topicLearningInputs: [] as any[],
  anchors: [
    { id: 'anchor-a', content: 'coffee outside. walking home.', topic: 'health' },
    { id: 'anchor-b', content: 'the little kitchen table is plenty.', topic: 'health' },
    { id: 'anchor-c', content: 'give me a paperback and an empty train.', topic: 'health' },
  ],
}));
vi.mock('@/lib/ai', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/ai')>(),
  generateText: harness.generate,
}));
vi.mock('@/lib/account-taste', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/account-taste')>(),
  // Isolate orchestration from the heuristic voice detector. The actual final
  // model parser, weighted decision policy and publication lineage stay real.
  assessAccountTaste: () => ({ nativeVoiceScore: .99, casualStartupScore: .99, stiffnessRisk: 0,
    cringeRisk: 0, truthfulnessRisk: 0, technicalCredibilityScore: .99, voiceDriftRisk: 0,
    statusTextureRisk: 0, generatedPatternRisk: 0, sourceCopyRisk: 0 }),
}));
vi.mock('@/lib/generation-v2', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/generation-v2')>();
  return {
    ...actual,
    buildGenerationBriefsV2: (options: any) => {
      harness.briefRequests.push(options.requestedTopic);
      harness.topicLearningInputs.push(structuredClone(options.topicOutcomeLearning));
      if (options.requestedTopic && options.requestedTopic === harness.blockedTopic) return [];
      return [{ id: options.requestedTopic ? `subject-${options.requestedTopic}` : 'subject-health', topic: options.requestedTopic || 'health', title: options.requestedTopic || 'An ordinary evening',
      summary: 'A subjective view about a quiet evening.', authorOpportunity: 'A short personal preference without invented experience.',
      personalTopicSignals: ['paperback:train'], personalTopicSignalPremises: ['Private original premise about my commute.'],
      sourceLane: harness.network ? 'trend_aligned_exploit' : 'manual_core_exploit', evidenceMode: 'operator_opinion', evidence: [], evidenceIds: [],
      sourceDocumentIds: [], qualifiedClaimIds: [], storyClusterId: null, trendTopicId: harness.network ? 'network-health' : null, networkTopicId: harness.network ? 'network-health' : null,
      trendHeadline: null, sourceBrief: 'Subjective preference, no event evidence.', identityScore: .9,
      evidenceScore: 1, freshnessScore: 1 }]; },
    prioritizeCurrentInterestBriefsV2: (briefs: unknown[]) => briefs,
    collectOperatorAnchors: () => harness.anchors,
    normalizeIdeaCandidatesV2: (options: any) => {
      harness.normalizationCalls.push(options);
      const { raw, agentId, runId, now } = options;
      return raw.map((row: any, index: number) => ({
      ...row, schemaVersion: 2, id: `${harness.normalizedIdPrefix}-${index}`, agentId, generationRunId: runId, surface: options.surface,
      publicMove: row.publicMove + (harness.changePublicMove ? ' changed premise' : ''),
      topic: 'health', storyClusterId: null, claim: row.publicMove, tension: '', implication: '',
      authorReason: 'A worthwhile preference.', factualRisk: 'low', semanticKey: `idea-${index}`,
      noveltyScore: .99, evidenceScore: 1, identityScore: .99, judgeScore: null,
      status: harness.rejectSecondaryIdeas && index > 0 ? 'rejected' : 'generated', rejectionCodes: [], createdAt: now, updatedAt: now,
    })); },
    preflightDraft: ({ draft, idea, brief, documents, anchors, input, blocks }: any) => {
      harness.preflightCalls.push({ draft: structuredClone(draft), allTweets: input.allTweets, blocks });
      if (harness.rejectAllPreflight) { draft.status = 'rejected'; draft.rejectionCodes = ['final_source_copy_risk']; }
      return { draft, idea, brief, sourceDocuments: documents, anchors };
    },
    qualifyOriginalDrafts: (options: any) => {
      harness.repetitionInputs.push(structuredClone(options.input.originalRepetitionContext));
      return actual.qualifyOriginalDrafts(options);
    },
  };
});

beforeEach(() => {
  harness.generate.mockReset(); harness.finalOverall = .99; harness.malformed = false; harness.copyVerdict = 'clear'; harness.firstCopyUncertain = false;
  harness.rejectAllPreflight = false; harness.rejectSecondaryIdeas = false; harness.preflightCalls = []; harness.normalizationCalls = []; harness.changePublicMove = false;
  harness.normalizedIdPrefix = 'idea'; harness.briefRequests = []; harness.blockedTopic = ''; harness.network = false;
  harness.repetitionInputs = []; harness.topicLearningInputs = [];
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    const payload = JSON.parse(options.prompt);
    let text: string;
    if (options.task === 'idea_generation') {
      text = JSON.stringify({ ideas: payload.subjects.flatMap((subject: any) => [
        'i would take a quiet dinner over another standing reception.',
        'an evening with no plans sounds pretty good to me.',
        'my ideal weekend has a little room to change my mind.',
      ].map((publicMove, index) => ({ briefId: subject.briefId, publicMove,
        contentMode: subject.context.contentMode || payload.sharedContext.contentMode, evidenceIds: [], supportingReasoning: null, rankScore: 1 - index * .1 }))) });
    } else if (options.task === 'tweet_writing') {
      text = JSON.stringify({ drafts: [
        'a quiet dinner sounds good to me.',
        'i would take the quiet dinner.',
        'the dinner without a guest list, please.',
      ].map(content => ({ ideaId: payload.idea.id, content, format: 'short_punch', posture: 'opinion' })) });
    } else if (options.task === 'copy_judgment') {
      text = (options.jsonSchema as any)?.properties.assessments ? JSON.stringify({ assessments: payload.candidates.map((candidate: any) => ({
        id: candidate.id, ...(payload.repetitionContext ? { repetition: { verdict: 'fresh', matchedTweetIds: [], explanation: 'A distinct preference.' } } : {}),
        assessment: { editorialScore: harness.finalOverall, explanation: 'A concrete short preference in ordinary words.',
          hardBlockers: harness.copyVerdict === 'block' ? ['substantive_duplicate'] : [], diagnostics: [],
          dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(dimension => [dimension, { score: .9, explanation: 'Natural and specific.' }])) },
      })) }) : harness.malformed ? JSON.stringify({ ranking: [], scores: [] }) : JSON.stringify({
        ranking: payload.candidates.map((candidate: any) => candidate.id),
        scores: payload.candidates.map((candidate: any, index: number) => ({ id: candidate.id,
          overall: harness.finalOverall, voiceFit: .99, operatorPlausibility: .99,
          frontierLead: 1, aiBullishness: 1, trajectoryConviction: 1, forecastGrounding: 1,
          exponentialIntuition: 1, cringeRisk: 0, insight: .99, specificity: .99,
          factualSafety: .99, clarity: .99, novelty: .99, manualAnchorReskinRisk: 0,
          diagnosis: 'A concrete short preference in ordinary words.',
          sourceCopyAssessment: { verdict: harness.firstCopyUncertain && index === 0 ? 'uncertain' : harness.copyVerdict,
            explanation: harness.firstCopyUncertain && index === 0 ? 'The source relationship remains uncertain for this variant.' : 'The phrasing and thought are independent of the comparison sources.' },
        })),
      });
    } else throw new Error(`Unexpected extra paid stage: ${options.task}`);
    return { text, stopReason: 'stop', provider: 'openai', model: 'gpt-6-astra', inputTokens: 50, outputTokens: 50 };
  });
});

async function setup(agentId = `original-adapter-${crypto.randomUUID()}`): Promise<GenerateTweetBatchV2Input> {
  if (agentId === '13') {
    // Continuous-only cases own their active job and canary. Prior cases may
    // leave a live lease; never let this fixture resume another test's work.
    await mutateAiOperationalState(agentId, 'generation-job', () => ({ value: null, result: undefined }));
    await mutateAiOperationalState(agentId, 'generation-canary', () => ({ value: null, result: undefined }));
  }
  return {
    agentId, count: 1, modelStack: 'publishing_v2_astra', mode: 'live', durableGeneration: true,
    voiceProfile: { accountHandle: 'geoffwoo', tone: 'casual', topics: ['health'], antiGoals: [],
      communicationStyle: 'short ordinary words', summary: 'A founder who cares about health.' },
    allTweets: [], recentPosts: [], trending: [], signals: [], memory: null,
    style: { autonomyMode: 'balanced', trendMixTarget: 25, banditPolicy: null } as any,
    analysis: {} as any,
    learnings: { voiceCorpus: { active: true, snapshotId: 'voice-corpus-test', minimumAnchorCount: 3 },
      operatorVoiceReference: { pinnedExamples: harness.anchors.map(anchor => ({ content: anchor.content,
        xTweetId: anchor.id, topic: anchor.topic, authorshipProvenance: 'operator_composed',
        voiceCorpusDispositions: ['diction_anchor'] })), startupRegisterExamples: [], bestPerformers: [] } } as any,
    entitlement: { eligible: true, source: 'agent_exemption' } as any,
    jobSession: new GenerationJobSession(agentId, (await claimGenerationJob(agentId, {},
      agentId === '13' ? `adapter-test-policy-${crypto.randomUUID()}` : 'adapter-test-policy'))!),
  };
}

async function setupPaidRecovery(keepReserves = true) {
  const input = await setup();
  input.spendContext = { agentId: input.agentId, operation: 'generation', runId: input.jobSession!.job.id,
    campaignId: 'original-campaign', campaignLimitUsd: 6 };
  harness.rejectAllPreflight = true;
  expect(await generateOriginalProduction(input)).toEqual([]);
  expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing']);
  await input.jobSession!.finish([], 'quality_empty');
  const originalJob = structuredClone(input.jobSession!.job);
  const reclaimed = (await claimGenerationJob(input.agentId, {}, 'fixed-preflight-policy', Date.now(), () => true))!;
  input.jobSession = new GenerationJobSession(input.agentId, reclaimed);
  if (!keepReserves) await input.jobSession.write(job => {
    const recovery = job.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery;
    return { ...job, checkpoints: { ...job.checkpoints, [ORIGINAL_PAID_RECOVERY_KEY]: {
      ...recovery, ideas: recovery.ideas.filter(idea => recovery.entries.some(entry => entry.idea.id === idea.id)),
    } } };
  });
  const recovery = input.jobSession.job.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery;
  harness.rejectAllPreflight = false; harness.generate.mockClear(); harness.preflightCalls = []; harness.normalizationCalls = [];
  return { input, originalJob, recovery };
}

async function persistRecoveryFixture(input: GenerateTweetBatchV2Input, recovery: OriginalPaidRecovery) {
  const frozenContext = structuredClone(input.jobSession!.job.checkpoints.context);
  await input.jobSession!.write(job => ({ ...job, checkpoints: { ...job.checkpoints,
    context: frozenContext, [ORIGINAL_PAID_RECOVERY_KEY]: structuredClone(recovery) } }));
}

describe('production original adapter', () => {
  it('freezes outcome learning before subject selection and replays paid work without refreshing it', async () => {
    const history = vi.spyOn(storageStore, 'getPerformanceHistory').mockResolvedValue([]);
    try {
      const input = await setup();
      const first = await generateOriginalProduction(input);
      const frozen = structuredClone(input.jobSession!.job.checkpoints.topic_outcome_learning);
      expect(frozen).toMatchObject({ baseline: { postCount: 0 }, topics: [] });
      expect(harness.topicLearningInputs).toHaveLength(1);
      expect(harness.topicLearningInputs[0]).toEqual(frozen);
      history.mockRejectedValue(new Error('later analytics outage'));
      const recovered = new GenerationJobSession(input.agentId, (await getGenerationJob(input.agentId))!);
      expect(await generateOriginalProduction({ ...input, jobSession: recovered })).toEqual(first);
      expect(recovered.job.checkpoints.topic_outcome_learning).toEqual(frozen);
      expect(history).toHaveBeenCalledTimes(1);
      expect(harness.generate).toHaveBeenCalledTimes(3);
    } finally { history.mockRestore(); }
  });

  it('puts comparable outcomes for the selected topic into the paid writing flow without past copy or extra calls', async () => {
    const input = await setup();
    const postedAt = new Date(Date.now() - 2 * 86400000).toISOString();
    const checkedAt = new Date(Date.now() - 86400000).toISOString();
    const tweets = await Promise.all(Array.from({ length: 6 }, (_, index) => createTweet({
      agentId: input.agentId, type: 'original', status: 'posted', topic: 'health', xTweetId: `999000000000000${index}`,
      scheduledAt: null, quoteTweetId: null, quoteTweetAuthor: null, format: 'observation',
      content: index < 3 ? `Who wants the kitchen shift ${index}?` : `The kitchen has a different layout every week ${index}.`,
    })));
    const published = tweets.map(tweet => ({ ...tweet, postedAt }));
    const tweetRead = vi.spyOn(storageStore, 'getTweets').mockResolvedValue(published);
    const history = vi.spyOn(storageStore, 'getPerformanceHistory').mockResolvedValue(published.map((tweet, index) => ({
      tweetId: tweet.id, xTweetId: tweet.xTweetId!, content: tweet.content, topic: 'health', format: 'observation',
      source: 'manual', checkedAt, postedAt, likes: 10, retweets: index < 3 ? 5 : 1, impressions: 1000,
      replies: 0, engagementRate: 2, wasViral: false,
    })));
    try {
      expect(await generateOriginalProduction(input)).toHaveLength(1);
      const [ideation, writing, judging] = harness.generate.mock.calls.map(([options]) => JSON.parse(options.prompt));
      expect(harness.generate).toHaveBeenCalledTimes(3);
      const hints = writing.context.spreadEvidence;
      expect(hints).toHaveLength(1);
      expect(hints[0].withShape).toEqual({ posts: 3, medianRepostsPer1000Impressions: 5 });
      expect(ideation.sharedContext.spreadEvidence).toEqual(hints);
      expect(judging.originalEditorialContext.spreadEvidence).toEqual(hints);
      expect(JSON.stringify(hints)).not.toMatch(/kitchen|spread-comparison/);
      const [subject] = input.jobSession!.job.checkpoints.subjects_ready as any[];
      expect(subject.editorialContext.spreadEvidence[0].id).toMatch(/^spread-comparison:/);
    } finally { tweetRead.mockRestore(); history.mockRestore(); }
  });

  it('freezes audience evidence on the scheduled path and tags the selected writing without buying a second decision', async () => {
    const input = await setup('13');
    const now = input.jobSession!.job.createdAt;
    const history = Array.from({ length: 15 }, (_, i) => ({
      agentId: '13', xTweetId: String(10000 + i), tweetId: i < 5 ? '' : 'draft-' + i,
      source: i < 5 ? 'timeline' : 'autopilot', postedAt: new Date(now - 86_400_000 * 4).toISOString(),
      checkedAt: new Date(now - 86_400_000 * 4 + 66_000_000).toISOString(),
      topic: 'health', content: i < 5 ? 'My morning workout ends on floor ' + i + ' of the parking garage.'
        : 'A tradeoff between lettuce delivery and a long bus ride ' + i,
      format: 'short', hasMedia: false, isTextComplete: true,
      likes: i < 5 ? 50 : 8, impressions: i < 5 ? 3000 : 1600, profileClicks: i < 5 ? 31 : 4,
      replies: 1, retweets: 1, engagementRate: 1, wasViral: false,
      authorshipProvenance: i < 5 ? 'attested_owner_external' : 'known_clawfable_generated',
    } as TweetPerformance));
    const spies = [
      vi.spyOn(storageStore, 'getTweets').mockResolvedValue(history.slice(5).map(r => ({
        ...r, id: r.tweetId, status: 'posted', type: 'original', contentProvenance: 'generated_v2',
      } as any))),
      vi.spyOn(storageStore, 'getPerformanceHistory').mockResolvedValue(history),
      vi.spyOn(owner, 'getOwnerAuthorshipAttestation').mockResolvedValue({ id: 'auth', agentId: '13',
        scope: 'posts_published_outside_clawfable', statement: 'Mine', recordedAt: history[0].postedAt, source: 'explicit_owner_statement' }),
      vi.spyOn(storageStore, 'getVoiceCorpusSnapshot').mockResolvedValue({ agentId: '13', active: true,
        snapshotId: 'writing-study', entries: history.slice(0, 5).map(r => ({
          ...r, provenance: r.authorshipProvenance, dictionAuthorshipAttestationId: 'auth', dispositions: ['diction_anchor'],
        })) } as any),
    ];
    try {
      const [winner] = await generateOriginalProduction(input);
      expect(winner.promptVariant).toBe('owner-outcomes-1');
      expect(winner.qualityPolicyVersion).toBe(ORIGINAL_EDITORIAL_POLICY_VERSION);
      expect(winner.assessmentReceipt?.editorialDecision?.threshold).toBe(.75);
      const [subject] = input.jobSession!.job.checkpoints.subjects_ready as any[];
      const study = subject.editorialContext.audienceLearning;
      expect(study.evidenceIds).toHaveLength(15);
      expect(['control-v1','decision-v1']).toContain(study.decisionTrial);
      const outcomes = await storageStore.getGenerationOutcomeEvents('13', 50);
      expect(outcomes.find(row => row.id === input.jobSession!.job.id + ':terminal')?.metadata.decisionTrial)
        .toBe(study.decisionTrial);
      const [ideate, write, judge] = harness.generate.mock.calls.map(([request]) => JSON.parse(request.prompt));
      expect(write.context.audienceLearning).toEqual(ideate.sharedContext.audienceLearning);
      expect(judge.originalEditorialContext.audienceLearning).toEqual(write.context.audienceLearning);
      expect(write.context.voiceExamples[write.context.audienceLearning.ownerExampleIndex])
        .toBe(history.find(r => r.xTweetId === study.ownerExampleId)?.content);
      history.splice(0);
      expect((await generateOriginalProduction(input))[0].promptVariant).toBe('owner-outcomes-1');
      expect(harness.generate).toHaveBeenCalledTimes(3);
    } finally {
      spies.forEach(s => s.mockRestore());
      await mutateAiOperationalState('13', 'generation-job', () => ({ value: null, result: undefined }));
    }
  });

  it('records unavailable optional topic learning and keeps the three-stage worker running', async () => {
    const history = vi.spyOn(storageStore, 'getPerformanceHistory').mockRejectedValue(new Error('analytics unavailable'));
    try {
      const input = await setup();
      expect(await generateOriginalProduction(input)).toHaveLength(1);
      expect(input.jobSession!.job.checkpoints.topicOutcomeLearningUnavailable).toBe(true);
      expect(input.jobSession!.job.checkpoints.topic_outcome_learning).toBeNull();
      expect(harness.topicLearningInputs).toEqual([null]);
      expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    } finally { history.mockRestore(); }
  });

  it('runs exactly ideation, writing and the unchanged final judge, with reusable paid checkpoints', async () => {
    const input = await setup();
    const result = await generateOriginalProduction(input);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    expect(result).toHaveLength(1);
    expect(harness.generate.mock.calls[0][0]).toMatchObject({ modelStack: 'publishing_v2_astra',
      openAiReasoningEffort: 'medium', timeoutMs: 120_000, maxTokens: 2200 });
    expect(harness.generate.mock.calls[1][0]).not.toHaveProperty('openAiReasoningEffort');
    const judgeCall = harness.generate.mock.calls[2][0];
    expect(JSON.parse(judgeCall.prompt).activeAutopostQualityMargin).toBe(getPublishingV2AutopostQualityMargin('geoffwoo'));
    expect(judgeCall.system).toContain('frontierLead');
    expect(JSON.parse(judgeCall.prompt).originalEditorialContext).toEqual(JSON.parse(harness.generate.mock.calls[1][0].prompt).context);
    expect(JSON.parse(judgeCall.prompt).learnedEditorialStrategy).toBeUndefined();
    expect(judgeCall.jsonSchema.properties.scores.items.required).not.toContain('repairDecision');
    expect(judgeCall.jsonSchema.properties.scores.items.required).toContain('sourceCopyAssessment');
    expect(result[0]).toMatchObject({ pipelineVersion: 'v2', contentProvenance: 'generated_v2',
      qualityPolicyVersion: getPublishingV2QualityPolicyVersion('original', 'geoffwoo'),
      finalCriticVersion: getPublishingV2FinalCriticVersion('original', 'geoffwoo'),
      finalCriticProvider: 'openai', finalCriticModel: 'gpt-6-astra', finalCriticVerdict: 'allow',
      voiceCorpusVersion: 'voice-corpus-test' });
    expect(getGeneratedPublishIssue(result[0], { accountHandle: 'geoffwoo' })).toBeNull();
    expect(result[0].finalCriticScores?.qualityMargin).toBeGreaterThanOrEqual(.87);
    const trace = (await getGenerationRuns(input.agentId, 1))[0];
    expect(trace.stageCounts).toMatchObject({ ideaGenerationCalls: 1, ideaJudgmentCalls: 0, writingCalls: 1, finalJudgmentCalls: 1 });
    expect(input.jobSession!.job.checkpoints.reserveIdeas).toHaveLength(2);
    const recovered = new GenerationJobSession(input.agentId, (await getGenerationJob(input.agentId))!);
    expect(await generateOriginalProduction({ ...input, jobSession: recovered })).toEqual(result);
    expect(harness.generate).toHaveBeenCalledTimes(3);
  });

  it('integrates with the durable wrapper receipt and rejects copy changed after assessment', async () => {
    const input = await setup();
    input.allTweets = [{ id: 'obsolete-wrapper-snapshot', content: 'unused historical snapshot',
      type: 'original', status: 'posted' } as any];
    const result = await generateTweetBatchV2({ ...input, agentId: '13', jobSession: undefined });
    expect(result).toHaveLength(1);
    const [ideation, writing, final] = harness.generate.mock.calls.map(([request]) => JSON.parse(request.prompt));
    expect(ideation.subjects[0].ideaCues).toEqual({ subjectCues: [['paperback', 'train']] });
    expect(ideation.sharedContext.groundedTakePolicy).toBe('grounded-take-1');
    expect(ideation.sharedContext.secondOrderAgiPolicy).toBe('second-order-agi-1');
    expect(writing.context.secondOrderAgiPolicy).toBe('second-order-agi-1');
    expect(final.originalEditorialContext.secondOrderAgiPolicy).toBe('second-order-agi-1');
    expect(harness.generate.mock.calls[0][0].system).toContain('second-order AGI bets');
    expect(harness.generate.mock.calls[1][0].system).toContain('downstream decision');
    expect(harness.generate.mock.calls[2][0].system).toContain('Strongly favor an original second-order AGI bet');
    expect(ideation.sharedContext.supportedFacts).toEqual([]);
    expect(writing.context.voiceExamples).toEqual(ideation.sharedContext.voiceExamples);
    expect(writing.idea).not.toHaveProperty('authorReason');
    for (const payload of [ideation, writing, final]) expect(JSON.stringify(payload)).not.toContain('Private original premise');
    for (const payload of [writing, final]) expect(payload).not.toHaveProperty('ideaCues');
    expect(result[0].assessmentReceipt).toMatchObject({
      policyVersion: ORIGINAL_EDITORIAL_POLICY_VERSION,
      criticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION,
      editorialDecision: { threshold: .75, assessment: { editorialScore: .99 } },
      evidence: [],
    });
    expect(Date.parse(result[0].assessmentReceipt!.validUntil!)).toBeGreaterThan(Date.now());
    expect(getGeneratedPublishIssue(result[0], { accountHandle: 'geoffwoo' })).toBeNull();
    expect(getGeneratedPublishIssue({ ...result[0], content: 'Changed after judgment.' }, { accountHandle: 'geoffwoo' }))
      .toContain('changed after assessment');
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    expect((await getGenerationRuns('13', 1))[0].qualityPolicyVersion).toBe(ORIGINAL_EDITORIAL_POLICY_VERSION);
    expect((await getGenerationJob('13'))!.input).toMatchObject({ allTweets: [], voiceProfile: input.voiceProfile });
  });

  it('keeps the paid request identical when unused snapshot history is removed on resume', async () => {
    const input = await setup('13');
    input.allTweets = [{ id: 'unused-snapshot', content: 'old snapshot text must not become model context',
      status: 'posted', type: 'original', xTweetId: '2110000000000000001' } as any];
    const live = await createTweet({ agentId: input.agentId, content: 'A current account-history entry.',
      type: 'original', status: 'posted', xTweetId: '2110000000000000002',
      postedAt: new Date(Date.now() - 1000).toISOString() } as any);
    const liveHistory = vi.spyOn(storageStore, 'getTweets').mockResolvedValue([live]);
    const { jobSession: originalSession, ...frozenInput } = input;
    await originalSession!.write(job => ({ ...job, input: frozenInput }));
    const successful = harness.generate.getMockImplementation()!;
    let pending = true;
    harness.generate.mockImplementation(async options => {
      if (options.task === 'copy_judgment' && pending) { pending = false; throw new Error('provider_pending'); }
      return successful(options);
    });
    try {
      await expect(generateOriginalProduction(input)).rejects.toThrow('provider_pending');
      expect(harness.preflightCalls.every(call => call.allTweets.map((tweet: any) => tweet.id).join() === live.id)).toBe(true);
      const frozenSubjects = structuredClone(originalSession!.job.checkpoints.subjects_ready);
      const paidBefore = Object.fromEntries(Object.entries(originalSession!.job.checkpoints)
        .filter(([key]) => key.startsWith('call:idea_generation:') || key.startsWith('call:tweet_writing:')));
      const firstJudge = harness.generate.mock.calls.find(([options]) => options.task === 'copy_judgment')![0];
      const next = (await claimGenerationJob(input.agentId, {}, originalSession!.job.policy,
        originalSession!.job.leaseUntil + 1, undefined,
        saved => ({ ...saved as GenerateTweetBatchV2Input, allTweets: [] })))!;
      expect(next.id).toBe(originalSession!.job.id);
      expect((next.input as GenerateTweetBatchV2Input).allTweets).toEqual([]);
      const resumed = new GenerationJobSession(input.agentId, next);
      const result = await generateOriginalProduction({ ...next.input as GenerateTweetBatchV2Input, jobSession: resumed });
      expect(result).toHaveLength(1);
      expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual([
        'idea_generation', 'tweet_writing', 'copy_judgment', 'copy_judgment',
      ]);
      const secondJudge = harness.generate.mock.calls.filter(([options]) => options.task === 'copy_judgment')[1][0];
      expect(secondJudge.prompt).toBe(firstJudge.prompt);
      expect(secondJudge.system).toBe(firstJudge.system);
      expect(secondJudge.jsonSchema).toEqual(firstJudge.jsonSchema);
      expect(secondJudge.spendContext?.requestKey).toBe(firstJudge.spendContext?.requestKey);
      expect(resumed.job.checkpoints.subjects_ready).toEqual(frozenSubjects);
      for (const [key, value] of Object.entries(paidBefore)) expect(resumed.job.checkpoints[key]).toEqual(value);
      const completed = new GenerationJobSession(input.agentId, (await getGenerationJob(input.agentId))!);
      expect(await generateOriginalProduction({ ...next.input as GenerateTweetBatchV2Input, jobSession: completed })).toEqual(result);
      expect(harness.generate).toHaveBeenCalledTimes(4);
    } finally { liveHistory.mockRestore(); }
  });

  it('migrates a legacy durable snapshot into the same original adapter while preserving history', async () => {
    const input = await setup();
    const { jobSession: _session, ...saved } = input;
    const historicalJob = { ...input.jobSession!.job, id: `legacy-${crypto.randomUUID()}`,
      input: { ...saved, agentId: '13' }, policy: 'previous-durable-policy', owner: null, leaseUntil: 0,
      status: 'deferred' as const, nextAttemptAt: 0, checkpoints: { legacyStageMarker: 'preserve-paid-history' } };
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: historicalJob, result: undefined }));
    const result = await generateTweetBatchV2({ ...saved, agentId: '13' });
    expect(result).toHaveLength(1);
    expect(result[0].assessmentReceipt?.editorialDecision?.policyVersion).toBe(ORIGINAL_EDITORIAL_POLICY_VERSION);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    const current = await getGenerationJob('13');
    expect(current?.id).toBe(historicalJob.id);
    expect(current?.checkpoints.legacyStageMarker).toBe('preserve-paid-history');
    expect(current?.checkpoints.originalProductionVersion).toBe('simple-original-5');
  });

  it('does not let lexical diagnostics bypass an explicit semantic copy rejection', async () => {
    const input = await setup(); harness.copyVerdict = 'block';
    expect(await generateOriginalProduction(input)).toEqual([]);
    expect(harness.generate).toHaveBeenCalledTimes(3);
    const stored = await getDraftCandidates(input.agentId);
    expect(stored.every(draft => draft.rejectionCodes.includes('source_copy'))).toBe(true);
  });

  it('retains paid drafts when substantive copying is uncertain rather than treating uncertainty as approval', async () => {
    const input = await setup(); harness.copyVerdict = 'uncertain';
    await expect(generateOriginalProduction(input)).rejects.toThrow('copy_judgment_failed');
    expect((await getDraftCandidates(input.agentId)).every(draft => draft.status === 'pending_assessment')).toBe(true);
    expect(input.jobSession!.job.checkpoints['assessed:idea-0']).toBeUndefined();
    expect(harness.generate).toHaveBeenCalledTimes(3);
  });

  it('selects a qualified sibling while retaining an uncertain variant without negative taste feedback', async () => {
    const input = await setup(); harness.firstCopyUncertain = true;
    const result = await generateOriginalProduction(input);
    expect(result).toHaveLength(1);
    expect(result[0].finalCriticScores?.sourceCopyAssessment?.verdict).toBe('clear');
    const judgedCandidates = JSON.parse(harness.generate.mock.calls[2][0].prompt).candidates;
    const uncertainId = judgedCandidates[0].id;
    expect(result[0].draftCandidateId).not.toBe(uncertainId);
    const stored = await getDraftCandidates(input.agentId);
    const pending = stored.find(draft => draft.id === uncertainId)!;
    expect(pending).toMatchObject({ status: 'pending_assessment', rejectionCodes: ['copy_judgment_failed'],
      judgeBreakdown: { sourceCopyAssessment: { verdict: 'uncertain' } } });
    expect(editorialRejectionCodes(pending.rejectionCodes)).toEqual([]);
    expect(stored.filter(draft => draft.status === 'selected')).toHaveLength(1);
    expect(stored.filter(draft => draft.status === 'reserve')).toHaveLength(1);
    expect(await getLearningSignals(input.agentId)).toEqual([]);
    expect((await getGenerationRuns(input.agentId, 1))[0].outcomeCode).toBe('completed');
    expect(input.jobSession!.job.checkpoints['assessed:idea-0']).toBeDefined();
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    const recovered = new GenerationJobSession(input.agentId, (await getGenerationJob(input.agentId))!);
    expect(await generateOriginalProduction({ ...input, jobSession: recovered })).toEqual(result);
    expect(harness.generate).toHaveBeenCalledTimes(3);
    expect((await getDraftCandidates(input.agentId)).find(draft => draft.id === uncertainId)?.status).toBe('pending_assessment');
  });

  it('preserves genuine editorial failure when the same variant also has an uncertain copy assessment', async () => {
    const input = await setup(); harness.firstCopyUncertain = true; harness.finalOverall = .1;
    expect(await generateOriginalProduction(input)).toEqual([]);
    const uncertainId = JSON.parse(harness.generate.mock.calls[2][0].prompt).candidates[0].id;
    const draft = (await getDraftCandidates(input.agentId)).find(candidate => candidate.id === uncertainId)!;
    expect(draft.status).toBe('rejected');
    expect(draft.rejectionCodes).toContain('copy_judgment_failed');
    expect(editorialRejectionCodes(draft.rejectionCodes)).toContain('copy_judge_low_quality');
    expect((await getGenerationRuns(input.agentId, 1))[0].outcomeCode).toBe('quality_empty');
    expect(harness.generate).toHaveBeenCalledTimes(3);
  });

  it('retains paid drafts as pending after malformed final judgment, with no rewrite or editorial rejection', async () => {
    const input = await setup(); harness.malformed = true;
    await expect(generateOriginalProduction(input)).rejects.toThrow('malformed_output');
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    const stored = await getDraftCandidates(input.agentId);
    expect(stored).toHaveLength(3);
    expect(stored.every(draft => draft.status === 'pending_assessment')).toBe(true);
    expect(input.jobSession!.job.checkpoints['assessed:idea-0']).toBeUndefined();
    expect(input.jobSession!.job.checkpoints['drafts_ready:idea-0']).toBeDefined();
    expect((await getGenerationRuns(input.agentId, 1))[0].outcomeCode).toBe('malformed_output');
  });

  it('does not purchase stages while the voice corpus is inactive', async () => {
    const input = await setup(); input.learnings!.voiceCorpus!.active = false;
    await expect(generateOriginalProduction(input)).rejects.toThrow('voice_not_ready');
    expect(harness.generate).not.toHaveBeenCalled();
  });

  it('does not let generator self-ranking bypass the current final quality bar', async () => {
    const input = await setup(); harness.finalOverall = .1;
    expect(await generateOriginalProduction(input)).toEqual([]);
    expect(harness.generate).toHaveBeenCalledTimes(3);
    const stored = await getDraftCandidates(input.agentId);
    expect(stored.every(draft => draft.rejectionCodes.includes('copy_judge_low_quality'))).toBe(true);
    expect(stored.every(draft => draft.rejectionCodes.includes('final_quality_margin'))).toBe(true);
    expect((await getGenerationRuns(input.agentId, 1))[0].outcomeCode).toBe('quality_empty');
  });
});

describe('scheduled recovery from expired original evidence', () => {
  async function scheduledInput() {
    const { jobSession, ...input } = await setup('13');
    // The top-level worker obtains its own lease.
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: null, result: undefined }));
    return input;
  }

  // Different source observation times give the two ideas independent expiry clocks.
  // The reserve keeps its original clock through every retry.
  function staggeredSubjectClocks() {
    const build = generation.buildGenerationBriefsV2;
    const observedAt = new Date(Date.now() - 72 * 3600_000 + 30_000).toISOString();
    return vi.spyOn(generation, 'buildGenerationBriefsV2').mockImplementation(options => {
      const [first] = build(options);
      return [{ ...first, observedAt }, { ...first, id: 'fresh-reserve-subject', title: 'A different quiet evening' }];
    });
  }

  it.each(['assessed result', 'legacy deferred assessment'] as const)(
    'advances from an expired %s to an eligible reserve without repurchasing its paid stages',
    async state => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const briefs = staggeredSubjectClocks();
      try {
        const input = await scheduledInput();
        const [candidate] = await generateTweetBatchV2(input);
        const initial = (await getGenerationJob('13'))!;
        const expiredId = candidate.ideaId!;
        const frozen = initial.checkpoints.subjects_ready as GenerationBriefV2[];
        const reserve = (initial.checkpoints.ideas_ready as { id: string; briefId: string }[])
          .find(idea => idea.briefId === 'fresh-reserve-subject')!;
        const freshUntil = frozen.find(subject => subject.id === reserve.briefId)!.subjectPacket!.expiresAt;
        expect(initial.status).toBe('assessed');
        expect(getGeneratedPublishIssue(candidate, { accountHandle: 'geoffwoo' })).toBeNull();
        expect(initial.checkpoints.selectedIdeas).toEqual([expiredId]);
        if (state === 'legacy deferred assessment') {
          await mutateAiOperationalState('13', 'generation-job', () => ({ value: {
            ...initial, result: undefined, owner: null, leaseUntil: 0, nextAttemptAt: 0, status: 'deferred',
            stage: `assessed:${expiredId}`, blocker: 'Subject evidence expired; reassessment with current evidence is required.',
          }, result: undefined }));
        }
        vi.setSystemTime(initial.leaseUntil + 1);
        expect(getGeneratedPublishIssue(candidate, { accountHandle: 'geoffwoo' })).toMatch(/expired/);
        harness.generate.mockClear();

        const wake = await generateTweetBatchV2(input).catch(error => {
          expect(String(error.message)).toMatch(/expired/);
          return [];
        });
        expect(wake).toEqual([]);
        const deferred = (await getGenerationJob('13'))!;
        expect(deferred).toMatchObject({ id: initial.id, status: 'deferred', blocker: 'reserve_ready' });
        expect(deferred.checkpoints.attemptedIdeas).toContain(expiredId);
        expect(deferred.checkpoints.queuedIdeas || []).not.toContain(expiredId);
        expect(harness.generate).not.toHaveBeenCalled();

        vi.setSystemTime(deferred.nextAttemptAt + 1);
        const [fresh] = await generateTweetBatchV2(input);
        expect(fresh.ideaId).toBe(reserve.id);
        expect(fresh.assessmentReceipt?.validUntil).toBe(freshUntil);
        expect(getGeneratedPublishIssue(fresh, { accountHandle: 'geoffwoo' })).toBeNull();
        expect(getGeneratedPublishIssue({ ...fresh, content: 'Edited after assessment.' },
          { accountHandle: 'geoffwoo' })).toMatch(/changed after assessment/);
        expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['tweet_writing', 'copy_judgment']);
        const recovered = (await getGenerationJob('13'))!;
        expect(recovered.id).toBe(initial.id);
        expect(recovered.checkpoints.subjects_ready).toEqual(frozen);
        for (const [key, value] of Object.entries(initial.checkpoints)) {
          if (key.startsWith('call:') || key === `assessed:${expiredId}` || key === `drafts_ready:${expiredId}`) {
            expect(recovered.checkpoints[key]).toEqual(value);
          }
        }
      } finally {
        briefs.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each(['same idea', 'different idea'])('keeps a still-approved sibling from a mixed legacy result (%s)', async lineage => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const input = await scheduledInput();
      const [fresh] = await generateTweetBatchV2(input);
      const initial = (await getGenerationJob('13'))!;
      // Older assessed batches could store multiple variants under one job. Create
      // the older variant while its time-limited approval is still current.
      const older = { ...fresh, ideaId: lineage === 'same idea' ? fresh.ideaId : 'earlier-idea',
        draftCandidateId: `${fresh.draftCandidateId}-earlier` };
      older.assessmentReceipt = createOriginalAssessmentReceipt({ ...older, agentId: '13' }, {
        ...fresh.assessmentReceipt!, validUntil: new Date(Date.now() + 1000).toISOString(),
      });
      await mutateAiOperationalState('13', 'generation-job', () => ({ value: {
        ...initial, result: [older, fresh], checkpoints: { ...initial.checkpoints,
          selectedIdeas: [...new Set([older.ideaId, fresh.ideaId])] },
      }, result: undefined }));
      vi.setSystemTime(initial.leaseUntil + 1);
      expect(getGeneratedPublishIssue(older, { accountHandle: 'geoffwoo' })).toMatch(/expired/);
      expect(getGeneratedPublishIssue(fresh, { accountHandle: 'geoffwoo' })).toBeNull();
      harness.generate.mockClear();
      expect(await generateTweetBatchV2(input)).toEqual([fresh]);
      const saved = (await getGenerationJob('13'))!;
      expect(saved).toMatchObject({ id: initial.id, status: 'assessed', result: [fresh] });
      expect(saved.checkpoints.selectedIdeas).toEqual([fresh.ideaId]);
      expect(saved.checkpoints.expiredIdeaIds || []).toEqual(lineage === 'same idea' ? [] : [older.ideaId]);
      expect(saved.checkpoints.queuedIdeas || []).toEqual([]);
      expect(harness.generate).not.toHaveBeenCalled();
      await acknowledgeGenerationQueue('13', saved.id, true);
      expect((await getGenerationJob('13'))!.checkpoints.queuedIdeas).toEqual([fresh.ideaId]);
    } finally { vi.useRealTimers(); }
  });

  it('does not bind the saved judgment to changed copy when finishing an assessment checkpoint', async () => {
    const input = await scheduledInput();
    const [approved] = await generateTweetBatchV2(input);
    const initial = (await getGenerationJob('13'))!;
    const key = `assessed:${approved.ideaId}`;
    const assessed = initial.checkpoints[key] as { selected: typeof approved[] };
    // Older judgments did not also bind the copy in a separate repetition proof.
    const original = assessed.selected[0];
    const { repetition, ...legacyDecision } = original.assessmentReceipt!.editorialDecision!;
    const legacyReceipt = createOriginalAssessmentReceipt({ ...original, agentId: '13' }, {
      ...original.assessmentReceipt!, editorialDecision: legacyDecision,
    });
    const changed = { ...original, assessmentReceipt: legacyReceipt, content: 'Different words after the judgment.' };
    expect(getGeneratedPublishIssue(changed, { accountHandle: 'geoffwoo' })).toMatch(/changed after assessment/);
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: {
      ...initial, status: 'deferred', result: undefined, owner: null, leaseUntil: 0, nextAttemptAt: 0,
      checkpoints: { ...initial.checkpoints, [key]: { ...assessed, selected: [changed] } },
    }, result: undefined }));
    harness.generate.mockClear();
    await expect(generateTweetBatchV2(input)).rejects.toThrow(/changed after assessment/);
    const saved = (await getGenerationJob('13'))!;
    expect(saved.result || []).toEqual([]);
    expect(saved.checkpoints.queuedIdeas || []).toEqual([]);
    expect((saved.checkpoints[key] as typeof assessed).selected[0].assessmentReceipt).toEqual(legacyReceipt);
    expect(harness.generate).not.toHaveBeenCalled();
  });

  it('retires only the current idea when its evidence expires during an already paid judgment', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const briefs = staggeredSubjectClocks();
    try {
      const input = await scheduledInput();
      const respond = harness.generate.getMockImplementation()!;
      let firstJudgment = true;
      harness.generate.mockImplementation(async options => {
        const result = await respond(options);
        if (options.task === 'copy_judgment' && firstJudgment) {
          firstJudgment = false;
          vi.setSystemTime(Date.now() + 30_001);
        }
        return result;
      });
      await expect(generateTweetBatchV2(input)).rejects.toThrow('Subject evidence expired');
      const deferred = (await getGenerationJob('13'))!;
      expect(deferred).toMatchObject({ status: 'deferred', blocker: 'reserve_ready' });
      expect(deferred.checkpoints.attemptedIdeas).toEqual(['idea-0']);
      expect(deferred.checkpoints.queuedIdeas || []).toEqual([]);
      vi.setSystemTime(deferred.nextAttemptAt + 1);
      const [fresh] = await generateTweetBatchV2(input);
      expect(fresh.ideaId).toBe('idea-3');
      expect(fresh.generationRunId).toBe(deferred.id);
      expect(getGeneratedPublishIssue(fresh, { accountHandle: 'geoffwoo' })).toBeNull();
      expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual([
        'idea_generation', 'tweet_writing', 'copy_judgment', 'tweet_writing', 'copy_judgment',
      ]);
    } finally {
      briefs.mockRestore();
      vi.useRealTimers();
    }
  });

  it('retains the same selected idea on a transient provider error, then retries only its missing judgment', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const input = await scheduledInput();
      const respond = harness.generate.getMockImplementation()!;
      let firstJudgment = true;
      harness.generate.mockImplementation(async options => {
        if (options.task === 'copy_judgment' && firstJudgment) {
          firstJudgment = false;
          throw new Error('provider session expired while reading response');
        }
        return respond(options);
      });
      await expect(generateTweetBatchV2(input)).rejects.toThrow('provider session expired while reading response');
      const deferred = (await getGenerationJob('13'))!;
      expect(deferred.status).toBe('deferred');
      expect(deferred.blocker).toBe('provider session expired while reading response');
      expect(deferred.checkpoints.attemptedIdeas || []).toEqual([]);
      const [ideaId] = deferred.checkpoints.selectedIdeas as string[];
      expect(deferred.checkpoints[`drafts_ready:${ideaId}`]).toBeDefined();
      vi.setSystemTime(deferred.nextAttemptAt + 1);
      const [fresh] = await generateTweetBatchV2(input);
      expect(fresh.ideaId).toBe(ideaId);
      expect(getGeneratedPublishIssue(fresh, { accountHandle: 'geoffwoo' })).toBeNull();
      expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual([
        'idea_generation', 'tweet_writing', 'copy_judgment', 'copy_judgment',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

});

describe('durable repetition comparison context', () => {
  const published = (agentId: string, content: string, xTweetId: string) => createTweet({
    agentId, content, type: 'original', status: 'posted', xTweetId,
    postedAt: new Date(Date.now() - 1000).toISOString(),
  } as any);

  it('freezes fresh history at first judgment and replays the same paid request after later posts', async () => {
    const input = await setup('13');
    input.analysis = { engagementPatterns: { avgLikes: 36, viralThreshold: 108 } } as any;
    const cacheReset = vi.spyOn(storageStore, 'resetReadCache');
    const beforeIdea = await published(input.agentId, 'A quiet dinner should leave room to change the plan.', 'x-before-idea');
    const successful = harness.generate.getMockImplementation()!;
    let beforeJudge: Awaited<ReturnType<typeof createTweet>> | undefined;
    let pending = true;
    harness.generate.mockImplementation(async options => {
      if (options.task === 'tweet_writing') {
        beforeJudge = await published(input.agentId, 'A dinner without speeches is a different kind of evening.', 'x-before-judge');
      }
      if (options.task === 'copy_judgment' && pending) { pending = false; throw new Error('provider_pending'); }
      return successful(options);
    });
    await expect(generateOriginalProduction(input)).rejects.toThrow('provider_pending');
    expect(cacheReset).toHaveBeenCalledTimes(1);
    const key = 'repetition_context:idea-0';
    const frozen = structuredClone(input.jobSession!.job.checkpoints[key]) as any;
    expect(frozen.history.viralLikesThreshold).toBe(108);
    expect(frozen.comparators.map((row: any) => row.tweetId)).toContain(beforeIdea.id);
    expect(frozen.comparators.map((row: any) => row.tweetId)).toContain(beforeJudge!.id);
    const ideaPrompt = JSON.parse(harness.generate.mock.calls[0][0].prompt);
    const ideaHistory = ideaPrompt.sharedContext.repetitionHistory || ideaPrompt.subjects[0].context.repetitionHistory;
    expect(ideaHistory.history.viralLikesThreshold).toBe(108);
    expect(ideaHistory.comparators.map((row: any) => row.tweetId)).toContain(beforeIdea.id);
    expect(ideaHistory.comparators.map((row: any) => row.tweetId)).not.toContain(beforeJudge!.id);
    const frozenSubjects = structuredClone(input.jobSession!.job.checkpoints.subjects_ready);
    const afterDispatch = await published(input.agentId, 'The late supper can wait until tomorrow.', 'x-after-dispatch');
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(cacheReset).toHaveBeenCalledTimes(1);
    expect(input.jobSession!.job.checkpoints[key]).toEqual(frozen);
    expect(input.jobSession!.job.checkpoints.subjects_ready).toEqual(frozenSubjects);
    expect(harness.repetitionInputs).toEqual([frozen, frozen]);
    expect(frozen.comparators.map((row: any) => row.tweetId)).not.toContain(afterDispatch.id);
    const judgments = harness.generate.mock.calls.filter(([options]) => options.task === 'copy_judgment').map(([options]) => options);
    expect(judgments).toHaveLength(2);
    expect(judgments[1].prompt).toBe(judgments[0].prompt);
    expect(judgments[1].spendContext?.requestKey).toBe(judgments[0].spendContext?.requestKey);
    const finalPayload = JSON.parse(judgments[0].prompt);
    expect(finalPayload.originalEditorialContext).not.toHaveProperty('repetitionHistory');
    expect(finalPayload.repetitionContext).toEqual(compactOriginalRepetitionContext(frozen));
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual([
      'idea_generation', 'tweet_writing', 'copy_judgment', 'copy_judgment',
    ]);
    cacheReset.mockRestore();
  });

  it('does not add history to a legacy judgment already dispatched without it', async () => {
    const input = await setup('13');
    harness.rejectAllPreflight = true;
    expect(await generateOriginalProduction(input)).toEqual([]);
    harness.rejectAllPreflight = false;
    // An imported pre-release snapshot has paid writing and a pending legacy
    // judgment. It has neither the new owner-context field nor its checkpoint.
    await input.jobSession!.write(job => {
      const checkpoints = structuredClone(job.checkpoints);
      for (const name of ['subjects_ready', 'briefs']) {
        for (const subject of checkpoints[name] as any[]) delete subject.editorialContext.repetitionHistory;
      }
      for (const row of checkpoints['drafts_ready:idea-0'] as any[]) {
        row.draft.status = 'generated'; row.draft.rejectionCodes = [];
      }
      delete checkpoints['assessed:idea-0'];
      delete checkpoints['repetition_context:idea-0'];
      return { ...job, checkpoints, stage: 'copy_judgment' };
    });
    const frozenSubjects = structuredClone(input.jobSession!.job.checkpoints.subjects_ready);
    const paidWriting = Object.fromEntries(Object.entries(input.jobSession!.job.checkpoints)
      .filter(([key]) => key.startsWith('call:tweet_writing:')));
    const successful = harness.generate.getMockImplementation()!;
    let pending = true;
    harness.generate.mockClear(); harness.repetitionInputs = [];
    harness.generate.mockImplementation(async options => {
      if (pending) { pending = false; throw new Error('provider_pending'); }
      return successful(options);
    });
    await expect(generateOriginalProduction(input)).rejects.toThrow('provider_pending');
    await published(input.agentId, 'A newly published evening preference.', 'x-legacy-later');
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(input.jobSession!.job.checkpoints['repetition_context:idea-0']).toBeUndefined();
    expect(harness.repetitionInputs).toEqual([undefined, undefined]);
    expect(input.jobSession!.job.checkpoints.subjects_ready).toEqual(frozenSubjects);
    for (const [key, value] of Object.entries(paidWriting)) expect(input.jobSession!.job.checkpoints[key]).toEqual(value);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment', 'copy_judgment']);
    const [first, second] = harness.generate.mock.calls.map(([options]) => options);
    expect(second.prompt).toBe(first.prompt);
    expect(second.spendContext?.requestKey).toBe(first.spendContext?.requestKey);
  });
});

describe('authored voice in the production adapter', () => {
  it('freezes distinct subject-selected examples and sends exact selected text to writer and judge', async () => {
    const references = [
      { xTweetId: 'startup-a', topic: 'startups', content: 'founder updates are useful when they include the actual bad news' },
      { xTweetId: 'startup-b', topic: 'investing', content: 'i bought more memory stocks but did not swing big enough' },
      { xTweetId: 'startup-c', topic: 'startups', content: 'would an investor take this meeting without a deck?' },
      { xTweetId: 'ai-a', topic: 'AI', content: 'did anyone get more utility out of the new model?' },
      { xTweetId: 'ai-b', topic: 'AI', content: 'ai will rule the world through human shells' },
      { xTweetId: 'ai-c', topic: 'AI', content: 'i want the inference job to run while i sleep' },
    ].map(row => ({ ...row, source: 'manual', authorshipProvenance: 'operator_composed', voiceCorpusDispositions: ['diction_anchor'] }));
    const selected: string[][] = [];
    for (const topic of ['AI', 'startups']) {
      const input = await setup();
      input.voiceProfile.topics = ['AI', 'startups'];
      input.learnings!.operatorVoiceReference = { ...input.learnings!.operatorVoiceReference!, pinnedExamples: [], startupRegisterExamples: references as any, bestPerformers: references as any };
      await saveEditorialSteering(input.agentId, 'owner', { requestId: `voice-${topic}`, kind: 'topic', scope: 'one_off', topic, instruction: `Try ${topic}.` });
      const firstCall = harness.generate.mock.calls.length;
      expect(await generateOriginalProduction(input)).toHaveLength(1);
      const subject = (input.jobSession!.job.checkpoints.subjects_ready as any[])[0];
      const context = subject.editorialContext;
      expect(context.authoredVoicePolicy).toBe(AUTHORED_VOICE_POLICY_VERSION);
      expect(context.exampleRefs).toHaveLength(6);
      expect(context.exampleRefs.every((row: any) => row.selectionReason)).toBe(true);
      const calls = harness.generate.mock.calls.slice(firstCall).map(([options]) => options);
      expect(calls.map(options => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
      const writer = JSON.parse(calls[1].prompt), judge = JSON.parse(calls[2].prompt);
      expect(writer.context.voiceExamples).toEqual(context.voiceExamples);
      expect(judge.originalEditorialContext.voiceExamples).toEqual(context.voiceExamples);
      expect(judge.originalEditorialContext.authoredVoicePolicy).toBe(AUTHORED_VOICE_POLICY_VERSION);
      for (const options of calls) expect(options.system).toContain('actual authored voiceExamples are the primary evidence');
      selected.push(context.exampleRefs.map((row: any) => row.id));
    }
    expect(selected[0].slice(0, 2).every(id => id.startsWith('ai-'))).toBe(true);
    expect(selected[1].slice(0, 2).every(id => id.startsWith('startup-'))).toBe(true);
    expect(selected[0]).not.toEqual(selected[1]);
  });

  it('replays a paid unmarked context without adding new voice policy or changing request bytes', async () => {
    const input = await setup('13');
    const original = editorialContextStore.buildOriginalEditorialContext;
    const builder = vi.spyOn(editorialContextStore, 'buildOriginalEditorialContext').mockImplementation(options => {
      const context = original(options); delete context.authoredVoicePolicy; return context;
    });
    const successful = harness.generate.getMockImplementation()!;
    let pending = true;
    harness.generate.mockImplementation(async options => {
      if (options.task === 'copy_judgment' && pending) { pending = false; throw new Error('provider_pending'); }
      return successful(options);
    });
    try { await expect(generateOriginalProduction(input)).rejects.toThrow('provider_pending'); }
    finally { builder.mockRestore(); }
    const frozen = structuredClone(input.jobSession!.job.checkpoints.subjects_ready);
    expect(JSON.stringify(frozen)).not.toContain('authoredVoicePolicy');
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(input.jobSession!.job.checkpoints.subjects_ready).toEqual(frozen);
    const calls = harness.generate.mock.calls.map(([options]) => options);
    expect(calls.map(options => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment', 'copy_judgment']);
    expect(calls.every(options => !options.system.includes('actual authored voiceExamples are the primary evidence'))).toBe(true);
    expect(calls[3].system).toBe(calls[2].system);
    expect(calls[3].prompt).toBe(calls[2].prompt);
    expect(calls[3].spendContext?.requestKey).toBe(calls[2].spendContext?.requestKey);
  });
});

describe('paid-original recovery through the standard adapter', () => {
  it.each(['original-editorial-context-2', 'original-editorial-context-3'] as const)(
    'preserves a %s paid subject and its writing, and buys only the current assessment', async version => {
      const { input, recovery } = await setupPaidRecovery();
      const frozen = recovery.subjects[0].editorialContext!;
      frozen.contextVersion = version;
      delete frozen.recentShapes;
      delete frozen.authoredVoicePolicy;
      const copy = structuredClone(frozen);
      const written = recovery.entries[0].drafts.map(row => row.draft.content);
      await persistRecoveryFixture(input, recovery);
      const [result] = await generateOriginalProduction(input);
      expect(written).toContain(result.content);
      expect((input.jobSession!.job.checkpoints.subjects_ready as any[])[0].editorialContext).toEqual(copy);
      expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment']);
    });
  it('buys only current judgment, preserving paid copy, IDs, original evidence clocks and unwritten reserves', async () => {
    const { input, originalJob, recovery } = await setupPaidRecovery();
    const originalPacket = structuredClone(recovery.subjects[0].subjectPacket);
    recovery.subjects[0].editorialContext!.contextVersion = 'obsolete-context' as any;
    await persistRecoveryFixture(input, recovery);
    harness.normalizedIdPrefix = 'new-parser-id';
    const saved = recovery.entries[0].drafts.map(row => ({ id: row.draft.id, content: row.draft.content }));
    const unrelated = await createTweet({ agentId: input.agentId, content: 'A different current draft in the queue.',
      type: 'original', status: 'draft', ideaId: 'unrelated-idea' } as any);
    const result = await generateOriginalProduction(input);
    expect(result).toHaveLength(1);
    expect(result[0].ideaId).toBe('idea-0');
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment']);
    expect(saved).toContainEqual({ id: result[0].draftCandidateId, content: result[0].content });
    const checkpoints = input.jobSession!.job.checkpoints;
    expect(checkpoints.paidRecoveryPolicy).toBe(input.jobSession!.job.policy);
    expect(checkpoints.paidRecoveryIdeaIds).toEqual(['idea-0']);
    expect(checkpoints.attemptedIdeas).toEqual(originalJob.checkpoints.attemptedIdeas);
    expect(checkpoints.reserveIdeas).toEqual(['idea-1', 'idea-2']);
    expect((checkpoints.subjects_ready as any[])[0].subjectPacket).toEqual(originalPacket);
    expect((checkpoints.subjects_ready as any[])[0].editorialContext.contextVersion).toBe(ORIGINAL_EDITORIAL_CONTEXT_VERSION);
    expect(harness.normalizationCalls[0]).toMatchObject({ simpleContract: true });
    expect(harness.preflightCalls.every(call => call.draft.status === 'generated' && call.draft.rejectionCodes.length === 0)).toBe(true);
    expect(harness.preflightCalls[0].allTweets.map((tweet: any) => tweet.id)).toContain(unrelated.id);
    expect(harness.generate.mock.calls[0][0].spendContext).toMatchObject({ runId: originalJob.id,
      runLimitUsd: 3, campaignId: 'original-campaign', campaignLimitUsd: 6 });
    const preflightCount = harness.preflightCalls.length;
    expect(await generateOriginalProduction(input)).toEqual(result);
    expect(harness.generate).toHaveBeenCalledTimes(1);
    expect(harness.preflightCalls).toHaveLength(preflightCount);
  });

  it('uses an unwritten paid reserve after recovered copy is queued, without another ideation call', async () => {
    const { input } = await setupPaidRecovery();
    const recovered = await generateOriginalProduction(input);
    await input.jobSession!.finish(recovered, 'completed');
    await acknowledgeGenerationQueue(input.agentId, input.jobSession!.job.id, true);
    input.jobSession = new GenerationJobSession(input.agentId,
      (await claimGenerationJob(input.agentId, {}, 'fixed-preflight-policy'))!);
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment', 'tweet_writing', 'copy_judgment']);
    expect(input.jobSession.job.checkpoints.selectedIdeas).toEqual(['idea-1']);
    expect(input.jobSession.job.checkpoints.queuedIdeas).toEqual(['idea-0']);
  });

  it('retains pending recovery after a provider failure and retries only the missing judge', async () => {
    const { input } = await setupPaidRecovery();
    harness.generate.mockRejectedValueOnce(new Error('provider_pending'));
    await expect(generateOriginalProduction(input)).rejects.toThrow('provider_pending');
    expect(input.jobSession!.job.checkpoints['drafts_ready:idea-0']).toBeDefined();
    expect(input.jobSession!.job.checkpoints['assessed:idea-0']).toBeUndefined();
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment', 'copy_judgment']);
    expect(harness.preflightCalls).toHaveLength(3);
  });

  it('does not repurchase malformed paid judgments or treat them as empty editorial attempts', async () => {
    const { input } = await setupPaidRecovery(); harness.malformed = true;
    await expect(generateOriginalProduction(input)).rejects.toThrow('malformed_output');
    const attempted = structuredClone(input.jobSession!.job.checkpoints.attemptedIdeas);
    harness.malformed = false;
    await expect(generateOriginalProduction(input)).rejects.toThrow('malformed_output');
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment']);
    expect(input.jobSession!.job.checkpoints['assessed:idea-0']).toBeUndefined();
    expect(input.jobSession!.job.checkpoints.attemptedIdeas).toEqual(attempted);
  });

  it.each(['queued', 'posted', 'deleted_from_x', 'draft'] as const)(
    'excludes an existing %s Tweet by draft identity even without its ideaId', async status => {
      const { input, recovery } = await setupPaidRecovery(false);
      await createTweet({ agentId: input.agentId, content: 'A previously handled original.', type: 'original',
        status, draftCandidateId: recovery.entries[0].drafts[0].draft.id } as any);
      expect(await generateOriginalProduction(input)).toEqual([]);
      expect(harness.generate).not.toHaveBeenCalled();
      expect(input.jobSession!.job.checkpoints.paidRecoveryIdeaIds).toEqual([]);
      expect((input.jobSession!.job.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery).excludedIdeaIds).toContain('idea-0');
    },
  );

  it.each(['queued', 'posted', 'deleted_from_x'] as const)(
    'recovers a %s reservation before acknowledgement and never buys its remaining pitches', async status => {
      const { input, recovery } = await setupPaidRecovery();
      const winner = recovery.entries[0];
      await createTweet({ agentId: input.agentId, content: winner.drafts[0].draft.content, type: 'original',
        status, ideaId: status === 'posted' ? undefined : winner.idea.id,
        draftCandidateId: winner.drafts[0].draft.id, quoteTweetId: null, quoteTweetAuthor: null, scheduledAt: null,
        xTweetId: status === 'queued' ? null : 'sent', topic: winner.idea.topic });
      expect(input.jobSession!.job.checkpoints.queuedIdeas).toBeUndefined();
      expect(await generateOriginalProduction(input)).toEqual([]);
      const checkpoints = input.jobSession!.job.checkpoints;
      expect((checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery).entries).toEqual(recovery.entries);
      expect((checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery).excludedIdeaIds)
        .toEqual(expect.arrayContaining(['idea-0', 'idea-1', 'idea-2']));
      expect(checkpoints.reserveIdeas).toEqual([]);
      expect(harness.generate).not.toHaveBeenCalled();
      await input.jobSession!.finish([], 'quality_empty');
      expect(input.jobSession!.job.blocker).toBe('quality_empty');
    },
  );

  it('keeps unrelated recovery available when one paid brief already has a queued winner', async () => {
    const { input, recovery } = await setupPaidRecovery();
    const fresh = { ...structuredClone(recovery.subjects[0]), id: 'different-brief' };
    recovery.subjects.push(fresh);
    recovery.ideas[2].briefId = fresh.id;
    await persistRecoveryFixture(input, recovery);
    await createTweet({ agentId: input.agentId, type: 'original', status: 'queued', ideaId: recovery.entries[0].idea.id,
      content: 'A previously queued dinner idea.', quoteTweetId: null, quoteTweetAuthor: null, scheduledAt: null,
      xTweetId: null, topic: 'dinner' });
    const next = await generateOriginalProduction(input);
    expect(next.map(candidate => candidate.ideaId)).toEqual(['idea-2']);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['tweet_writing', 'copy_judgment']);
  });

  it('excludes queued idea history and independently persisted real model rejections', async () => {
    for (const proof of ['queued-history', 'stored-model-rejection']) {
      const { input, recovery } = await setupPaidRecovery(false);
      if (proof === 'queued-history') await input.jobSession!.write(job => ({ ...job,
        checkpoints: { ...job.checkpoints, queuedIdeas: ['idea-0'] } }));
      else await upsertDraftCandidates(input.agentId, [{ ...recovery.entries[0].drafts[0].draft,
        judgeModel: 'old-judge', judgeProvider: 'openai', judgeScore: .59, status: 'rejected' }]);
      expect(await generateOriginalProduction(input)).toEqual([]);
      expect(harness.generate).not.toHaveBeenCalled();
      expect((input.jobSession!.job.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery).excludedIdeaIds).toContain('idea-0');
    }
  });

  it.each(['expired-packet', 'withdrawn-source', 'changed-source', 'missing-story'])(
    'does not purchase recovery against %s', async reason => {
      const { input, recovery } = await setupPaidRecovery(false);
      const subject = recovery.subjects[0];
      if (reason === 'expired-packet') subject.subjectPacket!.expiresAt = new Date(Date.now() - 1).toISOString();
      if (reason === 'missing-story') subject.storyClusterId = 'missing-current-story';
      if (reason === 'withdrawn-source' || reason === 'changed-source') {
        const source = { id: 'source-recovery', agentId: input.agentId, contentHash: 'paid-original-hash',
          fetchedAt: new Date().toISOString(), metadata: {}, claims: [] } as SourceDocument;
        subject.sourceDocumentIds = [source.id];
        (input.jobSession!.job.checkpoints.context as any[])[0] = [source];
        await upsertSourceDocuments(input.agentId, [{ ...source, contentHash: reason === 'changed-source' ? 'changed' : source.contentHash,
          metadata: reason === 'withdrawn-source' ? { withdrawn: true } : {} }]);
      }
      await persistRecoveryFixture(input, recovery);
      expect(await generateOriginalProduction(input)).toEqual([]);
      expect(harness.generate).not.toHaveBeenCalled();
      expect(input.jobSession!.job.checkpoints.subjects_ready).toEqual([]);
    },
  );

  it('does not let an expired unused subject discard valid paid writing', async () => {
    const { input, recovery } = await setupPaidRecovery();
    const expired = structuredClone(recovery.subjects[0]); expired.id = 'expired-unused';
    expired.subjectPacket!.expiresAt = new Date(Date.now() - 1).toISOString();
    recovery.subjects.push(expired); recovery.ideas[2].briefId = expired.id;
    await persistRecoveryFixture(input, recovery);
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['copy_judgment']);
    expect((input.jobSession!.job.checkpoints.ideas_ready as any[]).map(idea => idea.id)).toEqual(['idea-0', 'idea-1']);
  });

  it('does not override current preflight blockers or attach an old ID to a changed premise', async () => {
    for (const failure of ['preflight', 'changed-premise']) {
      const { input } = await setupPaidRecovery(false);
      if (failure === 'preflight') harness.rejectAllPreflight = true;
      else harness.changePublicMove = true;
      expect(await generateOriginalProduction(input)).toEqual([]);
      expect(harness.generate).not.toHaveBeenCalled();
      expect(input.jobSession!.job.checkpoints.paidRecoveryIdeaIds).toEqual([]);
      harness.rejectAllPreflight = false; harness.changePublicMove = false;
    }
  });
});

describe('fresh cron input retains durable author identity', () => {
  async function pendingOriginal() {
    harness.normalizedIdPrefix = `identity-${crypto.randomUUID()}`;
    await mutateAiOperationalState('13', 'generation-job', () => ({ value: null, result: undefined }));
    await mutateAiOperationalState('13', 'generation-canary', () => ({ value: null, result: undefined }));
    const prepared = await setup();
    const input = { ...prepared, agentId: '13', jobSession: undefined,
      voiceProfile: { ...prepared.voiceProfile, communicationStyle: `${prepared.voiceProfile.communicationStyle}\n## PERSONALIZATION MEMORY\n## RECENT OPERATOR REJECTIONS\n${'Generated learning only. '.repeat(450)}Count: 10000` } };
    const successful = harness.generate.getMockImplementation()!;
    let pending = true;
    harness.generate.mockImplementation(async options => {
      if (options.task === 'copy_judgment' && pending) { pending = false; throw new Error('provider_pending'); }
      return successful(options);
    });
    await expect(generateTweetBatchV2(input)).rejects.toThrow('provider_pending');
    const job = (await getGenerationJob('13'))!;
    expect(job.checkpoints[`drafts_ready:${harness.normalizedIdPrefix}-0`]).toBeDefined();
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    await mutateAiOperationalState<any, void>('13', 'generation-job', current => ({
      value: { ...current, nextAttemptAt: 0, owner: null, leaseUntil: 0 }, result: undefined,
    }));
    return { input, job };
  }

  it.each([false, true])('resumes paid writing under fresh learning appendices (prior code policy: %s)', async priorCodePolicy => {
    const { input, job } = await pendingOriginal();
    if (priorCodePolicy) await mutateAiOperationalState<any, void>('13', 'generation-job', current => ({
      value: { ...current, policy: 'previous-deployment-policy' }, result: undefined,
    }));
    const fresh = { ...input, voiceProfile: { ...input.voiceProfile,
      communicationStyle: input.voiceProfile.communicationStyle.replace('Count: 10000', 'Count: 1') } };
    expect(fresh.voiceProfile.communicationStyle.length).toBe(input.voiceProfile.communicationStyle.length - 4);
    expect(await generateTweetBatchV2(fresh)).toHaveLength(1);
    const resumed = (await getGenerationJob('13'))!;
    expect(resumed.id).toBe(job.id);
    expect(resumed.createdAt).toBe(job.createdAt);
    expect(resumed.expiresAt).toBe(job.expiresAt);
    expect(resumed.policy).toBe(job.policy);
    expect(resumed.input).toEqual(job.input);
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual([
      'idea_generation', 'tweet_writing', 'copy_judgment', 'copy_judgment',
    ]);
    expect(resumed.checkpoints.paidRecoveryPolicy).toBe(priorCodePolicy ? job.policy : undefined);
  });

  it.each([false, true])('retains frozen corpus and paid writing across an hourly corpus refresh (prior policy: %s)', async priorPolicy => {
    const { input, job } = await pendingOriginal();
    if (priorPolicy) await mutateAiOperationalState<any, void>('13', 'generation-job', current => ({
      value: { ...current, policy: 'previous-corpus-keyed-policy' }, result: undefined,
    }));
    const fresh = { ...input, learnings: { ...input.learnings!,
      voiceCorpus: { ...input.learnings!.voiceCorpus!, snapshotId: 'hourly-refreshed-corpus' },
      operatorVoiceReference: { ...input.learnings!.operatorVoiceReference!, pinnedExamples: [] },
    } };
    const result = await generateTweetBatchV2(fresh);
    expect(result).toHaveLength(1);
    expect(result[0].voiceCorpusVersion).toBe(input.learnings!.voiceCorpus!.snapshotId);
    const resumed = (await getGenerationJob('13'))!;
    expect(resumed.id).toBe(job.id);
    expect(resumed.policy).toBe(job.policy);
    expect(resumed.input).toEqual(job.input);
    expect(resumed.createdAt).toBe(job.createdAt);
    expect(resumed.expiresAt).toBe(job.expiresAt);
    // The failed judgment may retry; ideation and writing must never be bought again.
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual([
      'idea_generation', 'tweet_writing', 'copy_judgment', 'copy_judgment',
    ]);
    const originalWriter = JSON.parse(harness.generate.mock.calls[1][0].prompt);
    const resumedJudge = JSON.parse(harness.generate.mock.calls[3][0].prompt);
    const { repetitionHistory: _writerHistory, ...ownerContext } = originalWriter.context;
    expect(resumedJudge.originalEditorialContext).toEqual(ownerContext);
    expect(resumedJudge.repetitionContext).toEqual(JSON.parse(harness.generate.mock.calls[2][0].prompt).repetitionContext);
    expect(resumed.checkpoints.paidRecoveryPolicy).toBe(priorPolicy ? job.policy : undefined);
  });

  it.each(['owner-restriction', 'model-stack'])('keeps actual %s changes incompatible', async changed => {
    const { input, job } = await pendingOriginal();
    const fresh = { ...input, voiceProfile: { ...input.voiceProfile }, learnings: { ...input.learnings } };
    if (changed === 'owner-restriction') fresh.voiceProfile.antiGoals = ['Never name customers, including public customers.'];
    if (changed === 'model-stack') fresh.modelStack = 'publishing_v2_gpt_control';
    expect(await generateTweetBatchV2(fresh)).toHaveLength(1);
    expect((await getGenerationJob('13'))!.id).not.toBe(job.id);
    expect(harness.generate.mock.calls.slice(3).map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
  });
});

it('rejects withdrawn, changed or expired live evidence even when the frozen subject still looks valid', () => {
  const now = Date.now();
  const source = { id: 'source-1', contentHash: 'original-hash', fetchedAt: new Date(now - 1000).toISOString(), metadata: {} } as SourceDocument;
  const subject = { sourceDocumentIds: [source.id], subjectPacket: { expiresAt: new Date(now + 10000).toISOString() } } as GenerationBriefV2;
  expect(() => validateOriginalSubjects([subject], [source], [source], now)).not.toThrow();
  for (const changed of [
    { ...source, metadata: { withdrawn: true } },
    { ...source, metadata: { contradicted: true } },
    { ...source, contentHash: 'new-hash' },
    { ...source, metadata: { expiresAt: new Date(now).toISOString() } },
  ]) expect(() => validateOriginalSubjects([subject], [source], [changed], now)).toThrow('stale_evidence');
  expect(() => validateOriginalSubjects([subject], [source], [], now)).toThrow('stale_evidence');
  expect(() => validateOriginalSubjects([{ ...subject, subjectPacket: { ...subject.subjectPacket!, expiresAt: new Date(now).toISOString() } }], [source], [source], now)).toThrow('subject_expired');
});

it('revalidates only selected subject dependencies after ideation without accepting stale selected evidence', () => {
  const now = Date.now();
  const first = { id: 'source-first', contentHash: 'first-hash', fetchedAt: new Date(now - 1000).toISOString(), metadata: {} } as SourceDocument;
  const unused = { ...first, id: 'source-unused', contentHash: 'unused-hash' };
  const subjects = [first, unused].map(source => ({ id: source.id.replace('source-', 'subject-'),
    sourceDocumentIds: [source.id], subjectPacket: { expiresAt: new Date(now + 60_000).toISOString() } } as GenerationBriefV2));
  const selected = { briefId: 'subject-first' };
  const frozen = [first, unused];
  for (const live of [[first], [first, { ...unused, metadata: { withdrawn: true } }]]) {
    expect(() => validateOriginalSubjects(subjects, frozen, live, now, selected)).not.toThrow();
    expect(() => validateOriginalSubjects(subjects, frozen, live, now)).toThrow('stale_evidence');
  }
  const expiredUnused = [subjects[0], { ...subjects[1], subjectPacket: { ...subjects[1].subjectPacket!, expiresAt: new Date(now).toISOString() } }];
  expect(() => validateOriginalSubjects(expiredUnused, frozen, frozen, now, selected)).not.toThrow();
  expect(() => validateOriginalSubjects(expiredUnused, frozen, frozen, now)).toThrow('subject_expired');
  for (const live of [[unused], [{ ...first, metadata: { withdrawn: true } }, unused], [{ ...first, contentHash: 'changed' }, unused]]) {
    expect(() => validateOriginalSubjects(subjects, frozen, live, now, selected)).toThrow('stale_evidence');
  }
  expect(() => validateOriginalSubjects(subjects, frozen, frozen, now, { briefId: 'missing' })).toThrow('stale_evidence');
  expect(() => validateOriginalSubjects([subjects[0], subjects[0]], frozen, frozen, now, selected)).toThrow('stale_evidence');
  expect(() => validateOriginalSubjects([{ ...subjects[0], subjectPacket: { ...subjects[0].subjectPacket!, expiresAt: new Date(now).toISOString() } }], frozen, frozen, now, selected)).toThrow('subject_expired');
});


describe('durable optional owner learning in actual production stages', () => {
  it('freezes optional topic-matched comparison reasons in a new job and never refreshes an existing paid prompt', async () => {
    const input = await setup();
    const feedback = { id: 'private-pair', topicA: 'health', topicB: 'other', premise: 'A' as const, wording: 'neither' as const,
      reason: 'test scoped comparison reason' };
    const read = vi.spyOn(comparisonStore, 'getRecentEditorialComparisons').mockResolvedValueOnce([feedback])
      .mockRejectedValue(new Error('optional feedback temporarily unavailable'));
    try {
      await generateOriginalProduction(input);
      expect(harness.generate).toHaveBeenCalledTimes(3);
      for (const [options] of harness.generate.mock.calls) {
        const payload = JSON.parse(options.prompt);
        const context = payload.sharedContext || payload.context || payload.originalEditorialContext;
        expect(context.ownerComparisons[0]).toMatchObject({ premise: 'A', wording: 'neither', reason: feedback.reason });
        expect(options.prompt).not.toContain('private-pair');
        expect(context.acceptedEdits).toBeUndefined();
        expect(context.supportedFacts || []).not.toContain(feedback.reason);
      }
      await generateOriginalProduction(input);
      expect(read).toHaveBeenCalledTimes(1);
      expect(harness.generate).toHaveBeenCalledTimes(3);
      const fresh = await setup();
      expect(await generateOriginalProduction(fresh)).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(fresh.jobSession!.job.checkpoints.subjects_ready)).not.toContain(feedback.reason);
    } finally {
      read.mockRestore();
    }
  });

  it('freezes scoped direction and whole accepted edits into idea, writer and judge without another paid stage', async () => {
    const input = await setup();
    const record = await saveEditorialSteering(input.agentId, 'owner', { requestId: 'next-subject', kind: 'topic',
      instruction: 'Prefer concrete operating decisions about robotics.', topic: 'robotics', scope: 'one_off' });
    input.signals = [{ id: 'edit-1', agentId: input.agentId, signalType: 'edited_before_queue', createdAt: new Date().toISOString(),
      reason: 'Keep the unusual concrete wording.', metadata: { acceptedEdit: true, originalDraft: 'Optimization is the way forward.',
        editedDraft: 'the bent wrench stays on my desk.', editTopic: 'health' } }] as any;
    await generateOriginalProduction(input);
    expect(harness.briefRequests).toContain('robotics');
    expect(harness.generate.mock.calls.map(([options]) => options.task)).toEqual(['idea_generation', 'tweet_writing', 'copy_judgment']);
    for (const [options] of harness.generate.mock.calls) {
      const payload = JSON.parse(options.prompt);
      const context = payload.sharedContext || payload.context || payload.originalEditorialContext;
      expect(context.editorialSteering[0]).toMatchObject({ id: record.id, kind: 'topic', scope: 'one_off' });
      expect(context.acceptedEdits[0]).toMatchObject({ signalId: 'edit-1', after: 'the bent wrench stays on my desk.' });
      expect(context.supportedFacts || []).not.toContain('the bent wrench stays on my desk.');
    }
    expect((await getEditorialSteering(input.agentId))[0].status).toBe('consumed');
    const paidCount = harness.generate.mock.calls.length;
    await saveEditorialSteering(input.agentId, 'owner', { requestId: 'later-coaching', kind: 'copy', instruction: 'A later unrelated preference.', scope: 'standing' });
    input.signals = [];
    await generateOriginalProduction(input);
    expect(harness.generate).toHaveBeenCalledTimes(paidCount);
    expect(JSON.stringify(input.jobSession!.job.checkpoints.subjects_ready)).not.toContain('later unrelated preference');
  });

  it('continues ordinary generation with no reply or an unavailable requested topic', async () => {
    const input = await setup();
    harness.blockedTopic = 'restricted-subject';
    await saveEditorialSteering(input.agentId, 'owner', { requestId: 'blocked-topic', kind: 'topic', topic: harness.blockedTopic,
      instruction: 'Explore this subject if appropriate.', scope: 'one_off' });
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect((input.jobSession!.job.checkpoints.subjects_ready as any[])[0].topic).toBe('health');
    const silent = await setup();
    expect(await generateOriginalProduction(silent)).toHaveLength(1);
    expect(silent.jobSession!.job.checkpoints.editorial_steering).toEqual([]);
  });

  it('does not teach rejected, inferred or evaluation-only edits', async () => {
    const input = await setup();
    const base = { agentId: input.agentId, signalType: 'edited_before_queue', createdAt: '2026-09-01T00:00:00Z',
      metadata: { acceptedEdit: true, originalDraft: 'before', editedDraft: 'a rejected after' } };
    input.signals = [
      { ...base, id: 'rejected', tweetId: 'tweet-1' },
      { ...base, id: 'holdout', metadata: { ...base.metadata, holdout: true } },
      { ...base, id: 'evaluation', metadata: { ...base.metadata, evaluationOnly: true } },
      { ...base, id: 'inferred', inferred: true },
      { id: 'negative', agentId: input.agentId, tweetId: 'tweet-1', signalType: 'deleted_from_queue', createdAt: '2026-09-02T00:00:00Z' },
    ] as any;
    await generateOriginalProduction(input);
    expect(JSON.stringify(input.jobSession!.job.checkpoints.subjects_ready)).not.toContain('a rejected after');
  });
});


it('keeps funded generation and valid decisions available during optional steering storage failures', async () => {
  const input = await setup();
  const claim = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockRejectedValueOnce(new Error('unavailable'));
  try {
    expect(await generateOriginalProduction(input)).toHaveLength(1);
    expect(input.jobSession!.job.checkpoints.editorialSteeringUnavailable).toBe(true);
  } finally { claim.mockRestore(); }
  const withFeedback = await setup();
  await saveEditorialSteering(withFeedback.agentId, 'owner', { requestId: 'coaching', kind: 'copy', instruction: 'Keep fragments.', scope: 'one_off' });
  const completion = vi.spyOn(steeringStore, 'completeEditorialSteeringJob').mockRejectedValueOnce(new Error('unavailable'));
  try {
    const selected = await generateOriginalProduction(withFeedback);
    expect(selected).toHaveLength(1);
    expect(withFeedback.jobSession!.job.checkpoints.editorialSteeringCompletionPending).toBe(true);
    const paidCalls = harness.generate.mock.calls.length;
    expect(await generateOriginalProduction(withFeedback)).toEqual(selected);
    expect(harness.generate).toHaveBeenCalledTimes(paidCalls);
    expect(withFeedback.jobSession!.job.checkpoints.editorialSteeringCompletionPending).toBe(false);
  } finally { completion.mockRestore(); }
});


it('retains qualified network opinions with honest lineage instead of requiring fabricated owner history', async () => {
  const input = await setup();
  harness.network = true;
  input.trending = [{ id: 'network-health', headline: 'Health', category: 'health', sourceUrl: 'https://x.com/source/status/123',
    publisher: 'Network author', timestamp: new Date().toISOString(), observedAt: new Date().toISOString() }] as any;
  const selected = await generateOriginalProduction(input);
  expect(selected).toHaveLength(1);
  const references = (selected[0] as any).generationEvidenceReferences;
  expect(references[0]).toMatchObject({ title: 'Followed-network subject: health', publisher: 'Network author', url: 'https://x.com/source/status/123', trustTier: null });
  expect(references[0].content).toContain('not operator-authored history');
});

it('persists slot-two exploration, high-voltage posture and empirical predictions through a continuous job replay', async () => {
  const input = await setup('13');
  const session = input.jobSession!;
  await session.write(job => ({ ...job, id: 'phase-two-worker-23' }));
  const postedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const checkedAt = new Date(Date.parse(postedAt) + 86_400_000).toISOString();
  const history = Array.from({ length: 32 }, (_, i): TweetPerformance => ({
    agentId: '13', tweetId: '', xTweetId: String(9400010 + i), content: `The bid for the new rack was ${i} dollars higher.`,
    topic: 'rack prices', format: 'short_punch', likes: i < 20 ? 73 : 210, replies: 0, retweets: 0,
    source: i < 20 ? 'timeline' : 'autopilot', authorshipProvenance: i < 20 ? 'attested_owner_external' : 'known_clawfable_generated',
    postedAt, checkedAt, impressions: 1000, engagementRate: 7, wasViral: false,
  }));
  const policy = buildBanditPolicy({ performanceHistory: history, feedback: [], signals: [], allTweets: [],
    candidateTopics: [], allowedFormats: ['short_punch'], seed: 13 });
  input.style = { ...input.style, autonomyMode: 'explore', shitpoastEnabled: true, exploration: { rate: 35, underusedFormats: [], underusedTopics: [] },
    banditPolicy: policy };
  const build = generation.buildGenerationBriefsV2;
  const planner = vi.spyOn(generation, 'buildGenerationBriefsV2').mockImplementation(options => {
    const [first] = build(options);
    return [first, { ...first, id: 'subject-meters', topic: 'metering', title: 'Meter the second rack' }];
  });
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    const result = await normal(options);
    if (options.task !== 'idea_generation') return result;
    const parsed = JSON.parse(result.text);
    for (const idea of parsed.ideas) if (idea.briefId !== 'subject-meters') idea.rankScore *= .5;
    return { ...result, text: JSON.stringify(parsed) };
  });
  try {
    const [candidate] = await generateOriginalProduction(input);
    const job = (await getGenerationJob('13'))!;
    const slots = job.checkpoints.subjects_ready as GenerationBriefV2[];
    expect(slots[1]).toMatchObject({ id: 'subject-meters', styleMode: 'shitpoast', experimentHoldout: true });
    expect(job.experimentHoldout).toBe(true);
    const request = harness.generate.mock.calls.find(([call]) => call.task === 'tweet_writing')![0];
    expect(request.prompt).toContain('one or two punchy lowercase beats');
    expect(candidate).toMatchObject({ experimentHoldout: true, styleMode: 'shitpoast', posture: 'high_voltage_shitpoast',
      scoreProvenance: { predictionVersion: 'human-spread-2', globalPrior: policy.accountOutcomePrior!.mean,
        globalPriorSource: 'account_originals', globalSamples: 12 } });
    expect(candidate.scoreProvenance.globalPrior).toBeGreaterThan(.5);
    expect(candidate.scoreProvenance.localPrior).toBeGreaterThan(.5);
    expect(candidate.rewardPrediction).toBeGreaterThan(0);
    expect(candidate.predictedEngagementScore).toBe(candidate.rewardPrediction);
    const savedDraft = (await getDraftCandidates('13', 1000)).find(draft => draft.id === candidate.draftCandidateId);
    expect(savedDraft).toMatchObject({ experimentHoldout: true, styleMode: 'shitpoast', rewardPrediction: candidate.rewardPrediction });
    const { createTweetFromGeneratedCandidate } = await import('@/lib/tweet-persistence');
    const stored = await createTweetFromGeneratedCandidate('13', candidate, { status: 'draft' });
    const readback = await storageStore.getTweet(stored.id);
    expect(readback).toMatchObject({ experimentHoldout: true, styleMode: 'shitpoast', posture: 'high_voltage_shitpoast',
      rewardPrediction: candidate.rewardPrediction, scoreProvenance: candidate.scoreProvenance });
    const replay = await generateOriginalProduction({ ...input, jobSession: new GenerationJobSession('13', job) });
    expect(replay).toEqual([candidate]);
    expect(harness.generate).toHaveBeenCalledTimes(3);
  } finally { planner.mockRestore(); steering.mockRestore(); }
});

it.each([
  { scenario: 'two writers on the winning premise', refused: false, malformed: false, fallback: false },
  { scenario: 'a challenger budget refusal', refused: true, malformed: false, fallback: false },
  { scenario: 'a malformed optional challenger response', refused: false, malformed: true, fallback: false },
  { scenario: 'slot-0 falling back to the second writer provider', refused: false, malformed: false, fallback: true },
])('replays same-premise tournament and its actual winner with $scenario', async ({ refused, malformed, fallback }) => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai'); vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  const { AiBudgetError } = await import('@/lib/ai-budget');
  const { resolveTournamentWriterTargets } = await import('@/lib/ai');
  const input = await setup('13');
  const writers = resolveTournamentWriterTargets(input.jobSession!.job.id);
  const slot0Provider = writers[0].provider;
  const slot1Provider = writers[1].provider;
  const build = generation.buildGenerationBriefsV2;
  const planner = vi.spyOn(generation, 'buildGenerationBriefsV2').mockImplementation(opts => {
    const [first] = build(opts);
    return [first, { ...first, id: 'subject-meters', topic: 'metering', title: 'Meter the second rack' }];
  });
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      const ids = JSON.parse(options.prompt!).premises.map((r: any) => r.id);
      return { provider: 'openai', model: 'gpt-6.1-sol', text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .6 })) }) };
    }
    const primary = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
    const target = fallback && options.task === 'tweet_writing' && primary.provider === slot0Provider
      ? { provider: slot1Provider, model: writers[1].model } : primary;
    if (refused && options.task === 'tweet_writing' && target.provider === slot1Provider) throw new AiBudgetError('budget_exhausted', 'job');
    if (malformed && options.task === 'tweet_writing' && target.provider === slot1Provider) {
      return { text: '{broken-json', stopReason: 'stop', ...target, providerModel: target.model + '-snapshot' };
    }
    const strictProvider = 'openai';
    harness.finalOverall = target.provider === strictProvider ? .80 : .97;
    const response = await normal(options);
    if (options.task === 'copy_judgment' && target.provider === strictProvider) {
      const scored = JSON.parse(response.text);
      scored.assessments[1].assessment.editorialScore = .89;
      scored.assessments[1].assessment.dimensions.interest.score = .98;
      response.text = JSON.stringify(scored);
    }
    return { ...response, ...target, providerModel: target.model + '-snapshot' };
  });
  try {
    const [winner] = await generateOriginalProduction(input);
    const job = input.jobSession!.job, ids = job.checkpoints.selectedIdeas as string[];
    expect(ids).toHaveLength(1);
    const singleEntrant = refused || malformed || fallback;
    const saved = await storageStore.getDraftCandidates('13', 1000);
    const drafts = saved.filter(row => row.generationRunId === job.id);
    expect(drafts).toHaveLength(singleEntrant ? 3 : 6);
    expect(new Set(drafts.map(row => row.ideaId))).toEqual(new Set(ids));
    expect(drafts.filter(row => row.status === 'selected').map(row => row.id)).toEqual([winner.draftCandidateId]);
    const expectedWriter = fallback ? slot1Provider : singleEntrant ? slot0Provider : 'anthropic';
    const expectedJudge = expectedWriter === 'anthropic' ? 'openai' : 'anthropic';
    expect(winner.assessmentReceipt).toMatchObject({ generationProvider: expectedWriter, generationModel: winner.generationModel,
      judgeProvider: expectedJudge, judgeModel: winner.judgeModel });
    const comparison = winner.assessmentReceipt!.tournamentComparison;
    if (singleEntrant) expect(comparison).toBeUndefined();
    else {
      expect(comparison!.method).toBe('critic_mean_centering');
      expect(comparison!.contenders).toHaveLength(6);
      expect(comparison!.contenders.every(row => row.criticGroupSize === 3)).toBe(true);
      const selected = comparison!.contenders.find(row => row.draftId === winner.draftCandidateId)!;
      const loose = comparison!.contenders.find(row => row.provider === 'anthropic')!;
      expect(selected.rawEditorial).toBeLessThan(loose.rawEditorial);
      expect(selected.adjustedEditorial).toBeGreaterThan(loose.adjustedEditorial);
      expect(getGeneratedPublishIssue({ ...winner, assessmentReceipt: { ...winner.assessmentReceipt!,
        tournamentComparison: { ...comparison!, contenders: [] } } }, { accountHandle: 'geoffwoo' })).toMatch(/changed/);
    }
    expect(winner.generationModel).toMatch(/-snapshot$/);
    expect(winner.judgeModel).toMatch(/-snapshot$/);
    const calls = harness.generate.mock.calls.map(([opts]) => opts);
    expect(calls.every(opts => opts.spendContext.runLimitUsd === 3 && opts.spendContext.runId === job.id)).toBe(true);
    expect((await getGenerationRuns('13', 100)).find(run => run.id === job.id)!.stageCounts).toMatchObject({
      writingCalls: refused || fallback ? 1 : 2,
      finalJudgmentCalls: singleEntrant ? 1 : 2,
    });
    for (const activePolicy of ['', 'astra_all']) {
      vi.stubEnv('AI_MODEL_POLICY', activePolicy);
      const result = await generateOriginalProduction({ ...input, jobSession: new GenerationJobSession('13', job) });
      expect(result).toEqual([winner]);
    }
    expect(harness.generate).toHaveBeenCalledTimes(calls.length);
    await acknowledgeGenerationQueue('13', job.id, true);
    const finished = (await getGenerationJob('13'))!;
    expect(finished.checkpoints.queuedIdeas).toEqual([winner.ideaId]);
    expect(finished.checkpoints.attemptedIdeas).toEqual(expect.arrayContaining(ids));
  } finally { planner.mockRestore(); steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('runs a 3-provider 2-premise blind shootout judged in one call by the non-writing third provider', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const { resolveTournamentWriterTargets, resolveTournamentBlindCriticTarget } = await import('@/lib/ai');
  const input = await setup('13');
  const writers = resolveTournamentWriterTargets(input.jobSession!.job.id);
  const blindCritic = resolveTournamentBlindCriticTarget(writers.map(w => w.provider))!;
  expect(writers).toHaveLength(2);
  expect(blindCritic).toBeTruthy();
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  let judgedDraftCount = 0;
  let judgedPrompt: any = null;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      const ids = JSON.parse(options.prompt!).premises.map((r: any) => r.id);
      return { provider: 'openai', model: 'gpt-6.1-sol', text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .6 })) }) };
    }
    const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
    if (options.task === 'copy_judgment') {
      expect(options.excludeProviders).toEqual(expect.arrayContaining(writers.map(w => w.provider)));
      expect(target.provider).toBe(blindCritic.provider);
      judgedPrompt = JSON.parse(options.prompt!);
      judgedDraftCount = judgedPrompt.candidates.length;
    }
    const response = await normal(options);
    if (options.task === 'copy_judgment') {
      const scored = JSON.parse(response.text);
      scored.assessments[4].assessment.editorialScore = .96;
      scored.assessments[4].assessment.dimensions.interest.score = .99;
      response.text = JSON.stringify(scored);
    }
    return { ...response, ...target, providerModel: target.model + '-snapshot' };
  });
  try {
    const [winner] = await generateOriginalProduction(input);
    const job = input.jobSession!.job;
    const savedDrafts = (await storageStore.getDraftCandidates('13', 1000)).filter(row => row.generationRunId === job.id);
    expect(new Set(savedDrafts.map(row => row.ideaId)).size).toBe(2);
    const { comparison } = await comparisonStore.nextEditorialComparison('13', 'fixture-owner', { jobId: job.id });
    expect(comparison).toBeTruthy();
    expect(comparison!.A.premise).not.toEqual(comparison!.B.premise);
    expect(comparison!.A.wording).not.toEqual(comparison!.B.wording);
    expect([comparison!.A.wording, comparison!.B.wording].every(text => savedDrafts.some(row => row.content === text))).toBe(true);
    expect(Object.keys(judgedPrompt.premiseContexts || {})).toHaveLength(2);
    expect(judgedPrompt.sharedContext.secondOrderAgiPolicy).toBe('second-order-agi-1');
    expect(harness.generate.mock.calls.find(([o]) => o.task === 'copy_judgment')![0].system)
      .toContain('Strongly favor an original second-order AGI bet');
    expect(judgedPrompt.candidates.every((c: any) => typeof c.ideaId === 'string')).toBe(true);
    expect(judgedDraftCount).toBe(6);
    expect(winner.judgeProvider).toBe(blindCritic.provider);
    expect(winner.assessmentReceipt!.tournamentComparison).toMatchObject({
      method: 'blind_third_party_critic',
      contenders: expect.arrayContaining([expect.objectContaining({ criticGroupSize: 6, provider: blindCritic.provider })]),
    });
    expect(winner.assessmentReceipt!.tournamentComparison!.contenders).toHaveLength(6);
    const runTrace = (await getGenerationRuns('13', 100)).find(run => run.id === job.id)!;
    expect(runTrace.stageCounts).toMatchObject({ writingCalls: 2, finalJudgmentCalls: 1 });
    const callCountBeforeReplay = harness.generate.mock.calls.length;
    expect(await generateOriginalProduction({ ...input, jobSession: new GenerationJobSession('13', job) })).toEqual([winner]);
    expect(harness.generate).toHaveBeenCalledTimes(callCountBeforeReplay);
  } finally { steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('falls back to same-premise blind shootout when only one qualified premise exists', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const { resolveTournamentWriterTargets, resolveTournamentBlindCriticTarget } = await import('@/lib/ai');
  const input = await setup('13');
  harness.rejectSecondaryIdeas = true;
  const writers = resolveTournamentWriterTargets(input.jobSession!.job.id);
  const blindCritic = resolveTournamentBlindCriticTarget(writers.map(w => w.provider))!;
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  let judgedPrompt: any = null;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      const ids = JSON.parse(options.prompt!).premises.map((r: any) => r.id);
      return { provider: 'openai', model: 'gpt-6.1-sol', text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .6 })) }) };
    }
    const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
    if (options.task === 'copy_judgment') {
      judgedPrompt = JSON.parse(options.prompt!);
    }
    const response = await normal(options);
    if (options.task === 'copy_judgment') {
      const scored = JSON.parse(response.text);
      scored.assessments[4].assessment.editorialScore = .96;
      scored.assessments[4].assessment.dimensions.interest.score = .99;
      response.text = JSON.stringify(scored);
    }
    return { ...response, ...target, providerModel: target.model + '-snapshot' };
  });
  try {
    const [winner] = await generateOriginalProduction(input);
    const savedDrafts = (await storageStore.getDraftCandidates('13', 1000)).filter(row => row.generationRunId === input.jobSession!.job.id);
    expect(new Set(savedDrafts.map(row => row.ideaId)).size).toBe(1);
    expect(judgedPrompt.originalEditorialContext).toBeTruthy();
    expect(judgedPrompt.premiseContexts).toBeUndefined();
    expect(winner.judgeProvider).toBe(blindCritic.provider);
    expect(winner.assessmentReceipt!.tournamentComparison!.contenders).toHaveLength(6);
  } finally { steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('can promote a novel owner-directed premise over a high generator self-rank with auditable components', () => {
  const ideas = [
    { id: 'wishlist', briefId: 'a', topic: 'feeds', publicMove: "product idea: i'd like a nicer feed.", generatorRankScore: .99,
      noveltyScore: .1, identityScore: .2, takeMode: 'question' },
    { id: 'buyer', briefId: 'b', topic: 'agent markets', publicMove: 'The buyer owns the seat once an agent prices the work.',
      generatorRankScore: .5, noveltyScore: .95, identityScore: .9, takeMode: 'named_conviction' },
  ] as Parameters<typeof rankOriginalPremises>[0];
  const subjects = [{ id: 'a', topic: 'feeds', editorialContext: {} },
    { id: 'b', topic: 'agent markets', ownerSteeringId: 'owner-rule', editorialContext: {},
      topicOutcomeLearning: { breakoutRate: .5, confidence: .8 } }] as unknown as Parameters<typeof rankOriginalPremises>[1];
  const [winner, reserve] = rankOriginalPremises(ideas, subjects);
  expect(winner.id).toBe('buyer');
  expect(winner.premiseRanking).toMatchObject({ generator: .5, steering: 1 });
  expect(winner.premiseRanking.topicP90).toBeCloseTo(.42);
  expect(winner.premiseRanking.consequence).toBeGreaterThan(reserve.premiseRanking.consequence);
  expect(winner.premiseRanking.score).toBeGreaterThan(reserve.premiseRanking.score);
});

it('penalizes prescriptive and diagnostic premises while weighting fresh verified news and 0.40 vote weight', () => {
  const comparison = {
    scores: new Map([['prescriptive', .9], ['sharp-news', .9]]),
    provider: 'google' as const,
    model: 'gemini-4-carbon',
  };
  const ideas = [
    { id: 'prescriptive', briefId: 'a', topic: 'agents', publicMove: 'i want an agent that checks invoices cleanly.',
      generatorRankScore: .85, noveltyScore: .8, identityScore: .8, takeMode: 'named_conviction', diagnosticCodes: ['generated_writing_pattern'] },
    { id: 'sharp-news', briefId: 'b', topic: 'compute', publicMove: 'rack power beats rack silicon when grid queues hit four years.',
      generatorRankScore: .75, noveltyScore: .8, identityScore: .8, takeMode: 'one_liner' },
  ] as unknown as Parameters<typeof rankOriginalPremises>[0];
  const subjects = [
    { id: 'a', topic: 'agents', evidenceMode: 'operator_opinion', sourceDocumentIds: [], freshnessScore: 0, editorialContext: {} },
    { id: 'b', topic: 'compute', evidenceMode: 'verified_source', sourceDocumentIds: ['doc-1'], freshnessScore: .95, editorialContext: {} },
  ] as unknown as Parameters<typeof rankOriginalPremises>[1];
  const [winner, loser] = rankOriginalPremises(ideas, subjects, null, null, comparison);
  expect(winner.id).toBe('sharp-news');
  expect(winner.premiseRanking.comparison).toBe(.9);
  expect(winner.premiseRanking).toMatchObject({ prescriptivePenalty: 0, diagnosticPenalty: 0 });
  expect(winner.premiseRanking.freshSourceBoost).toBeCloseTo(.076);
  expect(loser.id).toBe('prescriptive');
  expect(loser.premiseRanking).toMatchObject({ prescriptivePenalty: .1, diagnosticPenalty: .05, freshSourceBoost: 0 });
  expect(winner.premiseRanking.score - loser.premiseRanking.score).toBeGreaterThan(.08);
});

it('runs cross-provider idea_judgment with author context even when all qualified ideas belong to one subject', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const input = await setup('13');
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  let ideaJudgePrompt: any = null;
  let ideaJudgeExclude: string[] | undefined;
  let ideaProvider: string | undefined;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      ideaJudgePrompt = JSON.parse(options.prompt!);
      ideaJudgeExclude = options.excludeProviders;
      const ids = ideaJudgePrompt.premises.map((r: any) => r.id);
      const target = options.modelChain?.[0] ?? { provider: 'anthropic' as const, model: 'claude-fable' };
      return { provider: target.provider, model: target.model, text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .75 })) }) };
    }
    const res = await normal(options);
    if (options.task === 'idea_generation') {
      ideaProvider = options.modelChain?.[0]?.provider ?? res.provider;
      const subjectIds = JSON.parse(options.prompt!).subjects.map((s: any) => s.briefId);
      const parsed = JSON.parse(res.text);
      parsed.ideas = parsed.ideas.map((item: any, idx: number) => (
        subjectIds.length > 1 && item.briefId === subjectIds[1]
          ? { ...item, publicMove: `product idea: someone should build dashboard tool ${idx}.`, takeMode: 'named_conviction' }
          : item
      ));
      return { ...res, text: JSON.stringify(parsed), provider: ideaProvider as any };
    }
    const target = options.modelChain?.[0] ?? { provider: res.provider, model: res.model };
    return { ...res, ...target, providerModel: target.model + '-snapshot' };
  });
  try {
    await generateOriginalProduction(input);
    expect(ideaJudgePrompt).toBeTruthy();
    expect(harness.generate.mock.calls.find(([o]) => o.task === 'idea_judgment')![0].system)
      .toContain('Strongly favor an original second-order AGI bet');
    expect(ideaJudgePrompt.authorSummary).toBeTruthy();
    expect(Array.isArray(ideaJudgePrompt.voiceExamples)).toBe(true);
    expect(ideaJudgePrompt.voiceExamples.length).toBeGreaterThanOrEqual(1);
    expect(ideaJudgeExclude).toEqual([ideaProvider]);
  } finally { steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('recovers cleanly on resume when a winning 2-premise challenger expires post-assessment without extra model calls', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const input = await setup('13');
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      const ids = JSON.parse(options.prompt!).premises.map((r: any) => r.id);
      return { provider: 'openai', model: 'gpt-6.1-sol', text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .6 })) }) };
    }
    const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
    const response = await normal(options);
    if (options.task === 'copy_judgment') {
      const prompt = JSON.parse(options.prompt!);
      const scored = JSON.parse(response.text);
      scored.assessments = scored.assessments.map((row: any, idx: number) => {
        const cand = prompt.candidates.find((c: any) => c.id === row.id);
        const isPrimary = cand?.ideaId === 'idea-0';
        return {
          ...row,
          assessment: {
            ...row.assessment,
            editorialScore: isPrimary ? (idx === 0 ? .88 : .82) : .96,
            dimensions: {
              ...row.assessment.dimensions,
              interest: { ...row.assessment.dimensions.interest, score: isPrimary ? .82 : .99 },
            },
          },
        };
      });
      response.text = JSON.stringify(scored);
    }
    return { ...response, ...target, providerModel: target.model + '-snapshot' };
  });
  try {
    const [winner] = await generateOriginalProduction(input);
    expect(winner.ideaId).not.toBe('idea-0');
    const expiredChallengerId = winner.ideaId!;
    // Winning challenger expires before queue admission while assessed:idea-0 retains idea-0's approved contender.
    await input.jobSession!.finishExpiredOriginalIdeas([expiredChallengerId], 'subject_expired');
    const reclaimed = (await claimGenerationJob('13', {}, input.jobSession!.job.policy, Date.now() + 2000))!;
    harness.generate.mockImplementation(async () => {
      throw new Error('Must not make extra model calls during post-assessment recovery');
    });
    const [fallbackWinner] = await generateOriginalProduction({ ...input, jobSession: new GenerationJobSession('13', reclaimed) });
    expect(fallbackWinner.ideaId).toBe('idea-0');
  } finally { steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('reuses funded challenger drafts under drafts_ready and respects explicit tournament null on resume', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const { resolveTournamentWriterTargets } = await import('@/lib/ai');
  const input = await setup('13');
  const writers = resolveTournamentWriterTargets(input.jobSession!.job.id);
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  const writeSlotsSeen: Array<{ excludeProviders?: string[]; ideaId: string }> = [];
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      const ids = JSON.parse(options.prompt!).premises.map((r: any) => r.id);
      return { provider: 'openai', model: 'gpt-6.1-sol', text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .6 })) }) };
    }
    if (options.task === 'tweet_writing') {
      const prompt = JSON.parse(options.prompt!);
      writeSlotsSeen.push({ excludeProviders: options.excludeProviders, ideaId: prompt.idea.id });
    }
    if (options.task === 'copy_judgment') {
      const prompt = JSON.parse(options.prompt!);
      if (prompt.candidates.length === 6) {
        // Defer cleanly after slot1 wrote drafts_ready:challengerId so we can expire primary idea-0.
        throw new AiBudgetError('budget_exhausted', 'daily');
      }
    }
    const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
    const response = await normal(options);
    return { ...response, ...target, providerModel: target.model + '-snapshot' };
  });
  try {
    await expect(generateOriginalProduction(input)).rejects.toThrow();
    const job = input.jobSession!.job;
    const challengerId = (job.checkpoints.selectedIdeas as string[]).find(id => id !== 'idea-0')!;
    expect(challengerId).toBeTruthy();
    expect(Array.isArray(job.checkpoints[`drafts_ready:${challengerId}`])).toBe(true);
    // Slot 1 must exclude Slot 0's provider so it cannot silently collapse providers.
    const slot1Call = writeSlotsSeen.find(call => call.ideaId === challengerId)!;
    expect(slot1Call.excludeProviders).toEqual([writers[0].provider]);

    await input.jobSession!.finishExpiredOriginalIdeas(['idea-0'], 'subject_expired');
    const reclaimed = (await claimGenerationJob('13', {}, input.jobSession!.job.policy, Date.now() + 2000))!;
    expect(reclaimed.checkpoints.selectedIdeas).toEqual([challengerId]);
    expect(reclaimed.checkpoints[`tournament:${challengerId}`]).toBeNull();

    const soloSession = new GenerationJobSession('13', reclaimed);
    harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
      if (options.task === 'tweet_writing') {
        throw new Error('Must not re-buy tweet_writing when funded sibling already holds drafts_ready');
      }
      const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
      const response = await normal(options);
      return { ...response, ...target, providerModel: target.model + '-snapshot' };
    });
    const [soloWinner] = await generateOriginalProduction({ ...input, jobSession: soloSession });
    expect(soloWinner.ideaId).toBe(challengerId);
    expect(soloWinner.assessmentReceipt!.tournamentComparison).toBeUndefined();
  } finally { steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('returns challenger to reserve on budget failure, marks retired drafts rejected on pre-assessment expiry, and keeps same-provider 2-premise fallback in one call', async () => {
  // Part A: budget_exhausted on slot 1 returns challenger to reserveIdeas rather than burning it.
  const agentBudgetId = `prod-retire-${crypto.randomUUID()}`;
  const jobBudget = (await claimGenerationJob(agentBudgetId, {}, 'policy-v3'))!;
  const sessionA = new GenerationJobSession(agentBudgetId, jobBudget);
  const ideas = [
    { id: 'idea-a', briefId: 'sub-a', status: 'generated', takeMode: 'one_liner' },
    { id: 'idea-b', briefId: 'sub-b', status: 'generated', takeMode: 'named_conviction' },
  ] as any[];
  const subjects = [{ id: 'sub-a' }, { id: 'sub-b' }];
  const makeDraft = (id: string, ideaId: string): any => ({
    draft: { id, ideaId, status: 'pending_assessment' as const, generationProvider: 'openai', rejectionCodes: [] as string[] },
  });
  const resBudget = await runOriginalProduction({
    session: sessionA,
    deps: {
      tournamentWriters: [{ provider: 'openai', model: 'gpt-6-astra' }, { provider: 'anthropic', model: 'claude-fable-5' }],
      hasBlindThirdPartyCritic: true,
      loadSubjects: async () => subjects,
      ideate: async () => ideas,
      validateSubjects: async () => {},
      write: (async (idea: any, _s: any, slot?: number) => {
        if (slot === 1) throw new AiBudgetError('budget_exhausted', 'job');
        return [makeDraft('d-a', idea.id)];
      }) as any,
      assess: async () => [],
      assessBlindTournament: (async (drafts: any[]) => {
        drafts.forEach(row => { row.draft.status = 'selected'; });
        return [{ ideaId: 'idea-a', draftCandidateId: 'd-a' }];
      }) as any,
      selectTournamentWinner: (rows) => rows[0],
    },
  });
  expect(resBudget.outcome).toBe('completed');
  expect(sessionA.job.checkpoints.selectedIdeas).toEqual(['idea-a']);
  expect(sessionA.job.checkpoints.reserveIdeas).toEqual(['idea-b']);

  // Part B: pre-assessment expiry of challenger retires it and rejects slot1Drafts (no orphaned pending_assessment).
  const agentExpiredId = `prod-expire-${crypto.randomUUID()}`;
  const jobExpired = (await claimGenerationJob(agentExpiredId, {}, 'policy-v3'))!;
  const sessionB = new GenerationJobSession(agentExpiredId, jobExpired);
  let persistedDrafts: any[] = [];
  let validateCount = 0;
  await runOriginalProduction({
    session: sessionB,
    deps: {
      tournamentWriters: [{ provider: 'openai', model: 'gpt-6-astra' }, { provider: 'anthropic', model: 'claude-fable-5' }],
      hasBlindThirdPartyCritic: true,
      loadSubjects: async () => subjects,
      ideate: async () => ideas,
      validateSubjects: async (_s, idea) => {
        validateCount += 1;
        // Fail on challenger pre-assessment check after slot1 already wrote pending_assessment drafts.
        if (idea?.id === 'idea-b' && validateCount >= 4) throw new Error('subject_expired');
      },
      write: (async (idea: any, _s: any, slot?: number) => [makeDraft(`d-${slot}`, idea.id)]) as any,
      assess: async () => [],
      assessBlindTournament: (async (drafts: any[], entrants: any) => {
        expect(entrants.map((e: any) => e.id)).toEqual(['idea-a']);
        drafts.forEach(row => { row.draft.status = 'selected'; });
        return [{ ideaId: 'idea-a', draftCandidateId: 'd-0' }];
      }) as any,
      selectTournamentWinner: (rows) => rows[0],
      persistDrafts: async (rows) => { persistedDrafts = rows; },
    },
  });
  expect(sessionB.job.checkpoints.expiredIdeaIds).toEqual(['idea-b']);
  expect(sessionB.job.checkpoints.selectedIdeas).toEqual(['idea-a']);
  expect(persistedDrafts.some(d => d.status === 'pending_assessment')).toBe(false);
  expect(persistedDrafts.find(d => d.id === 'd-1')).toMatchObject({ status: 'rejected', failureCategory: 'evidence' });

  // Part C: even if both premises were written by the same provider in 2-premise mode, qualifyContinuousOriginalDrafts keeps 1 blind call.
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  try {
    const adapterInput = await setup('13');
    const { buildSubjectPacket } = await import('@/lib/subject-packet');
    const { buildOriginalEditorialContext } = await import('@/lib/original-editorial-context');
    const { qualifyContinuousOriginalDrafts } = await import('@/lib/generation-v2');
    const mkBrief = (id: string, topic: string) => {
      const b: any = {
        id, topic, title: topic, summary: topic, authorOpportunity: topic, sourceLane: 'manual_core_exploit',
        evidenceMode: 'operator_opinion', evidence: [], evidenceIds: [], sourceDocumentIds: [], qualifiedClaimIds: [],
        storyClusterId: null, trendTopicId: null, trendHeadline: null, sourceBrief: topic, identityScore: .9, evidenceScore: 1, freshnessScore: 1,
      };
      b.subjectPacket = buildSubjectPacket(b, []);
      b.editorialContext = buildOriginalEditorialContext({ voiceProfile: adapterInput.voiceProfile, subject: b.subjectPacket, contentMode: 'opinion', voiceExamples: [] });
      return b;
    };
    const b1 = mkBrief('sub-1', 'energy');
    const b2 = mkBrief('sub-2', 'robotics');
    let judgeCalls = 0;
    adapterInput.originalEditorialPolicy = ORIGINAL_EDITORIAL_POLICY_VERSION;
    adapterInput.originalEditorialContext = b1.editorialContext;
    adapterInput.originalModelCall = async (_stage, options) => {
      judgeCalls += 1;
      const p = JSON.parse(options.prompt!);
      return {
        provider: 'google',
        model: 'gemini-4-carbon',
        stopReason: 'stop',
        text: JSON.stringify({
          assessments: p.candidates.map((c: any) => ({
            id: c.id,
            assessment: {
              editorialScore: .9, explanation: 'Good punch.', hardBlockers: [], diagnostics: [],
              dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(d => [d, { score: .9, explanation: 'Good.' }])),
            },
          })),
        }),
      };
    };
    const sameProviderPair: any[] = [
      { idea: { id: 'i1', briefId: b1.id, topic: 'energy', publicMove: 'power wins', claim: 'power wins', evidenceIds: [], contentMode: 'opinion' }, brief: b1, sourceDocuments: [], anchors: [], draft: { id: 'd1', agentId: '13', generationRunId: 'r1', ideaId: 'i1', content: 'power wins', format: 'short_punch', status: 'generated', rejectionCodes: [], generationProvider: 'openai', generationModel: 'gpt-6-astra' } },
      { idea: { id: 'i2', briefId: b2.id, topic: 'robotics', publicMove: 'actuators win', claim: 'actuators win', evidenceIds: [], contentMode: 'opinion' }, brief: b2, sourceDocuments: [], anchors: [], draft: { id: 'd2', agentId: '13', generationRunId: 'r1', ideaId: 'i2', content: 'actuators win', format: 'short_punch', status: 'generated', rejectionCodes: [], generationProvider: 'openai', generationModel: 'gpt-6-astra' } },
    ];
    const [singleCallWinner] = await qualifyContinuousOriginalDrafts({ input: adapterInput, evaluations: sameProviderPair, calls: [] });
    expect(judgeCalls).toBe(1);
    expect(singleCallWinner.assessmentReceipt!.tournamentComparison).toMatchObject({
      method: 'blind_third_party_critic',
      premiseCount: 2,
    });
  } finally { vi.unstubAllEnvs(); }
});

it('preserves repetitionContext across 2-premise blind shootout copy_judgment retries', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const input = await setup('13');
  const priorPost = await createTweet({
    agentId: input.agentId,
    content: 'quiet evenings beat standing networking receptions every time.',
    type: 'original',
    status: 'posted',
    xTweetId: 'x-prior-shootout-retry',
    postedAt: new Date(Date.now() - 2000).toISOString(),
  } as any);
  const steering = vi.spyOn(steeringStore, 'claimEditorialSteeringForJob').mockResolvedValue([]);
  const normal = harness.generate.getMockImplementation()!;
  const copyPrompts: Array<{ prompt: string; requestKey?: string }> = [];
  let failCopyOnce = true;

  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    if (options.task === 'idea_judgment') {
      const ids = JSON.parse(options.prompt!).premises.map((r: any) => r.id);
      return { provider: 'openai', model: 'gpt-6.1-sol', text: JSON.stringify({ scores: ids.map((id: string) => ({ id, score: .6 })) }) };
    }
    if (options.task === 'tweet_writing') {
      const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
      const response = await normal(options);
      return { ...response, ...target, providerModel: target.model + '-snapshot' };
    }
    if (options.task === 'copy_judgment') {
      copyPrompts.push({ prompt: options.prompt!, requestKey: options.spendContext?.requestKey });
      if (failCopyOnce) {
        failCopyOnce = false;
        throw new Error('provider_pending');
      }
      const target = options.modelChain?.[0] ?? { provider: 'google', model: 'gemini-4-carbon' };
      const response = await normal(options);
      return { ...response, ...target, providerModel: target.model + '-snapshot' };
    }
    const target = options.modelChain?.[0] ?? { provider: 'openai', model: 'gpt-6-astra' };
    const response = await normal(options);
    return { ...response, ...target, providerModel: target.model + '-snapshot' };
  });

  try {
    await expect(generateOriginalProduction(input)).rejects.toThrow('provider_pending');
    const failedJob = input.jobSession!.job;
    expect(failedJob.stage).toBe('copy_judgment');
    expect(failedJob.checkpoints.selectedIdeas).toEqual(['idea-0', 'idea-1']);
    expect(failedJob.checkpoints['repetition_context:idea-0']).toBeUndefined();
    const savedRepetition = failedJob.checkpoints['repetition_context:idea-0+idea-1'] as any;
    expect(savedRepetition).toBeDefined();
    expect(savedRepetition.comparators.map((c: any) => c.tweetId)).toContain(priorPost.id);

    await input.jobSession!.finish([], 'provider_pending');
    const reclaimed = (await claimGenerationJob(
      '13',
      {},
      failedJob.policy,
      input.jobSession!.job.nextAttemptAt + 1,
    ))!;
    expect(reclaimed.id).toBe(failedJob.id);
    expect(reclaimed.stage).toBe('copy_judgment');

    const [winner] = await generateOriginalProduction({
      ...input,
      jobSession: new GenerationJobSession('13', reclaimed),
    });

    expect(copyPrompts).toHaveLength(2);
    expect(copyPrompts[1].prompt).toBe(copyPrompts[0].prompt);
    expect(copyPrompts[1].requestKey).toBe(copyPrompts[0].requestKey);
    expect(JSON.parse(copyPrompts[0].prompt).repetitionContext).toBeDefined();
    expect(JSON.parse(copyPrompts[1].prompt).repetitionContext).toBeDefined();
    expect(harness.repetitionInputs).toHaveLength(2);
    expect(harness.repetitionInputs[1]).toEqual(harness.repetitionInputs[0]);
    expect(winner.assessmentReceipt?.editorialDecision?.repetition?.assessment.verdict).toBe('fresh');
  } finally { steering.mockRestore(); vi.unstubAllEnvs(); }
});

it('never boosts topics named in negative-polarity kind=topic steering rows in rankOriginalPremises', () => {
  const ideas = [
    { id: 'minerals-idea', briefId: 'minerals-brief', topic: 'minerals', publicMove: 'Lithium refining stays bottlenecked.',
      generatorRankScore: 0.7, noveltyScore: 0.7, identityScore: 0.7, takeMode: 'named_conviction' },
    { id: 'ai-idea', briefId: 'ai-brief', topic: 'ai infrastructure', publicMove: 'Grid delays reprice compute clusters.',
      generatorRankScore: 0.7, noveltyScore: 0.7, identityScore: 0.7, takeMode: 'named_conviction' },
  ] as Parameters<typeof rankOriginalPremises>[0];
  const subjects = [
    {
      id: 'minerals-brief',
      topic: 'minerals',
      editorialContext: {
        editorialSteering: [
          { id: 'ban-minerals', kind: 'topic', topic: 'minerals', instruction: 'stop talking about minerals', scope: 'standing', provenance: 'explicit_authenticated_owner', ownerUserId: '1' },
        ],
      },
    },
    {
      id: 'ai-brief',
      topic: 'ai infrastructure',
      editorialContext: {
        editorialSteering: [
          { id: 'prefer-ai', kind: 'topic', topic: 'ai infrastructure', instruction: 'focus more on ai infrastructure bottlenecks', scope: 'standing', provenance: 'explicit_authenticated_owner', ownerUserId: '1' },
        ],
      },
    },
  ] as unknown as Parameters<typeof rankOriginalPremises>[1];
  const ranked = rankOriginalPremises(ideas, subjects);
  const mineralsRow = ranked.find((r) => r.id === 'minerals-idea')!;
  const aiRow = ranked.find((r) => r.id === 'ai-idea')!;
  expect(mineralsRow.premiseRanking.steering).toBe(0);
  expect(aiRow.premiseRanking.steering).toBe(1);
});

it('matches whole topic phrases and keeps take/copy examples from buying a topic boost', () => {
  const topics = ['AI/software', 'retail', 'supply chain', 'airlines', 'openai', 'biology', 'startups', 'concerts', 'poetry'];
  const ideas = topics.map(topic => ({ id: topic, topic, briefId: topic, publicMove: 'A direct thought.' })) as Parameters<typeof rankOriginalPremises>[0];
  const subjects = topics.map(topic => ({ id: topic, topic, editorialContext: { editorialSteering: [
    { kind: 'topic', instruction: 'Focus on AI.', topic: 'AI' },
    { kind: 'topic', instruction: 'Never post about airlines.' },
    { kind: 'topic', instruction: 'Please don’t post about concerts.', topic: 'concerts' },
    { kind: 'topic', instruction: 'I don’t like poetry.', topic: 'poetry' },
    { kind: 'topic', instruction: 'Prioritize detail on chainmail.' },
    { kind: 'copy', instruction: 'Simpler phrasing on biology.', topic: 'biology' },
    { kind: 'take', instruction: 'Apply more scrutiny here.', topic: 'startups' },
  ] } })) as unknown as Parameters<typeof rankOriginalPremises>[1];
  const boosted = rankOriginalPremises(ideas, subjects).filter(idea => idea.premiseRanking.steering).map(idea => idea.topic);
  expect(boosted).toEqual(['AI/software']);
});

it('reserves the consequence bonus for a decision with an object or a concrete downstream change', () => {
  const ideas = ['Power is the story of 2028.', 'When inference gets cheaper, vendors lose pricing power.']
    .map((publicMove, index) => ({ id: String(index), topic: 'AI', briefId: 'ai', publicMove,
      identityScore: .8, generatorRankScore: .8, noveltyScore: .8 })) as Parameters<typeof rankOriginalPremises>[0];
  const ranked = rankOriginalPremises(ideas, []);
  expect(ranked.find(row => row.id === '0')!.premiseRanking.consequence).toBeCloseTo(.52);
  expect(ranked.find(row => row.id === '1')!.premiseRanking.consequence).toBeCloseTo(.87);
});

it('compares a pinned incumbent in an isolated durable job and atomically promotes a clear winner', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'offline-fable');
  vi.stubEnv('GEMINI_API_KEY', 'offline-carbon');
  const input = await setup('13');
  const agent = { id: '13', handle: 'geoffwoo' } as any;
  const { createTweetFromGeneratedCandidate } = await import('@/lib/tweet-persistence');
  const { requestQueueRegeneration, advanceQueueRegeneration } = await import('@/lib/queue-regeneration');
  const gate = await import('@/lib/automation-entitlement');
  const context = await import('@/lib/generation-context');
  const spies = [
    vi.spyOn(gate, 'assertAgentAutomationEntitlement').mockResolvedValue(input.entitlement!),
    vi.spyOn(storageStore, 'getProtocolSettings').mockResolvedValue({ durableGenerationEnabled: true } as any),
    vi.spyOn(storageStore, 'getAnalysis').mockResolvedValue(input.analysis),
    vi.spyOn(context, 'buildGenerationContext').mockImplementation(async () => ({ ...input, allTweets: await storageStore.getTweets('13') } as any)),
  ];
  const normal = harness.generate.getMockImplementation()!;
  let rewrite = false;
  let before = '';
  let ballot: any;
  harness.generate.mockImplementation(async (options: GenerateTextOptions) => {
    const target = options.modelChain?.[0] || { provider: 'openai', model: 'gpt-6-astra' };
    const payload = JSON.parse(options.prompt);
    if (options.task === 'idea_judgment') {
      return { ...target, text: JSON.stringify({ scores: payload.premises.map((p: any) => ({id:p.id, score:.8})) }) };
    }
    if (options.task === 'copy_judgment' && payload.A) {
      ballot = payload;
      return { ...target, text: JSON.stringify({ winner: payload.A === before ? 'B' : 'A', sameSubject:true, reason:'Sharper, specific detail.' }) };
    }
    const response = await normal(options);
    if (options.task === 'tweet_writing') {
      const parsed = JSON.parse(response.text);
      const phrases = rewrite
        ? ['my dinner party guest list is whoever helped cook.', 'if you chopped the onions you get the good chair.', 'pasta for whoever brought a bottle.']
        : ['the best dinner is an empty calendar.', 'i want a night with no invitations.', 'a reservation for nobody sounds great.'];
      parsed.drafts.forEach((draft: any, i: number) => { draft.content = phrases[i]; });
      return { ...response, ...target, text: JSON.stringify(parsed) };
    }
    return { ...response, ...target };
  });
  try {
    const [winner] = await generateOriginalProduction(input);
    expect(winner).toBeDefined();
    const original = await createTweetFromGeneratedCandidate('13', winner, { status: 'queued' });
    const scheduler = await getGenerationJob('13');
    before = original.content;
    input.recentPosts = [before];
    rewrite = true;
    const start = await requestQueueRegeneration(agent, original.id);
    expect(start.entries[0].state).toBe('pending');
    expect((await requestQueueRegeneration(agent, original.id)).id).toBe(start.id);
    expect((await storageStore.getTweet(original.id))?.status).toBe('queued');
    const requests = harness.briefRequests.length;
    const result = await advanceQueueRegeneration(agent);
    expect(result?.entries[0]).toMatchObject({ state: 'replaced', before, reason:'Sharper, specific detail.' });
    expect([ballot.A,ballot.B]).toContain(before);
    expect(JSON.stringify(ballot)).not.toContain(original.draftCandidateId!);
    expect(harness.briefRequests.length).toBe(requests);
    expect(harness.normalizationCalls.at(-1).recentPosts).not.toContain(before);
    expect(await getGenerationJob('13')).toEqual(scheduler);
    const replacement = await storageStore.getTweet(result!.entries[0].replacementId!);
    expect(replacement).toMatchObject({ status: 'queued', parentTweetId: original.id, parentDraftCandidateId: original.draftCandidateId });
    expect(getGeneratedPublishIssue(replacement!, { agentId: '13', accountHandle: 'geoffwoo' })).toBeNull();
    expect(await storageStore.getTweet(original.id)).toMatchObject({status: 'quarantined'});
    const calls = harness.generate.mock.calls.length;
    expect(await advanceQueueRegeneration(agent)).toEqual(result);
    expect(harness.generate).toHaveBeenCalledTimes(calls);
  } finally {
    spies.forEach(spy => spy.mockRestore());
    vi.unstubAllEnvs();
  }
});
