import { editorialHash, parseEditorialAssessment } from './editorial-contract';
import {
  getAgentOwnerId, getAiOperationalState, getDraftCandidates, getGenerationRuns, getIdeaCandidates,
  mutateAiOperationalState,
} from './kv-storage';

const NAMESPACE = 'editorial-comparisons-1';
const FRESH_MS = 21 * 86_400_000;
const MAX_RECORDS = 256;
type Choice = 'A' | 'B' | 'neither';
type Vote = { id: string; premise: Choice; wording: Choice; reason?: string };
type Candidate = { draftId: string; ideaId: string; topic: string; premise: string; wording: string; assessmentHash: string };
type Pair = { id: string; runId: string; requestKey: string; A: Candidate; B: Candidate };
type Binding = { draftId: string; ideaId: string; topic: string; digest: string };
type RecordRow = Vote & {
  agentId: string; ownerUserId: string; createdAt: string; provenance: 'explicit_authenticated_owner';
  runId: string; requestKey: string; A: Binding; B: Binding;
};

export type EditorialComparisonGuidance = Required<Vote> & { topicA: string; topicB: string };
export class EditorialComparisonError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
const validChoice = (value: unknown): value is Choice => value === 'A' || value === 'B' || value === 'neither';
const recent = (timestamp: string, now: number) => {
  const age = now - Date.parse(timestamp);
  return age >= 0 && age <= FRESH_MS;
};
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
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
      group.candidates.push({ draftId: draft.id, ideaId: idea.id, topic: idea.topic, premise: idea.publicMove || idea.claim,
        wording: draft.content, assessmentHash: decision.assessmentHash });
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
      const id = editorialHash([NAMESPACE, agentId, ownerUserId, run.id, judgmentHash, A, B]);
      results.push({ id, runId: run.id, requestKey, A, B });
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
  const record: RecordRow = { ...vote, agentId, ownerUserId, provenance: 'explicit_authenticated_owner',
    createdAt: new Date(now).toISOString(), runId: pair.runId, requestKey: pair.requestKey, A: bind(pair.A), B: bind(pair.B) };
  return mutateAiOperationalState<RecordRow[], ReturnType<typeof receipt>>(agentId, NAMESPACE, stored => {
    const rows = stored || [];
    const existing = rows.find(row => row.id === vote.id || row.ownerUserId === ownerUserId
      && row.runId === pair.runId && row.requestKey === pair.requestKey);
    if (existing) return { value: rows, result: receipt(existing), skip: true };
    if (rows.length >= MAX_RECORDS && recent(rows[rows.length - 1].createdAt, now))
      throw new EditorialComparisonError('Recent comparison ledger full', 409);
    return { value: [record, ...rows].slice(0, MAX_RECORDS), result: receipt(record) };
  });
}

/** Unexplained votes stay in the ledger. A choice alone cannot teach a transferable lesson. */
export async function getRecentEditorialComparisons(agentId: string, now = Date.now()): Promise<EditorialComparisonGuidance[]> {
  const rows = await ledger(agentId);
  if (!rows.length) return [];
  const ownerId = String(await getAgentOwnerId(agentId) || '');
  return rows.flatMap(row => row.agentId === agentId && ownerId && row.ownerUserId === ownerId
    && row.provenance === 'explicit_authenticated_owner' && recent(row.createdAt, now)
    && validChoice(row.premise) && validChoice(row.wording) && row.reason?.trim()
    ? [{ id: row.id, premise: row.premise, wording: row.wording, reason: row.reason, topicA: row.A.topic, topicB: row.B.topic }]
    : []);
}
