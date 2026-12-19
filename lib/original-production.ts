import type { AiModelTarget } from './ai';
import { AiBudgetError } from './ai-budget';
import { GenerationJobSession, isTerminalOriginalRequest, queuedOriginalSiblingIds } from './generation-job';
import { normalizeCandidateDisposition } from './candidate-disposition';
import { EXPIRED_ORIGINAL_RECEIPT_MESSAGE } from './source-validity';
import type { IdeaCandidate, DraftCandidate } from './types';
import type { RankedPublishingCandidate } from './publishing-candidate';

export interface OriginalDraftArtifact { draft: DraftCandidate }
export interface OriginalProductionDependencies<Subject, Draft extends OriginalDraftArtifact> {
  loadSubjects(): Promise<Subject[]>;
  /** Check all ideation inputs, or only the selected idea's dependencies after selection. */
  validateSubjects(subjects: Subject[], selectedIdea?: IdeaCandidate): Promise<void>;
  /** Return candidates in the recorded premise ranking order. */
  ideate(subjects: Subject[]): Promise<IdeaCandidate[]>;
  write(idea: IdeaCandidate, subjects: Subject[], slot?: number): Promise<Draft[]>;
  /** May mutate draft assessments. Unavailable judgment must throw or retain a pending disposition. */
  assess(drafts: Draft[], idea: IdeaCandidate, subjects: Subject[], includeReserves?: boolean, writerSlot?: number): Promise<RankedPublishingCandidate[]>;
  /** Single-call blind assessment across multiple writers on the same or distinct premises. */
  assessBlindTournament?(drafts: Draft[], idea: IdeaCandidate | IdeaCandidate[], subjects: Subject[]): Promise<RankedPublishingCandidate[]>;
  hasBlindThirdPartyCritic?: boolean;
  /** An opted-in tournament returns every approved contender from each subject for one global band. */
  tournamentWriters?: AiModelTarget[];
  selectTournamentWinner?(approved: RankedPublishingCandidate[]): RankedPublishingCandidate | undefined;
  persistIdeas?(ideas: IdeaCandidate[]): Promise<void>;
  persistDrafts?(drafts: DraftCandidate[]): Promise<void>;
}
export interface OriginalProductionResult<Subject, Draft extends OriginalDraftArtifact> {
  outcome: 'completed' | 'quality_empty' | 'no_qualified_context';
  subjects: Subject[];
  ideas: IdeaCandidate[];
  drafts: Draft[];
  selected: RankedPublishingCandidate[];
}

function pendingDraft<Draft extends OriginalDraftArtifact>(artifact: Draft): Draft {
  const draft = normalizeCandidateDisposition(artifact.draft);
  return { ...artifact, draft: draft.status === 'generated' ? { ...draft, status: 'pending_assessment' } : draft };
}

/**
 * Legacy jobs fund one premise. An opted-in tournament can fund two entrants sequentially.
 * The caller owns completion, canary accounting and queue acknowledgement.
 * Paid-call durability belongs to original-model-stage, before these derived checkpoints.
 */
