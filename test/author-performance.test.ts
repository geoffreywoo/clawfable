import { describe, expect, it } from 'vitest';
import { authorPerformance } from '@/lib/author-performance';
import type { PostLogEntry, Tweet, TweetPerformance } from '@/lib/types';

const agentId = '13';
const now = Date.parse('2026-12-19T02:00:00Z');
const hour = 3_600_000;
const ago = (days: number) => new Date(now - days * 24 * hour).toISOString();

function sample(xTweetId: string, fields: Partial<TweetPerformance> = {}, hours = 18.5): TweetPerformance {
  const postedAt = fields.postedAt || ago(3);
  return {
    agentId, xTweetId, tweetId: '', content: `A different customer promise for every API call in release ${xTweetId}.`,
    source: 'timeline', authorshipProvenance: 'attested_owner_external', voiceCorpusVersion: 'corpus-1',
    format: 'short', topic: 'software', hasMedia: false, isTextComplete: true,
    postedAt, checkedAt: new Date(Date.parse(postedAt) + hours * hour).toISOString(),
    impressions: 2000, likes: 30, retweets: 4, replies: 1, bookmarks: 6, quotes: 0,
    wasViral: false, engagementRate: 2.05, ...fields,
  };
}

function local(row: TweetPerformance, fields: Partial<Tweet> = {}): Tweet {
  return {
    agentId, id: row.tweetId, xTweetId: row.xTweetId, content: row.content,
    type: 'original', status: 'posted', format: row.format, topic: row.topic,
    createdAt: row.postedAt, postedAt: row.postedAt, contentProvenance: 'operator_written',
    quoteTweetId: null, quoteTweetAuthor: null, scheduledAt: null, deletionReason: null, ...fields,
  };
}

function manual(row: TweetPerformance): PostLogEntry {
  return { id: `receipt-${row.tweetId}`, agentId, tweetId: row.tweetId, xTweetId: row.xTweetId,
    source: 'manual', action: 'posted', format: 'manual_post', content: row.content, topic: row.topic, postedAt: row.postedAt };
}

function report(performance: TweetPerformance[], tweets: Tweet[] = [], postLog: PostLogEntry[] = []) {
  return authorPerformance({ agentId, performance, tweets, postLog, now });
}

