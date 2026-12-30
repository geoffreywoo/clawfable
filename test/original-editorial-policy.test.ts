import { alternateReviewCounts, runOriginalModelStage } from '@/lib/original-model-stage';
import { claimGenerationJob, GenerationJobSession } from '@/lib/generation-job';
import { buildAudienceRanking } from '@/lib/audience-ranking';
import { describe, expect, it, vi } from 'vitest';
import { normalizeIdeaCandidatesV2, preflightDraft, qualifyContinuousOriginalDrafts, originalMultiPremiseAssessmentContext, originalReturnComparisonTexts, selectContinuousTournamentWinner, type GenerateTweetBatchV2Input } from '@/lib/generation-v2';
import { ORIGINAL_EDITORIAL_POLICY_VERSION, ORIGINAL_EDITORIAL_QUALITY_THRESHOLD, breakoutTakeRankScore, isCurrentOriginalEditorialDecision, originalEditorialPreflightBlockers } from '@/lib/original-editorial-policy';
import { createOriginalAssessmentReceipt, getOriginalAssessmentReceiptIssue } from '@/lib/original-assessment-receipt';
import { EDITORIAL_DIMENSIONS, EDITORIAL_HARD_BLOCKERS, editorialAssessmentRequest, type EditorialAssessment } from '@/lib/editorial-contract';
import { GROUNDED_TAKE_POLICY_VERSION } from '@/lib/grounded-take-policy';
import { buildSubjectPacket } from '@/lib/subject-packet';
import { buildOriginalEditorialContext } from '@/lib/original-editorial-context';
import { buildOriginalPremiseJudgePrompt } from '@/lib/original-premise-judgment';
import { getGeneratedPublishIssue } from '@/lib/generation-origin';
import { assessOriginalRepetition, buildOriginalRepetitionContext } from '@/lib/original-repetition';
import { isNearDuplicate } from '@/lib/survivability';
import type { Tweet, TweetPerformance } from '@/lib/types';

vi.mock('@/lib/account-taste', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/account-taste')>(),
  assessAccountTaste: () => ({ nativeVoiceScore: .1, casualStartupScore: .1, stiffnessRisk: .9,
    cringeRisk: .9, truthfulnessRisk: 0, technicalCredibilityScore: .1, voiceDriftRisk: .9,
    statusTextureRisk: 0, generatedPatternRisk: .9, sourceCopyRisk: 0 }),
}));

function fixture(scores = [.78, .85, .8]) {
  const voiceProfile = { accountHandle: 'geoffwoo', tone: 'casual', topics: ['health'], antiGoals: [],
    communicationStyle: 'short ordinary words', summary: 'A founder who cares about health.' } as any;
  const brief: any = { id: 'subject', topic: 'health', title: 'A quiet dinner', summary: 'A personal preference.',
    authorOpportunity: 'A plain opinion.', sourceLane: 'manual_core_exploit', evidenceMode: 'operator_opinion',
    evidence: [], evidenceIds: [], sourceDocumentIds: [], qualifiedClaimIds: [], storyClusterId: null,
    trendTopicId: null, trendHeadline: null, sourceBrief: 'Opinion, no factual premise.', identityScore: .9,
    evidenceScore: 1, freshnessScore: 1 };
  brief.subjectPacket = buildSubjectPacket(brief, []);
  const context = buildOriginalEditorialContext({ voiceProfile, subject: brief.subjectPacket, contentMode: 'opinion', voiceExamples: [] });
  brief.editorialContext = context;
  const idea: any = { id: 'idea', briefId: brief.id, topic: 'health', publicMove: 'i would take the quiet dinner.',
    claim: 'i would take the quiet dinner.', evidenceIds: [], noveltyScore: .8, identityScore: .9,
    evidenceScore: 1, contentMode: 'opinion' };
  const evaluations: any[] = ['a quiet dinner sounds good to me.', 'i would take the quiet dinner.', 'the dinner without a guest list, please.']
    .map((content, index) => ({ idea, brief, sourceDocuments: [], anchors: [], draft: {
      id: `draft-${index}`, agentId: '13', generationRunId: 'test-generation', ideaId: idea.id, content,
      format: 'short_punch', status: 'generated', rejectionCodes: [], generationModel: 'gpt-6-astra', generationProvider: 'openai',
    } }));
  const assessments: EditorialAssessment[] = scores.map(editorialScore => ({ editorialScore, explanation: 'Worthwhile in the author voice.',
    hardBlockers: [], diagnostics: [],
    dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(dimension => [dimension, { score: .8,
      explanation: 'Dimension diagnosis.' }])) as EditorialAssessment['dimensions'] }));
  const call = vi.fn(async (_stage, options) => ({ text: JSON.stringify({ assessments:
    JSON.parse(options.prompt).candidates.map((candidate: any) => ({ id: candidate.id, assessment: assessments[Number(candidate.id.split('-')[1])] })) }),
    provider: 'openai', model: 'gpt-6-astra', stopReason: 'stop' }));
  const input: GenerateTweetBatchV2Input = { agentId: '13', count: 1, durableGeneration: true, mode: 'live',
    modelStack: 'publishing_v2_astra', originalEditorialPolicy: ORIGINAL_EDITORIAL_POLICY_VERSION,
    originalEditorialContext: context, originalModelCall: call as any, voiceProfile,
    allTweets: [], recentPosts: [], signals: [], memory: null, trending: [], analysis: {} as any,
    learnings: { voiceCorpus: { active: true, snapshotId: 'voice-current' } } as any,
    style: { autonomyMode: 'balanced', trendMixTarget: 25, banditPolicy: null } as any };
  return { input, evaluations, assessments, call };
}

