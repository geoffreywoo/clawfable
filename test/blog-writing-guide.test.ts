import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildProductionVoiceStylePreferences,
  formatBlogWritingGuideForPrompt,
  GEOFFREY_BLOG_RSS_URL,
  getDefaultGeoffreyBlogWritingGuide,
  parseBlogWritingGuideFromRss,
  refreshGeoffreyBlogWritingGuide,
} from '@/lib/blog-writing-guide';
import { buildGenerationContext } from '@/lib/generation-context';
import {
  buildVoiceGuidanceV2,
  V2_IDEA_VOICE_GUIDANCE_BUDGET_CHARS,
  V2_WRITER_VOICE_GUIDANCE_BUDGET_CHARS,
} from '@/lib/generation-v2';
import {
  buildOriginalEditorialContext,
  originalAuthorIdentity,
} from '@/lib/original-editorial-context';
import { selectOriginalProductionVoiceExamples } from '@/lib/original-voice-selection';
import type { SubjectPacket } from '@/lib/subject-packet';
import { buildVoiceCorpusSnapshot } from '@/lib/voice-corpus';
import {
  addAgentToUser,
  addPerformanceEntry,
  createAgent,
  deleteAgent,
  getOrCreateUser,
  resetReadCache,
  updateProtocolSettings,
} from '@/lib/kv-storage';
import {
  getOperatorLearning,
  getOperatorSoul,
  getOperatorWritingGuide,
} from '@/lib/operator-driver';
import { buildLearnings } from '@/lib/performance';
import { formatOperatorOutput, parseCliArgs } from '@/scripts/clawfable';

vi.mock('@anthropic-ai/sdk', () => ({
  default: class AnthropicMock {},
}));

const SAMPLE_RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Geoffrey Woo</title>
    <item>
      <title><![CDATA[create, not chase]]></title>
      <link>https://www.geoffreywoo.com/create-not-chase/</link>
      <pubDate>Fri, 09 Oct 2026 16:33:30 GMT</pubDate>
      <content:encoded><![CDATA[
        <p>as digital execution gets cheaper, scarcity flows to bottlenecks and exceptional people.</p>
        <p>what is possible now that wasn&#x2019;t possible a year ago? most consensus capital is three rounds late.</p>
        <p>We invest at &#x24;10M caps: (i) people flow, (ii) info flow, (iii) physical speed.</p>
      ]]></content:encoded>
    </item>
    <item>
      <title><![CDATA[AI is slop. Humans are sloppier.]]></title>
      <link>https://www.geoffreywoo.com/ai-is-slop-humans-are-sloppier/</link>
      <pubDate>Mon, 20 Oct 2025 01:52:13 GMT</pubDate>
      <content:encoded><![CDATA[
        <p>The average office worker runs on performative paper shuffling. &ldquo;Humans don&rsquo;t hallucinate?&rdquo; Please.</p>
        <p>Go faster. Ship concrete product.</p>
      ]]></content:encoded>
    </item>
  </channel>
