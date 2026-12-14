import type { Tweet, TweetPerformance } from './types';

const HOUR = 3_600_000;
const WINDOW = 20;

/** Compare consecutive publication cohorts at the same age. Preserve missing
 * readings and missing optional metrics, including owner-removed posts. */
export function matchedEditorialOutcomes(tweets: Tweet[], history: TweetPerformance[], now = Date.now()) {
  const posts = new Map<string, Tweet>();
  for (const tweet of [...tweets].sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt))) {
    if (!tweet.xTweetId || posts.has(tweet.xTweetId) || !['posted', 'deleted_from_x'].includes(tweet.status)
      || tweet.type !== 'original' || tweet.followupForTweetId || tweet.contentProvenance !== 'generated_v2'
      || !(Date.parse(tweet.postedAt) <= now)) continue;
    posts.set(tweet.xTweetId, tweet);
    if (posts.size === 2 * WINDOW) break;
  }
  const observed = new Map<string, TweetPerformance>();
  for (const row of history) {
    const post = posts.get(row.xTweetId);
    if (!post || (row.agentId && post.agentId !== row.agentId) || (row.tweetId && row.tweetId !== post.id)) continue;
    const checkedAt = Date.parse(row.checkedAt);
    const age = (checkedAt - Date.parse(post.postedAt)) / HOUR;
    if (!(age >= 18 && age < 20 && checkedAt <= now)) continue;
    const prev = observed.get(row.xTweetId);
    if (!prev || checkedAt < Date.parse(prev.checkedAt)) observed.set(row.xTweetId, row);
  }
  const summarize = (window: Tweet[]) => {
    const rows = window.flatMap(post => observed.get(post.xTweetId!) || []);
    const rate = (key: 'retweets' | 'bookmarks' | 'profileClicks' | 'likes') => {
      const measured = rows.filter(row => Number.isFinite(row.impressions) && row.impressions > 0
        && Number.isFinite(row[key]) && row[key]! >= 0);
      const impressions = measured.reduce((sum, row) => sum + row.impressions, 0);
      const total = measured.reduce((sum, row) => sum + row[key]!, 0);
      return { posts: measured.length, impressions, total, perThousand: impressions ? Math.round(1e6 * total / impressions) / 1000 : null };
    };
    return { posts: window.length, observed: rows.length, missing: window.length - rows.length,
      oldest: window.at(-1)?.postedAt || null, newest: window[0]?.postedAt || null,
      likes: rate('likes'), reposts: rate('retweets'), bookmarks: rate('bookmarks'), profileClicks: rate('profileClicks') };
  };
  const ordered = [...posts.values()];
  return { fromHours: 18, untilHoursExclusive: 20, latest: summarize(ordered.slice(0, WINDOW)), previous: summarize(ordered.slice(WINDOW)) };
}
