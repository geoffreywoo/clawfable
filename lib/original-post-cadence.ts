import {createHash} from 'node:crypto';
import {aiBudgetDay} from './ai-budget';
import type {PostLogEntry, Tweet} from './types';
import {countsTowardRollingPostCap, effectivePostsPerDay, MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY} from './survivability';
import { FRESH_SOURCE_LIFETIME_MS } from './source-validity';

const SLOT_MINUTES=[30,315,600,885,1170];
function pacificInstant(day:string,minutes:number):number {
  const wall=Date.parse(`${day}T00:00:00Z`)+minutes*60_000;
  let instant=wall+8*3600_000;
  for(let i=0;i<2;i++) {
    const part=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',timeZoneName:'longOffset'}).formatToParts(instant).find(p=>p.type==='timeZoneName')?.value || 'GMT-08:00';
    const [,sign,hours,mins]=part.match(/GMT([+-])(\d{2}):(\d{2})/) || [];
    const offset=(Number(hours)*60+Number(mins))*60_000*(sign==='-'?-1:1);
    instant=wall-offset;
  }
  return instant;
}
export function originalPostingCadence(agentId:string,originalLog:PostLogEntry[],now=Date.now(),postsPerDay=5) {
  const dailyTarget=effectivePostsPerDay(Number.isFinite(postsPerDay) ? postsPerDay : 1);
  // Keep the existing five-slot schedule unchanged. Lower-volume accounts
  // prefer daytime slots; two/day runs near 10:00 and 19:30 Pacific.
  const selectedMinutes=dailyTarget===1 ? [600] : dailyTarget===2 ? [600,1170]
    : dailyTarget===3 ? [315,600,1170] : dailyTarget===4 ? SLOT_MINUTES.slice(1) : SLOT_MINUTES;
  const day=aiBudgetDay(new Date(now));
  const confirmed=[...new Map(originalLog.filter(e=>e.xTweetId && Number.isFinite(Date.parse(e.postedAt))).map(e=>[e.xTweetId,e])).values()];
  const today=confirmed.filter(e=>aiBudgetDay(new Date(e.postedAt))===day);
  const slots=selectedMinutes.map((minute)=>{
    const index=SLOT_MINUTES.indexOf(minute);
    const jitter=createHash('sha256').update(`${agentId}:${day}:${index}`).digest().readUInt16BE(0)%21-10;
    return pacificInstant(day,minute+jitter);
  });
  const last=Math.max(0,...confirmed.map(e=>Date.parse(e.postedAt)));
  // Missed slots can recover without clustering a backlog into one hour.
  // The independent rolling-24h cap in autopilot remains binding.
  const nextAt=today.length>=dailyTarget ? null : Math.max(slots[today.length],last+2*3600_000);
  return {day,dailyTarget,confirmedOriginals:today.length,slots:slots.map(t=>new Date(t).toISOString()),due:nextAt!==null && nextAt<=now,nextAt:nextAt===null?null:new Date(nextAt).toISOString()};
}

const NON_ORIGINAL_LOG_FORMATS = new Set([
  'auto_reply',
  'auto_reply_high_value',
  'proactive_reply',
  'proactive_like',
  'auto_follow',
  'cron',
  'learning',
  'queue_refresh',
  'system',
]);

export function isSuccessfulOriginalPostLogEntry(entry: PostLogEntry): boolean {
  const format = (entry.format || '').toLowerCase();
  if (NON_ORIGINAL_LOG_FORMATS.has(format)) return false;
  if (format.startsWith('auto_reply')) return false;
  if (format.endsWith('_error')) return false;
  if (entry.action === 'replied') return false;
  if (entry.topic?.startsWith('Reply to')) return false;
  return Boolean(
    entry.content
    && entry.xTweetId
    && (entry.action === 'posted' || !entry.action)
    && (entry.source === 'autopilot' || entry.source === 'cron' || entry.source === 'manual')
  );
}

type SlotDraft = Pick<Tweet, 'id'> & Partial<Pick<Tweet, 'status' | 'type' | 'followupForTweetId' | 'quarantinedAt'
  | 'assessmentReceipt' | 'generationEvidenceReferences'>> & { expiresAt?: string | null };

