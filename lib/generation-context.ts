import type { Agent, AgentLearnings, BlogWritingGuide, LearningSignal, PersonalizationMemory, ProtocolSettings, Tweet, TweetPerformance } from './types';
import { formatBlogWritingGuideForPrompt, resolveAgentBlogWritingGuide } from './blog-writing-guide';
import {
  getBaseline,
  getFeedback,
  getLearningSignals,
  getLearnings,
  getFollowerSnapshots,
  getPerformanceHistory,
  getProtocolSettings,
  getRecentMentions,
  getRemixMemory,
  getRemixPatterns,
  getSoulVersions,
  getTweets,
  getVoiceDirectiveRules,
} from './kv-storage';
import { parseSoulMd, type VoiceProfile } from './soul-parser';
import { ALL_FORMATS, type ContentStyleConfig } from './content-style';
import { buildBanditPolicy } from './bandit';
import { buildPersonalizationMemory, recoverEditLearningSignals, selectRecentRejectionLines } from './learning-loop';
import { resolveSoulEvolutionState, type SoulEvolutionState } from './soul-evolution';
import { PERSONALIZATION_MEMORY_PROMPT_HEADER, buildPersonalizationMemoryPrompt } from './personalization-memory-prompt';
import { formatVoiceDirectiveRule, getActiveVoiceDirectiveRules } from './voice-directives';
import { filterLearningEvidence } from './learning-evidence';
import { collapsePerformanceSnapshots } from './performance-history';

const DEFAULT_STYLE: ContentStyleConfig = {
  lengthMix: { short: 30, medium: 30, long: 40 },
  enabledFormats: [],
  autonomyMode: 'balanced',
  trendMixTarget: 35,
  trendTolerance: 'moderate',
  shitpoastEnabled: false,
  exploration: {
    rate: 35,
    underusedFormats: [],
    underusedTopics: [],
  },
  bias: {
    scheduledTopic: null,
    momentumTopic: null,
  },
  banditPolicy: null,
};

interface BuildGenerationContextOptions {
  negativeLimit?: number;
  directiveLimit?: number;
}

/**
 * Personalization memory plus the soul-evolution state (pending approval
 * proposal, cooldown). It rides on memory so the learning snapshot receives it
 * through the existing dashboard path without a new plumbing field.
 */
export type GenerationMemory = PersonalizationMemory & {
  soulEvolution: SoulEvolutionState;
};

export interface GenerationContext {
  voiceProfile: VoiceProfile;
  learnings: AgentLearnings | null;
  settings: ProtocolSettings;
  style: ContentStyleConfig;
  memory: GenerationMemory;
  recentPosts: string[];
  allTweets: Tweet[];
  signals: LearningSignal[];
  writingGuide?: BlogWritingGuide | null;
}

const LIVE_CONTENT_STATUSES = new Set(['draft', 'preview', 'queued', 'posted']);

function describeStyleFingerprint(fp: NonNullable<AgentLearnings['operatorVoiceReference']>['styleFingerprint']): string[] {
  const lines = [
    `- Sweet spot length: ${fp.avgLength} chars (${fp.shortPct}% short, ${fp.mediumPct}% medium, ${fp.longPct}% long)`,
  ];

  if (typeof fp.avgWordsPerSentence === 'number' && fp.avgWordsPerSentence > 0) {
    lines.push(`- Sentence cadence: ~${fp.avgWordsPerSentence} words per sentence`);
  }
  if (typeof fp.lowercaseStartPct === 'number' && fp.lowercaseStartPct >= 25) {
    lines.push(`- Casing: ${fp.lowercaseStartPct}% of strong manual posts open lowercase; match that unpolished directness on casual takes`);
  }
  if (typeof fp.firstPersonPct === 'number' && fp.firstPersonPct >= 30) {
    lines.push(`- Voice posture: ${fp.firstPersonPct}% speak directly in first person ("i" / "we")`);
  }
  if (fp.usesLineBreaks) lines.push('- Strong operator-written posts often use line breaks for pacing');
  if (!fp.usesEmojis) lines.push('- Strong operator-written posts avoid emojis');
  if (fp.avoidsEmDashes && fp.avoidsHashtags) {
    lines.push('- Avoid em-dashes and hashtags; manual posts rarely use them');
  } else if (fp.avoidsEmDashes) {
    lines.push('- Avoid em-dashes; manual posts rarely use them');
  }
  if (fp.punctuationSignature) {
    lines.push(`- Punctuation habit: ${fp.punctuationSignature}`);
  }
  if (fp.usesNumbers) lines.push('- Strong operator-written posts often use concrete numbers/data');
  if (fp.questionRatio >= 20) lines.push(`- ${fp.questionRatio}% of high-performing operator tweets ask a question`);
  if (fp.topHooks.length > 0) lines.push(`- Best human opening hooks: ${fp.topHooks.join(', ')}`);
  if (fp.topTones.length > 0) lines.push(`- Best human tones: ${fp.topTones.join(', ')}`);

  return lines;
}

