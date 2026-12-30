import { describe, expect, it } from 'vitest';
import { buildOriginalAudienceStudy, freezeAudienceLearning } from '@/lib/original-audience';
import type { Tweet, TweetPerformance } from '@/lib/types';

const agentId = '13';
const now = Date.parse('2026-12-19T02:00:00Z');
const hour = 3_600_000;
const atAge = (row: TweetPerformance, hours: number) =>
  new Date(Date.parse(row.postedAt) + hours * hour).toISOString();

// These are the minimum cohorts. Dropping even one valid observation must make the study abstain.
function cohort() {
  const performance = Array.from({ length: 15 }, (_, i): TweetPerformance => {
    const owner = i < 5;
    const posted = now - (i + 15) * 6 * hour;
    return {
      agentId, xTweetId: '21340890267054615' + String(10 + i), tweetId: owner ? '' : 'draft-' + i,
      source: owner ? 'timeline' : i === 5 ? 'manual' : 'autopilot', format: 'short', topic: 'software',
      content: owner ? 'I switched my editor after the release of build ' + i + '.'
        : 'A migration tool must still honor customer agreement ' + i + '.',
      authorshipProvenance: owner ? 'attested_owner_external' : 'known_clawfable_generated',
      voiceCorpusVersion: 'corpus', voiceCorpusDispositions: owner ? ['diction_anchor'] : ['mechanics_only'],
      ...(!owner ? { draftExperimentId: 'experiment-' + i, experimentBatchId: 'batch' } : {}),
      hasMedia: false, isTextComplete: true,
      postedAt: new Date(posted).toISOString(), checkedAt: new Date(posted + 18 * hour).toISOString(),
      impressions: owner ? 1000 : 500, profileClicks: owner ? 9 : 2, likes: owner ? 20 : 5,
      replies: 0, retweets: 0, wasViral: false, engagementRate: 1,
    };
  });
  const tweets = performance.slice(5).map((row): Tweet => ({
    agentId, id: row.tweetId, xTweetId: row.xTweetId, status: 'posted', type: 'original',
    content: row.content, contentProvenance: 'generated_v2', format: row.format, topic: row.topic,
    draftExperimentId: row.draftExperimentId, experimentBatchId: row.experimentBatchId,
    postedAt: row.postedAt, createdAt: row.postedAt, quoteTweetId: null, quoteTweetAuthor: null,
    scheduledAt: null, deletionReason: null,
  }));
  return { agentId, now, tweets, performance };
}