describe('continuous original editorial decision', () => {
  it('defers only server-eligible return comparisons to the semantic editor, preserving exact and queued duplicates', () => {
    const original = 'i want founders building by choice rather than selling because they need liquidity.';
    const context = { comparators: [{ content: original, status: 'posted', reuseEligible: true }] } as any;
    expect(originalReturnComparisonTexts('a new expression of the same choice', [original, 'unmatched'], context)).toEqual(['unmatched']);
    expect(originalReturnComparisonTexts(original.toUpperCase(), [original], context)).toEqual([original]);
    expect(originalReturnComparisonTexts('new wording', [original], context, [{ content: original, status: 'queued' }])).toEqual([original]);
    expect(originalReturnComparisonTexts('new wording', [original], { comparators: [{ content: original, status: 'posted', reuseEligible: false }] } as any)).toEqual([original]);
  });

  it('lets a second fully spaced return reach the editor without requiring its previous return to go viral', () => {
    const day = 24 * 60 * 60 * 1000, firstNow = Date.parse('2026-10-01T00:00:00Z');
    const historical = (id: string, age: number, content: string) => ({ id, agentId: '13', type: 'original',
      status: 'posted', content, xTweetId: `x-${id}`, topic: 'AI', postedAt: new Date(firstNow - age * day).toISOString(),
      createdAt: new Date(firstNow - age * day).toISOString() }) as Tweet;
    const winner = historical('winner', 30, 'paying for AI should buy judgment. challenge the assignment before doing it.');
    const earlier = Array.from({ length: 25 }, (_, i) => historical(`earlier-${i}`, 25 - i / 2, `Independent earlier observation ${i}.`));
    const performance: TweetPerformance[] = [winner, ...earlier.slice(0, 8)].map(post => ({
      tweetId: post.id, xTweetId: post.xTweetId!, content: post.content, topic: 'AI', format: 'observation',
      postedAt: post.postedAt!, checkedAt: new Date(Date.parse(post.postedAt!) + day).toISOString(),
      likes: post.id === 'winner' ? 120 : 10, retweets: 2, replies: 1, impressions: 1000,
      engagementRate: 1.3, source: 'autopilot', wasViral: post.id === 'winner',
    }));
    const originalContext = buildOriginalRepetitionContext({ tweets: [winner, ...earlier], performance, query: winner.content, now: firstNow });
    const priorReturn = historical('prior-return', 0, `${winner.content} even when agreement is easier.`);
    const { proof, issue } = assessOriginalRepetition({ context: originalContext, content: priorReturn.content,
      assessment: { verdict: 'repeat', matchedTweetIds: ['winner'], explanation: 'Return to the measured winner.' } });
    expect(issue).toBeNull();
    priorReturn.assessmentReceipt = { editorialDecision: { repetition: proof! } } as any;
    const intervening = Array.from({ length: 21 }, (_, i) => historical(`later-${i}`, -(i + 1) / 2, `Independent later observation ${i}.`));
    const history = [priorReturn, winner, ...earlier, ...intervening];
    const now = firstNow + 15 * day;
    const context = buildOriginalRepetitionContext({ tweets: history, performance, query: winner.content, now });
    expect(context.comparators.find(row => row.tweetId === 'winner')?.reuseEligible).toBe(true);
    expect(context.comparators.find(row => row.tweetId === priorReturn.id)).toMatchObject({ reuseEligible: false,
      eligibilityReasons: ['mature_viral_evidence_unavailable'] });
    const candidate = `${priorReturn.content} i want an honest answer.`;
    const texts = [winner.content, priorReturn.content];
    expect(isNearDuplicate(candidate, texts, .55).isDuplicate).toBe(true);
    expect(originalReturnComparisonTexts(candidate, texts, context, history)).toEqual([]);
    expect(originalReturnComparisonTexts(priorReturn.content, texts, context, history)).toEqual([priorReturn.content]);
    expect(originalReturnComparisonTexts(candidate, texts, context, [...history, { ...priorReturn, status: 'queued' }])).toEqual([priorReturn.content]);

    const unlinked = structuredClone(context);
    unlinked.comparators.find(row => row.tweetId === priorReturn.id)!.tweetId = 'unlinked';
    expect(originalReturnComparisonTexts(candidate, texts, unlinked, history)).toEqual([priorReturn.content]);
    const tooRecent = buildOriginalRepetitionContext({ tweets: history, performance, query: winner.content, now: firstNow + 13 * day });
    expect(originalReturnComparisonTexts(candidate, texts, tooRecent, history)).toEqual(texts);
    const deletedHistory = history.map(post => post.id === priorReturn.id ? { ...post, status: 'deleted_from_x' as const } : post);
    const deleted = buildOriginalRepetitionContext({ tweets: deletedHistory, performance, query: winner.content, now });
    expect(originalReturnComparisonTexts(candidate, texts, deleted, deletedHistory)).toEqual(texts);
  });

  it('lets a measured manual winner reach the one editor through all operator-history fuzzy gates', async () => {
    const f = fixture([.9, .9, .9]);
    const day = 24 * 60 * 60 * 1000, now = Date.now();
    const original = 'i would take the quiet dinner. no speeches, no seating chart, just a conversation that can wander.';
    const content = 'i would take the quiet dinner. no speeches or seating chart, just a conversation free to wander.';
    const historical = (id: string, age: number, text: string) => ({ id, agentId: '13', type: 'original',
      status: 'posted', content: text, xTweetId: `x-${id}`, topic: 'health',
      postedAt: new Date(now - age * day).toISOString(), createdAt: new Date(now - age * day).toISOString() }) as Tweet;
    const winner = historical('manual-winner', 30, original);
    const intervening = Array.from({ length: 25 }, (_, i) => historical(`after-winner-${i}`, 25 - i / 2, `Independent observation ${i}.`));
    const history = [winner, ...intervening];
    const performance: TweetPerformance[] = [winner, ...intervening.slice(0, 8)].map(post => ({
      tweetId: post.id, xTweetId: post.xTweetId!, content: post.content, topic: 'health', format: 'observation',
      postedAt: post.postedAt!, checkedAt: new Date(Date.parse(post.postedAt!) + day).toISOString(),
      likes: post.id === winner.id ? 120 : 10, retweets: 2, replies: 1, impressions: 1000,
      engagementRate: 1.3, source: 'manual', authorshipProvenance: 'operator_composed', wasViral: post.id === winner.id,
    }));
    const context = buildOriginalRepetitionContext({ tweets: history, performance, query: content, now });
    expect(context.comparators.find(row => row.tweetId === winner.id)?.reuseEligible).toBe(true);
    expect(isNearDuplicate(content, [original], .68).isDuplicate).toBe(true);
    f.input.allTweets = history; f.input.recentPosts = [original]; f.input.originalRepetitionContext = context;
    f.input.learnings!.operatorVoiceReference = { bestPerformers: [performance[0]] } as any;
    const brief = f.evaluations[0].brief;
    brief.personalTopicSignalPremises = [original];
    brief.editorialContext = { ...f.input.originalEditorialContext!, repetitionHistory: context };
    const normalize = (publicMove: string, repetitionHistory = context, recentPosts = [original]) => normalizeIdeaCandidatesV2({
      raw: [{ briefId: brief.id, publicMove, contentMode: 'opinion', evidenceIds: [], factualRisk: 'low' }],
      agentId: '13', runId: 'manual-return', briefs: [{ ...brief, editorialContext: { ...brief.editorialContext, repetitionHistory } }] as any,
      voiceProfile: f.input.voiceProfile, recentPosts, blocks: [], simpleContract: true, now: new Date(now).toISOString(),
    })[0];
    const idea = normalize(content);
    expect(idea.status).toBe('generated');
    expect(normalize(original).rejectionCodes).toContain('recent_semantic_repeat');
    expect(normalize(content, { ...context, comparators: [] }, []).rejectionCodes).toContain('voice_anchor_semantic_reskin');
    const preflight = (text: string, options: { comparison?: boolean; anchor?: boolean; operator?: boolean; personal?: boolean } = {}) => {
      const entry = structuredClone(f.evaluations[0]);
      entry.idea = { ...idea, id: f.evaluations[0].idea.id };
      entry.draft.content = text;
      entry.anchors = options.anchor === false ? [] : [{ id: 'manual-anchor', content: original, topic: 'health' }];
      entry.brief.personalTopicSignalPremises = options.personal === false ? [] : [original];
      if (options.comparison === false) delete entry.brief.editorialContext.repetitionHistory;
      return preflightDraft({ ...entry, documents: [], blocks: [], input: { ...f.input,
        recentPosts: [], allTweets: [], learnings: options.operator === false ? null : f.input.learnings } });
    };
    // Each legacy history source actually blocks this take without its narrow
    // eligible comparison, so passing cannot hide an untested parallel gate.
    expect(preflight(content, { comparison: false, operator: false, personal: false }).draft.rejectionCodes).toContain('voice_anchor_reskin');
    expect(preflight(content, { comparison: false, anchor: false, personal: false }).draft.rejectionCodes).toContain('voice_anchor_semantic_reskin');
    expect(preflight(content, { comparison: false, anchor: false, operator: false }).draft.rejectionCodes).toContain('voice_anchor_semantic_reskin');
    const passed = preflight(content);
    expect(passed.draft.status).toBe('generated');
    expect(preflight(original).draft.rejectionCodes).toContain('voice_anchor_reskin');
    const bestPerformers = f.input.learnings!.operatorVoiceReference!.bestPerformers;
    f.input.learnings!.operatorVoiceReference!.bestPerformers = [...bestPerformers,
      { ...performance[0], tweetId: 'unmatched-operator', content: `${original} please.` }];
    expect(preflight(content, { anchor: false, personal: false }).draft.rejectionCodes).toContain('voice_anchor_semantic_reskin');
    f.input.learnings!.operatorVoiceReference!.bestPerformers = bestPerformers;
    f.call.mockImplementation(async (_stage, options) => ({ text: JSON.stringify({ assessments:
      JSON.parse(options.prompt).candidates.map((candidate: any) => ({ id: candidate.id, assessment: f.assessments[0],
        repetition: { verdict: 'repeat', matchedTweetIds: [winner.id], explanation: 'A measured winner after the required gap.' } })) }),
      provider: 'openai', model: 'gpt-6-astra', stopReason: 'stop' }));
    expect(await qualifyContinuousOriginalDrafts({ input: f.input, evaluations: [passed], calls: [] })).toHaveLength(1);
    expect(f.call).toHaveBeenCalledTimes(1);
  });
  function repetitionFixture(verdict: 'fresh' | 'repeat' | 'uncertain', matchedTweetIds: string[]) {
    const f = fixture([.95, .95, .95]);
    const now = Date.parse('2026-10-22T03:00:00Z');
    f.input.originalRepetitionContext = buildOriginalRepetitionContext({
      tweets: [{ id: '12583', agentId: '13', type: 'original', status: 'posted',
        xTweetId: '2110543871411183999', postedAt: '2026-10-15T01:30:45Z', createdAt: '2026-10-15T01:00:00Z',
        content: "vcs: i'm fine with a founder taking enough secondary to get rent off their mind. i don't need financial anxiety as proof they're all in." } as any],
      performance: [], query: 'founder secondary mortgage financial anxiety', now,
    });
    f.call.mockImplementation(async (_stage, options) => ({ text: JSON.stringify({ assessments:
      JSON.parse(options.prompt).candidates.map((candidate: any) => ({ id: candidate.id,
        assessment: f.assessments[Number(candidate.id.split('-')[1])],
        repetition: { verdict, matchedTweetIds, explanation: 'Explicit same-take comparison.' } })) }),
      provider: 'openai', model: 'gpt-6-astra', stopReason: 'stop' }));
    return f;
  }

  it('uses the same final call to reject a paraphrased nonviral take despite a high score', async () => {
    const f = repetitionFixture('repeat', ['12583']);
    f.evaluations.forEach(row => { row.draft.content = "i'm fine with a founder selling enough shares to pay off their mortgage. financial anxiety isn't a requirement."; });
    expect(await qualifyContinuousOriginalDrafts({ input: f.input, evaluations: f.evaluations, calls: [] })).toEqual([]);
    expect(f.call).toHaveBeenCalledTimes(1);
    expect(f.evaluations.every(row => row.draft.rejectionCodes.includes('editorial_substantive_duplicate'))).toBe(true);
    expect(JSON.parse(f.call.mock.calls[0][1].prompt).repetitionContext.comparators[0].tweetId).toBe('12583');
    expect(f.call.mock.calls[0][1].system).toContain('Shared topics alone are not the same take');
  });

  it('keeps a genuinely fresh thought eligible and binds its comparison proof to the receipt', async () => {
    const f = repetitionFixture('fresh', []);
    const selected = await qualifyContinuousOriginalDrafts({ input: f.input, evaluations: f.evaluations, calls: [] });
    expect(selected).toHaveLength(1);
    const proof = selected[0].assessmentReceipt?.editorialDecision?.repetition;
    expect(proof?.assessment.verdict).toBe('fresh');
    expect(proof?.contentHash).toBe(selected[0].assessmentReceipt?.contentHash);
    expect(getGeneratedPublishIssue(selected[0], { agentId: '13', accountHandle: 'geoffwoo' })).toBeNull();
    expect(f.call).toHaveBeenCalledTimes(1);
  });

  it.each([['uncertain', []], ['repeat', ['invented-post']]] as const)('cannot approve %s repetition evidence', async (verdict, ids) => {
    const f = repetitionFixture(verdict, [...ids]);
    expect(await qualifyContinuousOriginalDrafts({ input: f.input, evaluations: f.evaluations, calls: [] })).toEqual([]);
    expect(f.call).toHaveBeenCalledTimes(1);
  });

  it('judges once, chooses the best passing sibling, and preserves diagnostics without old scores', async () => {
    const { input, evaluations, call } = fixture();
    const selected = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
    expect(call).toHaveBeenCalledTimes(1);
    expect(selected).toHaveLength(1);
    expect(selected[0].draftCandidateId).toBe('draft-1');
    expect(evaluations.map(row => row.draft.status)).toEqual(['reserve', 'selected', 'reserve']);
    expect(selected[0].finalCriticScores).toBeNull();
    expect(selected[0].judgeBreakdown).toBeNull();
    expect(selected[0].assessmentReceipt?.editorialDecision?.assessment.dimensions.originality.score).toBe(.8);
    expect(isCurrentOriginalEditorialDecision(evaluations[1].draft.editorialDecision)).toBe(true);
    expect(getGeneratedPublishIssue(selected[0], { agentId: '13', accountHandle: 'geoffwoo' })).toBeNull();
    expect(call.mock.calls[0][1].system).toContain('Do not demand a forecast');
    expect(call.mock.calls[0][1].system).not.toContain('frontierLead');
  });

  it.each([true, false])('resolves tied approvals using the voice, substance and shareability of marked takes (marked %s)', async marked => {
    const { input, evaluations, assessments, call } = fixture([.85, .85, .85]);
    if (marked) input.originalEditorialContext!.groundedTakePolicy = GROUNDED_TAKE_POLICY_VERSION;
    else delete input.originalEditorialContext!.groundedTakePolicy;
    // Same underlying preference. The loudest version has weak voice and
    // substance; the flat version has little interest or originality.
    evaluations[0].draft.content = 'networking is dead. agree or disagree?';
    evaluations[1].draft.content = 'a quiet dinner sounds nice.';
    evaluations[2].draft.content = 'i would trade the whole reception for dinner with one person i came to see.';
    Object.assign(assessments[0].dimensions.voice, { score: .35 });
    Object.assign(assessments[0].dimensions.substance, { score: .4 });
    Object.assign(assessments[0].dimensions.interest, { score: .99 });
    Object.assign(assessments[0].dimensions.originality, { score: .95 });
    Object.assign(assessments[2].dimensions.originality, { score: .85 });
    const [selected] = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
    expect(selected.draftCandidateId).toBe('draft-2');
    expect(selected.judgeScore).toBe(.85);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][1].system.includes('the line a knowledgeable reader might quote')).toBe(marked);
  });

  it.each(EDITORIAL_HARD_BLOCKERS)('rejects %s even at a perfect editorial score', async blocker => {
    const { input, evaluations, assessments } = fixture([1, 1, 1]);
    assessments.forEach(assessment => { assessment.hardBlockers = [blocker]; });
    expect(await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] })).toEqual([]);
    expect(evaluations.every(row => row.draft.rejectionCodes.includes(`editorial_${blocker}`))).toBe(true);
  });

  it('accepts the exact provisional threshold and rejects its lower neighbor', async () => {
    const { input, evaluations } = fixture([.749, ORIGINAL_EDITORIAL_QUALITY_THRESHOLD, .1]);
    const selected = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
    expect(selected[0].draftCandidateId).toBe('draft-1');
    expect(evaluations[0].draft.rejectionCodes).toEqual(['editorial_below_threshold']);
  });

  it('retains malformed and unavailable judgment as unfinished paid work', async () => {
    const { input, evaluations, call } = fixture();
    call.mockResolvedValueOnce({ text: '{"assessments":[]}', provider: 'openai', model: 'gpt-6-astra', stopReason: 'stop' });
    await expect(qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] })).rejects.toThrow('malformed_output');
    expect(evaluations.every(row => row.draft.status === 'pending_assessment')).toBe(true);
    const next = fixture(); next.call.mockRejectedValueOnce(new Error('provider_pending'));
    await expect(qualifyContinuousOriginalDrafts({ input: next.input, evaluations: next.evaluations, calls: [] })).rejects.toThrow('provider_pending');
    expect(next.evaluations.every(row => row.draft.status === 'generated')).toBe(true);
  });

  it('moves style floors to diagnostics only for the authorized account policy', () => {
    const { input, evaluations } = fixture();
    const run = (agentId: string) => {
      const entry = structuredClone(evaluations[0]);
      return preflightDraft({ ...entry, documents: [], input: { ...input, agentId }, blocks: [] }).draft;
    };
    expect(run('13').status).toBe('generated');
    expect(run('13').diagnosticCodes).toContain('final_native_voice_below_floor');
    expect(run('other-account').status).toBe('rejected');
  });

  it('blocks repeated shapes and unsolicited wishlists before paid judgment, honoring only explicit owner requests', async () => {
    const { input, evaluations, call } = fixture();
    const check = (text: string, history: string[], request?: string) => {
      const entry = structuredClone(evaluations[0]);
      entry.draft.content = text;
      entry.brief.operatorTopicContext = { entityRoles: [], strippedEventTerms: [], relationshipStatus: 'unverified',
        ...(request ? { ownerRequestedTopic: request } : {}) };
      const tweets = history.map((content, i) => ({ content, id: String(i), type: 'original',
        status: i ? 'queued' : 'posted', createdAt: new Date(i * 1000).toISOString() })) as Tweet[];
      return preflightDraft({ ...entry, documents: [], blocks: [], input: { ...input, allTweets: tweets } });
    };
    const draft = "aws product idea: charge the person who orders the tokens.";
    expect(check(draft, []).draft.rejectionCodes).toContain('generic_product_wishlist');
    expect(check(draft, [], 'write about cloud billing').draft.rejectionCodes).toContain('generic_product_wishlist');
    expect(check(draft, [], 'write an AWS product idea for cloud billing').draft.rejectionCodes).not.toContain('generic_product_wishlist');
    for (const steering of ['fewer product ideas', 'enough with the wishlist posts', 'product ideas',
      'drop the wishlist posts', "don't write more product ideas", 'more cloud billing. product ideas are getting old.',
      'i read a post about product ideas', 'the draft wishlist was popular']) {
      expect(check(draft, [], steering).draft.rejectionCodes).toContain('generic_product_wishlist');
    }
    expect(check(draft, [], 'give me more wishlist posts').draft.rejectionCodes).not.toContain('generic_product_wishlist');
    expect(check('cheap tokens tax attention.', ['rent is due.', 'walk home together.', 'winter is early.', 'sell the desk.']).draft.diagnosticCodes).toContain('shape_repeat');
    const repeated = check('who pays the rent?', ['who owns the rack?', 'who sets the price?']);
    expect(repeated.draft.diagnosticCodes).toContain('shape_repeat');
    expect(repeated.draft.rejectionCodes).not.toContain('shape_repeat');
    expect(originalEditorialPreflightBlockers(['shape_repeat', 'generic_product_wishlist'])).toEqual(['owner_restriction']);
    expect(originalEditorialPreflightBlockers(['shape_repeat_not_x_pivot'])).toEqual(['owner_restriction']);
    expect(originalEditorialPreflightBlockers(['shape_repeat_attributed_says'])).toEqual(['owner_restriction']);
    expect(originalEditorialPreflightBlockers(['shape_repeat_formulaic_streak'])).toEqual(['owner_restriction']);
    const wishlistBlocked = check(draft, ['rent is due.']);
    expect(await qualifyContinuousOriginalDrafts({ input, calls: [], evaluations: [wishlistBlocked] })).toEqual([]);
    expect(call).not.toHaveBeenCalled();
  });

  it('ranks a breakout highest, penalizes repeated shapes and prescriptiveness, strips noisy register-floor diagnostics, and enforces voice/substance floors', async () => {
    const { input, evaluations, assessments, call } = fixture([.88, .83, .99]);
    evaluations[0].draft.diagnosticCodes = ['generated_writing_pattern'];
    evaluations[1].draft.diagnosticCodes = ['final_stiffness_risk'];
    assessments[1].dimensions.interest.score = .97;
    assessments[1].dimensions.originality.score = .93;
    assessments[1].dimensions.conviction.score = .98;
    assessments[2].dimensions.voice.score = .779;
    const [winner] = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
    expect(winner.draftCandidateId).toBe('draft-1');
    expect(evaluations[2].draft.status).toBe('rejected');
    expect(JSON.parse(call.mock.calls[0][1].prompt).diagnosticCodes).toEqual({
      'draft-0': ['generated_writing_pattern'], 'draft-1': [], 'draft-2': [],
    });
    const assessment = assessments[1];
    const score = breakoutTakeRankScore(assessment);
    expect(score).toBeCloseTo(.26 * .97 + .22 * .93 + .18 * .98 + .14 * .8 + .12 * .8 + .08 * .8);
    expect(call.mock.calls[0][1].system).not.toMatch(/0?\.78\b|0?\.72\b/);
    expect(breakoutTakeRankScore(assessment, "i'd pay for a rack dashboard")).toBeCloseTo(score - .15);
    expect(breakoutTakeRankScore(assessment, 'cheap tokens tax attention.', ['shape_repeat'])).toBeCloseTo(score - .08);
    assessment.dimensions.substance.score = .9;
    expect(breakoutTakeRankScore(assessment)).toBeCloseTo(score + .12 * .1);
    assessment.dimensions.voice.score = .78;
    assessment.dimensions.substance.score = .72;
    expect(Number.isFinite(breakoutTakeRankScore(assessment))).toBe(true);
    assessment.dimensions.substance.score = .719;
    expect(breakoutTakeRankScore(assessment)).toBe(-Infinity);
  });

  it('requires affirmative authenticated steering for the matching idea topic and respects an explicit veto', () => {
    const { input, evaluations: [entry] } = fixture();
    const steering = { instruction: 'want more product ideas', topic: entry.brief.topic, provenance: 'explicit_authenticated_owner' };
    const codes = (editorialSteering: typeof steering[]) => normalizeIdeaCandidatesV2({
      agentId: input.agentId, runId: 'wishlist', briefs: [{ ...entry.brief, editorialContext: { ...input.originalEditorialContext, editorialSteering } }],
      raw: [{ briefId: entry.brief.id, publicMove: "i'd happily pay for a dinner pager.", contentMode: 'opinion', evidenceIds: [] }],
      voiceProfile: input.voiceProfile, recentPosts: [], blocks: [], simpleContract: true, now: '2026-12-08T00:00:00Z',
    })[0].rejectionCodes;
    expect(codes([steering])).not.toContain('generic_product_wishlist');
    expect(codes([{ ...steering, topic: 'railways' }])).toContain('generic_product_wishlist');
    expect(codes([{ ...steering, provenance: 'learned' }])).toContain('generic_product_wishlist');
    expect(codes([steering, { ...steering, instruction: 'fewer product ideas' }])).toContain('generic_product_wishlist');
    expect(codes([{ ...steering, instruction: 'write more agi takes, not product ideas' }])).toContain('generic_product_wishlist');
    expect(codes([{ ...steering, instruction: 'post anything except product ideas' }])).toContain('generic_product_wishlist');
    expect(codes([{ ...steering, instruction: "i'm tired of product ideas, write more agi takes" }])).toContain('generic_product_wishlist');
  });

  it.each(['originality', 'interest'] as const)('holds clearly weak %s despite an enthusiastic overall score', async dimension => {
    const { input, evaluations, assessments } = fixture([.99, .99, .99]);
    assessments.forEach(assessment => { assessment.dimensions[dimension].score = .1; });
    expect(await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] })).toEqual([]);
    expect(evaluations.every(entry => entry.draft.status === 'rejected')).toBe(true);
  });

  it('protects a strong editorial lead when the predicted advantage is uncalibrated', async () => {
    const { input, evaluations, assessments } = fixture([.89, .839, .79]);
    assessments[1].dimensions.interest.score = .95;
    assessments[2].dimensions.interest.score = 1;
    const [winner] = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
    expect(winner.draftCandidateId).toBe('draft-0');
    expect(evaluations.map(entry => entry.draft.status)).toEqual(['selected', 'reserve', 'reserve']);
  });

  it.each(['opinion', 'prediction'])('keeps verified-source draft preflight strict for model mode %s', contentMode => {
    const { input, evaluations } = fixture();
    const entry = evaluations[0];
    entry.brief.evidenceMode = 'verified_source';
    entry.idea = { ...entry.idea, contentMode, evidenceIds: ['source'] };
    entry.draft.content = 'i would bet on the gross margins.';
    const documents = [{ id: 'source', title: 'A dinner booking', excerpt: 'One table is available.',
      sourceType: 'x', isPrimary: true, publisher: '@host', entities: [], claims: [{ id: 'claim', text: 'The company says a table is available.' }] }];
    expect(preflightDraft({ ...entry, documents, input, blocks: [] }).draft.rejectionCodes)
      .toEqual(expect.arrayContaining(['claim_evidence', 'source_attribution_dropped']));
  });

  it('holds an invented premise at preflight and at dispatch even under a paid approval', async () => {
    const { input, evaluations } = fixture();
    const draft = evaluations[1];
    draft.draft.content = 'Why trust a study when it prices lost time at zero?';
    const assessed = preflightDraft({ ...structuredClone(draft), documents: [], input, blocks: [] });
    expect(assessed.draft.rejectionCodes).toContain('claim_evidence');
    const [paid] = await qualifyContinuousOriginalDrafts({ input, evaluations: [draft], calls: [] });
    expect(getGeneratedPublishIssue(paid, { agentId: '13', accountHandle: 'geoffwoo' })).toContain('unsupported factual premise');
  });

  it('keeps the same premise judge request and draft eligibility when resuming unmarked original briefs', () => {
    const { input, evaluations: [entry] } = fixture();
    const brief = structuredClone(entry.brief);
    delete brief.editorialContext.concreteChoicePolicy;
    const proposal = 'if i were making a low caffeine energy drink i’d just call it 3pm';
    const ideas = ['I prefer to have dinner in a quiet place.', 'I like to keep a table open for a friend.', proposal];
    const qualified = normalizeIdeaCandidatesV2({
      agentId: input.agentId, runId: 'legacy', briefs: [brief], voiceProfile: input.voiceProfile,
      raw: ideas.map(publicMove => ({ briefId: brief.id, publicMove, contentMode: 'opinion', evidenceIds: [] })),
      recentPosts: [], blocks: [], simpleContract: true, now: '2026-12-08T00:00:00Z',
    });
    const eligible = qualified.filter(row => !row.rejectionCodes.length);
    expect(eligible.map(row => row.publicMove)).toEqual(ideas.slice(0, 2));
    expect(buildOriginalPremiseJudgePrompt([brief], eligible)).toEqual(buildOriginalPremiseJudgePrompt([brief], qualified.slice(0, 2)));
    for (const content of [proposal, 'if i were launching a timer app i’d just call it “Day Shift”']) {
      const draft = preflightDraft({ ...entry, brief, draft: { ...entry.draft, content }, documents: [], input, blocks: [] }).draft;
      expect(draft.rejectionCodes).toContain('unsupported_operator_fact');
    }
  });

  it('passes a hypothetical product name through to the editor and blocks extra claims', () => {
    const { input, evaluations } = fixture();
    const preflight = (content: string) => {
      const entry = structuredClone(evaluations[0]);
      entry.draft.content = content;
      entry.idea.publicMove = entry.idea.claim = 'I would make a low caffeine drink for the afternoon.';
      return preflightDraft({ ...entry, documents: [], input, blocks: [] }).draft;
    };
    const name = 'if i were launching a low caffeine energy drink i’d just call it “3pm”';
    const brief = evaluations[0].brief;
    const ideaCodes = (claim?: string) => normalizeIdeaCandidatesV2({
      agentId: input.agentId, runId: 'name-proposal', briefs: [brief],
      raw: [{ briefId: brief.id, publicMove: name, claim, contentMode: 'opinion', evidenceIds: [] }],
      voiceProfile: input.voiceProfile, recentPosts: [], blocks: [], simpleContract: true, now: '2026-12-08T00:00:00Z',
    })[0].rejectionCodes;
    expect(ideaCodes()).not.toContain('unsupported_operator_fact');
    expect(ideaCodes('we launched an energy drink')).toContain('unsupported_operator_fact');
    expect(ideaCodes('we sold 3 million units')).toContain('unsupported_operator_fact');
    for (const text of [name, 'if i were making a low caffeine energy drink i’d just call it 3pm',
      'if we were launching an alarm app we would name it "11 AM"']) {
      expect(preflight(text).rejectionCodes).toEqual([]);
    }
    for (const text of [name + '. we tested 8 samples.', 'we are launching a low caffeine energy drink called “3pm”',
      'if i were making a drink i’d call it “20mg”', 'our low caffeine energy drink sells best at 3pm']) {
      expect(preflight(text).rejectionCodes).toContain('unsupported_operator_fact');
    }
    expect(preflight(name.replace('a low', 'a @Ketone low')).rejectionCodes.length).toBeGreaterThan(0);
  });

  it('keeps duplicate and unsupported factual preflight blockers', () => {
    const { input, evaluations } = fixture();
    const duplicate = structuredClone(evaluations[0]);
    const result = preflightDraft({ ...duplicate, documents: [], input: { ...input, recentPosts: [duplicate.draft.content] }, blocks: [] });
    expect(result.draft.rejectionCodes).toContain('recent_copy_duplicate');
    const invented = structuredClone(evaluations[0]); invented.draft.content = 'I met the founder yesterday and saw their contracts.';
    expect(preflightDraft({ ...invented, documents: [], input, blocks: [] }).draft.rejectionCodes).toContain('unsupported_operator_fact');
  });

  it('distinguishes broad wording from fabricated experience and explicit owner restrictions', () => {
    expect(originalEditorialPreflightBlockers(['unearned_authority'])).toEqual([]);
    expect(originalEditorialPreflightBlockers(['blocked_copy_pattern'])).toEqual(['owner_restriction']);
    expect(originalEditorialPreflightBlockers(['operator_stripped_event_reintroduced'])).toEqual(['unsupported_fact']);
    const { input, evaluations } = fixture();
    const entry = structuredClone(evaluations[0]); entry.draft.content = 'everyone should leave a little room for a quiet dinner.';
    const passed = preflightDraft({ ...entry, documents: [], input, blocks: [] }).draft;
    expect(passed.status).toBe('generated');
    expect(passed.diagnosticCodes).toContain('unearned_authority');
    const blocked = preflightDraft({ ...structuredClone(evaluations[0]), documents: [], input,
      blocks: [{ scope: 'copy', semanticKey: evaluations[0].draft.content }] as any }).draft;
    expect(blocked.rejectionCodes).toContain('blocked_copy_pattern');
  });
});

