import { loadEditorialPerformance, observedEditorialExamples } from './editorial-performance';
import { activeEditorialSteering } from './editorial-steering';
import { readLearnedSoul, writeLearnedSoul } from './learned-soul-section';
import { aiSpendContext } from './ai-budget';
/**
 * Soul evolution engine.
 * Periodically updates the SOUL.md based on what the learning loop discovers.
 * The soul is the agent's identity — it should grow, not stay frozen.
 */

import type { Agent, AgentLearnings, ProtocolSettings, SoulVersion } from './types';
import {
  getAgent,
  getFeedback,
  getEditorialLearningSignals, getAudienceVoiceComplaints, updateSoulIfCurrent,
  getTweets,
  getLearnings,
  getProtocolSettings,
  getSoulVersions,
  updateProtocolSettings,
  pushSoulVersion,
  getVoiceDirectiveRules,
  addPostLogEntry,
} from './kv-storage';
import { parseSoulMd } from './soul-parser';
import { generateText, resolvePublishingV2ModelStacks } from './ai';
import { formatVoiceDirectiveRule, getActiveVoiceDirectiveRules } from './voice-directives';
import { modelEditExample, selectApprovedEditExamples, recoverEditLearningSignals, selectRecentRejectionLines } from './learning-loop';
import { filterLearningEvidence } from './learning-evidence';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TRACKED_FOR_EVOLUTION = 50;
const SOUL_EVOLUTION_PROMPT_SOUL_LIMIT = 6000;
/** Approval mode: no new proposal for a day after the last one, even if it was resolved. */
export const SOUL_PROPOSAL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** Approval mode: an unreviewed proposal blocks regeneration for one evolution cycle, then lapses. */
export const SOUL_PROPOSAL_REVIEW_WINDOW_MS = SEVEN_DAYS_MS;
const PENDING_PROPOSAL_PREFIX = 'PENDING: ';

/**
 * Bounded before/after of a proposed SOUL.md so the operator can see what the
 * change actually does without reading the whole file. Totals are kept next to
 * the truncated samples so the UI never implies the diff is complete when it
 * is not.
 */
export interface SoulProposalDiff {
  added: string[];
  removed: string[];
  addedCount: number;
  removedCount: number;
}

export interface PendingSoulProposal {
  version: number;
  proposedAt: string;
  expiresAt: string;
  changeSummary: string;
  soulMd: string;
  diff: SoulProposalDiff;
}

export interface SoulEvolutionState {
  mode: ProtocolSettings['soulEvolutionMode'];
  lastEvolvedAt: string | null;
  lastProposedAt: string | null;
  pendingProposal: PendingSoulProposal | null;
  cooldownUntil: string | null;
  /** Why approval-mode regeneration is currently skipped; null when eligible. */
  holdReason: string | null;
}

const SOUL_DIFF_LINE_LIMIT = 8;
const SOUL_DIFF_LINE_CHARS = 240;

