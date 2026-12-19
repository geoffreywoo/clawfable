import { describe, expect, it } from 'vitest';
import { corpusVoiceReferenceRows, attestedUnclassifiedDictionIds, selectOriginalProductionVoiceExamples } from '@/lib/original-voice-selection';
import { buildVoiceCorpusSnapshot } from '@/lib/voice-corpus';
import type { DraftCandidate, Tweet, TweetPerformance } from '@/lib/types';

const reference = (id: string, topic: string, content: string, extra: Partial<TweetPerformance> = {}): TweetPerformance => ({
  xTweetId: id, topic, content, source: 'timeline', authorshipProvenance: 'timeline_unmatched',
  voiceCorpusDispositions: ['diction_anchor'], ...extra,
} as TweetPerformance);
const attestation = { id: 'authorship', agentId: 'account', scope: 'posts_published_outside_clawfable' as const,
  source: 'explicit_owner_statement' as const, statement: 'I write my outside posts.', recordedAt: '2026-01-01T00:00:00Z' };
function fixture() {
  // A ten-reference bank with the same prefix/starvation shape as the audited
  // account, using synthetic copy rather than caching the owner's samples.
  const references = [
    reference('vc-1', 'startups', 'founder updates are useful when they contain the actual bad news'),
    reference('vc-2', 'investing', 'i bought more memory stocks but did not have the courage to swing big'),
    reference('vc-3', 'startups', 'would an investor take this meeting without a deck?'),
    reference('vc-4', 'investing', 'capital is patient until the next fundraise'),
    reference('vc-5', 'startups', 'a board meeting.\n\na bad month.\n\nwrite the difficult email first.'),
    reference('vc-6', 'investing', 'a 10% stake gets expensive when nobody asks about dilution'),
    reference('ai-1', 'AI', 'did anyone get more utility out of the new model?'),
    reference('ai-2', 'AI', 'ai will rule the world through human shells'),
    reference('ai-3', 'AI', 'i want to run the inference job while i am asleep'),
    reference('life-1', 'personal', 'coffee outside. walking home. no speeches.'),
  ];
  return { agentId: 'account', references, tweets: [] as Tweet[], drafts: [] as DraftCandidate[], attestation, subjectTexts: ['AI', 'inference model releases'] };
}

