import { loadEditorialPerformance } from './editorial-performance';
import { latestMatureMeasurements } from './human-spread';
import { getTweets, resetReadCache } from './kv-storage';
import { getOriginalRepetitionPublishIssue, recentExternalOriginals, unionHumanOriginals } from './original-repetition';
import type { Tweet } from './types';

type Candidate = Pick<Tweet, 'assessmentReceipt' | 'generationSurface' | 'contentProvenance'>;

/** Re-read recent owner originals from the stored timeline. Only a spaced
 * return needs the older performance history to establish its lineage. */
export async function liveRepetitionHistory(agentId: string, tweets: Tweet[], candidates: Candidate[]): Promise<Tweet[]> {
  const returning = candidates.some(row => row.assessmentReceipt?.editorialDecision?.repetition?.assessment?.verdict === 'repeat');
  if (!returning && !candidates.some(row => row.contentProvenance === 'generated_v2' && row.generationSurface === 'original')) return tweets;
  const history = await loadEditorialPerformance(agentId, returning ? 5000 : 250);
  const now = Date.now();
  const external = recentExternalOriginals(history, now);
  if (returning) external.push(...latestMatureMeasurements(history, now));
  return unionHumanOriginals(tweets, external, agentId);
}

/** The web and CLI manual paths can promote an unchanged generated draft. */
export async function originalPublishingIssue(tweet: Tweet): Promise<string | null> {
  if (tweet.type !== 'original' || tweet.contentProvenance !== 'generated_v2' || tweet.generationSurface !== 'original') return null;
  resetReadCache();
  const history = await liveRepetitionHistory(tweet.agentId, await getTweets(tweet.agentId), [tweet]);
  return getOriginalRepetitionPublishIssue(tweet, history);
}
