import { describe, expect, it } from 'vitest';
import { getEditorialBenchmark, recordEditorialPreferences, getRecentEditorialComparisons, nextEditorialComparison, voteEditorialComparison } from '@/lib/editorial-comparison';
import { EDITORIAL_DIMENSIONS, editorialHash } from '@/lib/editorial-contract';
import {
  addAgentToUser, getAiOperationalState, getDraftCandidates, getIdeaCandidates, getLearningSignals, getTweets, mutateAiOperationalState,
  saveGenerationRun, upsertDraftCandidates, upsertIdeaCandidates,
} from '@/lib/kv-storage';
import type { DraftCandidate, GenerationRunTrace, IdeaCandidate } from '@/lib/types';

const now = Date.parse('2026-12-13T12:00:00Z');
const timestamp = new Date(now - 1000).toISOString();
const owner = 'test-owner';
const runId = 'private-job-id';
const namespace = 'editorial-comparisons-1';

async function seed() {
  const agentId = crypto.randomUUID();
  await addAgentToUser(owner, agentId);
  const common = { schemaVersion: 2, surface: 'original', agentId, generationRunId: runId, createdAt: timestamp,
    updatedAt: timestamp, rejectionCodes: [] };
  const ideas = ['health', 'AI'].map((topic, i) => ({ ...common, id: 'private-idea-' + i, topic,
    publicMove: 'test premise ' + i, supportingReasoning: 'private reasoning' })) as unknown as IdeaCandidate[];
  const drafts = ideas.map((idea, i) => {
    const assessment = { editorialScore: .85 + i * .1, explanation: 'private explanation', hardBlockers: [], diagnostics: [],
      dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(key => [key, { score: .9, explanation: 'private explanation' }])) };
    return { ...common, id: 'private-draft-' + i, ideaId: idea.id, content: 'test wording ' + i,
      status: i ? 'selected' : 'reserve', generationProvider: 'anthropic', generationModel: 'private model',
      editorialDecision: { provider: 'openai', model: 'private-judge', requestKey: editorialHash('request'),
        contextHash: editorialHash('context'), assessment, assessmentHash: editorialHash(assessment) } };
  }) as unknown as DraftCandidate[];
  const run = { ...common, id: runId, draftCandidateIds: drafts.map(row => row.id), ideaCandidateIds: ideas.map(row => row.id),
    selectedDraftIds: [drafts[1].id], startedAt: timestamp, completedAt: timestamp,
    mode: 'live', status: 'completed' } as unknown as GenerationRunTrace;
  await Promise.all([saveGenerationRun(agentId, run), upsertDraftCandidates(agentId, drafts), upsertIdeaCandidates(agentId, ideas)]);
  const next = async (params = {}, at = now) => (await nextEditorialComparison(agentId, owner, params, at)).comparison;
  const vote = (params: Record<string, unknown>, at = now) => voteEditorialComparison(agentId, owner, params, at);
  return { agentId, run, ideas, drafts, next, vote };
}