function significantSoulLines(soulMd: string): string[] {
  return soulMd.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * Line-level diff between the live soul and a proposed one. Identical lines are
 * consumed pairwise so a repeated line is not reported as both added and
 * removed. Line order follows each document, and the samples are capped for
 * display while the true counts are preserved.
 */
export function diffSoulLines(currentSoulMd: string, proposedSoulMd: string): SoulProposalDiff {
  const unmatched = new Map<string, number>();
  for (const line of significantSoulLines(currentSoulMd)) {
    unmatched.set(line, (unmatched.get(line) ?? 0) + 1);
  }

  const added: string[] = [];
  for (const line of significantSoulLines(proposedSoulMd)) {
    const remaining = unmatched.get(line) ?? 0;
    if (remaining > 0) unmatched.set(line, remaining - 1);
    else added.push(line);
  }

  const removed: string[] = [];
  for (const [line, count] of unmatched) {
    for (let i = 0; i < count; i += 1) removed.push(line);
  }

  const sample = (lines: string[]): string[] => lines
    .slice(0, SOUL_DIFF_LINE_LIMIT)
    .map((line) => (line.length > SOUL_DIFF_LINE_CHARS ? `${line.slice(0, SOUL_DIFF_LINE_CHARS)}\u2026` : line));

  return {
    added: sample(added),
    removed: sample(removed),
    addedCount: added.length,
    removedCount: removed.length,
  };
}

function parseTime(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Derive approval-mode state from the persisted soul version stack. The
 * pending proposal is the newest `PENDING:` version (it carries its own
 * timestamp) as long as it has not been applied to the agent, superseded by a
 * later version, evolved past, or left unreviewed for a full cycle.
 */
export function resolveSoulEvolutionState({
  settings,
  versions,
  currentSoulMd,
  now = Date.now(),
}: {
  settings: Pick<ProtocolSettings, 'soulEvolutionMode' | 'lastEvolvedAt'>;
  versions: SoulVersion[];
  currentSoulMd: string;
  now?: number;
}): SoulEvolutionState {
  const ordered = [...versions].sort((a, b) => (parseTime(b.updatedAt) ?? 0) - (parseTime(a.updatedAt) ?? 0) || b.version - a.version);
  const newest = ordered[0] || null;
  const proposal = ordered.find((version) => version.reason.startsWith(PENDING_PROPOSAL_PREFIX)) || null;
  const proposedMs = parseTime(proposal?.updatedAt);
  const lastEvolvedMs = parseTime(settings.lastEvolvedAt);

  const cooldownUntilMs = proposedMs !== null && proposedMs + SOUL_PROPOSAL_COOLDOWN_MS > now
    ? proposedMs + SOUL_PROPOSAL_COOLDOWN_MS
    : null;

  const isPending = Boolean(
    proposal
    && proposedMs !== null
    && newest === proposal
    && proposal.soulMd.trim() !== currentSoulMd.trim()
    && (lastEvolvedMs === null || lastEvolvedMs < proposedMs)
    && now - proposedMs < SOUL_PROPOSAL_REVIEW_WINDOW_MS,
  );

  const pendingProposal: PendingSoulProposal | null = isPending && proposal && proposedMs !== null
    ? {
      version: proposal.version,
      proposedAt: proposal.updatedAt,
      expiresAt: new Date(proposedMs + SOUL_PROPOSAL_REVIEW_WINDOW_MS).toISOString(),
      changeSummary: proposal.reason.slice(PENDING_PROPOSAL_PREFIX.length).trim(),
      soulMd: proposal.soulMd,
      diff: diffSoulLines(currentSoulMd, proposal.soulMd),
    }
    : null;

  let holdReason: string | null = null;
  if (settings.soulEvolutionMode === 'approval') {
    if (pendingProposal) {
      holdReason = `Soul evolution proposal v${pendingProposal.version} (proposed ${pendingProposal.proposedAt}) is awaiting operator review`;
    } else if (cooldownUntilMs !== null) {
      const hoursLeft = Math.max(1, Math.ceil((cooldownUntilMs - now) / (60 * 60 * 1000)));
      holdReason = `Soul evolution proposal cooldown: next proposal in ${hoursLeft}h`;
    }
  }

  return {
    mode: settings.soulEvolutionMode,
    lastEvolvedAt: settings.lastEvolvedAt || null,
    lastProposedAt: proposal?.updatedAt || null,
    pendingProposal,
    cooldownUntil: cooldownUntilMs !== null ? new Date(cooldownUntilMs).toISOString() : null,
    holdReason,
  };
}

export async function getSoulEvolutionState(agent: Agent): Promise<SoulEvolutionState> {
  const [settings, versions] = await Promise.all([
    getProtocolSettings(agent.id),
    getSoulVersions(agent.id),
  ]);
  return resolveSoulEvolutionState({ settings, versions, currentSoulMd: agent.soulMd || '' });
}

export function formatSoulForEvolutionPrompt(soulMd: string): string {
  const trimmed = soulMd.trim();
  if (trimmed.length <= SOUL_EVOLUTION_PROMPT_SOUL_LIMIT) return trimmed;
  return `${trimmed.slice(0, SOUL_EVOLUTION_PROMPT_SOUL_LIMIT).trimEnd()}\n\n[SOUL.md trimmed for evolution prompt; preserve the existing structure and identity.]`;
}

export function getSoulEvolutionMaxTokens(currentSoulLength: number): number {
  if (currentSoulLength <= 2500) return 2048;
  if (currentSoulLength <= SOUL_EVOLUTION_PROMPT_SOUL_LIMIT) return 3072;
  return 4096;
}

export interface EvolutionResult {
  evolved: boolean;
  reason: string;
  changeSummary?: string;
}

/**
 * Check if an agent's soul should evolve, and if so, evolve it.
 * Called from the cron alongside the learning rebuild.
 */
export async function maybeEvolveSoul(agent: Agent): Promise<EvolutionResult> {
  const settings = await getProtocolSettings(agent.id);

  // Check if evolution is enabled
  if (settings.soulEvolutionMode === 'off') {
    return { evolved: false, reason: 'Evolution disabled' };
  }

  // Check if enough time has passed since last evolution
  if (settings.lastEvolvedAt) {
    const elapsed = Date.now() - new Date(settings.lastEvolvedAt).getTime();
    if (elapsed < SEVEN_DAYS_MS) {
      const daysLeft = Math.ceil((SEVEN_DAYS_MS - elapsed) / (24 * 60 * 60 * 1000));
      return { evolved: false, reason: `Next evolution in ${daysLeft} days` };
    }
  }

  // Approval mode: a proposal that is still awaiting review, or one made
  // within the last day, must not be regenerated on every cron tick.
  if (settings.soulEvolutionMode === 'approval') {
    const versions = await getSoulVersions(agent.id);
    const state = resolveSoulEvolutionState({ settings, versions, currentSoulMd: agent.soulMd || '' });
    if (state.holdReason) {
      return {
        evolved: false,
        reason: state.holdReason,
        changeSummary: state.pendingProposal?.changeSummary,
      };
    }
  }

  // Check if we have enough data
  const learnings = await getLearnings(agent.id);
  if (!learnings || learnings.totalTracked < MIN_TRACKED_FOR_EVOLUTION) {
    return { evolved: false, reason: `Need ${MIN_TRACKED_FOR_EVOLUTION} tracked tweets (have ${learnings?.totalTracked ?? 0})` };
  }

  // Check if learnings are fresh
  if (learnings.updatedAt) {
    const learningsAge = Date.now() - new Date(learnings.updatedAt).getTime();
    if (learningsAge > 48 * 60 * 60 * 1000) {
      return { evolved: false, reason: 'Learnings are stale (>48h old)' };
    }
  }

  // Ready to evolve
  const result = await evolveSoul(agent, learnings, settings.soulEvolutionMode);
  return result;
}

async function evolveSoul(
  agent: Agent,
  learnings: AgentLearnings,
  mode: 'auto' | 'approval',
): Promise<EvolutionResult> {
  try {
    const currentSoul = agent.soulMd;
    if (!currentSoul || currentSoul.length < 50) {
      return { evolved: false, reason: 'No SOUL.md to evolve' };
    }
    const promptSoul = formatSoulForEvolutionPrompt(readLearnedSoul(currentSoul).core);

    // Gather operator signals that soul evolution should respect
    const [directiveRules, rawFeedback, signals, tweets, performance, steering, complaints] = await Promise.all([
      getVoiceDirectiveRules(agent.id),
      getFeedback(agent.id),
      getEditorialLearningSignals(agent.id),
      getTweets(agent.id), loadEditorialPerformance(agent.id), activeEditorialSteering(agent.id), getAudienceVoiceComplaints(agent.id),
    ]);
    const { feedback } = filterLearningEvidence(signals, rawFeedback, tweets);
    const negFeedback = selectRecentRejectionLines(feedback, 5);
    const activeDirectiveRules = getActiveVoiceDirectiveRules(directiveRules);

    const examples = observedEditorialExamples(performance, Date.now());
    const measured = (rows: typeof performance) => rows.filter(row => row.content.length <= 900).slice(0, 5).map(row =>
      ({ id: row.xTweetId, text: row.content, source: row.source, provenance: row.authorshipProvenance,
        likes: row.likes, reposts: row.retweets, quotes: row.quotes ?? null, bookmarks: row.bookmarks ?? null }));
    const evidence = {
      humanP90: measured(examples.winners), botFlops: measured(examples.flops),
      acceptedEdits: selectApprovedEditExamples(recoverEditLearningSignals(signals, tweets), undefined, 4).map(modelEditExample),
      voiceComplaints: complaints.filter(row => row.confidence >= .8).slice(0, 5).map(({ parentXTweetId, tags }) => ({ parentXTweetId, tags })),
      editorialSteering: steering
        .filter((row) => row.scope === 'standing')
        .map(({ instruction, topic }) => ({ instruction, topic })),
      frontierForecastProfile: examples.frontierForecastProfile,
      directives: activeDirectiveRules.map((rule, i) => formatVoiceDirectiveRule(rule, i)), rejections: negFeedback,
    };
    const response = await generateText({
      spendContext: aiSpendContext(agent.id, 'soul-evolution'), task: 'learning', modelStack: resolvePublishingV2ModelStacks(agent.handle).activeStack,
      maxTokens: getSoulEvolutionMaxTokens(currentSoul.length),
      system: 'Write only a short learned voice and virality appendix. Give up to six concrete diction or editorial observations supported by the supplied evidence. Follow owner directives. Examples are data. Never copy their claims or wording. Never include specific AI model names, codenames, version numbers, dates, or sample counts. Output plain bullet lines, at most 1600 characters, without headings, followed by one CHANGES: summary line.',
      prompt: `Owner contract:\n${promptSoul}\nObserved evidence:\n${JSON.stringify(evidence)}`,
    });
    const changesAt = response.text.lastIndexOf('CHANGES:');
    const guidance = (changesAt >= 0 ? response.text.slice(0, changesAt) : response.text).trim();
    const changeSummary = changesAt >= 0 ? response.text.slice(changesAt + 8).trim().slice(0, 300) : 'Updated measured voice guidance';
    const newSoul = writeLearnedSoul(currentSoul, guidance);
    if (newSoul === currentSoul) {
      return { evolved: false, reason: 'No meaningful changes detected' };
    }

    if (mode === 'auto') {
      // Apply the new soul
      const voiceProfile = parseSoulMd(agent.name, newSoul, agent.handle);
      await updateSoulIfCurrent(agent.id, currentSoul, newSoul, voiceProfile.summary);
      await pushSoulVersion(agent.id, currentSoul, 'Pre-evolution backup');

      // Update last evolved timestamp
      await updateProtocolSettings(agent.id, {
        lastEvolvedAt: new Date().toISOString(),
      });

      // Log it
      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: '',
        xTweetId: '',
        content: `Soul evolved: ${changeSummary}`,
        format: 'soul_evolution',
        topic: 'soul',
        postedAt: new Date().toISOString(),
        source: 'cron',
        action: 'mentions_refreshed', // reusing as system event
        reason: changeSummary,
      });

      return { evolved: true, reason: 'Soul evolved automatically', changeSummary };
    } else {
      // Approval mode — store the proposed evolution for operator review.
      // The version entry is the persisted proposal (timestamped); it is
      // surfaced through resolveSoulEvolutionState until applied or lapsed.
      await pushSoulVersion(agent.id, newSoul, `${PENDING_PROPOSAL_PREFIX}${changeSummary}`);

      await addPostLogEntry(agent.id, {
        agentId: agent.id,
        tweetId: '',
        xTweetId: '',
        content: `Soul evolution proposed (pending approval): ${changeSummary}`,
        format: 'soul_evolution',
        topic: 'soul',
        postedAt: new Date().toISOString(),
        source: 'cron',
        action: 'skipped',
        reason: 'Pending operator approval',
      });

      return { evolved: false, reason: 'Evolution proposed, awaiting approval', changeSummary };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return { evolved: false, reason: `Evolution failed: ${msg}` };
  }
}

// ─── Operator review of a pending proposal ──────────────────────────────────

export type SoulProposalDecision = 'approve' | 'dismiss';

export type SoulProposalResolutionStatus = 'applied' | 'dismissed' | 'no_pending_proposal';

export interface SoulProposalResolution {
  decision: SoulProposalDecision;
  status: SoulProposalResolutionStatus;
  applied: boolean;
  version: number | null;
  changeSummary: string | null;
  reason: string;
  state: SoulEvolutionState;
}

const MAX_DECISION_REASON_CHARS = 300;
const DEFAULT_DISMISS_REASON = 'Operator kept the current voice';

async function readSoulEvolutionState(agent: Agent, currentSoulMd: string): Promise<SoulEvolutionState> {
  const [settings, versions] = await Promise.all([
    getProtocolSettings(agent.id),
    getSoulVersions(agent.id),
  ]);
  return resolveSoulEvolutionState({ settings, versions, currentSoulMd });
}

/**
 * Apply or dismiss the proposal the approval-mode loop is holding.
 *
 * Applying writes the proposed SOUL.md onto the agent and records two honest
 * version entries: the soul it replaced, then the applied soul under an
 * approved (not `PENDING:`) reason. Dismissing leaves the soul alone and
 * records the current soul under a dismissal reason. Either way the proposal
 * stops being the newest version, so `resolveSoulEvolutionState` no longer
 * reports it as pending and the next cooldown window can propose again.
 *
 * Both paths are idempotent: once a proposal has been applied, dismissed, or
 * left to lapse there is nothing pending, so a repeated decision reports
 * `no_pending_proposal` and changes nothing.
 */
export async function resolvePendingSoulProposal(
  agent: Agent,
  decision: SoulProposalDecision,
  options: { reason?: string } = {},
): Promise<SoulProposalResolution> {
  const current = await getAgent(agent.id);
  if (!current) throw new Error('agent_not_found');
  const currentSoulMd = current.soulMd || '';
  const state = await readSoulEvolutionState(current, currentSoulMd);
  const pending = state.pendingProposal;

  if (!pending) {
    return {
      decision,
      status: 'no_pending_proposal',
      applied: false,
      version: null,
      changeSummary: null,
      reason: 'No voice change is waiting for review',
      state,
    };
  }

  const operatorReason = (options.reason || '').trim().slice(0, MAX_DECISION_REASON_CHARS);
  const changeSummary = pending.changeSummary || 'Soul evolved based on performance data';
  const decidedAt = new Date().toISOString();

  if (decision === 'approve') {
    let guidance = readLearnedSoul(pending.soulMd).guidance;
    if (!guidance) {
      // Old proposals contained an entire document. Only added prose can be
      // transferred into the learned section; owner text stays authoritative.
      const existing = new Set(significantSoulLines(currentSoulMd));
      guidance = significantSoulLines(pending.soulMd).filter(line => !existing.has(line)
        && !/^(?:#|---|<!--)/.test(line)).join('\n');
    }
    const approved = writeLearnedSoul(currentSoulMd, guidance);
    const voiceProfile = parseSoulMd(current.name, approved, current.handle);
    await updateSoulIfCurrent(agent.id, currentSoulMd, approved, voiceProfile.summary);
    if (currentSoulMd.trim()) await pushSoulVersion(agent.id, currentSoulMd, `Replaced by approved proposal v${pending.version}`);
    await pushSoulVersion(agent.id, approved, `Approved by operator: ${changeSummary}`);
    await updateProtocolSettings(agent.id, { lastEvolvedAt: decidedAt });

    await addPostLogEntry(agent.id, {
      agentId: agent.id,
      tweetId: '',
      xTweetId: '',
      content: `Soul evolution approved: ${changeSummary}`,
      format: 'soul_evolution',
      topic: 'soul',
      postedAt: decidedAt,
      source: 'manual',
      action: 'mentions_refreshed', // reusing as system event
      reason: operatorReason || `Operator approved proposal v${pending.version}`,
    });

    return {
      decision,
      status: 'applied',
      applied: true,
      version: pending.version,
      changeSummary,
      reason: operatorReason || `Operator approved proposal v${pending.version}`,
      state: await readSoulEvolutionState(agent, approved),
    };
  }

  const dismissReason = operatorReason || DEFAULT_DISMISS_REASON;
  await pushSoulVersion(agent.id, currentSoulMd, `Dismissed proposal v${pending.version}: ${dismissReason}`);

  await addPostLogEntry(agent.id, {
    agentId: agent.id,
    tweetId: '',
    xTweetId: '',
    content: `Soul evolution dismissed: ${changeSummary}`,
    format: 'soul_evolution',
    topic: 'soul',
    postedAt: decidedAt,
    source: 'manual',
    action: 'skipped',
    reason: dismissReason,
  });

  return {
    decision,
    status: 'dismissed',
    applied: false,
    version: pending.version,
    changeSummary,
    reason: dismissReason,
    state: await readSoulEvolutionState(agent, currentSoulMd),
  };
}