it('judges mixed premises against their own facts and uses spread to break a close comparison', async () => {
  const { input, evaluations, assessments } = fixture([.95, .92, .899]);
  const a = evaluations[0], b = evaluations[1], c = evaluations[2];
  const second = { ...a.brief, id: 'compute-subject', title: 'A metered rack', topic: 'compute', summary: 'Power changes the bill.' };
  second.subjectPacket = buildSubjectPacket(second, []);
  second.editorialContext = buildOriginalEditorialContext({ voiceProfile: input.voiceProfile, subject: second.subjectPacket,
    contentMode: 'opinion', voiceExamples: [] });
  for (const row of [b, c]) {
    row.brief = second;
    row.idea = { ...row.idea, id: 'compute-idea', briefId: second.id, topic: 'compute', publicMove: 'The rack sets the bill.' };
    row.draft.ideaId = row.idea.id;
  }
  assessments[1].dimensions.interest.score = .97;
  assessments[2].dimensions.interest.score = 1;
  assessments[2].dimensions.originality.score = 1;
  const calls: Array<{ ids: string[]; subject: string; idea: string }> = [];
  input.originalModelCall = async (_stage, options) => {
    const body = JSON.parse(options.prompt!);
    const ids = body.candidates.map((r: any) => r.id);
    calls.push({ ids, subject: body.originalEditorialContext.subject.subject, idea: body.selectedThought.id });
    return { provider: 'openai', model: 'gpt-6-astra', stopReason: 'stop', text: JSON.stringify({
      assessments: ids.map((id: string) => ({ id, assessment: assessments[Number(id.split('-')[1])] })),
    }) };
  };
  const [winner] = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
  expect(calls).toEqual([{ ids: [a.draft.id], subject: input.originalEditorialContext!.subject.subject, idea: a.idea.id },
    { ids: [b.draft.id, c.draft.id], subject: second.editorialContext.subject.subject, idea: 'compute-idea' }]);
  expect(winner.draftCandidateId).toBe(c.draft.id);
  expect(winner.assessmentReceipt!.editorialDecision!.contextHash).not.toBe(a.draft.editorialDecision.contextHash);
});

