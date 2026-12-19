import type { GenerationJob } from './generation-job';
import type { DraftEvaluation, GenerationBriefV2 } from './generation-v2';
import type { OriginalEditorialContext } from './original-editorial-context';
import type { DraftCandidate, IdeaCandidate } from './types';

export const ORIGINAL_PAID_RECOVERY_KEY = 'originalPaidRecovery';
export const ORIGINAL_PAID_RECOVERY_MAX_IDEAS = 6;
export const ORIGINAL_PAID_RECOVERY_MAX_DRAFTS = 18;
export interface OriginalPaidRecoveryEntry {
  originPolicy: string;
  idea: IdeaCandidate;
  subject: GenerationBriefV2 & { editorialContext?: OriginalEditorialContext };
  drafts: DraftEvaluation[];
  assessment?: { drafts: DraftEvaluation[]; selected: [] };
}
export interface OriginalPaidRecovery {
  version: 1;
  /** Frozen paid ideation inventory, including still-unwritten reserves. */
  subjects: OriginalPaidRecoveryEntry['subject'][];
  ideas: IdeaCandidate[];
  entries: OriginalPaidRecoveryEntry[];
  /** Permanent exclusions survive later policy changes; entries remain immutable audit evidence. */
  excludedIdeaIds: string[];
}
type RecoveryJob = Pick<GenerationJob, 'policy' | 'status' | 'checkpoints'>;
const writerStages = [
  { drafts: 'drafts_ready:', assessment: 'assessed:' },
  { drafts: 'tournament_writer_drafts:', assessment: 'tournament_writer_assessed:' },
] as const;

export function hasOriginalModelJudgment(draft: DraftCandidate): boolean {
  return [draft.judgeProvider, draft.judgeModel, draft.judgeScore, draft.judgeBreakdown,
    draft.judgeRawNotes, draft.judgeNotes, draft.judgePolicyVersion, draft.repairDecision].some(value => value != null);
}

function evaluations(value: unknown): DraftEvaluation[] | null {
  return Array.isArray(value) && value.every(row => row?.draft && typeof row.draft.id === 'string'
    && typeof row.draft.ideaId === 'string' && typeof row.draft.content === 'string') ? value : null;
}
function hasFinalDecision(rows: DraftEvaluation[]): boolean {
  return rows.some(row => row.qualifiedCandidate || hasOriginalModelJudgment(row.draft)
    || row.draft.status === 'selected' || row.draft.status === 'reserve');
}

/**
 * Capture only already-written work before compatible policy invalidation.
 * This grants no publishing eligibility: the adapter must validate the frozen
 * subject and re-run current deterministic and final assessment. It neither
 * changes attempt history nor purchases a call, consumes a recovery, or resets
 * the original job/campaign budget.
 */
