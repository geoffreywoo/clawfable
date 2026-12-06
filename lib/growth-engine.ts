import type {
  AgentLearnings,
  ContentSourceLane,
  MediaExperimentType,
  Mention,
  PostPortfolioRole,
  ReplyMiningInsight,
  TweetPerformance,
  ViralityPostmortem,
} from './types';
import { classifyAudienceVoiceComplaint } from './audience-feedback';
import { computeActionRewards } from './virality-signals';
import { inferContentSpreadMechanics } from './winner-learning';
import { describeFrontierForecastPattern } from './frontier-forecast-learning';
import { weightedSpreadEngagement } from './performance-signals';

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function weightedEngagement(entry: TweetPerformance): number {
  return weightedSpreadEngagement(entry);
}

export function inferPortfolioRole({
  content,
  format,
  creativeLane,
  sourceLane,
  mediaExperimentType,
}: {
  content: string;
  format?: string | null;
  creativeLane?: string | null;
  sourceLane?: ContentSourceLane | null;
  mediaExperimentType?: MediaExperimentType | null;
}): PostPortfolioRole {
  const text = content.toLowerCase();
  const normalizedFormat = (format || '').toLowerCase();
  if (mediaExperimentType && mediaExperimentType !== 'text_only') return 'media';
  if (sourceLane === 'trend_aligned_exploit' || sourceLane === 'trend_adjacent_explore' || creativeLane === 'trend_riff') return 'trend';
  if (/^@\w+/.test(content.trim()) || /\b(replying|someone asked|great question)\b/i.test(content)) return 'relationship';
  if (content.includes('?') || normalizedFormat === 'question' || /\bwhat would|which one|why do you think\b/i.test(content)) return 'reply_bait';
  if (creativeLane === 'story_example' || /\b(years ago|last week|today i|i saw|we tried|story)\b/i.test(content)) return 'story';
  if (creativeLane === 'contrarian_angle' || /\b(most people|everyone|nobody)\b.+\b(wrong|miss|underestimate|overrate)\b/i.test(content)) return 'contrarian';
  if (/\b\d+[%x]?\b|\$\d|\bdata\b|\bproof\b|\bcase study\b|\bbenchmark\b/i.test(text)) return 'proof';
  return 'proof';
}

export function mineReplyInsights(mentions: Mention[], limit = 8): ReplyMiningInsight[] {
  const now = new Date().toISOString();
  const seen = new Set<string>();
  const insights: ReplyMiningInsight[] = [];

  for (const mention of mentions) {
    const text = mention.content.trim();
    if (text.length < 12) continue;
    if (classifyAudienceVoiceComplaint(text).isComplaint) continue;
    const lower = text.toLowerCase();
    const question = text.includes('?');
    const objection = /\b(but|wrong|disagree|why|how|what about|doesn't|isn't|can't)\b/.test(lower);
    const request = /\b(can you|could you|explain|break down|example|show)\b/.test(lower);
    if (!question && !objection && !request) continue;

    const theme = request ? 'requested explanation' : objection ? 'objection worth answering' : 'open question';
    const key = `${theme}:${lower.slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const score = clamp(
      0.36
      + (question ? 0.18 : 0)
      + (objection ? 0.18 : 0)
      + (request ? 0.16 : 0)
      + Math.min(0.18, ((mention.engagementLikes || 0) + (mention.engagementRetweets || 0)) / 30),
    );

    insights.push({
      id: `${mention.id}:reply-insight`,
      authorHandle: mention.authorHandle,
      theme,
      prompt: `Answer @${mention.authorHandle.replace(/^@/, '')}'s ${theme}: ${text.slice(0, 180)}`,
      opportunityScore: Number(score.toFixed(3)),
      createdAt: now,
    });
  }

  return insights
    .sort((a, b) => b.opportunityScore - a.opportunityScore || a.prompt.localeCompare(b.prompt))
    .slice(0, limit);
}

