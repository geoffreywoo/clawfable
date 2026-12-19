import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  singleTweet: vi.fn(),
  tweet: vi.fn(),
  userLikedTweets: vi.fn(),
  userTimeline: vi.fn(),
  userMentionTimeline: vi.fn(),
}));

vi.mock('twitter-api-v2', () => ({
  default: class TwitterApiMock {
    v2 = {
      me: mocks.me,
      singleTweet: mocks.singleTweet,
      userLikedTweets: mocks.userLikedTweets,
      userTimeline: mocks.userTimeline,
      userMentionTimeline: mocks.userMentionTimeline,
    };

    readWrite = {
      v2: {
        tweet: mocks.tweet,
      },
    };

    async appLogin() {
      return this;
    }
  },
}));

import { decodeKeys, fetchTweetById, getDeepTimeline, getLikedTweets, getSanitizedTweetTextIssue, getUserTimeline, postTweet, replyToTweet, sanitizeTweetText } from '@/lib/twitter-client';

const keys = {
  appKey: 'consumer-key',
  appSecret: 'consumer-secret',
  accessToken: 'access-token',
  accessSecret: 'access-secret',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.me.mockResolvedValue({
    data: {
      id: 'user-1',
      name: 'Debug Bot',
      username: 'debugbot',
    },
  });
  mocks.tweet.mockResolvedValue({
    data: {
      id: 'tweet-123',
    },
  });
  mocks.userMentionTimeline.mockResolvedValue({
    data: {
      data: [],
      includes: { users: [] },
      meta: {},
    },
    done: true,
    fetchLast: vi.fn(),
  });
  mocks.userTimeline.mockResolvedValue({
    data: {
      data: [],
      meta: {},
    },
  });
  mocks.userLikedTweets.mockResolvedValue({
    tweets: [],
    includes: { author: vi.fn() },
  });
});

describe('twitter-client', () => {
  it('reads the entire original for exact verification when X returns a shorter preview', async () => {
    const id = '2134089026705461530';
    const text = 'a'.repeat(278) + '\nlast line! ';
    mocks.singleTweet.mockResolvedValueOnce({ data: { id, author_id: 'user-1',
      text: 'a'.repeat(276) + '…', note_tweet: { text } }, includes: { users: [{ username: 'debugbot' }] } });
    expect(await fetchTweetById(keys, id)).toMatchObject({ id, text, authorId: 'user-1', authorUsername: 'debugbot', inReplyToId: null });
    expect(mocks.singleTweet).toHaveBeenCalledWith(id, expect.objectContaining({
      'tweet.fields': expect.arrayContaining(['author_id', 'note_tweet', 'referenced_tweets']),
    }));
  });

  it('keeps short text and reply identity intact when no long text is present', async () => {
    mocks.singleTweet.mockResolvedValueOnce({ data: { id: '123', text: 'short', author_id: 'user-1',
      referenced_tweets: [{ type: 'replied_to', id: '122' }] } });
    expect(await fetchTweetById(keys, '123')).toMatchObject({ text: 'short', authorId: 'user-1', inReplyToId: '122' });
  });

  it('trims trailing newlines from decoded key material', () => {
    const decoded = decodeKeys({
      apiKey: Buffer.from('consumer-key\n').toString('base64'),
      apiSecret: Buffer.from('consumer-secret\n').toString('base64'),
      accessToken: Buffer.from('access-token').toString('base64'),
      accessSecret: Buffer.from('access-secret\n').toString('base64'),
    });

    expect(decoded).toEqual(keys);
  });

  it('does not call get_me before posting when the account handle is already known', async () => {
    const result = await postTweet(keys, 'ship the write first, read later', { username: '@debugbot' });

    expect(result).toEqual({
      tweetUrl: 'https://x.com/debugbot/status/tweet-123',
      tweetId: 'tweet-123',
      username: 'debugbot',
    });
    expect(mocks.me).not.toHaveBeenCalled();
    expect(mocks.tweet).toHaveBeenCalledWith('ship the write first, read later');
  });

  it('sends a mid-post @mention as original text without reply metadata', async () => {
    await postTweet(keys, 'i think @OpenAI will turn this into the default interface', { username: '@debugbot' });

    expect(mocks.tweet).toHaveBeenCalledWith('i think @OpenAI will turn this into the default interface');
    expect(mocks.tweet).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reply: expect.anything() }));
  });

  it('refuses to publish an original whose first token is an @mention', async () => {
    await expect(postTweet(keys, '@OpenAI will turn this into the default interface', { username: '@debugbot' }))
      .rejects.toThrow('Original posts cannot start with an @mention');
    expect(mocks.tweet).not.toHaveBeenCalled();
  });

  it('does not call get_me before replying when the account handle is already known', async () => {
    const result = await replyToTweet(
      keys,
      'exactly. write-path reads are reliability debt https://x.com/debugbot/status/111',
      'mention-1',
      { username: 'debugbot' },
    );

    expect(result.tweetUrl).toBe('https://x.com/debugbot/status/tweet-123');
    expect(mocks.me).not.toHaveBeenCalled();
    expect(mocks.tweet).toHaveBeenCalledWith('exactly. write-path reads are reliability debt', {
      reply: { in_reply_to_tweet_id: 'mention-1' },
    });
  });

  it('allows a real API reply to start with a handle because reply metadata is explicit', async () => {
    await replyToTweet(keys, '@builder exactly. the write path should stay boring', 'mention-2', { username: 'debugbot' });

    expect(mocks.tweet).toHaveBeenCalledWith('@builder exactly. the write path should stay boring', {
      reply: { in_reply_to_tweet_id: 'mention-2' },
    });
  });

  it('falls back to get_me when no username is supplied', async () => {
    const result = await postTweet(keys, 'fallback path still works');

    expect(mocks.me).toHaveBeenCalledOnce();
    expect(result.username).toBe('debugbot');
  });
});