describe('author performance', () => {
  it('keeps exact X IDs and separates manual dispatch from generation, edits, assistance and owner writing', () => {
    const generated = sample('2000000000000000001', { tweetId: 'a', source: 'autopilot', authorshipProvenance: 'known_clawfable_generated' });
    const edited = sample('2000000000000000002', { tweetId: 'b', source: 'manual', authorshipProvenance: 'known_clawfable_generated' });
    const assisted = sample('2000000000000000003', { tweetId: 'c', source: 'manual', authorshipProvenance: 'codex_assisted' });
    const owner = sample('2000000000000000004', { tweetId: 'd', source: 'manual', authorshipProvenance: 'operator_composed' });
    const rows = [generated, edited, assisted, owner];
    const { current } = report(rows, [
      local(generated, { contentProvenance: 'generated_v2', pipelineVersion: 'v2', generationRunId: 'job' }),
      local(edited, { parentTweetId: 'original-draft', parentDraftCandidateId: 'candidate' }),
      local(assisted, { authorshipOrigin: 'codex_assisted' }),
      local(owner, { authorshipOrigin: 'owner' }),
    ], rows.map(manual));
    expect(current.rows).toHaveLength(4);
    for (const [index, author] of ['generated', 'edited', 'codex_assisted', 'owner'].entries()) {
      expect(current.rows).toContainEqual(expect.objectContaining({ xTweetId: rows[index].xTweetId, channel: 'manual', author }));
    }
  });

  it('keeps unverified imports out of the owner group and assigns by publication period', () => {
    const verified = sample('101');
    const { current, previous } = report([
      verified, sample('102', { authorshipProvenance: 'timeline_unmatched' }),
      sample('103', { voiceCorpusVersion: undefined }), sample('104', { postedAt: ago(17), impressions: 1000 }),
    ]);
    expect(current.rows).toContainEqual(expect.objectContaining({ xTweetId: verified.xTweetId, author: 'owner', channel: 'external' }));
    expect(current.groups.owner).toMatchObject({ eligible: 1, measured: 1, medianImpressions: 2000 });
    expect(current.groups.unknown).toMatchObject({ eligible: 2, measured: 2 });
    expect(previous.groups.owner).toMatchObject({ eligible: 1, measured: 1, medianImpressions: 1000 });
  });

  it('uses one earliest observation from 18 to under 20 hours regardless of order or checkpoint label', () => {
    const first = sample('201', { performanceCheckpoint: 'settling_6h' }, 18);
    const { current } = report([
      sample('201', { impressions: 9000 }, 19.75), first, { ...first },
      sample('201', { performanceCheckpoint: 'full_24h', impressions: 500 }, 17.99),
      sample('202', { performanceCheckpoint: 'full_24h' }, 20),
    ]);
    expect(current.groups.owner).toMatchObject({
      eligible: 2, measured: 1, missing: 1, medianImpressions: 2000,
      likesPer1000: 15, repostsPer1000: 2, bookmarksPer1000: 3,
    });
  });

  it('distinguishes unavailable bookmarks from a measured zero', () => {
    const { current, previous } = report([sample('301', { bookmarks: undefined }), sample('302', { postedAt: ago(17), bookmarks: 0 })]);
    expect(current.groups.owner).toMatchObject({ measured: 1, bookmarksPer1000: null });
    expect(previous.groups.owner).toMatchObject({ measured: 1, bookmarksPer1000: 0 });
  });

  it('uses only the impressions covered by each action metric and refuses a mismatched local owner post', () => {
    const mismatch = sample('305', { source: 'manual', tweetId: 'draft', authorshipProvenance: 'operator_composed' });
    const { current } = report([
      sample('303'), sample('304', { impressions: 1000, likes: 0, bookmarks: undefined }), mismatch,
    ], [local(mismatch, { authorshipOrigin: 'owner', content: 'A different version.' })], [manual(mismatch)]);
    expect(current.groups.owner).toMatchObject({ measured: 2, medianImpressions: 1500, likesPer1000: 10, bookmarksPer1000: 3 });
    expect(current.groups.unknown.measured).toBe(1);
  });

  it('separates the windows at Pacific midnight and leaves the partially aged day out', () => {
    const { current, previous } = report([
      sample('501', { postedAt: '2026-12-03T07:59:59Z' }), sample('502', { postedAt: '2026-12-03T08:00:00Z' }),
      sample('503', { postedAt: '2026-12-17T07:59:59Z' }), sample('504', { postedAt: '2026-12-17T08:00:00Z' }),
    ]);
    expect(previous.rows.map(row => row.xTweetId)).toEqual(['501']);
    expect(current.rows.map(row => row.xTweetId).sort()).toEqual(['502', '503']);
  });

  it('leaves conflicts unattributed, including rewritten copies and stale generated evidence', () => {
    const original = sample('611', { tweetId: 'app', source: 'autopilot', authorshipProvenance: 'known_clawfable_generated' });
    const { current } = report([
      original, sample('612'), sample('612', { authorshipProvenance: 'known_clawfable_generated' }, 8),
      sample('613'), sample('613', { content: 'changed copy' }, 2),
    ], [local(original, { contentProvenance: 'generated_v2', content: 'different published text' })]);
    expect(current.groups.unknown.measured).toBe(3);
    expect(current.groups.owner.eligible + current.groups.generated.eligible).toBe(0);
    expect(current.rows.find(r => r.xTweetId === '611')?.channel).toBe('unknown');
  });

  it('flags a partial history after a DST change and treats unavailable reach as missing', () => {
    const rows = [sample('621', { postedAt: '2026-11-01T07:01:00Z', impressions: 0 })];
    const { current } = authorPerformance({ agentId, tweets: [], performance: rows, now: Date.parse('2026-11-16T04:10:00Z') });
    expect(current.from).toBe('2026-11-01');
    expect(current.historyStartsLate).toBe(true);
    expect(current.groups.owner).toMatchObject({ missing: 1, measured: 0, medianImpressions: null, likesPer1000: null });
  });

  it('excludes references, media, incomplete text and deletions once per post and ignores other accounts', () => {
    const deleted = sample('401', { tweetId: 'deleted', source: 'manual', authorshipProvenance: 'operator_composed' });
    const quote = sample('402', { referenceType: 'quoted', referencedTweetId: '1001' });
    const { current } = report([
      deleted, quote, { ...quote }, sample('403', { referenceType: 'replied_to' }), sample('404', { referenceType: 'retweeted' }),
      sample('405', { hasMedia: true }), sample('406', { isTextComplete: false }),
      sample('407', { agentId: 'other' }), sample('408', { agentId: 'other', hasMedia: true }), sample('409'),
    ], [local(deleted, { status: 'deleted_from_x' })]);
    expect(current.excluded).toMatchObject({ reference: 3, media: 1, incomplete: 1, deleted: 1 });
    expect(current.rows.map(row => row.xTweetId)).toEqual(['409']);
  });
});

