import { editorialHash, parseEditorialAssessment } from './editorial-contract';
import {
  getAgentOwnerId, getAiOperationalState, getDraftCandidates, getGenerationRuns, getIdeaCandidates,
  mutateAiOperationalState,
} from './kv-storage';

import { benchmarkArm, benchmarkPair, summarizeBenchmark, type BenchmarkArm as Candidate, type BenchmarkPair as Pair } from './editorial-benchmark';
import { normalized, observeChoice, type EditorialComparisonGuidance, type EditorialChoice as Choice, type EditorialDimension, type SelectedTraits } from './editorial-preferences';
export type { EditorialComparisonGuidance } from './editorial-preferences';

const NAMESPACE = 'editorial-comparisons-1';
const PREFERENCES = 'editorial-preferences-1';
const BENCHMARK = 'editorial-benchmark-1';
const FRESH_MS = 21 * 86_400_000;
const MAX_RECORDS = 256;
type Vote = { id: string; premise: Choice; wording: Choice; reason?: string };
type Binding = { draftId: string; ideaId: string; topic: string; digest: string };
type RecordRow = Vote & {
  agentId: string; ownerUserId: string; createdAt: string; provenance: 'explicit_authenticated_owner';
  runId: string; requestKey: string; A: Binding; B: Binding;
  snapshotDigest?: string; holdout?: boolean; chosenTraits?: SelectedTraits[];
};

type OwnerChoice = {
  id: string; agentId: string; ownerUserId: string; dimension: EditorialDimension; topic: string; text: string;
  createdAt: string; provenance: 'explicit_authenticated_owner';
};
export class EditorialComparisonError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
const validChoice = (value: unknown): value is Choice => value === 'A' || value === 'B' || value === 'neither';
const recent = (timestamp: string, now: number) => {
  const age = now - Date.parse(timestamp);
  return age >= 0 && age <= FRESH_MS;
};
const ledger = async (agentId: string) => await getAiOperationalState<RecordRow[]>(agentId, NAMESPACE) || [];

function parseVote(params: Record<string, unknown>): Vote {
  const { id, premise, wording, reason } = params;
  if (Object.keys(params).some(key => !['id', 'premise', 'wording', 'reason'].includes(key)))
    throw new EditorialComparisonError('Unexpected comparison field');
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || !validChoice(premise) || !validChoice(wording))
    throw new EditorialComparisonError('Provide the comparison id and separate premise and wording choices (A, B or neither)');
  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 280))
    throw new EditorialComparisonError('Reason must contain 1–280 characters');
  return { id, premise, wording, ...(typeof reason === 'string' ? { reason: reason.trim() } : {}) };
}