export function buildViralityPostmortem(
  agentId: string,
  entry: TweetPerformance,
): ViralityPostmortem {
  const engagement = weightedEngagement(entry);
  const actionRewards = entry.actionRewards || computeActionRewards(entry);
  const qualityScore = entry.qualityAdjustedGrowthScore ?? actionRewards.qualityAdjustedGrowthScore ?? null;
  const win = entry.wasViral || engagement >= 40 || (qualityScore !== null && qualityScore >= 72);
  const replyDense = entry.replies >= Math.max(2, Math.round(entry.likes * 0.15));
  const media = entry.mediaExperimentType || 'text_only';
  const spreadMechanics = inferContentSpreadMechanics(entry.content, {
    topic: entry.topic,
    thesis: entry.thesis,
    replies: entry.replies,
    retweets: entry.retweets,
  });
  const forecastPattern = describeFrontierForecastPattern(entry.content, entry.topic);
  const observedShareMetrics = [
    typeof entry.quotes === 'number' ? `${entry.quotes} quotes` : null,
    typeof entry.bookmarks === 'number' ? `${entry.bookmarks} bookmarks` : null,
  ].filter((value): value is string => Boolean(value));
  const factors = [
    entry.hook ? `Hook: ${String(entry.hook).replace(/_/g, ' ')}` : '',
    entry.structure ? `Structure: ${String(entry.structure).replace(/_/g, ' ')}` : '',
    entry.targetAudienceSegment ? `Audience: ${entry.targetAudienceSegment.replace(/_/g, ' ')}` : '',
    replyDense ? 'High reply density' : '',
    (entry.earlyVelocityScore || 0) >= 0.58 ? 'Fast early velocity' : '',
    media !== 'text_only' ? `Media test: ${media}` : '',
    ...spreadMechanics.slice(0, 2).map((mechanic) => `Spread mechanic: ${mechanic}`),
    forecastPattern ? `Forecast pattern: ${forecastPattern}` : '',
  ].filter(Boolean);
  const misses = [
    entry.slopScore && entry.slopScore >= 0.45 ? 'Reduce generic phrasing/slop risk.' : '',
    entry.creativeRiskScore && entry.creativeRiskScore >= 0.55 ? 'Keep the creative edge but tighten voice fit.' : '',
    entry.replies === 0 && entry.replyBaitScore && entry.replyBaitScore >= 0.55 ? 'The reply forecast was too optimistic; test a clearer question.' : '',
    qualityScore !== null && qualityScore <= 34 ? 'Quality-adjusted growth was weak; this likely attracted too little useful attention.' : '',
    !win && engagement < 8 ? 'The angle did not create enough visible action reward.' : '',
  ].filter(Boolean);

  return {
    id: `${agentId}:postmortem:${entry.xTweetId}`,
    agentId,
    tweetId: entry.tweetId,
    xTweetId: entry.xTweetId,
    content: entry.content,
    postedAt: entry.postedAt,
    analyzedAt: new Date().toISOString(),
    score: qualityScore ?? engagement,
    qualityAdjustedGrowthScore: qualityScore,
    performanceSummary: `${entry.likes} likes, ${entry.retweets} reposts${observedShareMetrics.length > 0 ? `, ${observedShareMetrics.join(', ')}` : ''}, ${entry.replies} replies, ${entry.impressions} impressions${typeof entry.relativeSpreadScore === 'number' ? `, relative spread ${entry.relativeSpreadScore.toFixed(2)}` : ''}${qualityScore !== null ? `, quality growth ${qualityScore}/100` : ''}.`,
    relativeSpreadScore: entry.relativeSpreadScore ?? null,
    quotes: entry.quotes,
    bookmarks: entry.bookmarks,
    forecastPattern,
    winningFactors: factors.length > 0 ? factors.slice(0, 5) : ['No dominant winning factor detected yet.'],
    misses: misses.length > 0 ? misses.slice(0, 4) : ['No major miss detected from available metrics.'],
    nextExperiments: [
      forecastPattern ? `Retest the forecast posture with a different named consequence while preserving the learned horizon and grounding shape.` : '',
      entry.portfolioRole ? `Retest ${entry.portfolioRole.replace(/_/g, ' ')} with a different hook.` : 'Retest the core thesis in a different portfolio role.',
      entry.targetAudienceSegment ? `Aim a follow-up at ${entry.targetAudienceSegment.replace(/_/g, ' ')}.` : 'Aim a follow-up at the reply segment that engaged.',
      media === 'text_only' ? 'Try a visual/media version if the claim can be made concrete.' : 'Compare this media format against a text-only holdout.',
    ].filter(Boolean).slice(0, 3),
    portfolioRole: entry.portfolioRole ?? null,
    mediaExperimentType: entry.mediaExperimentType ?? null,
    targetAudienceSegment: entry.targetAudienceSegment ?? null,
    promptStrategy: entry.promptStrategy ?? null,
  };
}

function summarizePerformanceRows<T extends string>(
  rows: Array<{ key: T; posts: number; avgEngagement: number; wins: number }>,
  label: string,
): string[] {
  return rows
    .filter((row) => row.posts > 0)
    .sort((a, b) => b.avgEngagement - a.avgEngagement || b.wins - a.wins)
    .slice(0, 4)
    .map((row) => `${label} ${row.key.replace(/_/g, ' ')} averages ${row.avgEngagement} engagement across ${row.posts} post${row.posts === 1 ? '' : 's'}.`);
}

export function summarizePortfolioLessons(learnings: AgentLearnings | null): string[] {
  return summarizePerformanceRows(
    (learnings?.portfolioRolePerformance || []).map((entry) => ({ key: entry.role, posts: entry.posts, avgEngagement: entry.avgEngagement, wins: entry.wins })),
    'Portfolio role',
  );
}

export function summarizeMediaExperimentLessons(learnings: AgentLearnings | null): string[] {
  return summarizePerformanceRows(
    (learnings?.mediaExperimentPerformance || []).map((entry) => ({ key: entry.type, posts: entry.posts, avgEngagement: entry.avgEngagement, wins: entry.wins })),
    'Media format',
  );
}

export function summarizeNetworkClusterLessons(learnings: AgentLearnings | null): string[] {
  return summarizePerformanceRows(
    (learnings?.networkClusterPerformance || []).map((entry) => ({ key: entry.cluster, posts: entry.posts, avgEngagement: entry.avgEngagement, wins: entry.wins })),
    'Network cluster',
  );
}

export function summarizeRelationshipLessons(learnings: AgentLearnings | null): string[] {
  return (learnings?.topRelationshipHandles || [])
    .slice(0, 5)
    .map((entry) => `Relationship target @${entry.handle} has ${entry.interactions} interactions with avg ${entry.avgEngagement} engagement.`);
}

export function summarizeViralityPostmortemMemory(learnings: AgentLearnings | null): string[] {
  return (learnings?.viralityPostmortems || [])
    .slice(0, 5)
    .map((entry) => `${entry.performanceSummary} Winning factors: ${entry.winningFactors.slice(0, 2).join('; ')} Next: ${entry.nextExperiments[0] || 'retest the angle'}`);
}

export function summarizeReplyMiningInsights(insights: ReplyMiningInsight[]): string[] {
  return insights
    .slice(0, 5)
    .map((insight) => `${insight.theme}: ${insight.prompt}`);
}