it('normalizes the editorial band with shrinkage across balanced critics and skips singleton centering', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  try {
    const f = fixture([.78, .86, .93]);
    const thirdDraft = {
      ...f.evaluations[2],
      draft: {
        ...f.evaluations[2].draft,
        id: 'draft-3',
        content: 'small startups win when they move before committee meetings end.',
        generationProvider: 'anthropic' as const,
      },
    };
    const evaluations = [...f.evaluations, thirdDraft];
    const assessments = [
      ...f.assessments,
      {
        ...f.assessments[2],
        editorialScore: .89,
        dimensions: {
          ...f.assessments[2].dimensions,
          interest: { score: .85, explanation: 'Dimension diagnosis.' },
          conviction: { score: .89, explanation: 'Dimension diagnosis.' },
        },
      },
    ];
    evaluations[2].draft.generationProvider = 'anthropic';
    assessments[0].dimensions.interest.score = .70;
    assessments[0].dimensions.conviction.score = .78;
    assessments[1].dimensions.interest.score = .94;
    assessments[1].dimensions.conviction.score = .86;
    assessments[2].dimensions.interest.score = .93;
    assessments[2].dimensions.conviction.score = .93;
    f.input.originalModelCall = async (_stage, options) => {
      const ids = JSON.parse(options.prompt!).candidates.map((row: { id: string }) => row.id);
      const strict = ids.includes('draft-0');
      return { provider: strict ? 'anthropic' : 'openai', model: strict ? 'fable' : 'astra', stopReason: 'stop',
        text: JSON.stringify({ assessments: ids.map((id: string) => ({ id, assessment: assessments[Number(id.slice(-1))] })) }) };
    };
    const [winner] = await qualifyContinuousOriginalDrafts({ evaluations, input: f.input, calls: [] });
    expect(winner.draftCandidateId).toBe('draft-2');
    expect(winner.scoreProvenance.calibratorFeatures![0]).toBe(.93);
    expect(winner.assessmentReceipt!.editorialDecision!.assessment).toEqual(assessments[2]);
    const comparison = winner.assessmentReceipt!.tournamentComparison!.contenders;
    const strict = comparison.find(r => r.draftId === 'draft-1')!, loose = comparison.find(r => r.draftId === 'draft-2')!;
    expect([strict.criticGroupSize, loose.criticGroupSize]).toEqual([2, 2]);
    expect(loose.selectionScore).toBeGreaterThan(strict.selectionScore!);
    expect(loose.editorialWeight).toBe(.45);
    expect(strict.rawOutcome).toBeLessThan(loose.rawOutcome);
    expect(strict.adjustedOutcome).toBeGreaterThan(loose.adjustedOutcome);

    // When a critic group has fewer than 2 drafts, shrinkage centering is skipped cleanly.
    const singleGroupFixture = fixture([.79, .83, .96]);
    singleGroupFixture.evaluations[2].draft.generationProvider = 'anthropic';
    singleGroupFixture.assessments[1].dimensions.interest.score = .95;
    singleGroupFixture.input.originalModelCall = f.input.originalModelCall;
    const [singletonWinner] = await qualifyContinuousOriginalDrafts({ evaluations: singleGroupFixture.evaluations, input: singleGroupFixture.input, calls: [] });
    expect(singletonWinner.assessmentReceipt!.tournamentComparison).toBeUndefined();
    expect(singletonWinner.draftCandidateId).toBe('draft-2');
  } finally { vi.unstubAllEnvs(); }
});

