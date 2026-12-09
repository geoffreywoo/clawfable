import type { PostLogEntry } from '@/lib/types';
import { forecastUpcomingPostingSlots } from '@/lib/original-post-cadence';
import {expect,it} from 'vitest';
import {originalPostingCadence} from '@/lib/original-post-cadence';
it('offers five stable Pacific-day slots without accumulating interval drift',()=>{
 const now=Date.parse('2026-09-27T07:00:00Z');
 const initial=originalPostingCadence('13',[],now);
 expect(initial.day).toBe('2026-09-27');expect(initial.due).toBe(false);
 const log:any[]=[];
 for(const [i,slot] of initial.slots.entries()) {
   expect(originalPostingCadence('13',log,Date.parse(slot)).due).toBe(true);
   log.push({xTweetId:String(i),postedAt:slot});
 }
 expect(originalPostingCadence('13',log,now+23*3600000)).toMatchObject({due:false,nextAt:null,confirmedOriginals:5});
});
it('keeps catch-up originals two hours apart and deduplicates receipts',()=>{
 const now=Date.parse('2026-09-27T22:00:00Z'),row={xTweetId:'x',postedAt:new Date(now-3600000).toISOString()};
 const result=originalPostingCadence('13',[row,row] as any,now);
 expect(result.confirmedOriginals).toBe(1);expect(result.due).toBe(false);
 expect(Date.parse(result.nextAt!)).toBe(now+3600000);
});
it('keeps local slot times correct across both daylight-saving transitions',()=>{
 for(const day of ['2026-03-08','2026-11-01']) {
   const result=originalPostingCadence('13',[],Date.parse(`${day}T12:00:00Z`));
   const minutes=result.slots.map(s=>{
     const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'America/Los_Angeles',hour:'2-digit',minute:'2-digit'}).format(s?new Date(s):undefined).split(':').map(Number);
     return parts[0]*60+parts[1];
   });
   expect(minutes[0]).toBeGreaterThanOrEqual(20);expect(minutes[0]).toBeLessThanOrEqual(40);
   expect(minutes[1]).toBeGreaterThanOrEqual(305);expect(minutes[1]).toBeLessThanOrEqual(325);
 }
});

it('honors two/day with daytime slots, stable jitter and no third publication',()=>{
 const now=Date.parse('2026-11-11T08:00:00Z');
 const initial=originalPostingCadence('13',[],now,2);
 expect(initial.dailyTarget).toBe(2);expect(initial.slots).toHaveLength(2);
 expect(originalPostingCadence('13',[],now+3600000,2).slots).toEqual(initial.slots);
 const localMinutes=initial.slots.map(slot=>{
   const [h,m]=new Intl.DateTimeFormat('en-GB',{timeZone:'America/Los_Angeles',hour:'2-digit',minute:'2-digit'}).format(new Date(slot)).split(':').map(Number);
   return h*60+m;
 });
 expect(localMinutes[0]).toBeGreaterThanOrEqual(590);expect(localMinutes[0]).toBeLessThanOrEqual(610);
 expect(localMinutes[1]).toBeGreaterThanOrEqual(1160);expect(localMinutes[1]).toBeLessThanOrEqual(1180);
 const log:any[]=[];
 for(const [i,slot] of initial.slots.entries()) {
   expect(originalPostingCadence('13',log,Date.parse(slot),2).due).toBe(true);
   log.push({xTweetId:String(i),postedAt:slot});
 }
 expect(originalPostingCadence('13',log,now+23*3600000,2)).toMatchObject({due:false,nextAt:null,confirmedOriginals:2,dailyTarget:2});
});
it('applies a reduced target immediately even after the old daily allowance was used',()=>{
 const now=Date.parse('2026-11-11T06:00:00Z');
 const log:any[]=[1,2,3,4].map(i=>({xTweetId:String(i),postedAt:new Date(now-i*3600000).toISOString()}));
 expect(originalPostingCadence('13',log,now,2)).toMatchObject({due:false,nextAt:null,confirmedOriginals:4,dailyTarget:2});
});
it('resets the configured cap on the next Pacific day without counting duplicate receipts',()=>{
 const now=Date.parse('2026-11-11T08:00:00Z');
 const prior:any={xTweetId:'prior',postedAt:'2026-11-11T05:00:00Z'};
 const fresh=originalPostingCadence('13',[prior,prior],now,2);
 expect(fresh).toMatchObject({confirmedOriginals:0,dailyTarget:2,due:false});
});
it('bounds invalid daily targets and preserves the five/day safety ceiling',()=>{
 for(const [requested,expected] of [[0,1],[NaN,1],[Infinity,1],[12,5],[2.4,2]]) {
   const result=originalPostingCadence('13',[],Date.parse('2026-11-11T08:00:00Z'),requested);
   expect(result.dailyTarget).toBe(expected);expect(result.slots).toHaveLength(expected);
 }
});
it('keeps two/day daytime slots correct across both daylight-saving transitions',()=>{
 for(const day of ['2026-03-08','2026-11-01']) {
   const result=originalPostingCadence('13',[],Date.parse(`${day}T12:00:00Z`),2);
   const hours=result.slots.map(s=>Number(new Intl.DateTimeFormat('en-GB',{timeZone:'America/Los_Angeles',hour:'2-digit',hourCycle:'h23'}).format(new Date(s))));
   expect(hours[0]).toBeGreaterThanOrEqual(9);expect(hours[0]).toBeLessThanOrEqual(10);
   expect(hours[1]).toBe(19);
 }
});