/** Rebuild from the same live, completed critic request. No draft, order, score or role comes from the caller. */
async function pairs(agentId: string, ownerUserId: string, now: number, jobId?: string): Promise<Pair[]> {
  const [runs, ideas, drafts] = await Promise.all([
    getGenerationRuns(agentId, 120), getIdeaCandidates(agentId, 600), getDraftCandidates(agentId, 600),
  ]);
  const ideaById = new Map(ideas.map(row => [row.id, row]));
  // A refill reuses the durable job ID and replaces its run trace. The trace's
  // candidate arrays describe only that attempt. The retained candidates and
  // completed assessment receipt preserve the earlier judgment's membership.
  const draftsByRun = new Map<string, typeof drafts>();
  for (const draft of drafts) {
    if (String(draft.agentId) !== agentId || draft.surface !== 'original' || draft.experimentHoldout
      || !['selected', 'reserve', 'rejected'].includes(draft.status) || !recent(draft.createdAt, now)) continue;
    const rows = draftsByRun.get(draft.generationRunId) || [];
    rows.push(draft);
    draftsByRun.set(draft.generationRunId, rows);
  }
  const results: Pair[] = [];
  for (const run of runs) {
    if (String(run.agentId) !== agentId || (jobId && run.id !== jobId) || run.mode !== 'live' || run.surface !== 'original'
      || !['completed', 'empty'].includes(run.status) || !run.completedAt || !recent(run.completedAt, now)) continue;
    const groups = new Map<string, { requestKey: string; candidates: Candidate[] }>();
    for (const draft of draftsByRun.get(run.id) || []) {
      const idea = ideaById.get(draft.ideaId);
      const decision = draft.editorialDecision;
      if (!idea || !decision || String(idea.agentId) !== agentId || idea.generationRunId !== run.id
        || idea.surface !== 'original' || !recent(idea.createdAt, now)
        || Date.parse(draft.createdAt) > Date.parse(run.completedAt) || Date.parse(idea.createdAt) > Date.parse(run.completedAt)
        || !draft.content.trim() || !idea.topic.trim() || !(idea.publicMove || idea.claim)?.trim()
        || !/^[a-f0-9]{64}$/.test(decision.requestKey) || !/^[a-f0-9]{64}$/.test(decision.contextHash)
        || !parseEditorialAssessment(decision.assessment) || decision.assessment.hardBlockers.length
        || decision.assessmentHash !== editorialHash(decision.assessment)
        || draft.rejectionCodes.some(code => !['editorial_below_threshold', 'copy_not_selected'].includes(code))) continue;
      const key = editorialHash([decision.requestKey, decision.contextHash, decision.provider, decision.model]);
      const group = groups.get(key) || { requestKey: decision.requestKey, candidates: [] };
      group.candidates.push(benchmarkArm(idea, draft));
      groups.set(key, group);
    }
    for (const [judgmentHash, { requestKey, candidates }] of groups) {
      // Stable, score-independent order. One pair per judgment avoids overweighting prolific writers.
      const order = (row: Candidate) => editorialHash([requestKey, row.draftId]);
      candidates.sort((a, b) => order(a).localeCompare(order(b)));
      const A = candidates[0];
      const B = candidates.find(row => row.ideaId !== A.ideaId && normalized(row.premise) !== normalized(A.premise)
        && normalized(row.wording) !== normalized(A.wording));
      if (!B) continue;
      results.push(benchmarkPair([NAMESPACE, agentId, ownerUserId, judgmentHash], run.id, requestKey, A, B, run.editorialRelease));
    }
  }
  return results;
}

export async function nextEditorialComparison(agentId: string, ownerUserId: string, params: Record<string, unknown>, now = Date.now()) {
  const { jobId } = params;
  if (Object.keys(params).some(key => key !== 'jobId') || (jobId !== undefined
    && (typeof jobId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/.test(jobId))))
    throw new EditorialComparisonError('Only an optional jobId is supported');
  const [rows, available] = await Promise.all([ledger(agentId), pairs(agentId, ownerUserId, now, jobId as string | undefined)]);
  const pair = available.find(item => !rows.some(row => row.agentId === agentId && row.ownerUserId === ownerUserId
    && row.runId === item.runId && row.requestKey === item.requestKey));
  const blind = ({ premise, wording }: Candidate) => ({ premise, wording });
  return { comparison: pair ? { id: pair.id, A: blind(pair.A), B: blind(pair.B) } : null };
}