it('drops the pre-CV blend from a paid contender before a pending tournament ranks it', async () => {
  const { input, evaluations, assessments } = fixture([.85, .85, .85]);
  assessments[1].dimensions.interest.score = .99;
  const approved = await qualifyContinuousOriginalDrafts({ input: { ...input, includeTournamentReserves: true }, evaluations, calls: [] });
  const legacy = approved.map(candidate => {
    const probability = candidate.draftCandidateId === 'draft-1' ? .1 : .9;
    const blend = .15 * candidate.rewardPrediction + .85 * probability;
    return { ...candidate, rewardPrediction: blend, predictedEngagementScore: blend, globalPriorWeight: candidate.globalPriorWeight * .15,
      localPriorWeight: candidate.localPriorWeight * .15, scoreProvenance: { ...candidate.scoreProvenance, predictedReward: blend,
        predictionVersion: 'ridge-logistic-spread-1' as const, calibration: { empiricalScore: candidate.rewardPrediction, calibrationWeight: .85,
          pBeatHumanP50: probability, pHitHumanP90: probability, calibratedScore: probability, fittedAt: null, sampleCount: 20 } } };
  });
  const winner = selectContinuousTournamentWinner(legacy)!;
  expect(legacy.find(row => row.draftCandidateId === 'draft-1')!.rewardPrediction).toBeLessThan(legacy[1].rewardPrediction);
  expect(winner.draftCandidateId).toBe('draft-1');
  expect(winner.rewardPrediction).toBe(approved[0].rewardPrediction);
  expect(winner.globalPriorWeight).toBeCloseTo(approved[0].globalPriorWeight);
  expect(winner.scoreProvenance.predictionVersion).toBe('human-spread-2');
  expect(winner.scoreProvenance.calibration).toBeUndefined();
});