describe('matched audience evidence for original generation', () => {
  it('assigns once per scheduled job, never on challenges or jobs without an eligible owner anchor', () => {
    const sample = cohort(), study = buildOriginalAudienceStudy(sample)!;
    const examples = sample.performance.slice(0, 2).map(row => ({ id: row.xTweetId, content: row.content }));
    const arms = new Set();
    for (let i = 0; i < 40; i++) {
      const run = 'generation-job-' + i;
      const a = freezeAudienceLearning(study, [examples[0]], [], run);
      const b = freezeAudienceLearning(study, [examples[1]], [], run);
      expect(a?.decisionTrial).toBe(b?.decisionTrial);
      arms.add(a?.decisionTrial);
    }
    expect(arms).toEqual(new Set(['control-v1','decision-v1']));
    expect(freezeAudienceLearning(study, examples, [], 'generation-job-regenerate-123')?.decisionTrial).toBeUndefined();
    expect(freezeAudienceLearning(study, [], [], 'generation-job-123')).toBeUndefined();
  });
  it('uses per-post medians, preserves exact IDs and includes manually dispatched generated drafts', () => {
    const input = cohort();
    const [owner] = input.performance;
    Object.assign(owner, { impressions: 100_000, likes: 6400, profileClicks: 8400 });
    const result = buildOriginalAudienceStudy(input)!;
    expect(result).toMatchObject({
      version: 'owner-outcomes-1', from: '2026-12-03', untilExclusive: '2026-12-17',
      owner: { posts: 5, medianImpressions: 1000, medianClicksPer1000: 9, medianLikesPer1000: 20 },
      generated: { posts: 10, medianImpressions: 500, medianClicksPer1000: 4, medianLikesPer1000: 10 },
    });
    expect([...result.evidenceIds].sort()).toEqual(input.performance.map(row => row.xTweetId).sort());
    expect(result.winners.get(owner.xTweetId)).toBe(owner.content);
    expect(result.winners.has(input.tweets[0].xTweetId!)).toBe(false);
  });

  it('requires higher reach and click rate, at least five clicks, and no loss in like rate', () => {
    const input = cohort();
    const [winner, fewClicks, tiedReach, tiedRate, fewerLikes] = input.performance;
    Object.assign(winner, { profileClicks: 5, likes: 10 });
    Object.assign(fewClicks, { impressions: 800, profileClicks: 4 });
    Object.assign(tiedReach, { impressions: 500 });
    Object.assign(tiedRate, { impressions: 1500, profileClicks: 6 });
    Object.assign(fewerLikes, { likes: 9 });
    expect(buildOriginalAudienceStudy(input)!.winners).toEqual(new Map([[winner.xTweetId, winner.content]]));
  });

  it('only credits the winning ID and exact text together, keeping the example pool out of the frozen summary', () => {
    const input = cohort();
    const [first, second] = input.performance;
    const study = buildOriginalAudienceStudy(input)!;
    const mismatched = [{ id: first.xTweetId, content: second.content }, { id: 'foreign', content: first.content }];
    expect(freezeAudienceLearning(study, mismatched)).toBeUndefined();
    const result = freezeAudienceLearning(study, [...mismatched, { id: second.xTweetId, content: second.content }]);
    expect(result?.ownerExampleId).toBe(second.xTweetId);
    expect(result).not.toHaveProperty('winners');
    expect(JSON.stringify(result)).not.toContain(second.content);
  });

  it('surfaces a conditional opening comparison only with five posts per side and a gap in both reach and clicks', () => {
    const input = cohort();
    const changeOpening = (i: number, content: string) => {
      input.tweets[i].content = input.performance[i + 5].content = content;
    };
    for (const [i, start] of ['If', 'when', 'once', 'IF', 'When'].entries()) {
      changeOpening(i, start + ' the release ships, who pays for rollback ' + i + '?');
      Object.assign(input.performance[i + 5], { impressions: 300, profileClicks: 1 });
    }
    expect(buildOriginalAudienceStudy(input)?.conditionalOpenings).toMatchObject({
      conditional: { posts: 5, medianImpressions: 300 }, other: { posts: 5, medianImpressions: 500 },
    });
    for (const row of input.performance.slice(5, 10)) row.profileClicks = 2;
    expect(buildOriginalAudienceStudy(input)?.conditionalOpenings).toBeUndefined();
    for (const row of input.performance.slice(5, 10)) Object.assign(row, { impressions: 450, profileClicks: 1 });
    expect(buildOriginalAudienceStudy(input)?.conditionalOpenings).toBeUndefined();
    for (const row of input.performance.slice(5, 10)) row.impressions = 300;
    changeOpening(0, 'What changes if the owner pays for the release?');
    expect(buildOriginalAudienceStudy(input)?.conditionalOpenings).toBeUndefined();
  });

  it('uses one first reading at 18 to under 20 hours, ignoring early spikes, later hits and duplicate snapshots', () => {
    const input = cohort();
    const [row] = input.performance;
    row.profileClicks = 0;
    const spike = { ...row, wasViral: true, profileClicks: 50, performanceCheckpoint: 'full_24h' as const };
    input.performance.unshift({ ...spike, checkedAt: atAge(row, 19.9) }, { ...spike, checkedAt: atAge(row, 17.99) });
    input.performance.push({ ...row });
    const result = buildOriginalAudienceStudy(input)!;
    expect(result.owner.posts).toBe(5);
    expect(result.winners.has(row.xTweetId)).toBe(false);
    expect(result.evidenceIds).toHaveLength(15);
    input.performance = input.performance.filter(r => r.xTweetId !== row.xTweetId);
    input.performance.push({ ...spike, checkedAt: atAge(row, 20) });
    expect(buildOriginalAudienceStudy(input)).toBeNull();
  });

  it('cannot fill a short cohort with previous-period posts or readings from a partially aged Pacific day', () => {
    for (const postedAt of ['2026-12-03T07:59:59Z', '2026-12-17T08:00:00Z']) {
      const input = cohort();
      const [row] = input.performance;
      row.postedAt = postedAt;
      row.checkedAt = atAge(row, 18);
      expect(buildOriginalAudienceStudy(input)).toBeNull();
    }
  });

  it('requires exact owner attribution, a diction anchor and usable measured actions', () => {
    const invalid: Partial<TweetPerformance>[] = [
      { agentId: 'other' }, { tweetId: 'unmatched' }, { source: 'autopilot' },
      { authorshipProvenance: 'timeline_unmatched' }, { authorshipProvenance: 'codex_assisted' },
      { voiceCorpusVersion: undefined }, { voiceCorpusDispositions: ['topic_signal'] },
      { referenceType: 'quoted' }, { hasMedia: true }, { isTextComplete: false },
      { impressions: 99 }, { likes: NaN }, { profileClicks: null },
    ];
    for (const patch of invalid) {
      const input = cohort();
      Object.assign(input.performance[0], patch);
      expect(buildOriginalAudienceStudy(input), JSON.stringify(patch)).toBeNull();
    }
  });

  it('rejects generated observations without matching app lineage and an eligible published original', () => {
    const invalid: Partial<Tweet>[] = [
      { agentId: 'other' }, { xTweetId: '123' }, { id: 'foreign-draft' }, { status: 'deleted_from_x' },
      { content: 'edited after generation' }, { contentProvenance: 'historical_v1' }, { editCount: 1 },
      { quarantinedAt: new Date(now).toISOString() }, { experimentHoldout: true },
      { assessmentReceipt: { evaluationOnly: true, contentHash: 'test', policyVersion: 'test',
        criticVersion: 'test', assessedAt: new Date(now).toISOString() } },
    ];
    for (const patch of invalid) {
      const input = cohort();
      Object.assign(input.tweets[0], patch);
      expect(buildOriginalAudienceStudy(input), JSON.stringify(patch)).toBeNull();
    }
    for (const patch of [{ source: 'timeline' }, { authorshipProvenance: 'unknown' }]) {
      const input = cohort();
      Object.assign(input.performance[5], patch);
      expect(buildOriginalAudienceStudy(input), JSON.stringify(patch)).toBeNull();
    }
  });

  it('does not erase exclusion signals or conflicting copy when another snapshot looks clean', () => {
    for (const patch of [
      { experimentHoldout: true }, { copied: true }, { holdout: true }, { evaluationOnly: true },
      { reservedForEvaluation: true }, { voiceCorpusDispositions: ['negative'] as const },
      { voiceCorpusDispositions: ['excluded'] as const }, { content: 'conflicting text' },
    ]) {
      for (const index of [0, 5]) {
        const input = cohort();
        const row = input.performance[index];
        input.performance.push(Object.assign({ ...row, checkedAt: atAge(row, 2) }, patch));
        expect(buildOriginalAudienceStudy(input), JSON.stringify({ index, patch })).toBeNull();
      }
    }
  });

  it('rejects contradictory counts at the same instant regardless of input order', () => {
    const input = cohort();
    input.performance.push({ ...input.performance[2], profileClicks: 100 });
    expect(buildOriginalAudienceStudy(input)).toBeNull();
    input.performance.reverse();
    expect(buildOriginalAudienceStudy(input)).toBeNull();
  });
});

