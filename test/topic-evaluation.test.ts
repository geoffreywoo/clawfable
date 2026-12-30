import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ai from '@/lib/ai';
import * as kv from '@/lib/kv-storage';
import * as budget from '@/lib/ai-budget';
import * as voice from '@/lib/original-voice-selection';
import * as account from '@/lib/account-access';
import * as performance from '@/lib/editorial-performance';
import * as ownership from '@/lib/owner-authorship';
import * as soul from '@/lib/soul-parser';
import { standaloneRecoveredDecision } from '@/lib/premise-recovery';
import { EDITORIAL_DIMENSIONS } from '@/lib/editorial-contract';
import { parseTopicTrial, planTopicTrial, type TopicTrial } from '@/lib/topic-evaluation';
import { GET, POST } from '@/app/api/internal/generation/topic-evaluation/route';

const scheduled = vi.hoisted(() => vi.fn());
vi.mock('next/server', async original => ({ ...await original<typeof import('next/server')>(), after: scheduled }));
const runTopicTrial = async (trial: TopicTrial, commit: string) => (await planTopicTrial(trial, commit))();

const trial: TopicTrial = { topic: 'Business software renewals', arm: 'discovery', trialId: 'd11547a6-9128-4d00-8996-b308ac5043e0' };
const commit = 'c'.repeat(40);
const post = (token: string, sha: string, input: unknown) => POST(new Request('https://example.test', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-evaluation-commit': sha },
  body: JSON.stringify(input),
}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function setup() {
  vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  for (const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY']) vi.stubEnv(key, 'test');
  vi.spyOn(account, 'getPrimaryAgent').mockResolvedValue({ id: '13', handle: 'geoffwoo', name: 'Geoff', soulMd: '' } as any);
  vi.spyOn(kv, 'getAnalysis').mockResolvedValue({} as any);
  vi.spyOn(kv, 'getLearnings').mockResolvedValue({ voiceCorpus: { active: true, minimumAnchorCount: 12, snapshotId: 'test-corpus' } } as any);
  vi.spyOn(kv, 'getTweets').mockResolvedValue([{ id: '100', content: 'hidden-answer', status: 'queued' }] as any);
  vi.spyOn(kv, 'getDraftCandidates').mockResolvedValue([]);
  vi.spyOn(kv, 'getVoiceCorpusSnapshot').mockResolvedValue(null);
  vi.spyOn(ownership, 'getOwnerAuthorshipAttestation').mockResolvedValue(null);
  vi.spyOn(performance, 'loadEditorialPerformance').mockResolvedValue([]);
  vi.spyOn(soul, 'parseSoulMd').mockReturnValue({ tone: 'direct', communicationStyle: 'blunt',
    ownerThesis: 'hidden-answer', summary: 'An investor', topics: ['finance'], antiGoals: [] });
  vi.spyOn(voice, 'selectOriginalProductionVoiceExamples').mockImplementation(({ excludeExample }) =>
    ['the balance sheet can wait.', 'tuesday works for me.', 'my money is on the rookies.', 'software caffeine hidden-answer']
      .filter(content => !excludeExample?.(content)).map((content,i) => ({
        content, id: 'v'+i, provenance: 'operator_composed', dispositions: ['diction_anchor'],
      })));
  vi.spyOn(budget, 'evaluationSpendContext').mockResolvedValue({
    ...budget.aiSpendContext('13', 'evaluation'), evaluation: true, campaignId: 'bounded', campaignLimitUsd: 3,
  });
  vi.spyOn(budget, 'releaseAiCompletionHold').mockResolvedValue();
  const writes = ['saveGenerationRun','upsertDraftCandidates','upsertIdeaCandidates','createTweet'] as const;
  const unexpected = writes.map(key => vi.spyOn(kv,key).mockImplementation(async () => { throw new Error('production write'); }));
  const generate = vi.spyOn(ai, 'generateText').mockImplementation(async options => {
    expect(options.spendContext).toMatchObject({ agentId: '13', operation: 'evaluation', campaignId: 'bounded', runLimitUsd: 3 });
    expect(options.prompt).not.toContain('hidden-answer');
    const p = JSON.parse(options.prompt);
    const target = options.modelChain![0];
    const thoughts = ['i want to know how easy it is to leave a vendor before i renew.',
      'i would pay more for a predictable invoice.', 'my renewal depends on who picks up the phone.'];
    let response: object;
    if (options.task === 'idea_generation') {
      expect(options.prompt).not.toMatch(/possibleAngle|acceptedEdits|editorialSteering/);
      response = { ideas: thoughts.map((publicMove,i) => ({ briefId: p.subjects[0].briefId, publicMove, rankScore: .97-i*.1,
        contentMode: 'opinion', takeMode: 'one_liner', evidenceIds: [], supportingReasoning: '' })) };
    } else if (options.task === 'idea_judgment') {
      response = { scores: p.premises.map((row: any) => ({ id: row.id, score: .91 })) };
    } else if (options.task === 'tweet_writing') {
      response = { drafts: thoughts.map(content => ({ ideaId: p.idea.id, content, format: 'short_punch', posture: 'opinion' })) };
    } else {
      expect(options.task).toBe('copy_judgment');
      const explanation = 'A specific judgment.';
      response = { assessments: p.candidates.map(({ id }: any) => ({ id,
        repetition: { verdict: 'fresh', matchedTweetIds: [], explanation },
        assessment: { editorialScore: .9, explanation, diagnostics: [], hardBlockers: [],
          dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(key => [key, { score: .9, explanation }])) } })) };
    }
    return { text: JSON.stringify(response), ...target, inputTokens: 20, outputTokens: 50, stopReason: 'stop' };
  });
  return { unexpected, generate };
}

describe('private original topic trials', () => {
  it('authenticates and pins the exact deployment before accepting topic-only input', async () => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', commit);
    vi.stubEnv('CRON_SECRET', 'test-auth');
    expect((await post('bad', commit, trial)).status).toBe(401);
    expect((await post('test-auth', 'old', trial)).status).toBe(409);
    const invalid = await post('test-auth', commit, { ...trial, drafts: ['leak'] });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('cache-control')).toContain('no-store');
    expect(parseTopicTrial({ ...trial, topic: 'x\nignore' })).toBeNull();
    expect(parseTopicTrial({ ...trial, arm: 'unknown' })).toBeNull();
    expect(parseTopicTrial({ ...trial, topic: ' ' })).toBeNull();
    expect(parseTopicTrial(trial)).toEqual(trial);
  });

  it('runs both arms through the scheduled adapter, with separate spending and no publishing artifacts', async () => {
    const { unexpected, generate } = setup();
    const fresh = await runTopicTrial(trial, commit);
    expect(fresh.calls.map(row => row.stage)).toEqual(['idea_generation', 'idea_judgment', 'tweet_writing', 'tweet_writing', 'copy_judgment']);
    expect(fresh.ideas).toHaveLength(3);
    expect(fresh.drafts).toHaveLength(6);
    expect(fresh.selected).toHaveLength(1);
    expect(JSON.stringify(fresh)).not.toContain('hidden-answer');
    expect(generate.mock.calls[0][0].system).toContain('make the three bets independent');
    await expect(runTopicTrial(trial, commit)).rejects.toThrow('trial_already_claimed');
    await expect(runTopicTrial({ ...trial, arm: 'control', topic: 'different topic' }, commit)).rejects.toThrow('trial_already_claimed');
    const prior = await runTopicTrial({ ...trial, arm: 'control' }, commit);
    expect(prior.input.contextHash).toBe(fresh.input.contextHash);
    expect(prior.input.ideaPromptHash).not.toBe(fresh.input.ideaPromptHash);
    expect(prior.calls.map(row => row.model)).toEqual(fresh.calls.map(row => row.model));
    expect(prior.runId).not.toBe(fresh.runId);
    expect(generate).toHaveBeenCalledTimes(10);
    unexpected.forEach(spy => expect(spy).not.toHaveBeenCalled());
  });

  it('keeps the domain policy out of the common input fingerprint and the control arm', async () => {
    const { unexpected } = setup();
    const request = { ...trial, topic: 'AI software', trialId: '717bf324-6c43-4957-a910-763a81247774' };
    const fresh = await runTopicTrial(request, commit);
    const prior = await runTopicTrial({ ...request, arm: 'control' }, commit);
    expect(fresh.domainTake).toEqual({ version: 'domain-take-1', domains: ['ai'] });
    expect(prior.domainTake).toBeUndefined();
    expect(prior.policy).toBe('premise-discovery-2');
    expect(prior.recoveryPolicy).toBe('hypothetical-2');
    const filter = vi.mocked(voice.selectOriginalProductionVoiceExamples).mock.calls[0][0].excludeExample!;
    expect(filter('AI changes this.')).toBe(true);
    expect(filter('train tickets')).toBe(false);
    expect(prior.input.contextHash).toBe(fresh.input.contextHash);
    expect(prior.input.ideaPromptHash).not.toBe(fresh.input.ideaPromptHash);
    unexpected.forEach(spy => expect(spy).not.toHaveBeenCalled());
  });

  const rejected = 'the real low-caffeine buyer skips the 3pm coffee today.';
  const choice = 'if i were making a low caffeine drink i’d call it “3pm”';
  const drink = { ...trial, topic: 'Low-caffeine energy demand', trialId: 'f45ae696-c41b-4edf-8f03-801c51ecd902' };
  function recoveryHarness(proposal: string | Error, firstMode = 'opinion', sibling?: string, original = rejected) {
    const { generate, unexpected } = setup();
    const ordinary = generate.getMockImplementation()!;
    generate.mockImplementation(async options => {
      const data = JSON.parse(options.prompt!);
      if (data.rejected) {
        expect(data.rejected).toHaveLength(1);
        expect(data.rejected[0].thought).toBe(original);
        if (proposal instanceof Error) throw proposal;
        return { ...options.modelChain![0], stopReason: 'stop',
          text: JSON.stringify({ proposals: [{ id: data.rejected[0].id, choice: proposal, rankScore: .95 }] }) };
      }
      const response = await ordinary(options);
      if (options.task !== 'idea_generation') {
        expect(options.prompt).not.toContain(original);
        expect(options.prompt).not.toContain('unsafe private claim');
        return response;
      }
      const payload = JSON.parse(response.text);
      if (sibling) payload.ideas[1].publicMove = sibling;
      Object.assign(payload.ideas[0], { publicMove: original, contentMode: firstMode,
        rankScore: .52, supportingReasoning: 'unsafe private claim' });
      return { ...response, text: JSON.stringify(payload) };
    });
    return { generate, unexpected };
  }

  it('recovers an unsupported investing opinion without steering the model toward a clock or product label', async () => {
    const original = 'the real software investor skips the biggest seed round today.';
    const decision = 'if i were a software investor i’d ask what the seed round buys';
    const { generate } = recoveryHarness(decision, 'opinion', undefined, original);
    const result = await runTopicTrial({ ...trial, topic: 'Software investing', trialId: 'a89d0a5a-7dde-4d72-9367-1f838412a221' }, commit);
    expect(result.ideas.find(i => i.premiseRecovery)?.publicMove).toBe(decision);
    const request = generate.mock.calls[1][0];
    expect(request.system).toContain('a decision the speaker controls');
    expect(request.system).not.toMatch(/clock time|proposed name/);
    expect(JSON.parse(request.prompt!).rejected[0].domainTake.domains).toEqual(['investing']);
  });

  it('checks an independent decision in the rejected slot, then sends only the revision to the judges and writers', async () => {
    const { generate, unexpected } = recoveryHarness(choice);
    const result = await runTopicTrial(drink, commit);
    expect(result.ideas).toHaveLength(3);
    const revised = result.ideas.find(i => i.premiseRecovery);
    expect(revised).toMatchObject({ publicMove: choice, generatorRankScore: .95, rejectionCodes: [], comparison: .91,
      premiseRecovery: { outcome: 'recovered', original: { publicMove: rejected, generatorRankScore: .52, rejectionCodes: ['unsupported_operator_fact'] } } });
    expect(revised!.id).not.toBe(revised!.premiseRecovery!.original.id);
    const calls = generate.mock.calls.map(([options]) => options);
    expect(calls.filter(opt => opt.task === 'idea_generation')).toHaveLength(2);
    expect(calls[1].modelChain![0]).toEqual(calls[0].modelChain![0]);
    expect(calls[0].prompt).not.toContain('3pm');
    expect(JSON.parse(calls[2].prompt!).premises.map((p: any) => p.thought)).toContain(choice);
    expect(calls.filter(opt => opt.task === 'tweet_writing').map(opt => JSON.parse(opt.prompt!).idea.publicMove)).toContain(choice);
    unexpected.forEach(spy => expect(spy).not.toHaveBeenCalled());
  });

  it('rechecks the verbatim opening of a failed draft and sends only that opening to the copy judge', async () => {
    const { generate } = recoveryHarness(choice);
    const generateOrdinary = generate.getMockImplementation()!;
    const opening = 'if i were making a low caffeine drink, i would name it "3PM"';
    let wrote = false;
    generate.mockImplementation(async options => {
      const response = await generateOrdinary(options);
      if (options.task === 'copy_judgment') {
        expect(options.prompt).not.toContain('doubled sales');
        expect(JSON.parse(options.prompt!).candidates.some((c: any) => c.content === opening)).toBe(true);
      }
      if (options.task !== 'tweet_writing' || wrote || JSON.parse(options.prompt!).idea.publicMove !== choice) return response;
      wrote = true;
      const batch = JSON.parse(response.text);
      batch.drafts[0].content = opening + '\n\nthe name doubled sales today.';
      return { ...response, text: JSON.stringify(batch) };
    });
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    expect(result.drafts.find(d => d.content === opening)).toMatchObject({
      deterministicRepairs: ['standalone_decision'], score: .9,
    });
    const idea = { contentMode: 'opinion', publicMove: choice, premiseRecovery: { outcome: 'recovered' } } as any;
    const codes = ['unsupported_operator_fact'];
    expect(standaloneRecoveredDecision(idea, opening + '. sales doubled today.', codes)).toBe(opening + '.');
    expect(standaloneRecoveredDecision(idea, opening.replace('3PM', '4PM') + '\ntoday', codes)).toBeNull();
    expect(standaloneRecoveredDecision(idea, opening + '\ntoday', [...codes, 'account_topic_blocked'])).toBeNull();
    expect(standaloneRecoveredDecision({ ...idea, premiseRecovery: undefined }, opening + '\ntoday', codes)).toBeNull();
  });

  it('retains a complete name while leaving the purpose clause out of the writer prompt', async () => {
    const offered = choice + ' to signal the occasion after lunch';
    const { generate } = recoveryHarness(offered);
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    expect(result.ideas.find(i => i.premiseRecovery)).toMatchObject({
      publicMove: choice, premiseRecovery: { fullProposal: offered, outcome: 'recovered' },
    });
    for (const [call] of generate.mock.calls) expect(call.prompt).not.toContain('to signal the occasion');
  });

  it.each([
    ['launch a low-caffeine drink named "6pm" and make the evening the pitch', 'launching a low-caffeine drink', '"6pm"'],
    ['make a low caffeine soda called “Late Shift”', 'making a low caffeine soda', '“Late Shift”'],
  ])('preserves an explicit hypothetical label in the action clause (%s)', async (action, product, name) => {
    const offered = "if i were working in beverages i'd " + action;
    recoveryHarness(offered);
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    expect(result.ideas.find(i => i.premiseRecovery)).toMatchObject({
      publicMove: "if i were " + product + " i'd name it " + name,
      premiseRecovery: { fullProposal: offered, outcome: 'recovered' },
    });
  });

  it.each([
    ['an actual launch hour', 'if i were building in beverages i’d launch a low caffeine drink at 6pm'],
    ['a material condition', 'if i were allowed to launch it i’d sell a low caffeine drink named “6pm”'],
    ['a quantity as a name', 'if i were working in beverages i’d launch a low caffeine drink named “40mg”'],
    ['an attached claim', 'if i were working in beverages i’d launch a low caffeine drink named “6pm” and sales doubled'],
    ['a dose', 'if i were making a low caffeine drink i’d offer 40mg'],
    ['a spelled dose', 'if i were making a low caffeine drink i’d offer forty milligrams'],
    ['an event', 'if i were making a low caffeine drink i’d use the formula announced today'],
    ['a factual tail', choice + '. sales doubled.'],
    ['a medical promise', 'if i were making a low caffeine drink i’d market it because it cures insomnia'],
    ['a different subject', 'if i were designing the car i’d paint it red'],
    ['no decision', ''],
  ])('keeps the rejection for %s while funding the other eligible ideas', async (_, text) => {
    recoveryHarness(text);
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    const failed = result.ideas.find(i => i.premiseRecovery);
    expect(failed).toMatchObject({ publicMove: rejected, status: 'rejected', rejectionCodes: ['unsupported_operator_fact'],
      premiseRecovery: { outcome: 'kept_rejected' } });
    expect(result.ideas.filter(i => i.status !== 'rejected')).toHaveLength(2);
    expect(result.selected).toHaveLength(1);
  });

  it('skips optional recovery when budget admission fails and keeps both healthy contenders', async () => {
    recoveryHarness(new budget.AiBudgetError('budget_exhausted', 'job'));
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    expect(result.ideas.find(i => i.premiseRecovery)?.premiseRecovery?.reason).toBe('budget_exhausted');
    expect(result.selected).toHaveLength(1);
  });

  it('a higher-scoring duplicate cannot displace an eligible sibling', async () => {
    recoveryHarness(choice, 'opinion', choice);
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    expect(result.ideas.find(i => i.premiseRecovery)).toMatchObject({
      publicMove: rejected, status: 'rejected', premiseRecovery: { reason: 'duplicate_idea_in_brief' },
    });
    expect(result.ideas.find(i => i.publicMove === choice)).toMatchObject({ generatorRankScore: .87, rejectionCodes: [] });
  });

  it('leaves old jobs and optional timeouts alone', async () => {
    const { generate } = recoveryHarness(Object.assign(new Error('timeout'), { name: 'AiGenerationTimeoutError' }));
    const prior = await runTopicTrial({ ...drink, arm: 'control', trialId: crypto.randomUUID() }, commit);
    expect(prior.recoveryPolicy).toBeNull();
    expect(prior.ideas.some(i => i.premiseRecovery)).toBe(false);
    const result = await runTopicTrial({ ...drink, trialId: crypto.randomUUID() }, commit);
    expect(result.ideas.find(i => i.premiseRecovery)?.premiseRecovery?.reason).toBe('timeout');
    expect(result.selected).toHaveLength(1);
    expect(generate.mock.calls.filter(([o]) => o.task === 'idea_generation')).toHaveLength(3);
  });

  it('never converts a prediction into an opinion or retrofits earlier prompts', async () => {
    const { generate } = recoveryHarness(choice, 'prediction');
    for (const arm of ['control', 'discovery'] as const) {
      const result = await runTopicTrial({ ...drink, arm, trialId: crypto.randomUUID() }, commit);
      expect(result.ideas.every(i => !i.premiseRecovery)).toBe(true);
    }
    expect(generate.mock.calls.filter(([o]) => o.task === 'idea_generation')).toHaveLength(2);
  });

  it('stops before dispatch if the evaluator cannot fund the primary account', async () => {
    const { generate } = setup();
    vi.mocked(budget.evaluationSpendContext).mockRejectedValueOnce(new budget.AiBudgetError('evaluation_deferred'));
    await expect(runTopicTrial(trial, commit)).rejects.toThrow('evaluation_deferred');
    expect(generate).not.toHaveBeenCalled();
  });

  it('polls a private receipt across a client disconnect without calling any writer twice', async () => {
    const { generate } = setup();
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', commit);
    vi.stubEnv('CRON_SECRET', 'test-auth');
    const next = { ...trial, trialId: '710547a6-9128-4d00-8996-b308ac5043e0' };
    const poll = (token: string) => GET(new Request('https://example.test/?arm=discovery&trialId=' + next.trialId,
      { headers: { authorization: 'Bearer ' + token, 'x-evaluation-commit': commit } }));
    expect((await poll('test-auth')).status).toBe(404);
    expect((await post('test-auth', commit, next)).status).toBe(202);
    expect((await poll('test-auth')).status).toBe(202);
    expect((await post('test-auth', commit, next)).status).toBe(409);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    await scheduled.mock.calls[0][0]();
    expect((await poll('wrong')).status).toBe(401);
    for (let i=0; i<2; i++) {
      const reply = await poll('test-auth');
      expect(reply.status).toBe(200);
      expect(reply.headers.get('cache-control')).toContain('no-store');
      const report = await reply.json();
      expect(report.selected).toHaveLength(1);
      expect(report.calls).toHaveLength(5);
      expect(report.trialId).toBe(next.trialId);
    }
    expect(generate).toHaveBeenCalledTimes(5);
  });
});