export async function voteEditorialComparison(agentId: string, ownerUserId: string, params: Record<string, unknown>, now = Date.now()) {
  const vote = parseVote(params);
  const receipt = (row: RecordRow) => {
    if (row.agentId !== agentId || row.ownerUserId !== ownerUserId) throw new EditorialComparisonError('Comparison unavailable', 404);
    if (row.id !== vote.id || row.premise !== vote.premise || row.wording !== vote.wording || row.reason !== vote.reason)
      throw new EditorialComparisonError('Comparison already answered', 409);
    return { ...vote, createdAt: row.createdAt };
  };
  // A lost response may be retried even after the original candidates have left the bounded store.
  const prior = (await ledger(agentId)).find(row => row.id === vote.id);
  if (prior) return receipt(prior);
  const pair = (await pairs(agentId, ownerUserId, now)).find(row => row.id === vote.id);
  if (!pair) throw new EditorialComparisonError('Comparison unavailable or changed', 404);
  const bind = (row: Candidate): Binding => ({ draftId: row.draftId, ideaId: row.ideaId, topic: row.topic, digest: editorialHash(row) });
  // Snapshot before committing a vote. An interrupted write cannot create a scored
  // pair without the separate owner receipt, and an exact retry reuses the snapshot.
  const snapshotDigest = editorialHash(pair);
  await mutateAiOperationalState<Pair[], void>(agentId, BENCHMARK, stored => {
    const rows = stored || [];
    const existing = rows.find(row => row.id === pair.id);
    if (existing) {
      if (editorialHash(existing) !== snapshotDigest) throw new EditorialComparisonError('Comparison snapshot conflict', 409);
      return { value: rows, result: undefined, skip: true };
    }
    if (rows.length >= MAX_RECORDS) throw new EditorialComparisonError('Benchmark full', 409);
    return { value: [pair, ...rows], result: undefined };
  });
  const chosenTraits = pair.holdout ? [] : (['premise', 'wording'] as const).flatMap(dimension => {
    const choice = vote[dimension];
    if (choice === 'neither') return [];
    const arm = pair[choice];
    const traits = observeChoice(dimension, arm.topic, arm[dimension]);
    return traits.observed.length ? [traits] : [];
  });
  const record: RecordRow = { ...vote, agentId, ownerUserId, provenance: 'explicit_authenticated_owner',
    snapshotDigest, holdout: pair.holdout, ...(chosenTraits.length ? { chosenTraits } : {}),
    createdAt: new Date(now).toISOString(), runId: pair.runId, requestKey: pair.requestKey, A: bind(pair.A), B: bind(pair.B) };
  return mutateAiOperationalState<RecordRow[], ReturnType<typeof receipt>>(agentId, NAMESPACE, stored => {
    const rows = stored || [];
    const existing = rows.find(row => row.id === vote.id || row.ownerUserId === ownerUserId
      && row.runId === pair.runId && row.requestKey === pair.requestKey);
    if (existing) return { value: rows, result: receipt(existing), skip: true };
    if (rows.length >= MAX_RECORDS) throw new EditorialComparisonError('Comparison ledger full', 409);
    return { value: [record, ...rows], result: receipt(record) };
  });
}

async function verifyOwner(agentId: string, ownerUserId: string) {
  if (!ownerUserId || String(await getAgentOwnerId(agentId) || '') !== ownerUserId)
    throw new EditorialComparisonError('Verified owner required', 403);
}

const choiceId = (agentId: string, ownerUserId: string, dimension: EditorialDimension, topic: string, text: string) =>
  editorialHash([PREFERENCES, agentId, ownerUserId, dimension, normalized(topic), text]);

async function ownerChoices(agentId: string, ownerUserId: string) {
  const rows = await getAiOperationalState<OwnerChoice[]>(agentId, PREFERENCES) || [];
  return rows.filter(row => row.agentId === agentId && row.ownerUserId === ownerUserId
    && row.provenance === 'explicit_authenticated_owner' && row.id === choiceId(agentId, ownerUserId, row.dimension, row.topic, row.text));
}

/** A one-sided choice lacks a counterfactual. Store it as evidence, never as a
 * pair, an approval, a voice example or an inferred rejection of another draft. */
