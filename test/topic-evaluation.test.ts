import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ai from '@/lib/ai';
import * as kv from '@/lib/kv-storage';
import * as budget from '@/lib/ai-budget';
import * as voice from '@/lib/original-voice-selection';
import * as account from '@/lib/account-access';
import * as performance from '@/lib/editorial-performance';
import * as ownership from '@/lib/owner-authorship';
import * as soul from '@/lib/soul-parser';
import { EDITORIAL_DIMENSIONS } from '@/lib/editorial-contract';
import { parseTopicTrial, runTopicTrial, type TopicTrial } from '@/lib/topic-evaluation';
import { POST } from '@/app/api/internal/generation/topic-evaluation/route';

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
    ['the balance sheet can wait.', 'tuesday works for me.', 'my money is on the rookies.', 'software hidden-answer']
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

  it('stops before dispatch if the evaluator cannot fund the primary account', async () => {
    const { generate } = setup();
    vi.mocked(budget.evaluationSpendContext).mockRejectedValueOnce(new budget.AiBudgetError('evaluation_deferred'));
    await expect(runTopicTrial(trial, commit)).rejects.toThrow('evaluation_deferred');
    expect(generate).not.toHaveBeenCalled();
  });
});