describe('matched performance for owner-outcomes-1', () => {
  const variant = 'owner-outcomes-1';
  function fixture(fields: Partial<TweetPerformance> = {}) {
    const owner = Array.from({ length: 5 }, (_, i) =>
      sample('213408902670546153' + i, { impressions: 1000, likes: 10, profileClicks: 5 }));
    const generated = Array.from({ length: 10 }, (_, i) =>
      sample('213408902670546154' + i, { tweetId: 'draft-' + i, postedAt: ago(4),
        source: 'autopilot', authorshipProvenance: 'known_clawfable_generated', profileClicks: 12, ...fields }));
    const tweets = generated.map(r => local(r, { contentProvenance: 'generated_v2', promptVariant: variant }));
    return { owner, generated, tweets };
  }

  it('starts at the first exact tagged publication and leaves the overall report unchanged', () => {
    const { owner, generated, tweets } = fixture();
    const earlier = sample('801', { postedAt: new Date(Date.parse(ago(4)) - 1).toISOString() });
    const old = sample('802', { tweetId: 'old', postedAt: ago(5), source: 'autopilot', authorshipProvenance: 'known_clawfable_generated' });
    const oldPost = local(old, { contentProvenance: 'generated_v2', promptVariant: 'previous' });
    const history = [earlier, ...owner, old, ...generated];
    const before = report(history, [oldPost, ...tweets.map(t => ({ ...t, promptVariant: undefined }))]);
    expect(before.current.learningComparison).toBeNull();
    const { current, previous } = report(history, [oldPost, ...tweets]);
    expect(previous.learningComparison).toBeNull();
    expect(current.groups).toEqual(before.current.groups);
    expect(current.learningComparison).toMatchObject({
      promptVariant: variant, firstPostedAt: ago(4), status: 'ahead',
      owner: { eligible: 5, measured: 5, missing: 0, medianImpressions: 1000, medianLikesPer1000: 10, medianClicksPer1000: 5 },
      generated: { eligible: 10, measured: 10, missing: 0, medianImpressions: 2000, medianLikesPer1000: 15, medianClicksPer1000: 6 },
    });
    expect(current.learningComparison!.generated.measuredIds.sort()).toEqual(generated.map(r => r.xTweetId).sort());
  });

  function atHour(row: TweetPerformance, hours: number) {
    return new Date(Date.parse(row.postedAt) + hours * hour).toISOString();
  }

  it('uses the first observation only and abstains if either group lacks complete readings', () => {
    const { owner, generated, tweets } = fixture();
    const first = { ...owner[0], checkedAt: atHour(owner[0], 18), profileClicks: null };
    const partial = { ...generated[1], checkedAt: atHour(generated[1], 18), likes: NaN };
    for (const gap of [first, partial]) {
      const { learningComparison: result } = report([...generated, ...owner, gap], tweets).current;
      expect(result?.status).toBe('insufficient_data');
      expect(gap === first ? result?.owner : result?.generated).toMatchObject({
        measured: gap === first ? 4 : 9, missing: 1, missingIds: [gap.xTweetId],
      });
    }
  });

  it('excludes holdouts, edits, mismatched text and unobserved app rows from the matched cohort', () => {
    const { owner, generated, tweets } = fixture();
    tweets[0].experimentHoldout = true;
    tweets[1].parentTweetId = 'prior';
    tweets[2].content = 'different copy';
    const held = [owner[0], generated[3]].map(r => ({ ...r, checkedAt: atHour(r, 1), experimentHoldout: true }));
    const { learningComparison: result } = report([...owner, ...generated.slice(0, 9), ...held], tweets).current;
    expect(result).toMatchObject({ status: 'insufficient_data', owner: { eligible: 4 }, generated: { eligible: 5 } });
    expect(report([owner[0], ...generated.slice(0, 3)], tweets).current.learningComparison).toBeNull();
  });

  it('requires all three per-post medians to move in one direction, even with an outlier', () => {
    for (const [clicks, expected] of [[11, 'behind'], [10, 'mixed'], [9, 'mixed']] as const) {
      const { owner, generated, tweets } = fixture({ impressions: 500, likes: 2, profileClicks: 2 });
      for (const row of owner) Object.assign(row, { impressions: 2500, likes: 20, profileClicks: clicks });
      Object.assign(generated[0], { impressions: 100_000, profileClicks: 50_000, likes: 50_000 });
      const { learningComparison: result } = report([...owner, ...generated], tweets).current;
      expect(result?.generated.medianClicksPer1000).toBe(4);
      expect(result?.status).toBe(expected);
    }
  });
});