function rankUnderusedFormats(tweets: Tweet[], allowedFormats: string[]): string[] {
  if (allowedFormats.length === 0) return [];

  const recentTweets = tweets
    .filter((tweet) => LIVE_CONTENT_STATUSES.has(tweet.status))
    .slice(0, 40);

  const counts = new Map<string, number>(allowedFormats.map((format) => [format.toLowerCase(), 0]));
  for (const tweet of recentTweets) {
    const format = tweet.format?.toLowerCase();
    if (!format || !counts.has(format)) continue;
    counts.set(format, (counts.get(format) || 0) + 1);
  }

  return [...allowedFormats]
    .sort((a, b) => {
      const countDiff = (counts.get(a.toLowerCase()) || 0) - (counts.get(b.toLowerCase()) || 0);
      if (countDiff !== 0) return countDiff;
      return allowedFormats.indexOf(a) - allowedFormats.indexOf(b);
    })
    .slice(0, 4);
}

function rankUnderusedTopics(tweets: Tweet[], voiceTopics: string[]): string[] {
  if (voiceTopics.length === 0) return [];

  const recentTweets = tweets
    .filter((tweet) => LIVE_CONTENT_STATUSES.has(tweet.status))
    .slice(0, 40);

  const counts = new Map<string, number>(voiceTopics.map((topic) => [topic.toLowerCase(), 0]));
  for (const tweet of recentTweets) {
    const topic = tweet.topic?.toLowerCase();
    if (!topic || !counts.has(topic)) continue;
    counts.set(topic, (counts.get(topic) || 0) + 1);
  }

  return [...voiceTopics]
    .sort((a, b) => {
      const countDiff = (counts.get(a.toLowerCase()) || 0) - (counts.get(b.toLowerCase()) || 0);
      if (countDiff !== 0) return countDiff;
      return voiceTopics.indexOf(a) - voiceTopics.indexOf(b);
    })
    .slice(0, 4);
}

function normalizeManualPerformanceSources(
  history: TweetPerformance[],
  signals: LearningSignal[],
): TweetPerformance[] {
  const manualTweetIds = new Set<string>();
  const manualXTweetIds = new Set<string>();

  for (const signal of signals) {
    if (signal.signalType !== 'x_post_succeeded' || signal.surface !== 'manual_post') continue;
    if (signal.tweetId) manualTweetIds.add(String(signal.tweetId));
    if (signal.xTweetId) manualXTweetIds.add(String(signal.xTweetId));
  }

  if (manualTweetIds.size === 0 && manualXTweetIds.size === 0) return history;

  return history.map((entry) => {
    if (entry.source !== 'autopilot') return entry;
    if (
      (entry.tweetId && manualTweetIds.has(String(entry.tweetId))) ||
      (entry.xTweetId && manualXTweetIds.has(String(entry.xTweetId)))
    ) {
      return { ...entry, source: 'manual' };
    }
    return entry;
  });
}

