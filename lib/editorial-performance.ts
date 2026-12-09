import { getPerformanceHistory, getVoiceCorpusSnapshot } from './kv-storage';
import { buildHumanBaseline, latestMatureMeasurements, reachesBreakoutPercentile, verifiedHumanOriginal } from './human-spread';
import { endorsementGatedSpreadEngagement } from './performance-signals';
import { buildFrontierForecastLearningProfile } from './frontier-forecast-learning';
import { canonicalizeLearningTopic } from './learning-topic';
import { classifyGeoffreyTopicDomain } from './source-planner';
import type { TweetPerformance, VoiceCorpusSnapshot } from './types';

/** Attach corpus authorship only to the exact public copy it classified. */
export async function loadEditorialPerformance(agentId: string, limit = 5000): Promise<TweetPerformance[]> {
  const [rawHistory, corpus] = await Promise.all([
    getPerformanceHistory(agentId, limit), getVoiceCorpusSnapshot(agentId),
  ]);
  return withEditorialProvenance(agentId, rawHistory, corpus);
}

export function withEditorialProvenance(agentId: string, rawHistory: TweetPerformance[], corpus: VoiceCorpusSnapshot | null): TweetPerformance[] {
  const history = rawHistory.filter(row => !row.agentId || row.agentId === agentId);
  if (!corpus || corpus.agentId !== agentId) return history;
  const byId = new Map(corpus.entries.map(entry => [entry.xTweetId, entry]));
  return history.map(row => {
    const entry = byId.get(row.xTweetId);
    if (!entry) return row;
    if (entry.content !== row.content) return { ...row, authorshipProvenance: 'unknown' };
    return { ...row, source: entry.source || row.source, authorshipProvenance: entry.provenance,
      voiceCorpusDispositions: entry.dispositions, voiceCorpusVersion: corpus.snapshotId };
  });
}

export function observedEditorialExamples(history: TweetPerformance[], now: number) {
  const baseline = buildHumanBaseline(history, now);
  const mature = latestMatureMeasurements(history, now).filter(row => !row.referenceType && !row.hasMedia
    && !row.experimentHoldout && row.isTextComplete !== false && !row.voiceCorpusDispositions?.includes('negative'));
  const spread = (row: TweetPerformance) => endorsementGatedSpreadEngagement(row, baseline);
  const humans = mature.filter(verifiedHumanOriginal);
  const winners = humans.filter(row => reachesBreakoutPercentile(spread(row), baseline.p90))
    .sort((a, b) => spread(b) - spread(a));
  const bots = mature.filter(row => row.source === 'autopilot' && row.authorshipProvenance === 'known_clawfable_generated');
  const flops = bots.filter(row => row.impressions >= 100 && spread(row) < baseline.p50 * 0.75 && row.likes < Math.max(40, baseline.likes))
    .sort((a, b) => spread(a) - spread(b));
  const observed = [...humans, ...bots].map(row => ({ ...row, relativeSpreadScore: undefined, actionRewards: undefined,
    qualityAdjustedGrowthScore: undefined, wasViral: reachesBreakoutPercentile(spread(row), baseline.p90) }));
  const forecasts = buildFrontierForecastLearningProfile(observed, new Date(now));
  const frontierForecastProfile = forecasts.postures.filter(row => row.posts >= 2)
    .slice(0, 3).map(({ key, posts, wins, operatorPosts }) => ({ posture: key, posts, wins, operatorPosts }));
  return { winners, flops, frontierForecastProfile };
}

export function buildCriticCalibrationFlops(evidence: ReturnType<typeof observedEditorialExamples>, topic?: string) {
  const normalizedTopic = topic?.trim().toLowerCase() || '';
  const domain = normalizedTopic ? classifyGeoffreyTopicDomain(normalizedTopic) : 'other';
  const canonical = normalizedTopic ? canonicalizeLearningTopic({ topic: normalizedTopic, content: '' }) : 'general';
  const topicMatched = normalizedTopic
    ? evidence.flops.filter(row =>
      row.content && row.content.length <= 400
      && (row.topic?.trim().toLowerCase() === normalizedTopic
        || (domain !== 'other' && classifyGeoffreyTopicDomain(row.topic || '') === domain)
        || (canonical !== 'general' && canonicalizeLearningTopic({ topic: row.topic || '', content: '' }) === canonical)),
    )
    : [];
  const pool = [
    ...topicMatched,
    ...evidence.flops.filter(row => row.content && row.content.length <= 400 && !topicMatched.includes(row)),
  ];
  return pool
    .slice(0, 2)
    .map(row => ({ id: row.xTweetId, text: row.content, likes: row.likes, reposts: row.retweets }));
}

export function editorialExamplesForTopic(evidence: ReturnType<typeof observedEditorialExamples>, topic: string) {
  const domain = classifyGeoffreyTopicDomain(topic);
  const canonical = canonicalizeLearningTopic({ topic, content: '' });
  const affinity = (row: TweetPerformance) => row.topic?.trim().toLowerCase() === topic.trim().toLowerCase()
    || domain !== 'other' && classifyGeoffreyTopicDomain(row.topic || '') === domain
    || canonical !== 'general' && canonicalizeLearningTopic({ topic: row.topic || '', content: '' }) === canonical;
  const hit = evidence.winners.find(row => affinity(row) && row.content.length <= 600);
  const flop = evidence.flops.find(row => affinity(row) && row.content.length <= 600);
  const viralityLessons = evidence.winners.filter(affinity).slice(0, 3).map(row => ({
    xTweetId: row.xTweetId, provenance: row.authorshipProvenance!, topic: row.topic,
    likes: row.likes, reposts: row.retweets, bookmarks: row.bookmarks ?? null, quotes: row.quotes ?? null,
    opening: row.hook || null, structure: row.structure || null,
  }));
  const contrastiveRegister = hit && flop ? {
    use: 'Diction and conviction contrast only. Never copy either wording or premise.',
    lowSpreadBot: { id: flop.xTweetId, text: flop.content },
    humanP90: { id: hit.xTweetId, text: hit.content, provenance: hit.authorshipProvenance! },
  } : undefined;
  return { viralityLessons, frontierForecastProfile: evidence.frontierForecastProfile, contrastiveRegister };
}