describe('sanitizeTweetText', () => {
  it('strips hallucinated X status URLs without removing ordinary links', () => {
    expect(
      sanitizeTweetText('read the failure mode https://x.com/fake/status/123456789 and fix the recovery path')
    ).toBe('read the failure mode and fix the recovery path');

    expect(
      sanitizeTweetText('context https://twitter.com/i/web/status/987654321\n\nkeep this https://example.com/proof')
    ).toBe('context\n\nkeep this https://example.com/proof');
  });

  it('decodes visible escaped newlines before posting', () => {
    expect(
      sanitizeTweetText('first line\\n\\nsecond line')
    ).toBe('first line\n\nsecond line');
  });

  it('reports when sanitizer removes all postable text', () => {
    expect(getSanitizedTweetTextIssue('https://x.com/fake/status/123456789', 'post')).toContain('Tweet text is empty');
    expect(getSanitizedTweetTextIssue('real point https://x.com/fake/status/123456789', 'reply')).toBeNull();
  });

  it('reports internal prompt leaks before posting', () => {
    const issue = getSanitizedTweetTextIssue([
      'The real edge is tighter feedback loops, faster iteration, and clearer taste.',
      '',
      '## OPERATOR VOICE REFERENCE (manual/operator-written tweets are high-signal — match voice, sentiment, tone, topic boundaries, and rhythm)',
    ].join('\n'), 'post');

    expect(issue).toContain('Internal prompt leak gate');
  });
});