it('freezes rank evidence from complete generated observations alone and drops conflicted or held-out training rows', () => {
  const input = cohort();
  for (const [i, tweet] of input.tweets.entries()) {
    const row = input.performance[i + 5];
    row.bookmarks = 1;
    if (i >= 5) continue;
    row.content = tweet.content = 'who gets a refund on migration ' + i + '?';
    Object.assign(row, { impressions: 1000, profileClicks: 10, likes: 12, bookmarks: 3 });
  }
  const owner = input.performance[0];
  const study = buildOriginalAudienceStudy(input)!;
  const frozen = freezeAudienceLearning(study, [{ id: owner.xTweetId, content: owner.content }], [], 'generation-job-example');
  expect(frozen?.ranking).toMatchObject({
    posts: 10, contrasts: [{ feature: 'question', adjustment: .01, present: { posts: 5 }, absent: { posts: 5 } }],
  });
  const sample = input.performance[5];
  sample.bookmarks = null;
  expect(buildOriginalAudienceStudy(input)?.ranking).toBeUndefined();
  sample.bookmarks = 3;
  input.performance.push({ ...sample, bookmarks: 1 });
  expect(buildOriginalAudienceStudy(input)).toBeNull();
  input.performance.pop();
  input.tweets[0].experimentHoldout = true;
  expect(buildOriginalAudienceStudy(input)).toBeNull();
});