</rss>`;

describe('manual style mirroring & geoffreywoo.com blog writing guide', () => {
  const createdAgentIds: string[] = [];

  afterEach(async () => {
    for (const id of createdAgentIds.splice(0)) {
      await deleteAgent(id);
    }
    resetReadCache();
  });

  it('parses Ghost RSS XML with entities and extracts cadence metrics cleanly', () => {
    const guide = parseBlogWritingGuideFromRss(SAMPLE_RSS_XML, {
      now: new Date('2026-12-06T00:00:00.000Z'),
    });

    expect(guide).not.toBeNull();
    expect(guide?.source).toBe('live_rss');
    expect(guide?.essayCount).toBe(2);
    expect(guide?.essays[0]).toMatchObject({
      title: 'create, not chase',
      url: 'https://www.geoffreywoo.com/create-not-chase/',
    });
    expect(guide?.essays[0].excerpt).not.toContain('&#x2019;');
    expect(guide?.essays[0].excerpt).not.toContain('&ldquo;');
    expect(guide?.styleSignature.lowercaseLeadPct).toBeGreaterThan(20);
    expect(guide?.styleSignature.directQuestionRate).toBeGreaterThan(0);
    expect(guide?.styleSignature.usesNumberedFrameworks).toBe(true);
    expect(guide?.styleSignature.usesFirstPersonPlural).toBe(true);
    expect(guide?.styleSignature.avoidsCorporateFiller).toBe(true);

    expect(parseBlogWritingGuideFromRss('<rss><channel></channel></rss>')).toBeNull();
  });

  it('fetches live RSS when available and falls back to curated baseline on errors', async () => {
    const liveMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(GEOFFREY_BLOG_RSS_URL);
      return new Response(SAMPLE_RSS_XML, { status: 200 });
    });

    const liveGuide = await refreshGeoffreyBlogWritingGuide({
      fetchImpl: liveMock as unknown as typeof fetch,
      now: new Date('2026-12-06T00:00:00.000Z'),
    });
    expect(liveGuide.source).toBe('live_rss');
    expect(liveGuide.essayCount).toBe(2);

    const errorMock = vi.fn(async () => new Response('upstream down', { status: 503 }));
    const fallbackOnHttpError = await refreshGeoffreyBlogWritingGuide({
      fetchImpl: errorMock as unknown as typeof fetch,
      now: new Date('2026-12-06T00:00:00.000Z'),
    });
    expect(fallbackOnHttpError.source).toBe('curated_baseline');
    expect(fallbackOnHttpError.essayCount).toBe(getDefaultGeoffreyBlogWritingGuide().essayCount);

    const rejectMock = vi.fn(async () => {
      throw new Error('network timeout');
    });
    const fallbackOnReject = await refreshGeoffreyBlogWritingGuide({
      fetchImpl: rejectMock as unknown as typeof fetch,
    });
    expect(fallbackOnReject.source).toBe('curated_baseline');
  });

  it('mirrors manual-post casing/punctuation habits and injects the writing guide into ideation and writer guidance', async () => {
    resetReadCache();
    const user = await getOrCreateUser('owner-guide-1', 'geoffwoo', 'Geoffrey Woo');
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# Voice\nDirect builder and investor.\n# Topics\n- AI infrastructure\n- startups',
      isConnected: 1,
      xUserId: user.id,
    } as any);
    await addAgentToUser(user.id, agent.id);
    createdAgentIds.push(agent.id);

    await updateProtocolSettings(agent.id, { enabled: true });

    const manualSamples = [
      { id: 'xm-1', topic: 'AI infrastructure', likes: 92, retweets: 18, content: 'inference memory bandwidth matters more than raw flops\n\nmost teams optimize the wrong kernel' },
      { id: 'xm-2', topic: 'startups', likes: 74, retweets: 14, content: 'i would rather back two maniacs moving weekly than a committee debating roadmaps' },
      { id: 'xm-3', topic: 'compute', likes: 68, retweets: 12, content: 'scarcity rotates to physical bottlenecks faster than enterprise buyers update budgets' },
      { id: 'xm-4', topic: 'startups', likes: 81, retweets: 16, content: 'we already see one-person agents replacing entire coordination layers' },
    ];

    for (const sample of manualSamples) {
      await addPerformanceEntry(agent.id, {
        tweetId: '',
        xTweetId: sample.id,
        content: sample.content,
        format: 'hot_take',
        topic: sample.topic,
        postedAt: '2026-11-10T10:00:00.000Z',
        checkedAt: '2026-11-12T10:00:00.000Z',
        likes: sample.likes,
        retweets: sample.retweets,
        replies: 4,
        quotes: 3,
        bookmarks: 11,
        impressions: 3500,
        engagementRate: 2.8,
        wasViral: false,
        source: 'timeline',
        performanceCheckpoint: 'full_24h',
      });
    }

    const learnings = await buildLearnings(agent, { backfillAudienceFeedback: false });
    expect(learnings.blogWritingGuide?.source).toBe('curated_baseline');
    expect(learnings.styleFingerprint?.lowercaseStartPct).toBe(100);
    expect(learnings.styleFingerprint?.firstPersonPct).toBeGreaterThanOrEqual(50);
    expect(learnings.styleFingerprint?.avoidsEmDashes).toBe(true);
    expect(learnings.styleFingerprint?.avoidsHashtags).toBe(true);
    expect(learnings.styleFingerprint?.punctuationSignature).toContain('drops trailing period');
    expect(learnings.styleFingerprint?.avgWordsPerSentence).toBeGreaterThan(5);

    const context = await buildGenerationContext(agent);
    expect(context.writingGuide?.essayCount).toBeGreaterThanOrEqual(10);
    expect(context.voiceProfile.communicationStyle).toContain('## OPERATOR VOICE REFERENCE');
    expect(context.voiceProfile.communicationStyle).toContain('100% of strong manual posts open lowercase');
    expect(context.voiceProfile.communicationStyle).not.toContain('speak directly in first person');
    expect(context.voiceProfile.communicationStyle).toContain('Avoid em-dashes and hashtags');
    expect(context.voiceProfile.communicationStyle).toContain('## LONG-FORM WRITING GUIDE');

    const ideaGuidance = buildVoiceGuidanceV2(context.voiceProfile, {
      budget: V2_IDEA_VOICE_GUIDANCE_BUDGET_CHARS,
      includeRawProse: false,
    });
    expect(ideaGuidance.learnedSections.some((section) => section.heading.startsWith('LONG-FORM WRITING GUIDE'))).toBe(true);
    expect(ideaGuidance.learnedSections.some((section) => section.heading.startsWith('OPERATOR VOICE REFERENCE'))).toBe(false);

    const writerGuidance = buildVoiceGuidanceV2(context.voiceProfile, {
      budget: V2_WRITER_VOICE_GUIDANCE_BUDGET_CHARS,
      includeRawProse: true,
    });
    expect(writerGuidance.learnedSections.some((section) => section.heading.startsWith('LONG-FORM WRITING GUIDE'))).toBe(true);
    expect(writerGuidance.learnedSections.some((section) => section.heading.startsWith('OPERATOR VOICE REFERENCE'))).toBe(true);

    const soul = await getOperatorSoul();
    expect(soul.writingGuide?.siteUrl).toBe('https://www.geoffreywoo.com/');

    const guideResponse = await getOperatorWritingGuide();
    expect(guideResponse.writingGuide?.essayCount).toBeGreaterThanOrEqual(10);
    expect(guideResponse.promptSection).toContain('## LONG-FORM WRITING GUIDE');

    const learning = await getOperatorLearning({});
    expect(learning.writingGuide?.essayCount).toBeGreaterThanOrEqual(10);

    expect(parseCliArgs(['soul', 'guide', '--refresh'])).toMatchObject({
      action: 'soul.guide',
      displayKind: 'soul.guide',
      params: { refresh: true },
    });

    const formattedGuide = formatOperatorOutput('soul.guide', guideResponse, false);
    expect(formattedGuide).toContain('Writing guide (curated_baseline');
    expect(formattedGuide).toContain('purity of craft');

    const promptSection = formatBlogWritingGuideForPrompt(learnings.blogWritingGuide);
    expect(promptSection).toContain('Open cold with the direct thesis');
    expect(promptSection).not.toContain('reflexive performance art');
  });

  it('keeps originalAuthorIdentity stable and builds production OriginalEditorialContext without tripping on LONG-FORM WRITING GUIDE', async () => {
    resetReadCache();
    const user = await getOrCreateUser('owner-guide-2', 'geoffwoo', 'Geoffrey Woo');
    const agent = await createAgent({
      handle: 'geoffwoo',
      name: 'Geoffrey Woo',
      soulMd: '# Voice\nDirect, plainspoken founder voice.\n# Topics\n- AI infrastructure\n- compute',
      isConnected: 1,
      xUserId: user.id,
    } as any);
    await addAgentToUser(user.id, agent.id);
    createdAgentIds.push(agent.id);

    await addPerformanceEntry(agent.id, {
      tweetId: '',
      xTweetId: 'xm-prod-1',
      content: 'memory bandwidth gates real cluster utilization long before peak tops on a spec sheet',
      format: 'hot_take',
      topic: 'compute',
      postedAt: '2026-11-10T10:00:00.000Z',
      checkedAt: '2026-11-12T10:00:00.000Z',
      likes: 88,
      retweets: 19,
      replies: 5,
      quotes: 4,
      bookmarks: 15,
      impressions: 4200,
      engagementRate: 3.1,
      wasViral: false,
      source: 'timeline',
      performanceCheckpoint: 'full_24h',
    });

    await buildLearnings(agent);
    const context = await buildGenerationContext(agent);
    expect(context.voiceProfile.communicationStyle).toContain('## LONG-FORM WRITING GUIDE');

    const subject: SubjectPacket = {
      version: 'subject-packet-1',
      subject: 'HBM packaging lead times',
      sourceIds: ['src-1'],
      supportedFacts: ['CoWoS interposer capacity remains allocated through next quarter.'],
      unverifiedContext: '',
      permittedModes: ['opinion', 'observation', 'factual_claim'],
      observedAt: '2026-11-15T00:00:00.000Z',
      expiresAt: '2026-11-16T00:00:00.000Z',
      interest: { kind: 'research', relevance: 0.9 },
    };

    const ownerGuidance = buildProductionVoiceStylePreferences({
      styleFingerprint: context.learnings?.styleFingerprint,
      writingGuide: context.learnings?.blogWritingGuide,
    });
    expect(ownerGuidance.some((rule) => rule.id === 'learned:blog-writing-guide')).toBe(true);

    const editorialContext = buildOriginalEditorialContext({
      voiceProfile: context.voiceProfile,
      subject,
      contentMode: 'opinion',
      ownerGuidance,
      voiceExamples: [
        {
          id: 'ex-1',
          content: 'scarcity rotates to physical bottlenecks faster than enterprise buyers update budgets',
          provenance: 'operator_composed',
          dispositions: ['diction_anchor'],
        },
      ],
    });
    expect(editorialContext.excludedApplicationSections).toContain('LONG-FORM WRITING GUIDE');
    const baseStylePref = editorialContext.stylePreferences.find((rule) => rule.id === 'soul:style:1');
    expect(baseStylePref?.text).not.toContain('LONG-FORM WRITING GUIDE');

    const identityBefore = originalAuthorIdentity(context.voiceProfile);
    const strippedCommunicationStyle = (context.voiceProfile.communicationStyle || '').replace(/\n*## LONG-FORM WRITING GUIDE[\s\S]*$/, '').trim();
    const identityClean = originalAuthorIdentity({
      ...context.voiceProfile,
      communicationStyle: strippedCommunicationStyle,
    });
    expect(identityBefore).toEqual(identityClean);
  });

  it('retains short punchy lowercase posts, 18+ word media posts, and deliberate trailing ellipsis posts in buildVoiceCorpusSnapshot', () => {
    const mkManual = (id: string, content: string, overrides: Record<string, unknown> = {}) => ({
      tweetId: `tw-${id}`,
      xTweetId: id,
      content,
      format: 'hot_take',
      topic: 'ai',
      postedAt: '2026-11-01T10:00:00.000Z',
      checkedAt: '2026-11-03T10:00:00.000Z',
      likes: 65,
      retweets: 12,
      replies: 4,
      quotes: 2,
      bookmarks: 8,
      impressions: 3200,
      engagementRate: 2.5,
      wasViral: false,
      source: 'manual' as const,
      performanceCheckpoint: 'full_24h' as const,
      ...overrides,
    });

    const history = [
      mkManual('short-openai', "i'd buy openai at 1T all day"),
      mkManual('short-robots', 'we are so early on robots lol'),
      mkManual('ellipsis-short', 'sf is so back. no one is ready...'),
      mkManual(
        'media-long',
        'spent two hours touring a specialty alloy foundry outside cleveland this morning and the backlog alone tells the real industrial story',
        { hasMedia: true },
      ),
    ];

    const tweets = history.map((item) => ({
      id: item.tweetId,
      agentId: 'agent-corpus-regression',
      content: item.content,
      type: 'original' as const,
      status: 'posted' as const,
      format: item.format,
      topic: item.topic,
      xTweetId: item.xTweetId,
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
      deletionReason: null,
      contentProvenance: 'operator_written' as const,
      createdAt: item.postedAt,
    }));

    const snapshot = buildVoiceCorpusSnapshot({
      agentId: 'agent-corpus-regression',
      history,
      tweets,
      postLog: [],
      signals: [],
      curation: { pinnedXTweetIds: [], blockedXTweetIds: [], updatedAt: '2026-11-01T00:00:00.000Z' },
      accountHandle: 'geoffwoo',
      generatedAt: '2026-11-05T00:00:00.000Z',
    });

    for (const id of ['short-openai', 'short-robots', 'ellipsis-short', 'media-long']) {
      const entry = snapshot.entries.find((item) => item.xTweetId === id);
      expect(entry).toBeDefined();
      expect(entry?.exclusionReasons).toEqual([]);
      expect(entry?.dispositions).not.toContain('excluded');
    }
  });

  it('excludes codex_assisted posts from diction_anchor and separates avoidsHashtags / avoidsEmDashes independently', () => {
    const codexPerf = {
      tweetId: 'tw-codex-1',
      xTweetId: 'x-codex-1',
      content: 'custom silicon packaging lead times compress margins long before hyperscaler capex slows down',
      format: 'hot_take',
      topic: 'compute',
      postedAt: '2026-11-02T10:00:00.000Z',
      checkedAt: '2026-11-04T10:00:00.000Z',
      likes: 120,
      retweets: 30,
      replies: 8,
      quotes: 5,
      bookmarks: 20,
      impressions: 8000,
      engagementRate: 3.1,
      wasViral: true,
      source: 'manual' as const,
      performanceCheckpoint: 'full_24h' as const,
    };
    const ownerPerf = {
      ...codexPerf,
      tweetId: 'tw-owner-1',
      xTweetId: 'x-owner-1',
      content: 'we tested the prototype units on our bench all weekend and shipped firmware on sunday night',
      topic: 'hardware',
    };

    const codexTweet = {
      id: 'tw-codex-1',
      agentId: 'agent-codex-voice',
      content: codexPerf.content,
      type: 'original' as const,
      status: 'posted' as const,
      format: 'hot_take',
      topic: 'compute',
      xTweetId: 'x-codex-1',
      quoteTweetId: null,
      quoteTweetAuthor: null,
      scheduledAt: null,
      deletionReason: null,
      contentProvenance: 'operator_written' as const,
      authorshipOrigin: 'codex_assisted' as const,
      createdAt: codexPerf.postedAt,
    };
    const ownerTweet = {
      ...codexTweet,
      id: 'tw-owner-1',
      content: ownerPerf.content,
      topic: 'hardware',
      xTweetId: 'x-owner-1',
      authorshipOrigin: 'owner' as const,
    };

    const snapshot = buildVoiceCorpusSnapshot({
      agentId: 'agent-codex-voice',
      history: [codexPerf, ownerPerf],
      tweets: [codexTweet, ownerTweet],
      postLog: [],
      signals: [],
      curation: { pinnedXTweetIds: ['x-codex-1'], blockedXTweetIds: [], updatedAt: '2026-11-04T00:00:00.000Z' },
      accountHandle: 'geoffwoo',
      generatedAt: '2026-11-05T00:00:00.000Z',
    });

    const codexEntry = snapshot.entries.find((entry) => entry.xTweetId === 'x-codex-1');
    const ownerEntry = snapshot.entries.find((entry) => entry.xTweetId === 'x-owner-1');
    expect(codexEntry?.provenance).toBe('codex_assisted');
    expect(codexEntry?.dispositions).toEqual(['mechanics_only', 'topic_signal']);
    expect(codexEntry?.dispositions).not.toContain('diction_anchor');
    expect(ownerEntry?.provenance).toBe('operator_composed');
    expect(ownerEntry?.dispositions).toContain('diction_anchor');

    const selectedProduction = selectOriginalProductionVoiceExamples({
      agentId: 'agent-codex-voice',
      references: [
        {
          ...codexPerf,
          authorshipProvenance: codexEntry!.provenance,
          voiceCorpusDispositions: codexEntry!.dispositions,
        },
        {
          ...ownerPerf,
          authorshipProvenance: ownerEntry!.provenance,
          voiceCorpusDispositions: ownerEntry!.dispositions,
        },
      ],
      tweets: [codexTweet, ownerTweet],
      drafts: [],
      subjectTexts: ['custom silicon packaging hardware bench firmware'],
    });
    expect(selectedProduction.some((entry) => entry.id === 'x-codex-1')).toBe(false);
    expect(selectedProduction.some((entry) => entry.id === 'x-owner-1')).toBe(true);

    const customGuide = {
      ...getDefaultGeoffreyBlogWritingGuide(),
      essayCount: 7,
      styleSignature: {
        ...getDefaultGeoffreyBlogWritingGuide().styleSignature,
        avgSentenceWords: 11.4,
      },
      craftPrinciples: ['Lead with an falsifiable hardware bottleneck.', 'Keep names and units visible.', 'Skip warm-up intros.'],
      cadenceNotes: ['Cut adjectives before verbs.', 'Vary paragraph beats.'],
    };

    const baseFingerprint = {
      avgLength: 145,
      shortPct: 68,
      mediumPct: 24,
      longPct: 8,
      questionRatio: 20,
      usesLineBreaks: true,
      usesEmojis: false,
      usesNumbers: true,
      topHooks: ['contrarian'],
      topTones: ['direct'],
      antiPatterns: [],
      updatedAt: '2026-11-05T00:00:00.000Z',
    };

    const hashtagsOnly = buildProductionVoiceStylePreferences({
      styleFingerprint: {
        ...baseFingerprint,
        avoidsHashtags: true,
        avoidsEmDashes: false,
      },
      writingGuide: customGuide,
    });
    const styleRuleHashtagsOnly = hashtagsOnly.find((rule) => rule.id === 'learned:manual-style-fingerprint')?.text || '';
    expect(styleRuleHashtagsOnly).toContain('avoid hashtags');
    expect(styleRuleHashtagsOnly).not.toContain('avoid em-dashes');

    const emDashesOnly = buildProductionVoiceStylePreferences({
      styleFingerprint: {
        ...baseFingerprint,
        avoidsHashtags: false,
        avoidsEmDashes: true,
      },
      writingGuide: customGuide,
    });
    const styleRuleEmDashesOnly = emDashesOnly.find((rule) => rule.id === 'learned:manual-style-fingerprint')?.text || '';
    expect(styleRuleEmDashesOnly).toContain('avoid em-dashes');
    expect(styleRuleEmDashesOnly).not.toContain('avoid hashtags');
    expect(styleRuleEmDashesOnly).toContain('under 200 chars');
    expect(styleRuleEmDashesOnly).not.toContain('—');
    expect(styleRuleHashtagsOnly).toContain('under 200 chars');
    expect(styleRuleHashtagsOnly).not.toContain('—');

    const guideRule = hashtagsOnly.find((rule) => rule.id === 'learned:blog-writing-guide')?.text || '';
    expect(guideRule).toContain('7 essays');
    expect(guideRule).toContain('11.4 avg words/sentence');
    expect(guideRule).toContain('Lead with an falsifiable hardware bottleneck.');
    expect(guideRule).toContain('Cut adjectives before verbs.');
  });
});