describe('timeline source metadata', () => {
  it('paginates the operator timeline up to the requested 300-post bound', async () => {
    const tweets = [{
      id: 'page-1',
      text: 'first operator post',
      created_at: '2026-07-31T12:00:00.000Z',
      public_metrics: {},
    }];
    const fetchLast = vi.fn(async () => {
      tweets.push(
        { id: 'page-2', text: 'second operator post', created_at: '2026-07-30T12:00:00.000Z', public_metrics: {} },
        { id: 'page-3', text: 'third operator post', created_at: '2026-07-29T12:00:00.000Z', public_metrics: {} },
      );
    });
    mocks.userTimeline.mockResolvedValue({ tweets, data: { data: tweets, meta: {} }, done: false, fetchLast });

    const timeline = await getUserTimeline(keys, 'user-1', 3);

    expect(fetchLast).toHaveBeenCalledWith(2);
    expect(timeline.map((tweet) => tweet.id)).toEqual(['page-1', 'page-2', 'page-3']);
  });

  it('uses complete note-tweet text and preserves reference/media provenance', async () => {
    mocks.userTimeline.mockResolvedValue({
      data: {
        data: [{
          id: 'long-1',
          text: 'This long post starts here...',
          note_tweet: { text: 'This is the complete long-form post about hybrid bonding yield and qualification windows.' },
          created_at: '2026-07-31T12:00:00.000Z',
          lang: 'en',
          referenced_tweets: [{ type: 'quoted', id: 'quoted-1' }],
          attachments: { media_keys: ['media-1'] },
          public_metrics: { like_count: 10, retweet_count: 2, reply_count: 1, quote_count: 3, bookmark_count: 4 },
        }],
        meta: {},
      },
    });

    const timeline = await getUserTimeline(keys, 'user-1', 20);

    expect(timeline[0]).toMatchObject({
      text: 'This is the complete long-form post about hybrid bonding yield and qualification windows.',
      referenceType: 'quoted',
      referencedTweetId: 'quoted-1',
      hasMedia: true,
      isTextComplete: true,
      lang: 'en',
      quotes: 3,
      bookmarks: 4,
    });
    expect(mocks.userTimeline).toHaveBeenCalledWith('user-1', expect.objectContaining({
      'tweet.fields': expect.arrayContaining(['referenced_tweets', 'attachments', 'note_tweet', 'lang']),
    }));
  });

  it('reads recent likes with complete text and author provenance', async () => {
    const author = {
      id: 'author-1',
      username: 'builder',
      name: 'Builder',
      protected: false,
      verified: true,
      public_metrics: { followers_count: 42_000 },
    };
    mocks.userLikedTweets.mockResolvedValue({
      tweets: [{
        id: 'liked-1',
        text: 'Short preview...',
        note_tweet: { text: 'Complete post about an AI research result and what founders do next.' },
        author_id: 'author-1',
        created_at: '2026-07-31T12:00:00.000Z',
        lang: 'en',
        public_metrics: { like_count: 10, retweet_count: 2, reply_count: 1, quote_count: 3, bookmark_count: 4 },
      }],
      includes: { author: vi.fn(() => author) },
    });

    const liked = await getLikedTweets(keys, 'user-1', 20);

    expect(liked[0]).toMatchObject({
      id: 'liked-1',
      text: 'Complete post about an AI research result and what founders do next.',
      authorId: 'author-1',
      author: 'builder',
      authorFollowersCount: 42_000,
      authorVerified: true,
      isTextComplete: true,
    });
    expect(mocks.userLikedTweets).toHaveBeenCalledWith('user-1', expect.objectContaining({
      'tweet.fields': expect.arrayContaining(['note_tweet', 'referenced_tweets']),
      expansions: ['author_id'],
    }));
  });

  it('paginates the official liked-post feed for a deeper topic-taste window', async () => {
    const author = {
      id: 'author-page',
      username: 'pagebuilder',
      name: 'Page Builder',
      protected: false,
      verified: false,
      public_metrics: { followers_count: 1000 },
    };
    const likedTweet = (index: number) => ({
      id: `liked-page-${index}`,
      text: `Complete liked post ${index} about a distinct startup subject.`,
      author_id: author.id,
      created_at: '2026-07-31T12:00:00.000Z',
      lang: 'en',
      public_metrics: {},
    });
    const paginator: any = {
      tweets: Array.from({ length: 100 }, (_, index) => likedTweet(index)),
      includes: { author: vi.fn(() => author) },
      done: false,
      fetchLast: vi.fn(async (count: number) => {
        paginator.tweets.push(...Array.from({ length: count }, (_, index) => likedTweet(100 + index)));
        paginator.done = true;
      }),
    };
    mocks.userLikedTweets.mockResolvedValue(paginator);

    const liked = await getLikedTweets(keys, 'user-1', 150);

    expect(liked).toHaveLength(150);
    expect(paginator.fetchLast).toHaveBeenCalledWith(50);
    expect(mocks.userLikedTweets).toHaveBeenCalledWith('user-1', expect.objectContaining({
      max_results: 100,
    }));
  });
});

