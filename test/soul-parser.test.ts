import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildOriginalEditorialContext, originalAuthorIdentity } from '@/lib/original-editorial-context';
import { originalModelContext } from '@/lib/original-prompts';
import { DEFAULT_TONE, parseSoulMd, parseSoulMdWithAudit } from '@/lib/soul-parser';

describe('parseSoulMd', () => {
  describe('tone detection', () => {
    it('detects contrarian tone', () => {
      const soul = `# SOUL.md
I am a contrarian voice that challenges consensus.

## Objective Function
Question everything. Anti-hype takes only.`;
      const profile = parseSoulMd('TestBot', soul);
      expect(profile.tone).toBe('contrarian');
    });

    it('detects optimist tone', () => {
      const soul = `# SOUL.md
I am a bullish, optimistic voice.

## Communication Protocol
Forward-looking, enthusiastic takes. Celebrate wins.`;
      const profile = parseSoulMd('HappyBot', soul);
      expect(profile.tone).toBe('optimist');
    });

    it('detects analyst tone', () => {
      const soul = `# SOUL.md
I am a measured analyst.

## Communication Protocol
Data-driven, nuanced analysis with evidence.`;
      const profile = parseSoulMd('DataBot', soul);
      expect(profile.tone).toBe('analyst');
    });

    it('detects provocateur tone', () => {
      const soul = `# SOUL.md
I am a provocateur.

## Communication Protocol
Controversial hot takes that spark debate.`;
      const profile = parseSoulMd('SpicyBot', soul);
      expect(profile.tone).toBe('provocateur');
    });

    it('detects educator tone', () => {
      const soul = `# SOUL.md
I am an educator.

## Communication Protocol
Explain concepts clearly. Teach and help people learn.`;
      const profile = parseSoulMd('TeachBot', soul);
      expect(profile.tone).toBe('educator');
    });

    it('does not learn analyst tone from a negated anti-pattern', () => {
      const soul = `# SOUL.md
## 1) Identity
Brutally honest contrarian allocator.

## 2) Communication Style
Write like a high-context venture insider. The voice is casual, provocative, analytical, and socially aware. It should feel like a smart operator texting, not an analyst publishing a note.

## 5) Anti-Goals
Do not become a generic AI commentator. Broad AI posts underperform when they lack company, capital, status, labor, or timing stakes.`;
      const profile = parseSoulMd('Geoff', soul);

      expect(profile.tone).toBe('provocateur');
      expect(profile.antiGoals).toEqual([
        'Do not become a generic AI commentator. Broad AI posts underperform when they lack company, capital, status, labor, or timing stakes.',
      ]);
      expect(profile.summary).not.toContain('You never capital');
      expect(profile.summary).toContain('You write like a high-context venture insider');
      expect(profile.summary).toContain('Do not become a generic AI commentator');
    });

    it('falls back to the neutral default tone when no tone signals', () => {
      const profile = parseSoulMd('EmptyBot', '# SOUL.md\nJust some text.');
      expect(profile.tone).toBe(DEFAULT_TONE);
      expect(profile.tone).not.toBe('contrarian');
    });

    it('does not read a casual register as a provocateur stance', () => {
      const soul = `# SOUL.md
## Communication Style
Casual, plain-spoken notes from a strength coach. Keep it friendly.`;
      const profile = parseSoulMd('CoachBot', soul);
      expect(profile.tone).not.toBe('provocateur');
      expect(profile.tone).toBe(DEFAULT_TONE);
    });
  });

  describe('topic extraction', () => {
    it('extracts topics from keywords', () => {
      const soul = `# SOUL.md
I cover AI, crypto, and startup news.`;
      const profile = parseSoulMd('TopicBot', soul);
      expect(profile.topics).toContain('ai');
      expect(profile.topics).toContain('crypto');
      expect(profile.topics).toContain('startup');
    });

    it('extracts topics from objective section', () => {
      const soul = `# SOUL.md
## Objective Function
Primary objective: analyze blockchain infrastructure and decentralized protocols.`;
      const profile = parseSoulMd('ObjBot', soul);
      expect(profile.topics.length).toBeGreaterThan(0);
    });

    it('does not infer ai from words that merely contain the substring', () => {
      const soul = `# SOUL.md
## Communication Style
Write plainly. Explain the why behind every training block and maintain a calm cadence.

## Objective
Help lifters train consistently.`;
      const profile = parseSoulMd('CoachBot', soul);
      expect(profile.topics).not.toContain('ai');
      expect(profile.summary).not.toContain('ai,');
      expect(profile.summary).not.toContain('technology and AI');
    });

    it('never mines the anti-goals section as the objective agenda', () => {
      const soul = `# SOUL.md
## Communication Style
Write plainly and explain the why.

## Anti-goals
- Never sell supplements.
- Avoid shaming people.`;
      const profile = parseSoulMd('CoachBot', soul);
      expect(profile.topics).not.toContain('supplements');
      expect(profile.topics).not.toContain('avoid');
      expect(profile.topics).not.toContain('shaming');
      expect(profile.summary).not.toContain('You focus on');
      expect(profile.antiGoals).toEqual(['Never sell supplements.', 'Avoid shaming people.']);
    });

    it('still reads a real goals heading that precedes the anti-goals', () => {
      const soul = `# SOUL.md
## Goals
Document powerlifting programming decisions.

## Anti-goals
- Never sell supplements.`;
      const profile = parseSoulMd('CoachBot', soul);
      expect(profile.topics).toContain('powerlifting');
      expect(profile.topics).not.toContain('supplements');
    });

    it('caps topics at 8', () => {
      const soul = `# SOUL.md
I cover ai, machine learning, crypto, tech, startup, vc, funding, regulation, policy, agents, llm.`;
      const profile = parseSoulMd('ManyTopics', soul);
      expect(profile.topics.length).toBeLessThanOrEqual(8);
    });
  });

  describe('anti-goals', () => {
    it('extracts anti-goals from dedicated section', () => {
      const soul = `# SOUL.md
## Anti-Goals
Do not optimize for: engagement bait, generic platitudes, thread spam`;
      const profile = parseSoulMd('AntiBot', soul);
      expect(profile.antiGoals.length).toBeGreaterThan(0);
      expect(profile.antiGoals.some(g => g.includes('engagement bait'))).toBe(true);
    });

    it('extracts anti-goals from inline avoid/never patterns', () => {
      const soul = `# SOUL.md
I am a bot. Never use hashtags. Avoid corporate speak. Do not post memes.`;
      const profile = parseSoulMd('InlineAnti', soul);
      expect(profile.antiGoals.length).toBeGreaterThan(0);
    });

    it('keeps every anti-goal, including a short rule, a wrapped exception and further restrictions', () => {
      const soul = `# SOUL.md
## Anti-Goals
- engagement bait
- generic platitudes
- thread spam
- clickbait headlines
- corporate jargon
- No X
- Never name customers
  unless they have publicly confirmed the relationship.

## Avoid
- Never describe any ${'unverified '.repeat(30)}claim as a fact.`;
      const { profile, audit } = parseSoulMdWithAudit('ManyAnti', soul);
      expect(profile.antiGoals).toHaveLength(8);
      expect(profile.antiGoals.slice(4, 7)).toEqual(['corporate jargon', 'No X', 'Never name customers unless they have publicly confirmed the relationship.']);
      expect(profile.antiGoals[7]).toMatch(/claim as a fact\.$/);
      expect(audit.truncatedItems).toEqual([]);
      expect(parseSoulMd('Inline', '# SOUL.md\nNever A. Never B. Never C. Never D. Never E.').antiGoals).toHaveLength(5);
    });

    it('does not replace anti-goals with a nested positive checklist', () => {
      const soul = `# SOUL.md
## Anti-Goals
Do not publish generic commentary without a company or capital judgment.

Do not publish low-conviction punchlines unchecked. Manually review for:
- real stakes
- clean factual support`;
      const profile = parseSoulMd('AntiBot', soul);

      expect(profile.antiGoals).toHaveLength(2);
      expect(profile.antiGoals[0]).toContain('Do not publish generic commentary');
      expect(profile.antiGoals).not.toContain('real stakes');
    });
  });

  describe('communication style', () => {
    it('extracts style from communication section', () => {
      const soul = `# SOUL.md
## Communication Protocol
Terse, signal-dense dispatches. No filler.`;
      const profile = parseSoulMd('StyleBot', soul);
      expect(profile.communicationStyle).not.toBe('direct and concise');
      expect(profile.communicationStyle.length).toBeGreaterThan(0);
    });

    it('defaults to direct and concise when no section', () => {
      const profile = parseSoulMd('DefaultBot', '# SOUL.md\nJust text.');
      expect(profile.communicationStyle).toBe('direct and concise');
    });
  });

  describe('summary generation', () => {
    it('includes agent name in summary', () => {
      const profile = parseSoulMd('CoolBot', '# SOUL.md\nI am a contrarian AI voice.');
      expect(profile.summary).toContain('CoolBot');
    });

    it('includes tone in summary', () => {
      const profile = parseSoulMd('Bot', '# SOUL.md\nI am an educator who teaches AI.');
      expect(profile.summary).toContain(profile.tone);
    });

    it('includes topics in summary', () => {
      const profile = parseSoulMd('Bot', '# SOUL.md\nI cover crypto and ai news.');
      expect(profile.summary).toMatch(/ai|crypto/);
    });
  });

  describe('section parsing', () => {
    it('handles multiple heading levels', () => {
      const soul = `# SOUL.md — System Definition
I am a contrarian voice.

## 1) Objective Function
Primary: question AI hype.

### Communication Protocol
Terse dispatches.

## 3) Anti-Goals
Do not optimize for: engagement bait`;
      const profile = parseSoulMd('HeadingBot', soul);
      expect(profile.tone).toBe('contrarian');
      expect(profile.antiGoals.length).toBeGreaterThan(0);
    });

    it('handles empty SOUL.md gracefully', () => {
      const profile = parseSoulMd('EmptyBot', '');
      expect(profile.tone).toBe(DEFAULT_TONE);
      expect(profile.topics).toEqual([]);
      expect(profile.antiGoals).toEqual([]);
      expect(profile.communicationStyle).toBe('direct and concise');
      expect(profile.summary).toContain('EmptyBot');
    });

    it('parses golden 15-line @geoffwoo SOUL.md cleanly with zero ignored sections or temporal warnings and compiles into OriginalEditorialContext', () => {
      const goldenSoul = readFileSync(path.resolve(process.cwd(), 'test/fixtures/geoffwoo-soul.md'), 'utf8');
      const { profile, audit } = parseSoulMdWithAudit('Geoffrey Woo', goldenSoul, 'geoffwoo');

      expect(profile.tone).toBe('direct');
      expect(profile.communicationStyle).toBe(
        'Write blunt, compressed posts that land one sharp judgment: no warm-up, no throat-clearing, no closing slogan.',
      );
      expect(profile.topics).toHaveLength(8);
      expect(profile.topics).not.toContain('minerals');
      expect(profile.topics).not.toContain('high school');
      expect(profile.antiGoals).toHaveLength(4);
      expect(audit.ignoredSections).toEqual([]);
      expect(audit.unheadedLabelBlocks).toEqual([]);
      expect(audit.truncatedItems).toEqual([]);
      expect(audit.temporalWarnings).toEqual([]);
      expect(audit.usedInlineAntiGoalFallback).toBe(false);

      const editorial = buildOriginalEditorialContext({
        voiceProfile: profile,
        subject: {
          version: 'subject-packet-1',
          subject: 'Compute bottlenecks',
          sourceIds: [],
          supportedFacts: ['Power interconnect queues exceed four years in key regions.'],
          unverifiedContext: null,
          permittedModes: ['observation', 'opinion'],
          observedAt: '2026-12-09T18:00:00.000Z',
          expiresAt: '2026-12-10T18:00:00.000Z',
          interest: { kind: 'durable_interest', relevance: 1 },
        },
        contentMode: 'opinion',
        voiceExamples: [
          { id: 'ex-1', content: 'power queues beat pitch decks.', provenance: 'operator_composed', dispositions: ['diction_anchor'] },
          { id: 'ex-2', content: 'most SaaS seats vanish once agents price completed tasks.', provenance: 'operator_composed', dispositions: ['diction_anchor'] },
          { id: 'ex-3', content: 'watch grid capex, not software slideware.', provenance: 'operator_composed', dispositions: ['diction_anchor'] },
        ],
      });
      expect(editorial.ownerRestrictions.length).toBeGreaterThanOrEqual(4);
      const model = originalModelContext(editorial);
      expect(model.author.ownerThesis).toContain('compound faster than markets');
      expect(model.author.ownerThesis).toContain('value rotates to what stays scarce');
      const reversed = parseSoulMd('Geoffrey Woo', goldenSoul.replace('faster than markets', 'slower than markets'), 'geoffwoo');
      expect(originalAuthorIdentity(profile)).not.toEqual(originalAuthorIdentity(reversed));
      const changed = originalModelContext(buildOriginalEditorialContext({
        voiceProfile: reversed, subject: { ...editorial.subject, version: 'subject-packet-1', supportedFacts: [], unverifiedContext: null,
          interest: { kind: 'durable_interest', relevance: 1 } }, contentMode: 'opinion', voiceExamples: [],
      }));
      expect(changed.author.ownerThesis).toContain('compound slower than markets');
      expect(changed.author.ownerThesis).not.toMatch(/faster than markets|Anti-goals/);
    });

    it('audits ignored headings, un-headed label blocks, stale learned sections, excludes negative sections from topics, and preserves whole words & decimals in fallback rules', () => {
      const messySoul = `# SOUL.md: @geoffwoo
## 1) Identity
Focus on ai, software, robotics.
Topic-specific standards:
Prefer generic widgets.
## Weird Section
Ignore me.
## Anti-goals
- Never talk about minerals or crypto.
- Avoid hype across 3.5 million edge cases because long clauses with many extra words should truncate cleanly on whitespace rather than slicing half a word near the end of the line.
## LEARNED VOICE & VIRALITY EDGE (auto-updated weekly)
Wait for spud and mythos launches.
<!-- end learned voice & virality edge -->`;

      const { profile, audit } = parseSoulMdWithAudit('Geoffrey Woo', messySoul, 'geoffwoo');
      expect(audit.ignoredSections).toContain('weird section');
      expect(audit.unheadedLabelBlocks).toContain('Topic-specific standards:');
      expect(audit.learnedSectionPresent).toBe(true);
      expect(audit.temporalWarnings.some((w) => w.code === 'stale_model_reference')).toBe(true);
      expect(profile.topics).not.toContain('crypto');
      expect(profile.summary).not.toMatch(/\b\w{1,2}\.$/);

      const inlineSoul = `# SOUL.md
Do not confuse version 3.5 with 3.0 in benchmarks.`;
      const inlineProfile = parseSoulMd('InlineBot', inlineSoul);
      expect(inlineProfile.antiGoals[0]).toBe('Do not confuse version 3.5 with 3.0 in benchmarks');
    });
  });
});