it('assigns distinct deadlines across Pacific days and rejects a receipt expiring exactly at its slot', () => {
  const now = Date.parse('2026-03-07T08:00:00Z');
  const firstDay = originalPostingCadence('13', [], now, 2).slots;
  const secondDay = originalPostingCadence('13', [], Date.parse('2026-03-08T11:00:00Z'), 2).slots;
  const expiresAfter = (date: string) => new Date(Date.parse(date) + 1).toISOString();
  const pool = [{ id: 'evergreen' }, { id: 'too-late', expiresAt: firstDay[0] },
    { id: 'early', expiresAt: expiresAfter(firstDay[0]) }, { id: 'middle', expiresAt: expiresAfter(firstDay[1]) },
    { id: 'evergreen' }, { id: 'quarantined', status: 'quarantined' as const }, { id: 'reply', type: 'reply' }];
  const forecast = forecastUpcomingPostingSlots('13', [], pool, 4, 2, now);
  expect(forecast.slots.map(slot => slot.slotAt)).toEqual([...firstDay, ...secondDay]);
  expect(forecast.slots.map(slot => slot.tweetId)).toEqual(['early', 'middle', 'evergreen', null]);
  expect(forecast).toMatchObject({ coveredSlots: 3, uncoveredSlots: 1, expiringBeforeSlotIds: ['too-late'] });
});

it('settles a five-slot reserve at three per day and requests only the missing usable draft', () => {
  const now = Date.parse('2026-12-08T08:00:00Z');
  const expiresAt = new Date(now + 24 * 3600_000).toISOString();
  const queue = ['a', 'b', 'c'].map(id => ({ id, expiresAt }));
  const forecast = (drafts: typeof queue) => forecastUpcomingPostingSlots('13', [], drafts, 5, 3, now);
  expect(forecast([])).toMatchObject({ refillableSlots: 3, beyondFreshHorizonUncoveredSlots: 2 });
  expect(forecast(queue.slice(1))).toMatchObject({ refillableSlots: 1, beyondFreshHorizonUncoveredSlots: 2 });
  expect(forecast(queue)).toMatchObject({ coveredSlots: 3, uncoveredSlots: 2, refillableSlots: 0, beyondFreshHorizonUncoveredSlots: 2 });
});

it('refills uncovered near-horizon slots even when expiring drafts exceed covered slots', () => {
  const now = Date.parse('2026-12-08T08:00:00Z');
  const first = originalPostingCadence('13', [], now, 3).slots[0];
  const expiresAt = new Date(Date.parse(first) + 1).toISOString();
  const queue = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, expiresAt }));
  const forecast = (drafts: typeof queue) => forecastUpcomingPostingSlots('13', [], drafts, 5, 3, now);
  expect(forecast(queue)).toMatchObject({ coveredSlots: 1, uncoveredSlots: 4, refillableSlots: 2 });
  expect(forecast(queue.map(row => ({ ...row, expiresAt: first })))).toMatchObject({ coveredSlots: 0, refillableSlots: 3 });

  const twoPerDayNow = Date.parse('2026-12-08T13:00:00Z');
  const fourPerDaySlots = originalPostingCadence('13', [], twoPerDayNow, 4).slots;
  const beforeSlot2 = new Date(Date.parse(fourPerDaySlots[1]) - 60_000).toISOString();
  const expiringPair = ['news-1', 'news-2'].map(id => ({ id, expiresAt: beforeSlot2 }));
  expect(forecastUpcomingPostingSlots('13', [], expiringPair, 2, 4, twoPerDayNow)).toMatchObject({
    coveredSlots: 1,
    uncoveredSlots: 1,
    refillableSlots: 1,
  });
});

it('treats the exact fresh-draft expiry as outside the refill horizon', () => {
  const tomorrow = Date.parse(originalPostingCadence('13', [], Date.parse('2026-12-09T08:00:00Z'), 1).slots[0]);
  const now = tomorrow - 86_400_000;
  const log = [{ content: 'posted', xTweetId: 'first', source: 'manual', action: 'posted',
    postedAt: new Date(now - 60_000).toISOString() }] as PostLogEntry[];
  expect(forecastUpcomingPostingSlots('13', log, [], 1, 1, now)).toMatchObject({
    slots: [{ slotAt: new Date(tomorrow).toISOString(), tweetId: null }], refillableSlots: 0, beyondFreshHorizonUncoveredSlots: 1,
  });
  expect(forecastUpcomingPostingSlots('13', log, [], 1, 1, now + 1).refillableSlots).toBe(1);
});

it('counts manual posts for daily cadence and minimum spacing, and only automated posts against the rolling cap', () => {
  const now = Date.parse('2026-12-08T08:00:00Z');
  const log = [1, 2, 3, 4, 5].map(i => ({ content: 'an original', xTweetId: String(i), action: 'posted',
    source: 'manual', postedAt: new Date(now - (i + 2) * 3600_000).toISOString() })) as PostLogEntry[];
  const planned = forecastUpcomingPostingSlots('13', log, [], 1, 5, now);
  expect(planned.slots[0].slotAt).toBe(originalPostingCadence('13', log, now, 5).slots[0]);
  const capped = forecastUpcomingPostingSlots('13', log.map(row => ({ ...row, source: 'cron' })), [], 1, 5, now);
  expect(Date.parse(capped.slots[0].slotAt)).toBe(now + 17 * 3600_000 + 1);
  const today = { ...log[0], postedAt: new Date(now).toISOString() };
  expect(forecastUpcomingPostingSlots('13', [today], [], 1, 1, now).slots[0].slotAt)
    .toBe(originalPostingCadence('13', [], now + 86_400_000, 1).slots[0]);
});