describe('production authored voice selection', () => {
  it('can promote a measured owner example without admitting held-out or mismatched copy', () => {
    const f = fixture();
    const initial = selectOriginalProductionVoiceExamples(f);
    const outside = f.references.find(r => !initial.some(e => e.id === r.xTweetId))!;
    const prefer = (text: string) => selectOriginalProductionVoiceExamples({
      ...f, audienceWinners: new Map([[outside.xTweetId, text]]),
    });
    expect(prefer(outside.content)).toContainEqual(expect.objectContaining({ id: outside.xTweetId }));
    expect(prefer('unrelated copy')).toEqual(initial);
    outside.experimentHoldout = true;
    expect(prefer(outside.content).map(e => e.id)).not.toContain(outside.xTweetId);
  });

  it('admits complete attested external prose with no generated, copied or evaluation lineage', () => {
    const f = fixture();
    const original = { ...f.references[0], isTextComplete: true, voiceCorpusDispositions: [], topic: 'general', format: 'unknown' };
    const forbidden = [
      { hasMedia: true }, { isTextComplete: false }, { isTextComplete: undefined }, { referencedTweetId: 'quoted' },
      { tweetId: 'managed' }, { source: 'autopilot' }, { copied: true }, { experimentHoldout: true },
      { reservedForEvaluation: true }, { draftExperimentId: 'experiment' }, { agentId: 'foreign' },
      { content: 'QT @other this is a quote' }, { content: 'Retained generated candidate text.' },
    ];
    const references = [original, ...forbidden.map((extra, i) => ({
      ...original, xTweetId: String(i), content: `Different source text ${i}`, ...extra,
    } as TweetPerformance))];
    const input = { ...f, references, drafts: [{ content: 'Retained generated candidate text.' } as DraftCandidate] };
    const ids = new Set(references.map(row => row.xTweetId));
    expect([...attestedUnclassifiedDictionIds(input, ids, references)]).toEqual([original.xTweetId]);
    const historicalHoldout = { ...original, experimentHoldout: true };
    expect(attestedUnclassifiedDictionIds(input, ids, [...references, historicalHoldout]).size).toBe(0);
    expect(attestedUnclassifiedDictionIds({ ...input, attestation: null }, ids, references).size).toBe(0);
    expect(attestedUnclassifiedDictionIds({ ...input, attestation: { ...attestation, agentId: 'foreign' } }, ids, references).size).toBe(0);
  });

  it('replaces the static first three with subject-register examples and varied authored shapes', () => {
    const f = fixture(), before = structuredClone(f), ai = selectOriginalProductionVoiceExamples(f);
    const vc = selectOriginalProductionVoiceExamples({ ...f, subjectTexts: ['startups', 'venture investing and board meetings'] });
    expect(ai).toHaveLength(6); expect(vc).toHaveLength(6);
    expect(ai.slice(0, 2).every(row => row.id.startsWith('ai-'))).toBe(true);
    expect(vc.slice(0, 2).every(row => row.id.startsWith('vc-'))).toBe(true);
    expect(ai.map(row => row.id)).not.toEqual(f.references.slice(0, 3).map(row => row.xTweetId));
    expect(ai.map(row => row.id)).not.toEqual(vc.map(row => row.id));
    expect(new Set(ai.map(row => row.id)).size).toBe(6);
    expect(ai.some(row => row.content.includes('?'))).toBe(true);
    expect(ai.some(row => !row.content.includes('?'))).toBe(true);
    for (const selected of [...ai, ...vc]) {
      expect(selected.content).toBe(f.references.find(row => row.xTweetId === selected.id)!.content);
      expect(selected.authorshipAttestationId).toBe(attestation.id);
      expect(['subject_register', 'cross_topic_diction', 'authored_range']).toContain(selected.selectionReason);
    }
    expect(f).toEqual(before);
  });

  it('filters all trust/whole-text exclusions before filling prompt slots', () => {
    const f = fixture(), bad = [
      reference('generated', 'AI', 'generated text', { authorshipProvenance: 'known_clawfable_generated' }),
      reference('unknown', 'AI', 'unknown text', { authorshipProvenance: 'unknown' }),
      reference('mechanics', 'AI', 'mechanics text', { voiceCorpusDispositions: ['diction_anchor', 'mechanics_only'] }),
      reference('negative', 'AI', 'negative text', { voiceCorpusDispositions: ['diction_anchor', 'negative'] }),
      reference('excluded', 'AI', 'excluded text', { voiceCorpusDispositions: ['diction_anchor', 'excluded'] }),
      reference('nonanchor', 'AI', 'nonanchor text', { voiceCorpusDispositions: ['topic_signal'] }),
      reference('long', 'AI', 'x'.repeat(801)),
      reference('incomplete', 'AI', 'incomplete text', { isTextComplete: false }),
      reference('reply', 'AI', 'reply text', { referenceType: 'replied_to' }),
      reference('autopilot', 'AI', 'autopilot text', { source: 'autopilot' }),
      reference('copied', 'AI', 'copied text', { copied: true } as any),
      reference('heldout', 'AI', 'heldout text', { reservedForEvaluation: true } as any),
      reference('holdout', 'AI', 'holdout text', { holdout: true } as any),
      reference('foreign', 'AI', 'foreign text', { agentId: 'foreign' } as any),
      reference('app-linked', 'AI', 'missing app row text', { tweetId: 'missing-app-row' }),
      reference('experiment', 'AI', 'experiment text', { draftExperimentId: 'experiment' }),
      reference('batch', 'AI', 'batch text', { experimentBatchId: 'batch' }),
    ];
    const selected = selectOriginalProductionVoiceExamples({ ...f, references: [...bad, ...f.references] });
    expect(selected).toEqual(selectOriginalProductionVoiceExamples(f));
    expect(selected.every(row => !bad.some(b => b.xTweetId === row.id))).toBe(true);
  });

  it.each([
    null,
    { ...attestation, agentId: 'foreign' },
    { ...attestation, scope: 'other' },
    { ...attestation, source: 'inferred' },
    { ...attestation, id: ' ' },
  ])('does not promote unmatched timeline copy with invalid attestation %s', invalid => {
    const f = fixture();
    expect(selectOriginalProductionVoiceExamples({ ...f, attestation: invalid as any })).toEqual([]);
  });

  it('allows only an exact explicitly composed manual app match with no generated lineage', () => {
    const f = fixture();
    const manual = reference('manual', 'AI', 'the little model surprised me. try the boring task first.', { source: 'manual', authorshipProvenance: 'operator_composed' });
    const tweet = { id: 'app-manual', agentId: f.agentId, type: 'original', xTweetId: manual.xTweetId, content: manual.content, status: 'posted', contentProvenance: 'operator_written' } as Tweet;
    const options = { ...f, references: [manual], tweets: [tweet], attestation: null };
    expect(selectOriginalProductionVoiceExamples(options).map(row => row.id)).toEqual(['manual']);
    expect(selectOriginalProductionVoiceExamples({ ...options, tweets: [{ ...tweet, contentProvenance: null }] }).map(row => row.id)).toEqual(['manual']);
    for (const extra of [
      { generationModel: 'model' }, { generationProvider: 'openai' }, { pipelineVersion: 'v2' }, { contentProvenance: 'generated_v2' },
      { generationRunId: 'run' }, { candidateScore: 0 }, { judgeScore: 0 }, { sourceLane: 'manual_core_exploit' }, { draftCandidateId: 'draft' },
      { generationIdempotencyKey: 'key' }, { agentId: 'foreign' }, { xTweetId: 'other-id' }, { contentProvenance: 'historical_v1' },
      { parentTweetId: 'parent' }, { parentIdeaId: 'parent-idea' }, { draftExperimentId: 'experiment' }, { experimentBatchId: 'batch' },
    ]) expect(selectOriginalProductionVoiceExamples({ ...options, tweets: [{ ...tweet, ...extra } as Tweet] })).toEqual([]);
    expect(selectOriginalProductionVoiceExamples({ ...options, tweets: [tweet, { ...tweet, id: 'generated-conflict', generationModel: 'model' }] })).toEqual([]);
    expect(selectOriginalProductionVoiceExamples({ ...options, tweets: [{ ...tweet, content: 'Different or partial generated copy.', generationModel: 'model' }] })).toEqual([]);
    expect(selectOriginalProductionVoiceExamples({ ...options, drafts: [{ id: 'draft', content: manual.content } as DraftCandidate] })).toEqual([]);
    expect(selectOriginalProductionVoiceExamples({ ...options, references: [{ ...manual, authorshipProvenance: 'timeline_unmatched' }] })).toEqual([]);
    expect(selectOriginalProductionVoiceExamples({ ...options, references: [manual, { ...manual, authorshipProvenance: 'known_clawfable_generated' }] })).toEqual([]);
    for (const denial of [{ copied: true }, { reservedForEvaluation: true }, { holdout: true }, { experimentHoldout: true }]) {
      expect(selectOriginalProductionVoiceExamples({ ...options, references: [manual, { ...manual, ...denial } as any] })).toEqual([]);
    }
  });

  it('deduplicates exact IDs and normalized authored text without truncation', () => {
    const f = fixture();
    const selected = selectOriginalProductionVoiceExamples({ ...f, references: [
      ...f.references, { ...f.references[6] }, { ...f.references[6], xTweetId: 'duplicate-copy', content: `  ${f.references[6].content.toUpperCase()}  ` },
    ] });
    expect(selected).toEqual(selectOriginalProductionVoiceExamples(f));
  });

  it('retains a verified manual correction across the metrics join without clearing contrary lineage', () => {
    const f = fixture();
    const human = reference('manual-x', 'AI', 'the electric bill for a night shift fits on the back of a receipt.', {
      source: 'manual', authorshipProvenance: 'operator_composed', tweetId: 'app-manual', format: 'hot_take',
      postedAt: '2026-12-01T10:00:00Z', checkedAt: '2026-12-03T10:00:00Z', likes: 10, retweets: 2, replies: 0,
    });
    const app = { id: human.tweetId, agentId: f.agentId, xTweetId: human.xTweetId, content: human.content,
      type: 'original', status: 'posted', contentProvenance: 'operator_written' } as Tweet;
    const checkpoint = { ...human, source: 'autopilot' as const, authorshipProvenance: undefined };
    const snapshot = { ...buildVoiceCorpusSnapshot({ agentId: f.agentId, history: [human], rawHistory: [checkpoint],
      tweets: [app], signals: [], postLog: [], curation: { pinnedXTweetIds: [], blockedXTweetIds: [], updatedAt: human.checkedAt } }), active: true };
    const select = (history: TweetPerformance[], tweets: Tweet[], corpus = snapshot, fallback: TweetPerformance[] = []) =>
      selectOriginalProductionVoiceExamples({ ...f, references: corpusVoiceReferenceRows(corpus, history, fallback),
        tweets, attestation: null }).map(row => row.id);
    expect(select([checkpoint], [app])).toEqual([human.xTweetId]);
    const older = { ...snapshot, entries: [{ ...snapshot.entries[0], source: undefined }] };
    expect(select([checkpoint], [app], older, [human])).toEqual([human.xTweetId]);
    expect(select([checkpoint], [app], older)).toEqual([]);
    expect(select([checkpoint], [])).toEqual([]);
    expect(select([checkpoint], [{ ...app, generationModel: 'generated' }])).toEqual([]);
    for (const conflict of [{ content: 'an unrelated checkpoint' }, { tweetId: 'other-app' },
      { experimentHoldout: true }, { authorshipProvenance: 'known_clawfable_generated' as const }]) {
      expect(select([checkpoint, { ...checkpoint, ...conflict }], [app])).toEqual([]);
    }
  });
});

