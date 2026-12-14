import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireAutopilotLock, createTweet, getAutopilotLock, getQueueVersion, getQueuedTweets, getTweet,
  releaseAutopilotLock, replaceQueueSlot, updateTweet, withRequestReadCache,
} from '@/lib/kv-storage';

async function fixture() {
  const agentId = randomUUID();
  const make = (label: string, status: 'draft' | 'queued') => createTweet({
    agentId, content: 'Original text for ' + label, status, type: 'original', topic: 'architecture',
    draftCandidateId: 'candidate-' + label, generationRunId: 'generation-job-' + label, ideaId: 'idea-' + label,
    xTweetId: null, quoteTweetId: null, quoteTweetAuthor: null, scheduledAt: null,
  });
  const last = await make('last', 'queued');
  const before = await make('incumbent', 'queued');
  const first = await make('first', 'queued');
  const after = await make('challenger', 'draft');
  const version = await getQueueVersion(agentId);
  const lock = await acquireAutopilotLock(agentId, 'replacement', 60, 'manual');
  expect(lock.acquired).toBe(true);
  const ids = async () => (await getQueuedTweets(agentId)).map(t => t.id);
  const state = async () => Promise.all([ids(), getQueueVersion(agentId), getTweet(before.id), getTweet(after.id)]);
  const swap = (expected = version) => replaceQueueSlot(before, after, lock.owner, expected, 'Won blind comparison');
  return { agentId, before, after, first, last, lock, version, ids, state, swap, make };
}

describe('atomic queue replacement in local storage', () => {
  beforeEach(() => {
    vi.stubEnv('KV_REST_API_URL', '');
    vi.stubEnv('KV_URL', '');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('preserves queue order, archives the incumbent, invalidates cached reads and advances the version once', () =>
    withRequestReadCache(async () => {
      const { agentId, before, after, first, last, lock, version, state, swap } = await fixture();
      expect((await state())[0]).toEqual([first.id, before.id, last.id]);
      expect(await swap()).toBe(true);
      const [order, current, old, winner] = await state();
      expect(order).toEqual([first.id, after.id, last.id]);
      expect(current).toBe(version + 1);
      expect(old).toMatchObject({ status: 'quarantined', content: before.content, preQuarantineStatus: 'queued',
        quarantineReason: 'Won blind comparison', quarantinedAt: expect.any(String) });
      expect(winner).toMatchObject({ status: 'queued', content: after.content, approvedAt: old!.quarantinedAt,
        draftCandidateId: after.draftCandidateId, generationRunId: after.generationRunId, xTweetId: null });
      expect(await swap()).toBe(false);
      expect(await state()).toEqual([order, current, old, winner]);
      expect((await getAutopilotLock(agentId))?.owner).toBe(lock.owner);
    }));

  it('rejects a stale version even when both contenders are unchanged', async () => {
    const { first, state, swap } = await fixture();
    await updateTweet(first.id, { content: 'An operator changed an unrelated queued post.' });
    const latest = await state();
    expect(await swap()).toBe(false);
    expect(await state()).toEqual(latest);
  });

  it.each(['removed', 'edited', 'new wording', 'different draft', 'different run', 'scheduled', 'already queued', 'posted'] as const)(
    'refuses a changed record even with the latest version (%s)', async change => {
      const { before, after, state, swap } = await fixture();
      if (change === 'removed') await updateTweet(before.id, { status: 'draft' });
      if (change === 'edited') await updateTweet(before.id, { content: 'Edited after the blind assessment.' });
      if (change === 'new wording') await updateTweet(after.id, { content: 'Different from the assessed challenger.' });
      if (change === 'different draft') await updateTweet(after.id, { draftCandidateId: 'substituted' });
      if (change === 'different run') await updateTweet(after.id, { generationRunId: 'substituted' });
      if (change === 'scheduled') await updateTweet(before.id, { scheduledAt: '2030-01-01T00:00:00.000Z' });
      if (change === 'already queued') await updateTweet(after.id, { status: 'queued' });
      if (change === 'posted') await updateTweet(before.id, { status: 'posted', xTweetId: 'published' });
      const latest = await state();
      expect(await swap(latest[1])).toBe(false);
      expect(await state()).toEqual(latest);
    });

  it('refuses an expired lock and never displaces a different worker', async () => {
    vi.useFakeTimers();
    const { agentId, state, swap } = await fixture();
    const original = await state();
    vi.advanceTimersByTime(61_000);
    expect(await swap()).toBe(false);
    const other = await acquireAutopilotLock(agentId, 'other');
    expect(other.acquired).toBe(true);
    expect(await swap()).toBe(false);
    expect(await state()).toEqual(original);
    expect(await releaseAutopilotLock(agentId, other.owner)).toBe(true);
  });

  it('admits only one winner when two attempts race for the same position', async () => {
    const { before, after, lock, version, swap, make, state } = await fixture();
    const second = await make('second', 'draft');
    const results = await Promise.all([swap(), replaceQueueSlot(before, second, lock.owner, version, 'Competing attempt')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const [winner, loser] = results[0] ? [after, second] : [second, after];
    const [ids, current] = await state();
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(winner.id);
    expect(current).toBe(version + 1);
    expect((await getTweet(loser.id))?.status).toBe('draft');
  });
});