export async function buildGenerationContext(
  agent: Agent,
  options: BuildGenerationContextOptions = {},
): Promise<GenerationContext> {
  const { negativeLimit = 5, directiveLimit = 10 } = options;

  const [
    learnings,
    settings,
    soulVersions,
    remixMemory,
    remixPatterns,
    directiveRules,
    allTweets,
    performanceHistory,
    rawFeedback,
    rawSignals,
    baseline,
    mentions,
    followerSnapshots,
  ] = await Promise.all([
    getLearnings(agent.id),
    getProtocolSettings(agent.id),
    getSoulVersions(agent.id).catch(() => []),
    getRemixMemory(agent.id).catch(() => []),
    getRemixPatterns(agent.id).catch(() => []),
    getVoiceDirectiveRules(agent.id).catch(() => []),
    getTweets(agent.id),
    getPerformanceHistory(agent.id, 400),
    getFeedback(agent.id),
    getLearningSignals(agent.id, 200),
    getBaseline(agent.id),
    getRecentMentions(agent.id, 100).catch(() => []),
    getFollowerSnapshots(agent.id, 40).catch(() => []),
  ]);

  const { signals: verifiedSignals, feedback } = filterLearningEvidence(rawSignals, rawFeedback, allTweets);
  const signals = recoverEditLearningSignals(verifiedSignals, allTweets);
  const effectiveLearnings = learnings;
  const voiceProfile: VoiceProfile = {
    ...parseSoulMd(agent.name, agent.soulMd),
    accountHandle: agent.handle,
  };
  const liveTweets = allTweets.filter((tweet) => LIVE_CONTENT_STATUSES.has(tweet.status));

  // Same 21-day / duplicate-only window as memory.rejectedDrafts: a lapsed
  // rejection must not keep shrinking the idea space through this block.
  const negatives = selectRecentRejectionLines(feedback, negativeLimit);
  if (negatives.length > 0) {
    voiceProfile.communicationStyle += `\n\n## RECENT OPERATOR REJECTIONS (avoid similar content)\n${negatives.map((item) => `- "${item}"`).join('\n')}`;
  }

  if (remixPatterns.length > 0) {
    voiceProfile.communicationStyle += `\n\n## OPERATOR STYLE PREFERENCES (from remix history — follow these)\n${remixPatterns.map((item) => `- ${item}`).join('\n')}`;
  }

  if (effectiveLearnings?.operatorVoiceReference && effectiveLearnings.operatorVoiceReference.bestPerformers.length > 0) {
    const reference = effectiveLearnings.operatorVoiceReference;
    const voiceAnchors = [
      ...(reference.startupRegisterExamples || []),
      ...reference.bestPerformers,
    ].filter((entry, index, entries) => (
      entry.content?.trim() && entries.findIndex((candidate) => candidate.content === entry.content) === index
    )).slice(0, 10);
    voiceProfile.communicationStyle += `\n\n## OPERATOR VOICE REFERENCE (manual/operator-written tweets are high-signal; match voice, sentiment, tone, topic boundaries, and rhythm)\nDerived from ${reference.sampleCount} manually posted or operator-written tweets.\n${describeStyleFingerprint(reference.styleFingerprint).join('\n')}\nVoice anchors:\n${voiceAnchors.map((entry) => `- "${entry.content.slice(0, 280)}"`).join('\n')}\nUse these as VOICE calibration examples. Reuse the energy, sentiment, and phrasing discipline, not the exact claim.`;
  }

  if (effectiveLearnings?.manualTopicProfile && effectiveLearnings.manualTopicProfile.length > 0) {
    voiceProfile.communicationStyle += `\n\n## MANUAL TOPIC PRIORS (subject selection only; never reconstruct historical wording or premises)\n${effectiveLearnings.manualTopicProfile.slice(0, 6).map((cluster) => `- ${cluster.topic}: ${cluster.sampleCount} examples, avg ${cluster.avgEngagement} engagement`).join('\n')}`;
  }

  const writingGuide = resolveAgentBlogWritingGuide(agent.handle, effectiveLearnings);
  const writingGuidePrompt = formatBlogWritingGuideForPrompt(writingGuide);
  if (writingGuidePrompt) {
    voiceProfile.communicationStyle += `\n\n${writingGuidePrompt}`;
  }

  const activeDirectiveRules = getActiveVoiceDirectiveRules(directiveRules);

  if (activeDirectiveRules.length > 0) {
    const ordered = [...activeDirectiveRules.slice(0, directiveLimit)].reverse();
    voiceProfile.communicationStyle += `\n\n## OPERATOR VOICE DIRECTIVES (permanent rules from coaching — follow these)\n${ordered.map((rule, index) => formatVoiceDirectiveRule(rule, index)).join('\n')}`;
    if (ordered.length > 1) {
      voiceProfile.communicationStyle += `\nNote: If any directives seem contradictory, prefer the MORE RECENT ones (higher numbers).`;
    }
  }

  const allowedFormats = settings.enabledFormats.length > 0 ? settings.enabledFormats : ALL_FORMATS;
  const candidateTopics = [...new Set([
    ...voiceProfile.topics,
    ...(effectiveLearnings?.topicRankings.map((entry) => entry.topic) || []),
    ...allTweets.map((tweet) => tweet.topic).filter((topic): topic is string => Boolean(topic)),
  ])];
  const normalizedPerformanceRows = normalizeManualPerformanceSources(performanceHistory, signals)
    .filter((entry) => Boolean(entry.topic));
  const normalizedPerformanceHistory = collapsePerformanceSnapshots(normalizedPerformanceRows).slice(0, 100);
  const banditPolicy = buildBanditPolicy({
    performanceHistory: normalizedPerformanceRows,
    feedback,
    signals,
    allTweets,
    allowedFormats,
    candidateTopics,
    baseline,
    globalPrior: null,
  });
  const soulEvolution = resolveSoulEvolutionState({
    settings,
    versions: soulVersions,
    currentSoulMd: agent.soulMd || '',
  });
  const memory: GenerationMemory = {
    ...buildPersonalizationMemory({
      feedback,
      signals,
      remixPatterns: remixMemory,
      directiveRules: activeDirectiveRules,
      learnings: effectiveLearnings,
      performanceHistory: normalizedPerformanceHistory,
      banditPolicy,
      voiceProfile,
      allTweets,
      baselineLikes: baseline?.avgLikes || 0,
      mentions,
      followerSnapshots,
    }),
    soulEvolution,
  };

  const memoryPrompt = buildPersonalizationMemoryPrompt(memory);
  if (memoryPrompt) {
    voiceProfile.communicationStyle += `\n\n${PERSONALIZATION_MEMORY_PROMPT_HEADER}\n${memoryPrompt}`;
  }

  if (memory.identityConstraints.length > 0) {
    voiceProfile.communicationStyle += `\n\n## IDENTITY CONSTRAINTS\n${memory.identityConstraints.map((item) => `- ${item}`).join('\n')}`;
  }

  if (settings.shitpoastEnabled) {
    voiceProfile.communicationStyle += `\n\n## SHITPOAST STYLE MODE\nWhen a slot is tagged shitpoast, keep the same core beliefs and topics but raise the chaos: sharper, stranger, funnier, more memetic, and less corporate. Do not use slurs, targeted harassment, fabricated facts, or defamatory claims.`;
  }

  const style = {
    lengthMix: settings.lengthMix || DEFAULT_STYLE.lengthMix,
    enabledFormats: settings.enabledFormats || DEFAULT_STYLE.enabledFormats,
    autonomyMode: settings.autonomyMode || DEFAULT_STYLE.autonomyMode,
    trendMixTarget: settings.trendMixTarget ?? DEFAULT_STYLE.trendMixTarget,
    trendTolerance: settings.trendTolerance ?? DEFAULT_STYLE.trendTolerance,
    shitpoastEnabled: settings.shitpoastEnabled ?? DEFAULT_STYLE.shitpoastEnabled,
    exploration: {
      rate: Math.max(0, Math.min(100,
        settings.autonomyMode === 'safe'
          ? Math.min(settings.explorationRate ?? DEFAULT_STYLE.exploration.rate, 20)
          : settings.autonomyMode === 'explore'
            ? Math.max(settings.explorationRate ?? DEFAULT_STYLE.exploration.rate, 45)
            : settings.explorationRate ?? DEFAULT_STYLE.exploration.rate
      )),
      underusedFormats: rankUnderusedFormats(allTweets, allowedFormats),
      underusedTopics: rankUnderusedTopics(allTweets, voiceProfile.topics),
    },
    bias: {
      ...DEFAULT_STYLE.bias,
      momentumTopic: memory.topicsWithMomentum[0] || null,
    },
    banditPolicy,
  };

  const recentPosts = liveTweets
    .slice(0, 15)
    .map((tweet) => tweet.content);

  return {
    voiceProfile,
    learnings: effectiveLearnings,
    settings,
    style,
    memory,
    recentPosts,
    allTweets,
    signals,
    writingGuide,
  };
}