describe('blind owner comparisons', () => {
  it('returns two stable blind texts, with no reads creating votes or exposing judging details', async () => {
    const { agentId, next, run } = await seed();
    expect(await next({ jobId: 'different' })).toBeNull();
    const pair = await next();
    expect(pair).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), A: { premise: expect.any(String), wording: expect.any(String) },
      B: { premise: expect.any(String), wording: expect.any(String) } });
    expect([pair!.A, pair!.B]).toEqual(expect.arrayContaining([0, 1].map(i => ({ premise: 'test premise ' + i, wording: 'test wording ' + i }))));
    await saveGenerationRun(agentId, { ...run, draftCandidateIds: [...run.draftCandidateIds].reverse() });
    expect(await next({ jobId: runId })).toEqual(pair);
    expect(await getAiOperationalState(agentId, namespace)).toBeNull();
    expect(await getRecentEditorialComparisons(agentId, now)).toEqual([]);
  });

  it('keeps an earlier assessment after a new refill replaces the trace, without crossing run boundaries', async () => {
    const { agentId, run, next, ideas, drafts } = await seed();
    const pair = await next();
    expect(pair).toBeTruthy();
    await saveGenerationRun(agentId, { ...run, ideaCandidateIds: ['later'], draftCandidateIds: ['later'], selectedDraftIds: ['later'] });
    expect(await next()).toEqual(pair);
    await upsertIdeaCandidates(agentId, [{ ...ideas[0], generationRunId: 'other-job' }]);
    expect(await next()).toBeNull();
    await upsertIdeaCandidates(agentId, ideas);
    await upsertDraftCandidates(agentId, [{ ...drafts[1], status: 'pending_assessment' }]);
    expect(await next()).toBeNull();
    await upsertDraftCandidates(agentId, [{ ...drafts[1], createdAt: new Date(now - 22 * 86_400_000).toISOString() }]);
    expect(await next()).toBeNull();
  });

  it('binds a vote to owner, account, judgment, exact premise and wording', async () => {
    const { agentId, drafts, ideas, next, vote } = await seed();
    const data = { id: (await next())!.id, premise: 'B', wording: 'A' };
    await expect(voteEditorialComparison(agentId, 'other-owner', data, now)).rejects.toMatchObject({ status: 404 });
    await expect((await seed()).vote(data)).rejects.toMatchObject({ status: 404 });
    await upsertDraftCandidates(agentId, [{ ...drafts[0], content: drafts[0].content + '!' }]);
    await expect(vote(data)).rejects.toMatchObject({ status: 404 });
    await upsertDraftCandidates(agentId, drafts);
    await upsertIdeaCandidates(agentId, [{ ...ideas[1], publicMove: ideas[1].publicMove + '!' }]);
    await expect(vote(data)).rejects.toMatchObject({ status: 404 });
    await upsertIdeaCandidates(agentId, ideas);
    await upsertDraftCandidates(agentId, [{ ...drafts[0],
      editorialDecision: { ...drafts[0].editorialDecision!, requestKey: editorialHash('different request') } }]);
    expect(await next()).toBeNull();
    expect(await getAiOperationalState(agentId, namespace)).toBeNull();
  });

  it('rejects previews, holdouts, same premises, blocked copy, malformed receipts and expired comparisons', async () => {
    const { agentId, run, drafts, next } = await seed();
    expect(await next({}, now + 21 * 86_400_000)).toBeNull();
    await saveGenerationRun(agentId, { ...run, mode: 'preview' });
    expect(await next()).toBeNull();
    await saveGenerationRun(agentId, run);
    const d = drafts[0];
    for (const update of [
      { experimentHoldout: true }, { ideaId: drafts[1].ideaId }, { generationRunId: 'other-run' },
      { rejectionCodes: ['editorial_owner_restriction'] }, { content: drafts[1].content },
      { editorialDecision: { ...d.editorialDecision!, assessmentHash: editorialHash('tampered') } },
    ]) {
      await upsertDraftCandidates(agentId, [{ ...d, ...update }]);
      expect(await next()).toBeNull();
    }
  });

  it('keeps exact retries idempotent, seals competing votes and leaves candidates and queue alone', async () => {
    const { agentId, next, vote, drafts } = await seed();
    const data = { id: (await next())!.id, premise: 'neither', wording: 'B', reason: 'test reason' };
    const snapshot = () => Promise.all([getDraftCandidates(agentId), getIdeaCandidates(agentId), getTweets(agentId), getLearningSignals(agentId)]);
    const before = await snapshot();
    const [receipt, retry] = await Promise.all([vote(data), vote(data)]);
    expect(receipt).toEqual({ ...data, createdAt: new Date(now).toISOString() });
    expect(retry).toEqual(receipt);
    expect(await next()).toBeNull();
    expect(await snapshot()).toEqual(before);
    const saved = await getAiOperationalState<any[]>(agentId, namespace);
    expect(saved).toHaveLength(1);
    expect(saved![0]).toMatchObject({ ...data, agentId, ownerUserId: owner, runId,
      A: { digest: expect.stringMatching(/^[a-f0-9]{64}$/) }, B: { digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(JSON.stringify(saved)).not.toMatch(/test wording|test premise|private explanation/);
    const guidance = await getRecentEditorialComparisons(agentId, now + 1);
    expect(guidance).toEqual([{ ...data, topicA: saved![0].A.topic, topicB: saved![0].B.topic,
      chosenTraits: [{ dimension: 'wording', topic: saved![0].B.topic, observed: ['compact', 'lowercase'] }] }]);
    expect(await getRecentEditorialComparisons(agentId, now + 22 * 86_400_000)).toEqual([]);
    await upsertDraftCandidates(agentId, [{ ...drafts[0], content: 'altered after voting' }]);
    expect(await vote(data, now + 1000)).toEqual(receipt);
    await expect(vote({ ...data, premise: 'B' })).rejects.toMatchObject({ status: 409 });
    await expect(vote({ ...data, reason: 'other reason' })).rejects.toMatchObject({ status: 409 });
    await addAgentToUser('other-owner', agentId);
    expect(await getRecentEditorialComparisons(agentId, now + 1)).toEqual([]);
  });

  it('requires both choices, forbids forged metadata, and derives only selected features for unexplained votes', async () => {
    const { agentId, next, vote } = await seed();
    const data = { id: (await next())!.id, premise: 'A', wording: 'neither' };
    for (const change of [{ wording: '' }, { premise: undefined }, { premise: 'both' }, { agentId }, { reason: 'x'.repeat(281) },
      { reason: 0 }, { ownerUserId: owner }, { content: 'injected' }]) {
      await expect(vote({ ...data, ...change })).rejects.toMatchObject({ status: 400 });
    }
    const results = await Promise.allSettled([vote(data), vote({ ...data, premise: 'B' })]);
    expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ status: 409 }) });
    const [guidance] = await getRecentEditorialComparisons(agentId, now);
    expect(guidance.reason).toBeUndefined();
    expect(guidance.chosenTraits?.map(row => row.dimension)).toEqual(['premise']);
    expect(JSON.stringify(guidance)).not.toMatch(/test wording|test premise/);
    expect(await next()).toBeNull();
  });
});