it('uses the full corpus and reproducibly fills two breakout, two matched and two cross-topic slots', () => {
  const source = fixture();
  const rows = Array.from({ length: 36 }, (_, i) => {
    const topic = i % 3 === 0 ? 'AI' : 'health';
    const opening = i % 4 === 0 ? "i'd keep" : 'keep';
    let content = opening + ' the receipt for experiment ' + i + '. ' + 'the deadline was longer than the time it took the office to send a revised estimate.';
    if (i === 22) content = 'if the cook walked out, i would order in.';
    if (i === 23) content = 'electric kettles forgive a late lunch.';
    return reference('r' + i, topic, content, { likes: i === 35 ? 150_000 : i < 4 ? 9000 : 10, retweets: 1,
      authorshipProvenance: 'attested_owner_external', checkedAt: i === 35 ? '2026-12-01T10:10:00Z' : '2026-12-07T10:00:00Z',
      postedAt: '2026-12-01T10:00:00Z' });
  });
  const snapshot = { active: true, entries: rows.map(row => ({ ...row, dispositions: ['diction_anchor'], provenance: row.authorshipProvenance })) } as any;
  const references = corpusVoiceReferenceRows(snapshot, rows, rows.slice(0, 3));
  const select = (seedRotationKey: string) => selectOriginalProductionVoiceExamples({ ...source, references, seedRotationKey });
  const selection = select('run:a');
  expect(selection).toHaveLength(6);
  expect(select('run:a')).toEqual(selection);
  expect(select('run:b')).not.toEqual(selection);
  expect(selection.map(row => row.selectionReason)).toEqual(['breakout','breakout','subject_register','subject_register','cross_topic_diction','cross_topic_diction']);
  expect(selection.slice(0, 2).every(row => Number(row.id.slice(1)) < 4)).toBe(true);
  expect(selection.filter(row => /^i\b/i.test(row.content)).length).toBeLessThanOrEqual(2);
  expect(selection.map(row => row.id)).toContain('r23');
  expect(selection.filter(row => row.selectionReason === 'subject_register').every(row => row.topic === 'AI')).toBe(true);
  expect(corpusVoiceReferenceRows(undefined, [], rows.slice(0, 3))).toEqual(rows.slice(0, 3));
});