export function queuedDraftExpiresAt(tweet: SlotDraft): number {
  const dates = [tweet.expiresAt, tweet.assessmentReceipt?.validUntil,
    ...(tweet.generationEvidenceReferences || []).map(reference => reference.expiresAt)];
  return Math.min(Infinity, ...dates.filter(value => value != null).map(value => {
    const time = Date.parse(value!);
    return Number.isFinite(time) ? time : -Infinity;
  }));
}

/** Simulate catch-up cadence, Pacific day rollover and the rolling 24h cap. Spend the earliest deadline first. */
export function forecastUpcomingPostingSlots(agentId: string, postLog: PostLogEntry[], queue: SlotDraft[],
  targetCount: number, postsPerDay: number, now = Date.now()) {
  const confirmed = new Map(postLog.filter(entry => isSuccessfulOriginalPostLogEntry(entry) && Date.parse(entry.postedAt) <= now)
    .map(entry => [entry.xTweetId, entry]));
  const simulated = [...confirmed.values()];
  // Manual posts consume Pacific-day slots and minimum spacing, but only automated
  // posts consume the rolling allowance. Dispatch includes the exact 24h boundary.
  const rolling = postLog.filter(countsTowardRollingPostCap).map(entry => Date.parse(entry.postedAt))
    .filter(time => time <= now && time >= now - 86_400_000).sort((a, b) => a - b);
  const deadlines = new Map<string, number>();
  for (const tweet of queue) {
    if (tweet.status && tweet.status !== 'queued' || tweet.type === 'reply' || tweet.followupForTweetId || tweet.quarantinedAt) continue;
    deadlines.set(tweet.id, Math.min(deadlines.get(tweet.id) ?? Infinity, queuedDraftExpiresAt(tweet)));
  }
  const candidates = [...deadlines].sort((a, b) => a[1] - b[1]);
  const expiringBeforeSlotIds: string[] = [];
  const slots: Array<{ slotAt: string; tweetId: string | null }> = [];
  const target = Number.isFinite(targetCount) ? Math.max(0, Math.floor(targetCount)) : 0;
  let at = now, index = 0;
  while (slots.length < target) {
    const cadence = originalPostingCadence(agentId, simulated, at, postsPerDay);
    const nextDay = new Date(Date.parse(cadence.day + 'T12:00:00Z') + 86_400_000).toISOString().slice(0, 10);
    const tomorrow = pacificInstant(nextDay, 0);
    if (cadence.nextAt == null) { at = tomorrow; continue; }
    const rollingLimit = rolling.at(-MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY);
    const slot = Math.max(at, Date.parse(cadence.nextAt), rollingLimit == null ? 0 : rollingLimit + 86_400_000 + 1);
    if (slot >= tomorrow) { at = tomorrow; continue; }
    while (index < candidates.length && candidates[index][1] <= slot) expiringBeforeSlotIds.push(candidates[index++][0]);
    const slotAt = new Date(slot).toISOString();
    slots.push({ slotAt, tweetId: candidates[index++]?.[0] ?? null });
    rolling.push(slot);
    // Only the publication ID and timestamp are consumed by originalPostingCadence.
    simulated.push({ xTweetId: `forecast:${slotAt}`, postedAt: slotAt } as PostLogEntry);
    at = slot;
  }
  const uncovered = slots.filter(slot => slot.tweetId === null);
  const nearUncovered = uncovered.filter(slot => Date.parse(slot.slotAt) < now + FRESH_SOURCE_LIFETIME_MS).length;
  // Drafts already unusable at the very next slot cannot occupy reserve capacity.
  const nextSlot = slots.length ? Date.parse(slots[0].slotAt) : now;
  const validDepth = candidates.filter(([, deadline]) => deadline > nextSlot).length;
  const refillableSlots = Math.min(nearUncovered, Math.max(0, target - validDepth));
  return { slots, coveredSlots: slots.length - uncovered.length, uncoveredSlots: uncovered.length,
    refillableSlots, beyondFreshHorizonUncoveredSlots: uncovered.length - nearUncovered, expiringBeforeSlotIds };
}