describe('private one-sided owner selections', () => {
  const choices = [
    { topic: 'Retail', dimension: 'premise', text: 'The shops double revenue while one distributor captures most of the value.' },
    { topic: 'Labor', dimension: 'wording', text: 'if your forecast skips the boss, i have questions' },
  ];

  it('keeps the dimensions separate, persists exact text privately, and never fabricates a vote or reason', async () => {
    const { agentId } = await seed();
    const record = (at: number) => recordEditorialPreferences(agentId, owner, { choices }, at);
    const [a, b] = await Promise.all([record(now), record(now)]);
    expect(a).toEqual(b);
    expect(a).toEqual(await record(now + 86_400_000));
    expect(a.recorded.map(row => row.dimension)).toEqual(['premise', 'wording']);
    expect(JSON.stringify(a)).not.toContain('skips the boss');
    expect(await getAiOperationalState(agentId, namespace)).toBeNull();
    const saved = await getAiOperationalState<any[]>(agentId, 'editorial-preferences-1');
    expect(saved).toHaveLength(2);
    expect(saved).toEqual(expect.arrayContaining(choices.map(item => expect.objectContaining(item))));
    const guidance = await getRecentEditorialComparisons(agentId, now + 120 * 86_400_000);
    expect(guidance).toHaveLength(2);
    expect(guidance.find(row => row.topicA === 'Labor')!.chosenTraits).toEqual([
      { dimension: 'wording', topic: 'Labor', observed: ['compact', 'conditional opening', 'direct address', 'first person'] },
    ]);
    expect(guidance.find(row => row.topicA === 'Retail')!.chosenTraits?.[0].observed)
      .toEqual(['who captures the economic benefit', 'contrasting outcomes', 'an economic incentive or cost']);
    expect(JSON.stringify(guidance)).not.toMatch(/skips the boss|The shops|reason|neither/);
    expect(await getEditorialBenchmark(agentId, owner)).toMatchObject({
      oneSidedEvidence: { premise: 1, wording: 1 }, votes: 0, missingSnapshot: 0,
      blindAtVote: { pairs: 0, wording: { agreement: null } }, holdout: { withheld: 0, replay: { pairs: 0 } },
    });
    await addAgentToUser('new-owner', agentId);
    expect(await getRecentEditorialComparisons(agentId, now + 1)).toEqual([]);
    await expect(record(now)).rejects.toMatchObject({ status: 403 });
    await expect(getEditorialBenchmark(agentId, owner)).rejects.toMatchObject({ status: 403 });
    expect(await getEditorialBenchmark(agentId, 'new-owner')).toMatchObject({ oneSidedEvidence: { premise: 0, wording: 0 } });
  });

  it('validates the whole input before storing any evidence', async () => {
    const { agentId } = await seed();
    for (const change of [{ text: '' }, { topic: '' }, { dimension: 'both' }, { role: 'winner' },
      { text: 'a'.repeat(1201) }, { reason: 'inferred reason' }, { createdAt: '2022-03-03' }]) {
      await expect(recordEditorialPreferences(agentId, owner, { choices: [choices[0], { ...choices[1], ...change }] }, now))
        .rejects.toMatchObject({ status: 400 });
    }
    await expect(getEditorialBenchmark(agentId, owner, { labels: true })).rejects.toMatchObject({ status: 400 });
    expect(await getAiOperationalState(agentId, 'editorial-preferences-1')).toBeNull();
  });
});

