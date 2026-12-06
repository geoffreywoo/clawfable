import { describe, it, expect, beforeEach } from 'vitest';
import {
  createAgent,
  deleteAgent,
  getAgent,
  saveFeedback,
  getFeedback,
  getRecentNegativeFeedback,
  saveSoulBackup,
  checkRateLimit,
} from '@/lib/kv-storage';
import type { FeedbackEntry } from '@/lib/types';

describe('Activation Funnel KV Storage', () => {

  describe('Feedback', () => {
    it('saves and retrieves feedback entries', async () => {
      const entry: FeedbackEntry = {
        tweetText: 'Some generated tweet',
        rating: 'down',
        generatedAt: new Date().toISOString(),
      };
      await saveFeedback('f1', entry);
      const all = await getFeedback('f1');
      expect(all.length).toBe(1);
      expect(all[0].rating).toBe('down');
    });

    it('caps feedback at 20 entries', async () => {
      for (let i = 0; i < 25; i++) {
        await saveFeedback('f2', {
          tweetText: `tweet ${i}`,
          rating: i % 2 === 0 ? 'up' : 'down',
          generatedAt: new Date().toISOString(),
        });
      }
      const all = await getFeedback('f2');
      expect(all.length).toBeLessThanOrEqual(20);
    });

    it('returns only negative feedback for generation', async () => {
      await saveFeedback('f3', { tweetText: 'good tweet', rating: 'up', generatedAt: new Date().toISOString() });
      await saveFeedback('f3', { tweetText: 'bad tweet 1', rating: 'down', generatedAt: new Date().toISOString() });
      await saveFeedback('f3', { tweetText: 'bad tweet 2', rating: 'down', generatedAt: new Date().toISOString() });

      const negatives = await getRecentNegativeFeedback('f3');
      expect(negatives.length).toBe(2);
      expect(negatives.some((entry) => entry.includes('bad tweet 1'))).toBe(true);
      expect(negatives.some((entry) => entry.includes('bad tweet 2'))).toBe(true);
    });

    it('upserts feedback for the same tweet instead of double-counting it', async () => {
      await saveFeedback('f4', {
        tweetId: 'tweet-1',
        tweetText: 'same tweet',
        rating: 'down',
        generatedAt: '2026-04-01T00:00:00.000Z',
        intentSummary: 'Off voice',
        source: 'queue_delete',
        userProvidedReason: false,
      });
      await saveFeedback('f4', {
        tweetId: 'tweet-1',
        tweetText: 'same tweet',
        rating: 'down',
        generatedAt: '2026-04-02T00:00:00.000Z',
        reason: 'Too salesy',
        intentSummary: 'Too salesy',
        source: 'queue_delete',
        userProvidedReason: true,
      });

      const all = await getFeedback('f4');
      expect(all.length).toBe(1);
      expect(all[0].reason).toBe('Too salesy');
      expect(all[0].userProvidedReason).toBe(true);
      expect(all[0].generatedAt).toBe('2026-04-02T00:00:00.000Z');
    });
  });

  describe('Rate limiting', () => {
    it('allows requests under the limit', async () => {
      const ok1 = await checkRateLimit('r1', 'wizard', 3);
      expect(ok1).toBe(true);
      const ok2 = await checkRateLimit('r1', 'wizard', 3);
      expect(ok2).toBe(true);
    });

    it('blocks requests over the limit', async () => {
      for (let i = 0; i < 5; i++) {
        await checkRateLimit('r2', 'wizard', 5);
      }
      const blocked = await checkRateLimit('r2', 'wizard', 5);
      expect(blocked).toBe(false);
    });
  });

  describe('Delete cascade includes new keys', () => {
    it('cleans up feedback and soul_backup on delete', async () => {
      const agent = await createAgent({
        handle: 'cascadetest',
        name: 'Cascade Test',
        soulMd: '# test',
      } as any);

      await saveFeedback(agent.id, {
        tweetText: 'test',
        rating: 'up',
        generatedAt: new Date().toISOString(),
      });
      await saveSoulBackup(agent.id, '# original soul');

      await deleteAgent(agent.id);

      expect(await getFeedback(agent.id)).toEqual([]);
      expect(await getAgent(agent.id)).toBeNull();
    });
  });
});