it('persists fitted probabilities on the winning draft while leaving the voice, substance and editorial floors binding', async () => {
  const { CALIBRATED_OUTCOME_WEIGHT, extractCalibratorFeatures, fitOutcomeCalibrator } = await import('@/lib/outcome-calibrator');
  const { input, evaluations, assessments } = fixture([.93, .92, .93]);
  const data = Array.from({ length: 60 }, (_, i) => ({ features: extractCalibratorFeatures({
    content: 'an agent prices the seat.', assessment: { ...assessments[0], editorialScore: .8 + i / 300 } }),
    beatHumanP50: i >= 25, hitHumanP90: i >= 45 }));
  input.learnings!.outcomeCalibrator = fitOutcomeCalibrator(data, { fittedAt: new Date().toISOString() });
  expect(input.learnings!.outcomeCalibrator).toMatchObject({ calibrated: true, p50: { active: true }, p90: { active: true } });
  assessments[1].dimensions.voice.score = .77;
  assessments[2].dimensions.substance.score = .71;
  const [winner] = await qualifyContinuousOriginalDrafts({ input, evaluations, calls: [] });
  expect(winner.scoreProvenance).toMatchObject({ predictionVersion: 'ridge-logistic-spread-5',
    calibration: { sampleCount: 60, calibrationWeight: .30, pHitHumanP90: expect.any(Number), pBeatHumanP50: expect.any(Number) } });
  expect(winner.scoreProvenance).toEqual(evaluations[0].draft.scoreProvenance);
  const { calibration, judge, localPrior, globalPrior } = winner.scoreProvenance!;
  expect(calibration!.calibrationWeight).toBe(CALIBRATED_OUTCOME_WEIGHT);
  const judgeWeight = 1 - CALIBRATED_OUTCOME_WEIGHT - winner.globalPriorWeight!;
  expect(winner.rewardPrediction).toBeCloseTo(calibration!.calibratedScore * CALIBRATED_OUTCOME_WEIGHT
    + judge * judgeWeight + globalPrior * winner.globalPriorWeight! + (localPrior - .5) * winner.localPriorWeight!);
  expect(winner.rewardPrediction).toBe(winner.predictedEngagementScore);
  expect(evaluations.slice(1).map(r => r.draft.status)).toEqual(['rejected', 'rejected']);
});