describe('frozen blind benchmark', () => {
  async function heldPair() {
    const fixture = await seed();
    const { agentId, drafts, ideas, next } = fixture;
    const scoredIdeas = ideas.map((row, i) => ({ ...row, premiseRanking: {
      generator: i, novelty: .4, consequence: .6, topicP90: .1, steering: 0,
      // Early policy preferred the first idea. Today's weights favor the second.
      score: i ? .1 : .9,
    } }));
    const scoredDrafts = drafts.map((row, i) => ({ ...row, rewardPrediction: i ? .9 : .1,
      editorialDecision: { ...row.editorialDecision!, requestKey: '0'.repeat(64) } }));
    await upsertIdeaCandidates(agentId, scoredIdeas);
    await upsertDraftCandidates(agentId, scoredDrafts);
    const pair = (await next())!;
    const first = pair.A.premise === ideas[0].publicMove ? 'A' : 'B';
    return { ...fixture, pair, scoredDrafts, first, second: first === 'A' ? 'B' : 'A' };
  }

  it('seals predictions before the response, never exposes labels, and replays without live candidates', async () => {
    const { agentId, pair, scoredDrafts, first, second, vote } = await heldPair();
    expect(await getAiOperationalState(agentId, 'editorial-benchmark-1')).toBeNull();
    const data = { id: pair.id, premise: first, wording: second, reason: 'private holdout note' };
    await upsertDraftCandidates(agentId, [{ ...scoredDrafts[0], rewardPrediction: .99 }]);
    await expect(vote(data)).rejects.toMatchObject({ status: 404 });
    await upsertDraftCandidates(agentId, scoredDrafts);
    await vote(data);
    expect(await getRecentEditorialComparisons(agentId, now + 1)).toEqual([]);
    await upsertDraftCandidates(agentId, scoredDrafts.map(d => ({ ...d, content: 'replaced live text' })));
    const report = await getEditorialBenchmark(agentId, owner);
    expect(report).toMatchObject({
      votes: 1, missingSnapshot: 0, blindAtVote: { pairs: 1, premise: { matched: 1, scored: 1 } },
      holdout: { withheld: 1, overlapExcluded: 0, byRelease: [{ release: 'unknown', pairs: 1 }],
        frozen: { pairs: 1, premise: { agreement: 1 }, wording: { agreement: 1 } },
        replay: { pairs: 1, premise: { agreement: 0 }, wording: { agreement: 1 } } },
    });
    expect(JSON.stringify(report)).not.toMatch(/private holdout note|test premise|test wording|private-job|test-owner|private-judge/);
    expect(await vote(data)).toMatchObject(data);
    await recordEditorialPreferences(agentId, owner, { choices: [{ topic: 'AI', dimension: 'premise', text: pair.A.premise.toUpperCase() }] });
    expect((await getEditorialBenchmark(agentId, owner)).holdout).toMatchObject({ withheld: 1, overlapExcluded: 1, replay: { pairs: 0 } });
  });

  it('reports absent scores as abstentions and ignores a damaged snapshot', async () => {
    const { agentId, next, vote } = await seed();
    await vote({ id: (await next())!.id, premise: 'neither', wording: 'neither' });
    const report = await getEditorialBenchmark(agentId, owner);
    expect(report.blindAtVote).toMatchObject({ pairs: 1,
      premise: { abstained: 1, scored: 0, agreement: null, ownerNeither: 1 },
      wording: { abstained: 1, scored: 0, agreement: null, ownerNeither: 1 } });
    await mutateAiOperationalState<any[], void>(agentId, 'editorial-benchmark-1', rows => ({
      value: [{ ...rows![0], frozen: { premise: 'neither', wording: 'neither' } }], result: undefined,
    }));
    expect(await getEditorialBenchmark(agentId, owner)).toMatchObject({ votes: 1, missingSnapshot: 1, blindAtVote: { pairs: 0 } });
  });
});