export async function runOriginalProduction<Subject, Draft extends OriginalDraftArtifact>({
  session, deps,
}: {
  session: GenerationJobSession;
  deps: OriginalProductionDependencies<Subject, Draft>;
}): Promise<OriginalProductionResult<Subject, Draft>> {
  session.selectedOriginalIdeaId = undefined;
  session.reviewingOriginalIdeaIds = undefined;
  const subjects = await session.checkpoint('subjects_ready', deps.loadSubjects);
  const result = (outcome: OriginalProductionResult<Subject, Draft>['outcome'],
    ideas: IdeaCandidate[] = [], drafts: Draft[] = [], selected: RankedPublishingCandidate[] = []) => (
    { outcome, subjects, ideas, drafts, selected }
  );
  if (!subjects.length) return result('no_qualified_context');

  let ideas = (await session.checkpoint('ideas_ready', async () => {
    await deps.validateSubjects(subjects);
    return deps.ideate(subjects);
  })).map(normalizeCandidateDisposition);
  const attempted = new Set(session.job.checkpoints.attemptedIdeas as string[] || []);
  const exhausted = new Set(session.job.checkpoints.exhaustedIdeaIds as string[] || []);
  const queued = new Set(session.job.checkpoints.queuedIdeas as string[] || []);
  // Rederive on resume too: older jobs retained siblings in ideas_ready even
  // after acknowledging their winner. A rejected or expired idea holds no slot.
  const siblings = (session.job.input as { durableGeneration?: boolean } | null)?.durableGeneration
    ? queuedOriginalSiblingIds(ideas, queued) : new Set<string>();
  const recovery = new Set(session.job.checkpoints.paidRecoveryPolicy === session.job.policy
    ? session.job.checkpoints.paidRecoveryIdeaIds as string[] || [] : []);
  const recoverable = (id: string) => {
    const assessment = session.job.checkpoints[`assessed:${id}`] as { selected?: unknown[] } | undefined;
    const drafts = session.job.checkpoints[`drafts_ready:${id}`];
    // An empty current assessment consumes this recovery. A qualified result
    // remains replayable until queue acknowledgement, including after a crash.
    return recovery.has(id) && !queued.has(id) && Array.isArray(drafts) && drafts.length > 0
      && (!assessment || !!assessment.selected?.length);
  };
  const available = ideas.filter(idea => !queued.has(idea.id) && !siblings.has(idea.id) && !exhausted.has(idea.id)
    && (recovery.has(idea.id) ? recoverable(idea.id) : !attempted.has(idea.id))
    && ['generated', 'selected', 'reserve'].includes(idea.status));
  const previousSelection = (session.job.checkpoints.selectedIdeas as string[] || [])[0];
  const paid = available.filter(idea => recoverable(idea.id));
  const priority = paid.length ? paid : available;
  const chosen = priority.find(idea => idea.id === previousSelection) || priority[0];
  if (!chosen) {
    await deps.persistIdeas?.(ideas);
    if (ideas.some(idea => idea.status === 'pending_assessment' && !siblings.has(idea.id))) throw new Error('stage_output_unavailable');
    if (siblings.size && (session.job.checkpoints.reserveIdeas as string[] || []).length) {
      await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, reserveIdeas: [] } }));
    }
    return result('quality_empty', ideas);
  }
  const availableIds = new Set(available.map(idea => idea.id));
  ideas = ideas.map(idea => !availableIds.has(idea.id) ? idea : ({
    ...idea, status: idea.id === chosen.id ? 'selected' : 'reserve',
    rejectionCodes: [], failureCategory: idea.id === chosen.id ? undefined : 'selection',
  }));
  const selectedIdea = ideas.find(idea => idea.id === chosen.id)!;
  // An older release deferred this deterministic failure without consuming the
  // idea. Its frozen evidence cannot become current by replaying paid stages.
  const savedReceiptExpired = previousSelection === selectedIdea.id
    && session.job.stage === `assessed:${selectedIdea.id}` && session.job.blocker === EXPIRED_ORIGINAL_RECEIPT_MESSAGE;
  if (savedReceiptExpired) {
    session.selectedOriginalIdeaId = selectedIdea.id;
    throw new Error(EXPIRED_ORIGINAL_RECEIPT_MESSAGE);
  }
  // Each premise keeps the original independently replayable writer and assessment keys.
  // Older selections and paid-recovery jobs retain their exact single-premise contract.
  const tournamentKey = `tournament:${selectedIdea.id}`;
  const tournament = deps.selectTournamentWinner && !paid.length
    && (previousSelection !== selectedIdea.id || Object.prototype.hasOwnProperty.call(session.job.checkpoints, tournamentKey));
  const useBlindShootout = Boolean(tournament && (deps.tournamentWriters?.length || 0) >= 2 && deps.assessBlindTournament);
  const challengerId = tournament ? await session.checkpoint(tournamentKey, async () =>
    useBlindShootout
      ? (deps.hasBlindThirdPartyCritic
        ? (available.find(row => row.briefId !== selectedIdea.briefId)?.id
          ?? available.find(row => row.id !== selectedIdea.id && row.takeMode !== selectedIdea.takeMode)?.id
          ?? available.find(row => row.id !== selectedIdea.id)?.id
          ?? selectedIdea.id)
        : selectedIdea.id)
      : (available.find(row => row.briefId !== selectedIdea.briefId) || available.find(row => row.id !== selectedIdea.id))?.id
        ?? ((deps.tournamentWriters?.length || 0) > 1 ? selectedIdea.id : null)) : null;
  const challenger = challengerId ? available.find(row => row.id === challengerId) : undefined;
  const samePremise = challenger?.id === selectedIdea.id;
  const entrants = challenger && !samePremise ? [selectedIdea, challenger] : [selectedIdea];
  const writeSelection = async (ids: string[]) => session.write(job => ({ ...job, stage: 'idea_selected', checkpoints: {
    ...job.checkpoints, ideas_ready: ideas, selectedIdeas: ids,
    ...(job.checkpoints.tournamentWinnerIdea ? { tournamentWinnerIdea: null } : {}),
    reserveIdeas: available.filter(idea => !ids.includes(idea.id) && !exhausted.has(idea.id)).map(idea => idea.id),
  } }));
  await writeSelection(entrants.map(row => row.id));
  session.selectedOriginalIdeaId = selectedIdea.id;
  await deps.persistIdeas?.(ideas);

  const isRetirableChallengerError = (error: unknown) => (
    (error instanceof AiBudgetError && error.code === 'budget_exhausted')
    || (error instanceof Error && (isTerminalOriginalRequest(error.message)
      || ['subject_expired', 'stale_evidence', 'malformed_output', EXPIRED_ORIGINAL_RECEIPT_MESSAGE].includes(error.message)))
  );
  // A spent second writer must neither discard the first draft nor come back
  // as an unused reserve. Two writers can also share one surviving premise.
  const retireExhaustedChallenger = async (skipKey: string, reason: string) => {
    if (challenger && !samePremise) exhausted.add(challenger.id);
    await session.write(job => {
      const prior = job.checkpoints;
      return { ...job, checkpoints: {
        ...prior, [skipKey]: reason, selectedIdeas: [selectedIdea.id],
        exhaustedIdeaIds: [...exhausted],
        attemptedIdeas: [...new Set([...(prior.attemptedIdeas as string[] || []), ...exhausted])],
        reserveIdeas: (prior.reserveIdeas as string[] || []).filter(id => !exhausted.has(id)),
      } };
    });
  };

  let drafts: Draft[] = [];
  let approved: RankedPublishingCandidate[] = [];
  if (useBlindShootout && deps.assessBlindTournament) {
    await deps.validateSubjects(subjects, selectedIdea);
    const slot0Drafts = await session.checkpoint(`drafts_ready:${selectedIdea.id}`, async () => {
      const written = await deps.write(selectedIdea, subjects, 0);
      return written.map(pendingDraft);
    });
    await deps.persistDrafts?.(slot0Drafts.map(artifact => artifact.draft));

    const duplicateWriter = Boolean(
      challenger
      && deps.tournamentWriters?.[1]
      && slot0Drafts.some(row => row.draft.generationProvider === deps.tournamentWriters![1].provider),
    );
    const skipKey = `tournament_skip:${selectedIdea.id}`;
    const retireChallengerSelection = async (reason: string | null, expired: boolean) => {
      if (!challenger || samePremise) {
        if (reason) {
          await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, [skipKey]: reason } }));
        }
        return;
      }
      if (expired) {
        await session.write(job => {
          const prior = job.checkpoints;
          const attemptedIdeas = [...new Set([...(prior.attemptedIdeas as string[] || []), challenger.id])];
          const expiredIdeaIds = [...new Set([...(prior.expiredIdeaIds as string[] || []), challenger.id])];
          const reserveIdeas = (prior.reserveIdeas as string[] || []).filter(id => id !== challenger.id);
          return {
            ...job,
            stage: 'idea_selected',
            checkpoints: {
              ...prior,
              ideas_ready: ideas,
              selectedIdeas: [selectedIdea.id],
              attemptedIdeas,
              expiredIdeaIds,
              reserveIdeas,
              ...(prior.tournamentWinnerIdea ? { tournamentWinnerIdea: null } : {}),
              ...(reason ? { [skipKey]: reason } : {}),
            },
          };
        });
        return;
      }
      await session.write(job => {
        const prior = job.checkpoints;
        return {
          ...job,
          stage: 'idea_selected',
          checkpoints: {
            ...prior,
            ideas_ready: ideas,
            selectedIdeas: [selectedIdea.id],
            ...(prior.tournamentWinnerIdea ? { tournamentWinnerIdea: null } : {}),
            reserveIdeas: available.filter(idea => idea.id !== selectedIdea.id).map(idea => idea.id),
            ...(reason ? { [skipKey]: reason } : {}),
          },
        };
      });
    };
    const isExpiredReason = (reason: string | null) =>
      Boolean(reason && ['subject_expired', 'stale_evidence', EXPIRED_ORIGINAL_RECEIPT_MESSAGE].includes(reason));
    if (challenger && !samePremise && (duplicateWriter || session.job.checkpoints[skipKey])) {
      const priorSkip = typeof session.job.checkpoints[skipKey] === 'string'
        ? session.job.checkpoints[skipKey] as string : null;
      if ((session.job.checkpoints.selectedIdeas as string[] || []).includes(challenger.id)) {
        await retireChallengerSelection(null, isExpiredReason(priorSkip));
      }
    }
    let slot1Drafts: Draft[] = [];
    if (challenger && !duplicateWriter && !session.job.checkpoints[skipKey]) {
      const legacySlot1Key = `tournament_writer_drafts:${selectedIdea.id}`;
      const legacySlot1 = session.job.checkpoints[legacySlot1Key];
      const hasLegacySlot1 = !samePremise
        && Array.isArray(legacySlot1)
        && legacySlot1.some(row => (row as { draft?: { ideaId?: unknown } } | null)?.draft?.ideaId === challenger.id);
      const slot1DraftsKey = samePremise || hasLegacySlot1
        ? legacySlot1Key
        : `drafts_ready:${challenger.id}`;
      try {
        slot1Drafts = await session.checkpoint(slot1DraftsKey, async () => {
          if (!samePremise) await deps.validateSubjects(subjects, challenger);
          const written = await deps.write(challenger, subjects, 1);
          return written.map(pendingDraft);
        });
        await deps.persistDrafts?.([...slot0Drafts, ...slot1Drafts].map(artifact => artifact.draft));
      } catch (error) {
        if (!isRetirableChallengerError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (isTerminalOriginalRequest(message)) await retireExhaustedChallenger(skipKey, message);
        else await retireChallengerSelection(message, isExpiredReason(message));
      }
    }

    const assessed = await session.checkpoint(`assessed:${selectedIdea.id}`, async () => {
      await deps.validateSubjects(subjects, selectedIdea);
      let survivingSlot1 = slot1Drafts;
      let retiredSlot1: Draft[] = [];
      if (survivingSlot1.length > 0 && challenger && !samePremise) {
        try {
          await deps.validateSubjects(subjects, challenger);
        } catch (error) {
          if (!isRetirableChallengerError(error)) throw error;
          const message = error instanceof Error ? error.message : String(error);
          retiredSlot1 = survivingSlot1.map(artifact => ({
            ...artifact,
            draft: {
              ...artifact.draft,
              status: 'rejected' as const,
              failureCategory: 'evidence' as const,
              rejectionCodes: [...new Set([...(artifact.draft.rejectionCodes || []), message])],
            },
          }));
          survivingSlot1 = [];
          await deps.persistDrafts?.([...slot0Drafts, ...retiredSlot1].map(artifact => artifact.draft));
          await retireChallengerSelection(message, isExpiredReason(message));
        }
      }
      const combinedDrafts = [...slot0Drafts, ...survivingSlot1];
      const activeEntrants = survivingSlot1.length > 0 && challenger && !samePremise ? [selectedIdea, challenger] : [selectedIdea];
      const evaluating: Draft[] = combinedDrafts.map(artifact => ({
        ...artifact,
        draft: {
          ...artifact.draft,
          status: artifact.draft.status === 'pending_assessment' ? 'generated' as const : artifact.draft.status,
        },
      }));
      session.reviewingOriginalIdeaIds = activeEntrants.map(row => row.id);
      const selected = await deps.assessBlindTournament!(evaluating, activeEntrants, subjects);
      session.reviewingOriginalIdeaIds = undefined;
      const completed = [...evaluating.map(pendingDraft), ...retiredSlot1];
      if (!selected.length && completed.some(row => row.draft.status === 'pending_assessment')) throw new Error('copy_judgment_failed');
      return {
        drafts: completed,
        selected,
        canaryAttemptId: session.job.checkpoints.canaryAttemptPrefix
          ? `${session.job.checkpoints.canaryAttemptPrefix}:${selectedIdea.id}` : undefined,
      };
    });
    const expiredIdeaIds = new Set(session.job.checkpoints.expiredIdeaIds as string[] || []);
    drafts = [...assessed.drafts];
    approved = assessed.selected.filter(row => !row.ideaId || !expiredIdeaIds.has(row.ideaId));
  } else {
    const assessIdea = async (idea: IdeaCandidate, slot: number) => {
      await deps.validateSubjects(subjects, idea);
      const secondWriter = slot === 1 && samePremise;
      const assessmentKey = secondWriter ? `tournament_writer_assessed:${idea.id}` : `assessed:${idea.id}`;
      const draftsKey = secondWriter ? `tournament_writer_drafts:${idea.id}` : `drafts_ready:${idea.id}`;
      return session.checkpoint(assessmentKey, async () => {
        const drafts = await session.checkpoint(draftsKey, async () => {
          const written = tournament ? await deps.write(idea, subjects, slot) : await deps.write(idea, subjects);
          return written.map(pendingDraft);
        });
        await deps.persistDrafts?.(drafts.map(artifact => artifact.draft));
        await deps.validateSubjects(subjects, idea);
        const evaluating: Draft[] = drafts.map(artifact => ({ ...artifact, draft: {
          ...artifact.draft, status: artifact.draft.status === 'pending_assessment' ? 'generated' as const : artifact.draft.status,
        } }));
        const selected = tournament ? await deps.assess(evaluating, idea, subjects, true, slot) : await deps.assess(evaluating, idea, subjects);
        const completed = evaluating.map(pendingDraft);
        if (!selected.length && completed.some(row => row.draft.status === 'pending_assessment')) throw new Error('copy_judgment_failed');
        return { drafts: completed, selected, canaryAttemptId: session.job.checkpoints.canaryAttemptPrefix
          ? `${session.job.checkpoints.canaryAttemptPrefix}:${idea.id}` : undefined };
      });
    };

    const first = await assessIdea(selectedIdea, 0);
    drafts = [...first.drafts];
    approved = [...first.selected];
    const duplicateWriter = samePremise && deps.tournamentWriters?.[1]
      && first.drafts.some(row => row.draft.generationProvider === deps.tournamentWriters![1].provider);
    if (challenger && !duplicateWriter) {
      const skipKey = `tournament_skip:${selectedIdea.id}`;
      if (!session.job.checkpoints[skipKey]) {
        try {
          const second = await assessIdea(challenger, 1);
          drafts.push(...second.drafts); approved.push(...second.selected);
        } catch (error) {
          if (!isRetirableChallengerError(error)) throw error;
          const message = error instanceof Error ? error.message : String(error);
          if (isTerminalOriginalRequest(message)) await retireExhaustedChallenger(skipKey, message);
          else await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, [skipKey]: message } }));
        }
      }
      if (session.job.checkpoints[skipKey]) await writeSelection([selectedIdea.id]);
    }
  }
  const winner = tournament ? deps.selectTournamentWinner!(approved) : approved[0];
  const selected = tournament ? (winner ? [winner] : []) : approved;
  if (tournament) {
    for (const { draft } of drafts) {
      if (draft.status !== 'selected' && draft.status !== 'reserve') continue;
      draft.status = draft.id === winner?.draftCandidateId ? 'selected' : 'reserve';
      draft.failureCategory = draft.status === 'reserve' ? 'selection' : undefined;
    }
    const finalEntrantIds = new Set(session.job.checkpoints.selectedIdeas as string[] || [selectedIdea.id]);
    ideas = ideas.map(idea => finalEntrantIds.has(idea.id) ? {
      ...idea, status: idea.id === winner?.ideaId ? 'selected' : 'reserve',
      failureCategory: idea.id === winner?.ideaId ? undefined : 'selection',
    } : idea);
    await session.write(job => ({ ...job, checkpoints: { ...job.checkpoints, ideas_ready: ideas,
      tournamentWinnerIdea: winner?.ideaId || null } }));
    await deps.persistIdeas?.(ideas);
  }
  await deps.persistDrafts?.(drafts.map(row => row.draft));
  return result(selected.length ? 'completed' : 'quality_empty', ideas, drafts, selected);
}