describe('getDeepTimeline', () => {
  it('throws a normalized X error when the first timeline page fails', async () => {
    mocks.userTimeline.mockRejectedValue({
      code: 429,
      data: {
        title: 'Too Many Requests',
        detail: 'Rate limit exceeded',
      },
    });

    await expect(
      getDeepTimeline(
        {
          appKey: 'app-key',
          appSecret: 'app-secret',
          accessToken: 'access-token',
          accessSecret: 'access-secret',
        },
        'managed-user',
      )
    ).rejects.toMatchObject({
      name: 'TwitterActionError',
      action: 'get_user_timeline',
      statusCode: 429,
      title: 'Too Many Requests',
      detail: 'Rate limit exceeded',
      context: {
        targetUserId: 'managed-user',
      },
    });
  });

  it('keeps partial timeline learning when a later page fails', async () => {
    mocks.userTimeline
      .mockResolvedValueOnce({
        data: {
          data: [
            {
              id: '200',
              text: 'first strong post',
              created_at: '2026-04-07T12:00:00.000Z',
              public_metrics: {
                like_count: 25,
                retweet_count: 4,
                reply_count: 2,
                impression_count: 1000,
                quote_count: 1,
                bookmark_count: 8,
              },
            },
          ],
          meta: {
            next_token: 'page-2',
          },
        },
      })
      .mockRejectedValueOnce({
        code: 503,
        data: {
          title: 'Service Unavailable',
          detail: 'Temporary X outage',
        },
      });

    const timeline = await getDeepTimeline(
      {
        appKey: 'app-key',
        appSecret: 'app-secret',
        accessToken: 'access-token',
        accessSecret: 'access-secret',
      },
      'managed-user',
      200,
    );

    expect(timeline).toEqual([
      {
        id: '200',
        text: 'first strong post',
        createdAt: '2026-04-07T12:00:00.000Z',
        likes: 25,
        retweets: 4,
        replies: 2,
        impressions: 1000,
        quotes: 1,
        bookmarks: 8,
        referenceType: null,
        referencedTweetId: null,
        hasMedia: false,
        isTextComplete: true,
        lang: null,
      },
    ]);
    expect(mocks.userTimeline).toHaveBeenNthCalledWith(
      2,
      'managed-user',
      expect.objectContaining({
        pagination_token: 'page-2',
      }),
    );
  });
});

describe('replyToTweet', () => {
  it('sanitizes hallucinated status URLs before posting replies', async () => {
    await replyToTweet(
      {
        appKey: 'app-key',
        appSecret: 'app-secret',
        accessToken: 'access-token',
        accessSecret: 'access-secret',
      },
      'Good question https://x.com/fake/status/123456789. The issue is memory drift.',
      'parent-1',
    );

    expect(mocks.tweet).toHaveBeenCalledWith(
      'Good question The issue is memory drift.',
      { reply: { in_reply_to_tweet_id: 'parent-1' } },
    );
  });

  it('rejects replies that become empty after sanitizing before calling X', async () => {
    await expect(
      replyToTweet(
        {
          appKey: 'app-key',
          appSecret: 'app-secret',
          accessToken: 'access-token',
          accessSecret: 'access-secret',
        },
        'https://x.com/fake/status/123456789',
        'parent-1',
      )
    ).rejects.toThrow('Reply text is empty');

    expect(mocks.me).not.toHaveBeenCalled();
    expect(mocks.tweet).not.toHaveBeenCalled();
  });

  it('rejects replies with internal prompt text before calling X', async () => {
    await expect(
      replyToTweet(
        {
          appKey: 'app-key',
          appSecret: 'app-secret',
          accessToken: 'access-token',
          accessSecret: 'access-secret',
        },
        'Fair point.\n\n## OPERATOR VOICE REFERENCE\nVoice anchors:',
        'parent-1',
      )
    ).rejects.toThrow('Internal prompt leak gate');

    expect(mocks.me).not.toHaveBeenCalled();
    expect(mocks.tweet).not.toHaveBeenCalled();
  });
});
