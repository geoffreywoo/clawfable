import { describe, expect, it } from 'vitest';
import { getRecentEditorialComparisons, nextEditorialComparison, voteEditorialComparison } from '@/lib/editorial-comparison';
import { EDITORIAL_DIMENSIONS, editorialHash } from '@/lib/editorial-contract';
import {
  addAgentToUser, getAiOperationalState, getDraftCandidates, getIdeaCandidates, getLearningSignals, getTweets,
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
    expect(guidance).toEqual([{ ...data, topicA: saved![0].A.topic, topicB: saved![0].B.topic }]);
    expect(await getRecentEditorialComparisons(agentId, now + 22 * 86_400_000)).toEqual([]);
    await upsertDraftCandidates(agentId, [{ ...drafts[0], content: 'altered after voting' }]);
    expect(await vote(data, now + 1000)).toEqual(receipt);
    await expect(vote({ ...data, premise: 'B' })).rejects.toMatchObject({ status: 409 });
    await expect(vote({ ...data, reason: 'other reason' })).rejects.toMatchObject({ status: 409 });
    await addAgentToUser('other-owner', agentId);
    expect(await getRecentEditorialComparisons(agentId, now + 1)).toEqual([]);
  });

  it('requires both choices, forbids forged metadata, and keeps unexplained votes out of prompts', async () => {
    const { agentId, next, vote } = await seed();
    const data = { id: (await next())!.id, premise: 'A', wording: 'neither' };
    for (const change of [{ wording: '' }, { premise: undefined }, { premise: 'both' }, { agentId }, { reason: 'x'.repeat(281) },
      { reason: 0 }, { ownerUserId: owner }, { content: 'injected' }]) {
      await expect(vote({ ...data, ...change })).rejects.toMatchObject({ status: 400 });
    }
    const results = await Promise.allSettled([vote(data), vote({ ...data, premise: 'B' })]);
    expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ status: 409 }) });
    expect(await getRecentEditorialComparisons(agentId, now)).toEqual([]);
    expect(await next()).toBeNull();
  });
});
