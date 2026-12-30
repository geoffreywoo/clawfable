import { describe, expect, it } from 'vitest';
import { decisionTrialReport } from '@/lib/decision-trial';
import { authorPerformance } from '@/lib/author-performance';
import { observeChoice, preferenceForBrief } from '@/lib/editorial-preferences';
import type { GenerationOutcomeEvent, Tweet, TweetPerformance } from '@/lib/types';

const now = Date.parse('2026-12-30T13:30:00Z');
const agentId = '13';
const postedAt = new Date(now - 3 * 86400000).toISOString();
function event(key: string, arm='decision-v1') {
  const generationRunId = 'generation-job-' + key;
  return { id: generationRunId + ':terminal', agentId, generationRunId, surface: 'original', createdAt: postedAt,
    triggerId:null, stage:'selection', code:'completed', candidateId:null, sourceDocumentIds:[],
    metadata: { decisionTrial: arm, estimatedCostUsd: 1, costDataStatus: 'complete' } } satisfies GenerationOutcomeEvent;
}
const post = { id:'1', agentId, type:'original', status:'posted', generationRunId:event('a').generationRunId,
  xTweetId:'2137176869187318074', content:'fresh original', contentProvenance:'generated_v2', postedAt } as Tweet;
const reading = { agentId, tweetId:'1', xTweetId:post.xTweetId, postedAt, content:post.content,
  checkedAt:new Date(Date.parse(postedAt)+18*3600_000).toISOString(),
  impressions:2000, profileClicks:10, likes:20, bookmarks:8 } as TweetPerformance;
function summarize(events: GenerationOutcomeEvent[], tweets: Tweet[], performance: TweetPerformance[], attempts?: unknown[]) {
  return decisionTrialReport(agentId, events, tweets, performance, authorPerformance({agentId, tweets, performance, now}),
    attempts ? { attempts } as any : null);
}

describe('decision prompt trial', () => {
  it('compares all assigned jobs, including misses, once per job and reports measured originals separately', () => {
    const ctrl = event('c','control-v1');
    const report = summarize([event('a'),event('a'),event('b'),ctrl,event('legacy',''),{...event('other'),agentId:'42'}],
      [post,{...post,id:'2',status:'queued',postedAt:null,xTweetId:null,generationRunId:ctrl.generationRunId} as Tweet],
      [reading,{...reading,impressions:8000,checkedAt:new Date(now).toISOString()}],
      ['a','a','b','other'].map(key => ({runId:event(key).generationRunId,operation:'generation',
        state:'settled',observedUsd:key==='a'?.5:1})));
    expect(report.decision).toMatchObject({ jobs:2, publishedJobs:1, jobPublishRate:.5, publishedOriginals:1,
      measured:1, estimatedUsdPerPublished:2, medianImpressions:2000, medianClicksPer1000:5, medianLikesPer1000:10, medianBookmarksPer1000:4 });
    expect(report.control).toMatchObject({ jobs:1, queued:1, publishedJobs:0, measured:0, estimatedUsdPerPublished:null });
    expect(JSON.stringify(report)).not.toContain(post.content);
  });

  it('keeps missing evidence, deletions, held out posts and unknown costs distinct', () => {
    const a = event('a');
    a.metadata.costDataStatus = 'partial';
    const incomplete = summarize([a],[post],[{...reading,bookmarks:undefined}]).decision;
    expect(incomplete).toMatchObject({ eligible:1, missing:1, estimatedUsdPerPublished:null, medianImpressions:null });
    expect(summarize([a],[post],[{...reading,content:'different text'}]).decision.measured).toBe(0);
    expect(summarize([a],[post],[{...reading,experimentHoldout:true}]).decision.measured).toBe(0);
    expect(summarize([a],[{...post,experimentHoldout:true}],[reading]).decision)
      .toMatchObject({ publishedJobs:1, publishedHoldouts:1, measured:0 });
    expect(summarize([a],[{...post,status:'deleted_from_x'}],[reading]).decision)
      .toMatchObject({ deletedFromX:1, publishedJobs:1, measured:0 });
  });

  it('counts an immutable edit once and preserves unresolved charges without crediting the child publication', () => {
    const parent = { ...post,status:'quarantined',xTweetId:null } as Tweet;
    const child = { ...post,id:'22',parentTweetId:'1',generationRunId:null,contentProvenance:'operator_written' } as Tweet;
    const report = summarize([event('a')],[parent,child],[reading],[
      {runId:post.generationRunId,operation:'generation',state:'dispatched',observedUsd:null,reservedUsd:.5},
      {runId:post.generationRunId,operation:'generation',state:'settled',observedUsd:.2}]);
    expect(report.decision).toMatchObject({edited:1,quarantined:1,publishedOriginals:0,measured:0,
      observedGenerationUsd:.2,completeCostJobs:0,unresolvedReservationsUsd:.5,estimatedUsdPerPublished:null});
  });

  it('retains a challenge to selective protection while scoping it to the chosen topic', () => {
    const trait = observeChoice('wording','AGI','if only your friends keep their jobs, whose privilege are you defending?');
    expect(trait.observed).toContain('challenges who gets protected by a selective standard');
    const preference = {id:'1',topicA:'AGI',chosenTraits:[trait]};
    expect(preferenceForBrief(preference,'markets','wholesale prices')).toBeNull();
    expect(preferenceForBrief(preference,'markets','Who pays for AGI?')?.chosenTraits).toEqual([trait]);
  });
});