describe('independent recovery after a settled invalid tournament judgment', () => {
  const usage = { model:'gemini-4-carbon', inputTokens:100, outputTokens:40, estimatedCostUsd:.0012, durationMs:1 };
  async function setup() {
    vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
    vi.stubEnv('OPENAI_API_KEY', 'oai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'ant');
    vi.stubEnv('GEMINI_API_KEY', 'gem');
    const { SettledInvalidCopyAssessmentError } = await import('@/lib/ai');
    const f = fixture([.87,.93,.81]);
    f.evaluations[1].draft.generationProvider = 'anthropic';
    f.evaluations[1].draft.generationModel = 'claude-fable-5';
    f.evaluations[1].draft.content = 'a private dinner with zero phones, please.';
    f.call.mockRejectedValueOnce(new SettledInvalidCopyAssessmentError('google',usage));
    const agentId = 'alternate-' + crypto.randomUUID();
    const session = f.input.jobSession = new GenerationJobSession(agentId, (await claimGenerationJob(agentId, {}, 'policy'))!);
    const original = f.input.originalModelCall!;
    f.input.originalModelCall = (stage, options, calls, role) => role !== 'alternate_review'
      ? original(stage, options, calls, role)
      : runOriginalModelStage({ session, stage, alternateReview: true, options: { ...options, timeoutMs: 90_000 },
        spendContext: { agentId, runId: session.job.id, operation: 'generation' }, deadlineAt: Date.now() + 240_000 },
        { generate: () => original(stage, options, calls, role) });
    return { ...f, counts: () => alternateReviewCounts(session.job.checkpoints), run: () => qualifyContinuousOriginalDrafts({ input:f.input, evaluations:f.evaluations, calls:[] }) };
  }

  it('narrows the alternate review to independent copy and preserves the threshold and provenance', async () => {
    try {
      const {run, call, evaluations, assessments, counts} = await setup();
      assessments[0].hardBlockers = ['unsupported_fact'];
      call.mockImplementationOnce(async (_stage, options) => {
        expect(options.excludeProviders).toEqual(['openai','google']);
        expect(options.modelChain).toEqual([{provider:'anthropic', model:'claude-fable-5'}]);
        const candidates = JSON.parse(options.prompt).candidates;
        expect(candidates.map((row:any)=>row.id)).toEqual(['draft-0','draft-2']);
        expect(options.prompt).not.toContain(evaluations[1].draft.content);
        return { provider:'anthropic',model:'claude-fable-5',stopReason:'stop',text:JSON.stringify({
          assessments: candidates.map((row:any)=>({id:row.id, assessment:assessments[Number(row.id.slice(-1))]})),
        }) };
      });
      const [winner] = await run();
      expect(call).toHaveBeenCalledTimes(2);
      expect(counts()).toMatchObject({ retryUsed: 1, alternateReviewSucceeded: 1, alternateReviewFailed: 0 });
      expect(winner).toMatchObject({draftCandidateId:'draft-2',generationProvider:'openai',judgeProvider:'anthropic'});
      expect(evaluations[0].draft.rejectionCodes).toContain('editorial_unsupported_fact');
      expect(evaluations[1].draft).toMatchObject({status:'pending_assessment',rejectionCodes:['copy_judgment_invalid_assessment']});
      expect(getOriginalAssessmentReceiptIssue({...winner,agentId:'13'})).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['same writer','invalid alternate','no eligible copy','budget exhausted'])('bounds fallback on %s', async failure=>{
    try {
      const {run,call,assessments,counts} = await setup();
      const { SettledInvalidCopyAssessmentError } = await import('@/lib/ai');
      if (failure === 'budget exhausted') call.mockRejectedValueOnce(new Error('budget_exhausted'));
      if (failure === 'invalid alternate') call.mockRejectedValueOnce(new SettledInvalidCopyAssessmentError('anthropic',{ ...usage, model:'claude-fable-5' }));
      if (failure === 'no eligible copy') call.mockResolvedValueOnce({provider:'anthropic',model:'claude-fable-5',stopReason:'stop',
        text:JSON.stringify({assessments:[0,2].map(i=>({id:'draft-'+i,assessment:{...assessments[i],editorialScore:.3}}))})});
      await expect(run()).rejects.toThrow(failure === 'same writer' ? 'copy_judgment_failed' :
        failure === 'budget exhausted' ? 'budget_exhausted' : 'copy_judgment_invalid_assessment');
      expect(counts()).toMatchObject({ retryUsed: 1, alternateReviewSucceeded: 0,
        alternateReviewFailed: failure === 'budget exhausted' ? 0 : 1,
        alternateReviewPending: failure === 'budget exhausted' ? 1 : 0,
        alternateReviewNoEligible: failure === 'no eligible copy' ? 1 : 0,
        alternateReviewSettledInvalid: failure === 'invalid alternate' ? 1 : 0 });
      expect(call).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['malformed_output', 'provider_pending'])('separates invalid output from an unconfirmed alternate on %s', async reason => {
    try {
      const { run, call, counts } = await setup();
      if (reason === 'provider_pending') call.mockRejectedValueOnce(new Error(reason));
      else call.mockResolvedValueOnce({ provider:'anthropic', model:'claude-fable-5', stopReason:'stop', text:'untrusted content' });
      await expect(run()).rejects.toThrow(reason);
      expect(counts()).toMatchObject({ alternateReviewPending: reason === 'provider_pending' ? 1 : 0,
        alternateReviewFailed: reason === 'malformed_output' ? 1 : 0, alternateReviewSettledInvalid: 0 });
      expect(JSON.stringify(counts())).not.toContain('untrusted');
    } finally { vi.unstubAllEnvs(); }
  });

  it('does not try the writer or failed judge when no alternate is configured', async()=>{
    try {
      const {run,call,evaluations}=await setup();
      vi.stubEnv('ANTHROPIC_API_KEY','');
      evaluations.splice(1,1);
      await expect(run()).rejects.toThrow('copy_judgment_invalid_assessment');
      expect(call).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });
});

it('accepts google gemini-4-carbon as tournament writer and critic on editorial receipts while rejecting self-judgment', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'oai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ant');
  vi.stubEnv('GEMINI_API_KEY', 'gem');
  try {
    // Google writer judged independently by Anthropic
    const writerCase = fixture([.84, .88, .82]);
    for (const row of writerCase.evaluations) {
      row.draft.generationProvider = 'google';
      row.draft.generationModel = 'gemini-4-carbon';
    }
    writerCase.input.originalModelCall = async (_stage, options) => {
      expect(options.excludeProviders).toEqual(['google']);
      const ids = JSON.parse(options.prompt!).candidates.map((row: { id: string }) => row.id);
      return {
        provider: 'anthropic',
        model: 'claude-fable-5',
        stopReason: 'stop',
        text: JSON.stringify({ assessments: ids.map((id: string) => ({ id, assessment: writerCase.assessments[Number(id.slice(-1))] })) }),
      };
    };
    const [writerWinner] = await qualifyContinuousOriginalDrafts({ input: writerCase.input, evaluations: writerCase.evaluations, calls: [] });
    expect(writerWinner.generationProvider).toBe('google');
    expect(writerWinner.judgeProvider).toBe('anthropic');
    expect(isCurrentOriginalEditorialDecision(writerWinner.assessmentReceipt!.editorialDecision)).toBe(true);

    // OpenAI writer judged independently by Google critic
    const criticCase = fixture([.84, .88, .82]);
    criticCase.input.originalModelCall = async (_stage, options) => {
      expect(options.excludeProviders).toEqual(['openai']);
      const ids = JSON.parse(options.prompt!).candidates.map((row: { id: string }) => row.id);
      return {
        provider: 'google',
        model: 'gemini-4-carbon',
        stopReason: 'stop',
        text: JSON.stringify({ assessments: ids.map((id: string) => ({ id, assessment: criticCase.assessments[Number(id.slice(-1))] })) }),
      };
    };
    const [criticWinner] = await qualifyContinuousOriginalDrafts({ input: criticCase.input, evaluations: criticCase.evaluations, calls: [] });
    expect(criticWinner.generationProvider).toBe('openai');
    expect(criticWinner.judgeProvider).toBe('google');
    expect(isCurrentOriginalEditorialDecision(criticWinner.assessmentReceipt!.editorialDecision)).toBe(true);
    const rebuilt = createOriginalAssessmentReceipt({ ...criticWinner, agentId: '13' }, criticWinner.assessmentReceipt!);
    expect(getOriginalAssessmentReceiptIssue({ ...criticWinner, agentId: '13', assessmentReceipt: rebuilt })).toBeNull();

    // Self-judgment is rejected even if a mock tries to return the writer's provider.
    const selfJudge = fixture([.84, .88, .82]);
    selfJudge.input.originalModelCall = async (_stage, options) => {
      const ids = JSON.parse(options.prompt!).candidates.map((row: { id: string }) => row.id);
      return {
        provider: 'openai',
        model: 'gpt-6-astra',
        stopReason: 'stop',
        text: JSON.stringify({ assessments: ids.map((id: string) => ({ id, assessment: selfJudge.assessments[Number(id.slice(-1))] })) }),
      };
    };
    await expect(qualifyContinuousOriginalDrafts({ input: selfJudge.input, evaluations: selfJudge.evaluations, calls: [] }))
      .rejects.toThrow('copy_judgment_failed');
  } finally { vi.unstubAllEnvs(); }
});

it('applies localPrior as additive lift around judge and keeps tournament rawBreakout aligned with penalized judge', async () => {
  const runWith = async (overrides: {
    topicOutcomeLearning?: any;
    banditPolicy?: any;
    multiProvider?: boolean;
  } = {}) => {
    const f = fixture([.86, .86, .86]);
    f.evaluations[0].draft.takeMode = 'named_conviction';
    f.evaluations[0].idea.takeMode = 'named_conviction';
    f.evaluations[1].draft.content = 'put a meter on the quiet dinner.\nevery bill shrinks after that.';
    f.evaluations[1].draft.generationProvider = overrides.multiProvider ? 'anthropic' : 'openai';
    f.evaluations[1].draft.generationModel = overrides.multiProvider ? 'claude-fable-5' : 'gpt-6-astra';
    if (overrides.topicOutcomeLearning !== undefined) {
      f.evaluations.forEach(ev => {
        ev.brief = { ...ev.brief, topicOutcomeLearning: overrides.topicOutcomeLearning };
      });
    }
    if (overrides.banditPolicy !== undefined) {
      f.input.style = { ...f.input.style, banditPolicy: overrides.banditPolicy } as any;
    }
    if (overrides.multiProvider) {
      vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
      vi.stubEnv('OPENAI_API_KEY', 'oai');
      vi.stubEnv('ANTHROPIC_API_KEY', 'ant');
      vi.stubEnv('GEMINI_API_KEY', 'gem');
      f.input.originalModelCall = async (_stage, options) => {
        const ids = JSON.parse(options.prompt!).candidates.map((row: { id: string }) => row.id);
        return {
          provider: 'google',
          model: 'gemini-4-carbon',
          stopReason: 'stop',
          text: JSON.stringify({ assessments: ids.map((id: string) => ({ id, assessment: f.assessments[Number(id.slice(-1))] })) }),
        };
      };
    }
    try {
      return await qualifyContinuousOriginalDrafts({ input: { ...f.input, includeTournamentReserves: true }, evaluations: f.evaluations, calls: [] });
    } finally {
      if (overrides.multiProvider) vi.unstubAllEnvs();
    }
  };

  const cold = await runWith();
  const coldTop = cold.find(r => r.draftCandidateId === 'draft-0')!;
  const winningTopic = {
    version: 'editorial-topic-outcome-1', id: 'topic-win', topic: 'health', topicKey: 'health',
    sampleCount: 6, baselinePostCount: 30, baselineEngagement: 1, observedEngagement: 2.2,
    breakoutRate: .35, humanPosts: 2, smoothedEngagement: 1.6, confidence: .85, adjustment: .22,
    evidenceIds: ['e1'], xTweetIds: ['x1'], latestMeasuredAt: '2026-12-08T00:00:00Z',
  };
  const winningBandit = {
    formatArms: [{ arm: 'short_punch', outcomePulls: 8, meanReward: .80 }],
    postureArms: [{ arm: 'named_conviction', outcomePulls: 8, meanReward: .80 }],
    hookArms: [], toneArms: [], structureArms: [],
  };
  const [provenWinner] = await runWith({ topicOutcomeLearning: winningTopic, banditPolicy: winningBandit });
  expect(provenWinner.draftCandidateId).toBe('draft-0');
  expect(provenWinner.rewardPrediction).toBeGreaterThan(coldTop.rewardPrediction);

  const suppressed = await runWith({
    topicOutcomeLearning: { ...winningTopic, adjustment: 0, positiveBoostSuppressed: 'recently_committed' },
  });
  const suppressedTop = suppressed.find(r => r.draftCandidateId === 'draft-0')!;
  expect(suppressedTop.scoreProvenance.localPrior).toBe(.5);
  expect(suppressedTop.rewardPrediction).toBeCloseTo(coldTop.rewardPrediction, 10);

  const losing = await runWith({
    topicOutcomeLearning: { ...winningTopic, adjustment: -.20, breakoutRate: 0 },
  });
  const losingTop = losing.find(r => r.draftCandidateId === 'draft-0')!;
  expect(losingTop.rewardPrediction).toBeLessThan(coldTop.rewardPrediction);

  const blindPool = await runWith({ multiProvider: true });
  const prescriptiveEntry = blindPool.find(r => r.draftCandidateId === 'draft-1')!;
  expect(prescriptiveEntry.scoreProvenance).toMatchObject({ prescriptivePenalty: .15, shapePenalty: 0 });
  expect(prescriptiveEntry.scoreProvenance.rawJudge! - prescriptiveEntry.scoreProvenance.judge).toBeCloseTo(.15, 10);
  const winner = selectContinuousTournamentWinner(blindPool)!;
  const contenders = winner.assessmentReceipt!.tournamentComparison!.contenders;
  const prescriptiveContender = contenders.find(c => c.draftId === 'draft-1')!;
  expect(prescriptiveContender.rawBreakout).toBeCloseTo(prescriptiveEntry.scoreProvenance.judge, 10);
});

it('judges 2 distinct premises together in one multi-premise blind call with isolated factual contexts', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'oai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ant');
  vi.stubEnv('GEMINI_API_KEY', 'gem');
  const f = fixture([.84, .92]);
  const freshNow = new Date().toISOString();
  const futureIso = new Date(Date.now() + 86_400_000).toISOString();
  const doc = {
    id: 'doc-1', contentHash: 'hash-doc-1', title: 'Substation queue report', url: 'https://example.com', publisher: 'Grid', sourceName: 'Grid', sourceType: 'news',
    content: 'Queue wait reached 4 years.', excerpt: 'Queue wait reached 4 years.', publishedAt: freshNow, fetchedAt: freshNow,
    claims: [{ id: 'c-1', text: 'Queue wait reached 4 years.' }], metadata: { observedAt: freshNow, expiresAt: futureIso },
  } as any;
  const secondBrief: any = {
    id: 'subject-compute', topic: 'compute', title: 'Rack power bottlenecks', summary: 'Power delivery paces cluster scaling.',
    authorOpportunity: 'Point to substation lead times.', sourceLane: 'manual_core_exploit', evidenceMode: 'verified_source',
    evidence: [{ sourceDocumentId: 'doc-1', claim: 'Queue wait reached 4 years.' }], evidenceIds: ['doc-1'], sourceDocumentIds: ['doc-1'], qualifiedClaimIds: [], storyClusterId: 'story-1',
    trendTopicId: null, trendHeadline: null, sourceBrief: 'Substation queues set cluster capacity.', identityScore: .9,
    evidenceScore: 1, freshnessScore: .95,
  };
  secondBrief.subjectPacket = buildSubjectPacket(secondBrief, [doc]);
  secondBrief.editorialContext = buildOriginalEditorialContext({
    voiceProfile: f.input.voiceProfile,
    subject: secondBrief.subjectPacket, contentMode: 'observation', voiceExamples: [],
    ownerGuidance: [{ id: 'premise2:restriction', text: 'Only second premise restriction.', kind: 'restriction', source: 'owner_directive' }],
    calibrationFlops: [{ id: 'flop-2', text: 'second premise flop', likes: 3, reposts: 0 }],
    spreadEvidence: [{ id: 'spread-1', feature: 'structure', shape: 'one_liner', withShape: { posts: 5, medianRepostsPer1000Impressions: 3 }, otherShapes: { posts: 5, medianRepostsPer1000Impressions: 1 } }],
  });
  f.evaluations[0].brief.editorialContext = buildOriginalEditorialContext({
    voiceProfile: f.input.voiceProfile,
    subject: f.evaluations[0].brief.subjectPacket, contentMode: 'opinion', voiceExamples: [],
    ownerGuidance: [{ id: 'premise1:restriction', text: 'Only first premise restriction.', kind: 'restriction', source: 'owner_directive' }],
    calibrationFlops: [{ id: 'flop-1a', text: 'first flop', likes: 2, reposts: 0 }, { id: 'flop-1b', text: 'first backfill flop', likes: 4, reposts: 0 }],
    spreadEvidence: [{ id: 'spread-1', feature: 'structure', shape: 'one_liner', withShape: { posts: 5, medianRepostsPer1000Impressions: 3 }, otherShapes: { posts: 5, medianRepostsPer1000Impressions: 1 } }],
  });
  const secondIdea: any = {
    id: 'idea-compute', briefId: secondBrief.id, topic: 'compute', publicMove: 'substation lead times cap ai cluster rollouts.',
    claim: 'substation lead times cap ai cluster rollouts.', evidenceIds: ['doc-1'], noveltyScore: .9, identityScore: .9,
    evidenceScore: 1, contentMode: 'observation',
  };
  const pair: any[] = [
    { ...f.evaluations[0], draft: { ...f.evaluations[0].draft, id: 'draft-0', generationProvider: 'openai', generationModel: 'gpt-6-astra' } },
    {
      idea: secondIdea,
      brief: secondBrief,
      sourceDocuments: [doc],
      anchors: [],
      draft: {
        id: 'draft-1', agentId: '13', generationRunId: 'test-generation', ideaId: secondIdea.id,
        content: 'four-year substation queues matter more than another marginal flop jump.',
        format: 'short_punch', status: 'generated', rejectionCodes: [], generationProvider: 'anthropic', generationModel: 'claude-fable-5',
      },
    },
  ];
  let capturedPrompt: any = null;
  let capturedSystem = '';
  f.input.originalModelCall = async (_stage, options) => {
    expect(options.excludeProviders).toEqual(expect.arrayContaining(['openai', 'anthropic']));
    capturedPrompt = JSON.parse(options.prompt!);
    capturedSystem = options.system || '';
    return {
      provider: 'google',
      model: 'gemini-4-carbon',
      stopReason: 'stop',
      text: JSON.stringify({
        assessments: capturedPrompt.candidates.map((row: { id: string }, index: number) => ({
          id: row.id,
          assessment: f.assessments[index],
        })),
      }),
    };
  };
  try {
    const approved = await qualifyContinuousOriginalDrafts({ input: { ...f.input, includeTournamentReserves: true }, evaluations: pair, calls: [] });
    expect(capturedSystem).toContain('sharedContext and premiseContexts[candidate.ideaId]');
    expect(capturedSystem).not.toContain('originalEditorialContext supplies');
    expect(capturedSystem).toContain('premiseContexts[candidate.ideaId]');
    expect(Object.keys(capturedPrompt.premiseContexts)).toEqual(['idea', 'idea-compute']);
    expect(capturedPrompt.premiseContexts.idea.supportedFacts).toEqual([]);
    expect(capturedPrompt.premiseContexts.idea.ownerRestrictions).toEqual(['Only first premise restriction.']);
    expect(capturedPrompt.premiseContexts['idea-compute'].supportedFacts).toEqual([expect.stringContaining('Queue wait reached 4 years.')]);
    expect(capturedPrompt.premiseContexts['idea-compute'].ownerRestrictions).toEqual(['Only second premise restriction.']);
    expect(capturedPrompt.sharedContext.author.accountHandle).toBe('geoffwoo');
    expect(capturedPrompt.sharedContext.spreadEvidence).toHaveLength(1);
    expect(capturedPrompt.calibrationFlops.map((row: any) => row.id)).toEqual(['flop-1a', 'flop-2']);
    expect(approved[0].draftCandidateId).toBe('draft-1');
    expect(approved[0].ideaId).toBe('idea-compute');
    expect(approved[0].assessmentReceipt!.tournamentComparison).toMatchObject({
      method: 'blind_third_party_critic',
      premiseCount: 2,
    });

    const missingSecondCtx = [{ ...pair[0] }, { ...pair[1], brief: { ...secondBrief, editorialContext: undefined } }];
    expect(() => originalMultiPremiseAssessmentContext(missingSecondCtx as any, undefined, f.input.originalEditorialContext))
      .toThrow('original_editorial_context_required');

    const mixedPolicy = originalMultiPremiseAssessmentContext([
      pair[0],
      { ...pair[1], brief: { ...secondBrief, editorialContext: { ...secondBrief.editorialContext, groundedTakePolicy: undefined } } },
    ] as any);
    expect(() => editorialAssessmentRequest({
      stage: 'final', context: f.input.originalEditorialContext!, variants: [{ id: 'd1', ideaId: 'idea', content: 'test' }],
      model: 'gemini-4-carbon', assessmentContext: mixedPolicy,
    })).toThrow('mixed_editorial_policy_in_batch');

    const strippedLegacy = selectContinuousTournamentWinner([{
      ...approved[0],
      scoreProvenance: {
        ...approved[0].scoreProvenance,
        rawJudge: undefined,
        predictionVersion: 'ridge-logistic-spread-1',
        calibration: { pBeatHumanP50: .8, pHitHumanP90: .6, calibratedScore: .7, empiricalScore: .72, calibrationWeight: .3, p50Active: true, p90Active: true, fittedAt: null, sampleCount: 30 },
      },
    }])!;
    expect(strippedLegacy.scoreProvenance.predictionVersion).toBe('human-spread-1');
  } finally { vi.unstubAllEnvs(); }
});

it('uses frozen performance only after the quality gate and preserves unadjusted predictions across the tournament', async () => {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  vi.stubEnv('OPENAI_API_KEY', 'oai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'ant');
  vi.stubEnv('GEMINI_API_KEY', 'gem');
  try {
    const f = fixture([.82, .82, .74]);
    const { ranking } = buildAudienceRanking(Array.from({ length: 10 }, (_, i) => i < 5
      ? { text: 'a question?', impressions: 2000, clicks: 30, likes: 60, bookmarks: 6 }
      : { text: 'a thought.', impressions: 1000, clicks: 4, likes: 15, bookmarks: 1 }));
    const context = f.evaluations[0].brief.editorialContext;
    const metrics = { posts: 10, medianImpressions: 1000, medianClicksPer1000: 4, medianLikesPer1000: 15 };
    context.exampleRefs = [{ id: 'only-owner-example' }];
    context.voiceExamples = ['an unhurried lunch'];
    context.audienceLearning = { version: 'owner-outcomes-1', ownerExampleId: 'only-owner-example',
      owner: metrics, generated: metrics, ranking };
    Object.assign(f.evaluations[1].draft, { content: 'who needs a guest list at dinner?', generationProvider: 'anthropic',
      generationModel: 'claude-fable-5' });
    f.evaluations[2].draft.content = 'a dinner tonight?';
    f.input.originalModelCall = async (_stage, options) => {
      expect(options.prompt).toContain('owner-outcomes-1');
      expect(options.prompt).not.toContain('audience-ranking-1');
      const result = await f.call(_stage, options);
      return { ...result, provider: 'google', model: 'gemini-4-carbon', stopReason: 'stop' };
    };
    const pool = await qualifyContinuousOriginalDrafts({ input: { ...f.input, includeTournamentReserves: true },
      evaluations: f.evaluations, calls: [] });
    expect(pool.map(row => row.draftCandidateId)).toEqual(['draft-1', 'draft-0']);
    expect(f.evaluations[2].draft.rejectionCodes).toContain('editorial_below_threshold');
    expect(pool[0].predictedEngagementScore).toBe(pool[1].predictedEngagementScore);
    const winner = selectContinuousTournamentWinner([...pool].reverse())!;
    expect(winner.draftCandidateId).toBe('draft-1');
    const scores = winner.scoreProvenance!;
    expect(scores.selectionScore).toBeCloseTo(scores.baseSelectionScore! + .01);
    const contender = winner.assessmentReceipt!.tournamentComparison!.contenders.find(row => row.draftId === 'draft-1')!;
    expect(contender).toMatchObject({ audienceAdjustment: .01, selectionScore: scores.selectionScore, rawEditorial: .82 });
    expect(getOriginalAssessmentReceiptIssue({ ...winner, agentId: '13' })).toBeNull();
  } finally { vi.unstubAllEnvs(); }
});