it('keeps close internal copies and historical holdouts out of legacy unmatched references', () => {
  const f = fixture();
  const original = reference('old', 'AI', 'the utility owns the fence around the transformer but the county owns the access road');
  const quote = reference('qt', 'health', 'a simple lunch needs its own place at the table even if nobody invited the cook to dinner',
    { referenceType: 'quoted', authorshipProvenance: 'attested_owner_external' });
  const held = reference('held', 'AI', 'a second checkpoint cannot bless an evaluation sample');
  const references = corpusVoiceReferenceRows(undefined, [{ ...held, experimentHoldout: true }], [original, held, quote]);
  const selected = selectOriginalProductionVoiceExamples({ ...f, references,
    tweets: [{ content: original.content.replace('fence', 'gate'), id: 'app' }] as Tweet[] });
  expect(selected.map(row => row.id)).toEqual(['qt']);
});

it('retains three distinct examples from a ten-item all-first-person pool', () => {
  const references = Array.from({ length: 10 }, (_, i) => reference('first' + i, 'AI', 'I would take the late train home after dinner ' + i));
  const selected = selectOriginalProductionVoiceExamples({ ...fixture(), references, seedRotationKey: 'all-first-person' });
  expect(new Set(selected.map(example => example.id)).size).toBe(3);
  expect(selected.every(example => /^I\b/.test(example.content))).toBe(true);
});