export function captureOriginalPaidRecovery(job: RecoveryJob): OriginalPaidRecovery | null {
  const saved = job.checkpoints[ORIGINAL_PAID_RECOVERY_KEY] as OriginalPaidRecovery | undefined;
  const entries = saved?.version === 1 ? structuredClone(saved.entries) : [];
  const excluded = new Set(saved?.version === 1 ? saved.excludedIdeaIds : []);
  for (const id of job.checkpoints.queuedIdeas as string[] || []) excluded.add(id);
  for (const id of job.checkpoints.expiredIdeaIds as string[] || []) excluded.add(id);
  for (const id of job.checkpoints.exhaustedIdeaIds as string[] || []) excluded.add(id);
  const attempted = new Set(job.checkpoints.attemptedIdeas as string[] || []);
  const currentIdeas = (Array.isArray(job.checkpoints.ideas_ready) ? job.checkpoints.ideas_ready : [])
    .filter((idea): idea is IdeaCandidate => typeof idea?.id === 'string' && typeof idea?.briefId === 'string');
  const currentSubjects = [job.checkpoints.subjects_ready, job.checkpoints.briefs].find(value => Array.isArray(value)
    && value.length && value.every(subject => typeof subject?.id === 'string')) as OriginalPaidRecoveryEntry['subject'][] | undefined;
  const ideas = structuredClone((currentIdeas.length ? currentIdeas : saved?.ideas || []).slice(0, ORIGINAL_PAID_RECOVERY_MAX_IDEAS));
  const subjects = structuredClone((currentSubjects || saved?.subjects || []).slice(0, 2));
  // Preserve evidence of a genuine final decision before its derived snapshot
  // is invalidated. Never reinterpret queued or judge-rejected work as pending.
  for (const [key, value] of Object.entries(job.checkpoints)) {
    const stages = writerStages.find(stage => key.startsWith(stage.drafts) || key.startsWith(stage.assessment));
    if (!stages) continue;
    const id = key.slice(key.indexOf(':') + 1);
    const assessment = key.startsWith(stages.assessment) ? value as { drafts?: unknown; selected?: unknown[] } : null;
    const rows = evaluations(assessment ? assessment.drafts : value);
    if (assessment) {
      let unattributedSelection = false;
      for (const item of assessment.selected || []) {
        const selectedIdeaId = (item as { ideaId?: unknown } | null)?.ideaId;
        if (typeof selectedIdeaId === 'string' && selectedIdeaId) excluded.add(selectedIdeaId);
        else unattributedSelection = true;
      }
      if (rows) {
        const byIdea = new Map<string, DraftEvaluation[]>();
        for (const row of rows) {
          byIdea.set(row.draft.ideaId, [...(byIdea.get(row.draft.ideaId) || []), row]);
        }
        for (const [rowIdeaId, ideaRows] of byIdea) {
          if (hasFinalDecision(ideaRows)) excluded.add(rowIdeaId);
        }
        if (unattributedSelection || (assessment.selected?.length && byIdea.size <= 1)) {
          excluded.add(id);
        }
      } else if (assessment.selected?.length) {
        excluded.add(id);
      }
    } else if (rows && hasFinalDecision(rows)) {
      excluded.add(id);
    }
  }
  if (job.status === 'queued') {
    for (const id of job.checkpoints.selectedIdeas as string[] || []) excluded.add(id);
  }

  const findIdeaRows = (checkpointValue: unknown, id: string, briefId: string) => {
    const rows = evaluations(checkpointValue);
    if (!rows) return null;
    const matching = rows.filter(row => row.draft.ideaId === id && row.idea?.id === id && row.brief?.id === briefId);
    return matching.length > 0 ? matching : null;
  };

  const captured = new Set(entries.map(entry => entry.idea.id));
  const draftIds = new Set(entries.flatMap(entry => entry.drafts.map(row => row.draft.id)));
  for (const idea of ideas) {
    const id = idea.id;
    if (captured.has(id) || excluded.has(id) || entries.length >= ORIGINAL_PAID_RECOVERY_MAX_IDEAS) continue;
    const matchingSubjects = subjects.filter(subject => subject.id === idea.briefId);
    if (matchingSubjects.length !== 1) continue;
    const recovered: DraftEvaluation[] = [], reviewed: DraftEvaluation[] = [];
    for (const stage of writerStages) {
      let drafts = evaluations(job.checkpoints[stage.drafts + id]);
      if (!drafts && stage.drafts === 'tournament_writer_drafts:') {
        for (const [key, value] of Object.entries(job.checkpoints)) {
          if (!key.startsWith(stage.drafts)) continue;
          const matched = findIdeaRows(value, id, idea.briefId);
          if (matched) { drafts = matched; break; }
        }
      }
      if (!drafts?.length || draftIds.size + drafts.length > ORIGINAL_PAID_RECOVERY_MAX_DRAFTS
        || new Set(drafts.map(row => row.draft.id)).size !== drafts.length
        || drafts.some(row => row.draft.ideaId !== id || row.idea?.id !== id
          || row.brief?.id !== idea.briefId || draftIds.has(row.draft.id))) continue;
      let previous = job.checkpoints[stage.assessment + id] as { drafts?: unknown; selected?: unknown[] } | undefined;
      if (!previous) {
        for (const [key, value] of Object.entries(job.checkpoints)) {
          if (!key.startsWith(stage.assessment)) continue;
          const candidate = value as { drafts?: unknown; selected?: unknown[] } | undefined;
          if (findIdeaRows(candidate?.drafts, id, idea.briefId)) {
            previous = candidate;
            break;
          }
        }
      }
      if (previous) {
        const rawAssessed = evaluations(previous.drafts);
        const assessed = rawAssessed?.filter(row => row.draft.ideaId === id && row.idea?.id === id && row.brief?.id === idea.briefId);
        const selectedForIdea = Array.isArray(previous.selected)
          && previous.selected.some(item => !(item as { ideaId?: unknown } | null)?.ideaId || (item as { ideaId?: unknown }).ideaId === id);
        if (!attempted.has(id) || !Array.isArray(previous.selected) || selectedForIdea
          || !assessed?.length || assessed.length !== drafts.length
          || assessed.some(row => !drafts!.some(written => written.draft.id === row.draft.id && written.draft.content === row.draft.content))) continue;
        reviewed.push(...assessed);
      }
      recovered.push(...drafts);
      for (const row of drafts) draftIds.add(row.draft.id);
    }
    if (!recovered.length) continue;
    entries.push(structuredClone({ originPolicy: job.policy, idea, subject: matchingSubjects[0], drafts: recovered,
      ...(reviewed.length ? { assessment: { drafts: reviewed, selected: [] as [] } } : {}) }));
    captured.add(id);
  }
  return entries.length || excluded.size || ideas.length || subjects.length
    ? { version: 1, subjects, ideas, entries, excludedIdeaIds: [...excluded] } : null;
}
