import { describe, it, expect, beforeEach } from 'vitest';
import {
  AgentHandleConflictError,
  createAgent,
  getOrCreateUser,
  getAgent,
  getAgentByHandle,
  getAgents,
  updateAgent,
  deleteAgent,
  createTweet,
  createMention,
  getTweets,
  getRecentMentions,
  getQueuedTweets,
  getAnalysis,
  saveAnalysis,
  updateTweet,
  getProtocolSettings,
  updateProtocolSettings,
} from '@/lib/kv-storage';

// Tests run against the in-memory fallback (no KV env vars set)

describe('kv-storage', () => {
  describe('Agent CRUD', () => {
    it('creates and retrieves an agent', async () => {
      const agent = await createAgent({
        handle: 'testagent',
        name: 'Test Agent',
        soulMd: '# Test soul',
      } as any);
      expect(agent.id).toBeDefined();
      expect(agent.handle).toBe('testagent');

      const retrieved = await getAgent(agent.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.name).toBe('Test Agent');
    });

    it('updates an agent', async () => {
      const agent = await createAgent({
        handle: 'updatetest',
        name: 'Update Test',
        soulMd: '# Original',
      } as any);
      const updated = await updateAgent(agent.id, {
        soulMd: '# Updated',
      });
      expect(updated.soulMd).toBe('# Updated');
    });

    it('persists X identity verification provenance on creation', async () => {
      const agent = await createAgent({
        handle: 'verified-agent',
        name: 'Verified Agent',
        soulMd: '# Verified',
        xIdentityVerifiedAt: '2026-08-14T03:00:00.000Z',
        xIdentityVerifiedHandle: 'verified-agent',
        xIdentityVerifiedUserId: 'x-user-verified',
        xIdentityVerificationSource: 'oauth_exchange',
      } as any);

      expect(await getAgent(agent.id)).toMatchObject({
        xIdentityVerifiedAt: '2026-08-14T03:00:00.000Z',
        xIdentityVerifiedHandle: 'verified-agent',
        xIdentityVerifiedUserId: 'x-user-verified',
        xIdentityVerificationSource: 'oauth_exchange',
      });
    });

    it('rejects creating a second agent for the same handle regardless of casing', async () => {
      const agent = await createAgent({
        handle: 'CanonicalHandle',
        name: 'Canonical Handle',
        soulMd: '# Primary',
      } as any);

      await expect(createAgent({
        handle: '@canonicalhandle',
        name: 'Duplicate Handle',
        soulMd: '# Duplicate',
      } as any)).rejects.toBeInstanceOf(AgentHandleConflictError);

      const canonical = await getAgentByHandle('canonicalhandle');
      expect(canonical?.id).toBe(agent.id);
      expect(canonical?.handle).toBe('canonicalhandle');
    });

    it('rejects updating an agent to a handle that is already in use', async () => {
      await createAgent({
        handle: 'rename-target',
        name: 'Rename Target',
        soulMd: '# target',
      } as any);
      const agent = await createAgent({
        handle: 'rename-source',
        name: 'Rename Source',
        soulMd: '# source',
      } as any);

      await expect(updateAgent(agent.id, {
        handle: 'rename-target',
      })).rejects.toBeInstanceOf(AgentHandleConflictError);
    });

    it('moves the canonical handle index when an agent handle changes', async () => {
      const agent = await createAgent({
        handle: 'old-handle',
        name: 'Renamed Agent',
        soulMd: '# Rename me',
      } as any);

      await updateAgent(agent.id, { handle: '@new-handle' });

      expect(await getAgentByHandle('old-handle')).toBeNull();
      expect(await getAgentByHandle('NEW-HANDLE')).toMatchObject({
        id: agent.id,
        handle: 'new-handle',
      });
    });

    it('deletes an agent and cascades', async () => {
      const agent = await createAgent({
        handle: 'deletetest',
        name: 'Delete Test',
        soulMd: '# Will be deleted',
      } as any);
      const tweet = await createTweet({
        agentId: agent.id,
        content: 'test tweet',
        type: 'original',
        status: 'draft',
        topic: null,
        xTweetId: null,
        quoteTweetId: null,
        quoteTweetAuthor: null,
        scheduledAt: null,
      });

      await deleteAgent(agent.id);
      const retrieved = await getAgent(agent.id);
      expect(retrieved).toBeNull();
    });
  });

  describe('Mention storage', () => {
    it('loads bounded recent mentions without scanning the whole archive', async () => {
      const agent = await createAgent({
        handle: 'mention-limit-test',
        name: 'Mention Limit Test',
        soulMd: '# mentions',
      } as any);

      await createMention({
        agentId: agent.id,
        author: 'Older',
        authorHandle: '@older',
        content: 'old mention',
        tweetId: 'm-1',
        engagementLikes: 0,
        engagementRetweets: 0,
        createdAt: '2026-05-01T00:00:00.000Z',
      });
      await createMention({
        agentId: agent.id,
        author: 'Middle',
        authorHandle: '@middle',
        content: 'middle mention',
        tweetId: 'm-2',
        engagementLikes: 0,
        engagementRetweets: 0,
        createdAt: '2026-05-02T00:00:00.000Z',
      });
      await createMention({
        agentId: agent.id,
        author: 'Newest',
        authorHandle: '@newest',
        content: 'new mention',
        tweetId: 'm-3',
        engagementLikes: 0,
        engagementRetweets: 0,
        createdAt: '2026-05-03T00:00:00.000Z',
      });

      const recent = await getRecentMentions(agent.id, 2);
      const all = await getRecentMentions(agent.id, 10);

      expect(recent.map((mention) => mention.tweetId)).toEqual(['m-3', 'm-2']);
      expect(all.map((mention) => mention.tweetId)).toEqual(['m-3', 'm-2', 'm-1']);
    });

    it('dedupes mentions by X tweet id at the storage boundary', async () => {
      const agent = await createAgent({
        handle: 'mention-dedupe-test',
        name: 'Mention Dedupe Test',
        soulMd: '# mentions',
      } as any);

      const first = await createMention({
        agentId: agent.id,
        author: 'Builder',
        authorHandle: '@builder',
        content: 'first copy from cron',
        tweetId: 'x-mention-dedupe-1',
        engagementLikes: 0,
        engagementRetweets: 0,
        createdAt: '2026-05-04T00:00:00.000Z',
      });
      const duplicate = await createMention({
        agentId: agent.id,
        author: 'Builder Duplicate',
        authorHandle: '@builder',
        content: 'second copy from manual refresh',
        tweetId: 'x-mention-dedupe-1',
        engagementLikes: 9,
        engagementRetweets: 2,
        createdAt: '2026-05-04T00:01:00.000Z',
      });

      expect(duplicate.id).toBe(first.id);
      const stored = await getRecentMentions(agent.id);
      expect(stored).toHaveLength(1);
      expect(stored.map((mention) => mention.content)).toEqual(['first copy from cron']);
    });
  });

  describe('Analysis storage', () => {
    it('saves and retrieves analysis', async () => {
      const analysis = {
        agentId: '99',
        analyzedAt: new Date().toISOString(),
        tweetCount: 100,
        viralTweets: [],
        engagementPatterns: {
          avgLikes: 10,
          avgRetweets: 2,
          avgReplies: 1,
          avgImpressions: 500,
          topHours: [14, 18],
          topFormats: ['hot_take'],
          topTopics: ['AI'],
          viralThreshold: 30,
        },
        followingProfile: {
          totalFollowing: 200,
          topAccounts: [],
          categories: [],
        },
        contentFingerprint: 'test fingerprint',
      };

      await saveAnalysis('99', analysis);
      const retrieved = await getAnalysis('99');
      expect(retrieved).not.toBeNull();
      expect(retrieved!.tweetCount).toBe(100);
    });
  });

  describe('Queue membership', () => {
    it('removes posted tweets from queued reads and re-adds them if re-queued later', async () => {
      const agent = await createAgent({
        handle: 'queue-membership',
        name: 'Queue Membership',
        soulMd: '# Queue rules',
      } as any);

      const queuedTweet = await createTweet({
        agentId: agent.id,
        content: 'still in queue',
        type: 'original',
        status: 'queued',
        topic: null,
        xTweetId: null,
        quoteTweetId: null,
        quoteTweetAuthor: null,
        scheduledAt: null,
      });

      await createTweet({
        agentId: agent.id,
        content: 'already posted',
        type: 'original',
        status: 'posted',
        topic: null,
        xTweetId: 'x-1',
        quoteTweetId: null,
        quoteTweetAuthor: null,
        scheduledAt: null,
      });

      await expect(getQueuedTweets(agent.id)).resolves.toEqual([
        expect.objectContaining({ id: queuedTweet.id, status: 'queued' }),
      ]);

      await updateTweet(queuedTweet.id, { status: 'posted', xTweetId: 'x-2' });
      await expect(getQueuedTweets(agent.id)).resolves.toEqual([]);

      await updateTweet(queuedTweet.id, { status: 'queued', xTweetId: null });
      await expect(getQueuedTweets(agent.id)).resolves.toEqual([
        expect.objectContaining({ id: queuedTweet.id, status: 'queued' }),
      ]);
    });
  });
});