export async function recordEditorialPreferences(agentId: string, ownerUserId: string, params: Record<string, unknown>, now = Date.now()) {
  await verifyOwner(agentId, ownerUserId);
  const { choices } = params;
  if (Object.keys(params).some(key => key !== 'choices') || !Array.isArray(choices) || !choices.length || choices.length > 10)
    throw new EditorialComparisonError('Provide 1–10 explicit choices');
  const input = choices.map((entry): OwnerChoice => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(k => !['dimension', 'topic', 'text'].includes(k))
      || !['premise', 'wording'].includes(entry.dimension)
      || typeof entry.topic !== 'string' || !entry.topic.trim() || entry.topic.length > 100 || /[\r\n]/.test(entry.topic)
      || typeof entry.text !== 'string' || !entry.text.trim() || entry.text.length > 1200)
      throw new EditorialComparisonError('Each choice needs a premise or wording dimension, topic and exact text');
    const dimension = entry.dimension as EditorialDimension;
    const topic = entry.topic.trim(), text = entry.text.trim();
    return { id: choiceId(agentId, ownerUserId, dimension, topic, text), agentId, ownerUserId,
      dimension, topic, text, createdAt: new Date(now).toISOString(), provenance: 'explicit_authenticated_owner' };
  });
  const receipt = ({ id, dimension, topic, createdAt }: OwnerChoice) => ({ id, dimension, topic, createdAt });
  return mutateAiOperationalState<OwnerChoice[], { recorded: ReturnType<typeof receipt>[] }>(agentId, PREFERENCES, current => {
    const rows = [...current || []];
    const recorded = [...new Map(input.map(row => [row.id, row])).values()].map(row => {
      const existing = rows.find(value => value.id === row.id);
      if (!existing) rows.unshift(row);
      return receipt(existing || row);
    });
    if (rows.length > MAX_RECORDS) throw new EditorialComparisonError('Preference ledger full', 409);
    return { value: rows, result: { recorded }, skip: rows.length === current?.length };
  });
}

/** Only the private owner can retrieve the scorecard. No texts, individual
 * answers, provider names or holdout identifiers leave the benchmark. */
export async function getEditorialBenchmark(agentId: string, ownerUserId: string, params: Record<string, unknown> = {}) {
  if (Object.keys(params).length) throw new EditorialComparisonError('Benchmark accepts no parameters');
  await verifyOwner(agentId, ownerUserId);
  const [rows, snapshots, singles] = await Promise.all([
    ledger(agentId), getAiOperationalState<Pair[]>(agentId, BENCHMARK), ownerChoices(agentId, ownerUserId),
  ]);
  const byId = new Map((snapshots || []).map(row => [row.id, row]));
  const votes = rows.filter(row => row.agentId === agentId && row.ownerUserId === ownerUserId
    && row.provenance === 'explicit_authenticated_owner' && validChoice(row.premise) && validChoice(row.wording));
  return summarizeBenchmark(votes.flatMap(row => {
    const pair = byId.get(row.id);
    if (!pair || editorialHash(pair) !== row.snapshotDigest || pair.holdout !== row.holdout) return [];
    return [{ pair, premise: row.premise, wording: row.wording }];
  }), singles, votes.length);
}

export async function getRecentEditorialComparisons(agentId: string, now = Date.now()): Promise<EditorialComparisonGuidance[]> {
  const ownerId = String(await getAgentOwnerId(agentId) || '');
  if (!ownerId) return [];
  const [rows, singles] = await Promise.all([ledger(agentId), ownerChoices(agentId, ownerId)]);
  const explained: EditorialComparisonGuidance[] = [];
  for (const row of rows) {
    if (row.agentId !== agentId || row.ownerUserId !== ownerId || row.holdout || row.provenance !== 'explicit_authenticated_owner'
      || !recent(row.createdAt, now) || !validChoice(row.premise) || !validChoice(row.wording)
      || (!row.reason?.trim() && !row.chosenTraits?.length)) continue;
    explained.push({ id: row.id, premise: row.premise, wording: row.wording, topicA: row.A.topic, topicB: row.B.topic,
      ...(row.reason ? { reason: row.reason } : {}), ...(row.chosenTraits?.length ? { chosenTraits: row.chosenTraits } : {}) });
  }
  // Explicit imported selections are persistent; a recent vote takes priority.
  return [...explained, ...singles.map(row => ({ id: row.id, topicA: row.topic,
    chosenTraits: [observeChoice(row.dimension, row.topic, row.text)] }))];
}