it('retains accepted operator revisions through 300 operational events in the independent 250-signal window', async () => {
  const { addLearningSignal, getLearningSignals, getEditorialLearningSignals } = await import('@/lib/kv-storage');
  const { buildEditLearningMetadata, selectApprovedEditExamples } = await import('@/lib/learning-loop');
  const agentId = 'durable-accepted-revision';
  const input = { tweetId: 'original', signalType: 'edited_before_queue' as const, surface: 'queue' as const,
    rewardDelta: .4, metadata: buildEditLearningMetadata('The old observation.', 'The revised observation about power prices.', 'power') };
  await addLearningSignal(agentId, input);
  await addLearningSignal(agentId, input);
  for (let i = 0; i < 300; i++) {
    await addLearningSignal(agentId, { tweetId: 'operational-' + i, signalType: i % 2 === 0 ? 'deleted_from_queue' : 'x_post_succeeded',
      surface: 'cron', rewardDelta: 0, metadata: { softArchive: true } });
  }
  const raw = await getLearningSignals(agentId, 500);
  expect(raw).toHaveLength(250);
  expect(raw.some(row => row.signalType === 'edited_before_queue')).toBe(false);
  expect(selectApprovedEditExamples(await getEditorialLearningSignals(agentId))).toMatchObject([{ before: input.metadata.originalDraft, after: input.metadata.editedDraft }]);
});
