import { describe, expect, it } from 'vitest';
import { AUTHORED_VOICE_POLICY_VERSION } from '@/lib/authored-voice-policy';
import { GROUNDED_TAKE_ASSESSMENT, editorialAssessmentRequest } from '@/lib/editorial-contract';
import { GROUNDED_TAKE_POLICY_VERSION } from '@/lib/grounded-take-policy';
import {
  GEOFFREY_KNOWN_BAD_EVAL,
  GEOFFREY_NATIVE_EVAL,
  GEOFFREY_NEAR_MISS_EVAL,
} from './fixtures/geoffrey-quality-eval';
import {
  KV_ENV_KEYS,
  buildCalibrationBatches,
  buildGeoffreyEvalContext,
  buildInterleavedPool,
  computeRubricHash,
  formatMisclassifiedHeader,
  loadVoiceAnchorsAndFlops,
  parseCliArgs,
  runCalibrateCriticCli,
  stripKvEnv,
  summarizeCohort,
} from '@/scripts/calibrate-critic-v3';

function norm(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('calibrate-critic-v3 harness', () => {
  it('loads 6 URL-free non-overlapping human voice anchors, 2 measured calibrationFlops, and stable fixtureHash', () => {
    const first = loadVoiceAnchorsAndFlops(process.cwd());
    const second = loadVoiceAnchorsAndFlops(process.cwd());
    expect(first.fixtureHash).toMatch(/^[a-f0-9]{16}$/);
    expect(first.fixtureHash).toBe(second.fixtureHash);
    expect(first.voiceExamples).toHaveLength(6);

    const nativeEvalSet = new Set(GEOFFREY_NATIVE_EVAL.map(norm));
    for (const example of first.voiceExamples) {
      expect(example.provenance).toBe('operator_composed');
      expect(example.content).not.toMatch(/https?:\/\//i);
      expect(nativeEvalSet.has(norm(example.content))).toBe(false);
    }
    expect(first.voiceExamples.slice(0, 2).every((ex) => ex.selectionReason === 'breakout')).toBe(true);
    expect(first.voiceExamples.slice(2).every((ex) => ex.selectionReason === 'authored_range')).toBe(true);

    expect(first.calibrationFlops).toHaveLength(2);
    for (const flop of first.calibrationFlops) {
      expect(flop.id.startsWith('flop:')).toBe(true);
      expect(flop.text.length).toBeGreaterThan(10);
      expect(flop.likes).toBeGreaterThanOrEqual(0);
    }
  });

  it('lowercases all cohorts by default and decorrelates cohort order with deterministic seeded Fisher-Yates shuffle', () => {
    const poolA1 = buildInterleavedPool(15, { seed: 'seed-a', scenario: 'saturated' });
    const poolA2 = buildInterleavedPool(15, { seed: 'seed-a', scenario: 'saturated' });
    const poolB = buildInterleavedPool(15, { seed: 'seed-b', scenario: 'saturated' });

    expect(poolA1).toHaveLength(GEOFFREY_NATIVE_EVAL.length + GEOFFREY_KNOWN_BAD_EVAL.length + 15);
    expect(poolA1[0].id).toBe('c01');
    expect(poolA1[poolA1.length - 1].id).toBe('c36');
    expect(poolA1).toEqual(poolA2);
    expect(poolA1.map((x) => x.cohort)).not.toEqual(poolB.map((x) => x.cohort));
    expect(poolA1.some((x) => x.cohort !== ['native', 'known_bad', 'near_miss'][poolA1.indexOf(x) % 3])).toBe(true);

    // Every candidate is normalized to lowercase by default so capitalization cannot leak cohort identity.
    for (const item of poolA1) {
      expect(item.content).toBe(item.content.toLowerCase());
    }

    const nearMissContents = new Set(poolA1.filter((item) => item.cohort === 'near_miss').map((item) => item.content));
    const hasClassicHalf = GEOFFREY_NEAR_MISS_EVAL.slice(0, 20).some((text) => nearMissContents.has(text.toLowerCase()));
    const hasWordyHalf = GEOFFREY_NEAR_MISS_EVAL.slice(20).some((text) => nearMissContents.has(text.toLowerCase()));
    expect(hasClassicHalf).toBe(true);
    expect(hasWordyHalf).toBe(true);
  });

  it('uses production buildOriginalEditorialContext without spoiler hints and exercises shape saturation diagnostics', () => {
    const { voiceExamples, calibrationFlops } = loadVoiceAnchorsAndFlops(process.cwd());
    const context = buildGeoffreyEvalContext(voiceExamples, calibrationFlops, 'saturated');
    expect(context.groundedTakePolicy).toBe(GROUNDED_TAKE_POLICY_VERSION);
    expect(context.authoredVoicePolicy).toBe(AUTHORED_VOICE_POLICY_VERSION);
    expect(context.calibrationFlops).toHaveLength(2);
    expect(context.saturatedShapes).toEqual(expect.arrayContaining(['imperative_prescription', 'first_person_wishlist', 'two_beat']));
    const joinedStyle = context.stylePreferences.map((p) => p.text).join(' ').toLowerCase();
    expect(joinedStyle).not.toContain('antithesis');
    expect(joinedStyle).not.toContain('lowercase');
    expect(joinedStyle).not.toContain('wishlists');

    const pool = buildInterleavedPool(15, { seed: 'seed-sat', scenario: 'saturated' });
    const withDiagnostics = pool.filter((item) => item.diagnosticCodes.length > 0);
    expect(withDiagnostics.length).toBeGreaterThan(0);

    const batches1 = buildCalibrationBatches(pool, 6, context, 'gemini-4-carbon');
    const batches2 = buildCalibrationBatches(pool, 6, context, 'gemini-4-carbon');
    expect(batches1).toHaveLength(6);
    expect(batches1.map((b) => b.requestKey)).toEqual(batches2.map((b) => b.requestKey));

    expect(batches1[0].system).toContain(GROUNDED_TAKE_ASSESSMENT);
    expect(batches1[0].system).toContain('Topic overlap with a calibrationFlop alone is not a flop signal.');
    expect(batches1[0].prompt).toContain('calibrationFlops');
  });

  it('tracks rejectedByFloorCount in summarizeCohort instead of silently dropping -Infinity rows', () => {
    const summary = summarizeCohort('native', [
      {
        id: 'c01', cohort: 'native', content: 'good punch', editorialScore: 0.9, breakoutRank: 0.85,
        voice: 0.9, substance: 0.85, conviction: 0.88, interest: 0.86, originality: 0.85, shapeNovelty: 0.85,
        hardBlockers: [], deterministicBlockers: [], prescriptive: false, diagnosticCodes: [], accepted: true, explanation: 'ok',
      },
      {
        id: 'c02', cohort: 'native', content: 'floor failed', editorialScore: 0.78, breakoutRank: -Infinity,
        voice: 0.70, substance: 0.75, conviction: 0.75, interest: 0.75, originality: 0.75, shapeNovelty: 0.75,
        hardBlockers: [], deterministicBlockers: [], prescriptive: false, diagnosticCodes: [], accepted: false, explanation: 'voice floor',
      },
    ]);
    expect(summary.rejectedByFloorCount).toBe(1);
    expect(summary.meanBreakoutRank).toBeCloseTo(0.85, 6);
  });

  it('strips all KV and Redis env keys without touching provider keys', () => {
    const target: Record<string, string | undefined> = {
      KV_REST_API_URL: 'https://kv.example.com',
      KV_REST_API_TOKEN: 'secret-token',
      KV_REST_API_READ_ONLY_TOKEN: 'secret-ro',
      KV_URL: 'redis://kv.example.com',
      REDIS_URL: 'redis://redis.example.com',
      ANTHROPIC_API_KEY: 'sk-ant-keep',
      GEMINI_API_KEY: 'gem-keep',
      OPENAI_API_KEY: 'sk-openai-keep',
    };
    const removed = stripKvEnv(target);
    expect(removed).toEqual([...KV_ENV_KEYS]);
    for (const key of KV_ENV_KEYS) {
      expect(target[key]).toBeUndefined();
      expect(key in target).toBe(false);
    }
    expect(target.ANTHROPIC_API_KEY).toBe('sk-ant-keep');
    expect(target.GEMINI_API_KEY).toBe('gem-keep');
    expect(target.OPENAI_API_KEY).toBe('sk-openai-keep');
  });

  it('supports --provider all, --repeats, --scenario, and runs --dry-run across all 3 critics', async () => {
    const parsed = parseCliArgs(['--provider', 'all', '--scenario', 'saturated', '--repeats', '2', '--seed', 'custom', '--dry-run', '--json']);
    expect(parsed).toEqual({
      provider: 'all',
      scenario: 'saturated',
      repeats: 2,
      seed: 'custom',
      preserveCase: false,
      dryRun: true,
      json: true,
      nearMissLimit: 15,
      batchSize: 6,
      envFile: undefined,
    });

    expect(() => parseCliArgs(['--provider', 'cohere'])).toThrow(/--provider/);
    expect(() => parseCliArgs(['--repeats', '0'])).toThrow(/--repeats/);
    expect(() => parseCliArgs(['--batch-size', '0'])).toThrow(/--batch-size/);

    const lines: string[] = [];
    const result = await runCalibrateCriticCli(
      ['--dry-run', '--provider', 'all', '--repeats', '2', '--json'],
      process.cwd(),
      (line) => lines.push(line),
    );
    expect(result).toMatchObject({
      dryRun: true,
      scenario: 'saturated',
      preserveCase: false,
      repeats: 2,
      voiceExampleCount: 6,
      calibrationFlopsCount: 2,
    });
    const jsonOut = JSON.parse(lines[0]);
    expect(jsonOut.targets).toHaveLength(3);
    expect(jsonOut.runs).toHaveLength(6);
    expect(jsonOut.runs[0].diagnosticsTriggered).toBeGreaterThan(0);
    expect(jsonOut.rubricHash).toBe(computeRubricHash());
    expect(jsonOut.runs[0].preflightBlockedCount).toBeGreaterThan(0);
    expect(jsonOut.runs[0].judgeablePoolSize + jsonOut.runs[0].preflightBlockedCount).toBe(jsonOut.runs[0].poolSize);
  });

  it('computes a stable rubricHash, excludes preflight-blocked items from critic batches, and never reports clean separation on empty/errored outcomes', () => {
    const hash1 = computeRubricHash();
    const hash2 = computeRubricHash();
    expect(hash1).toMatch(/^[a-f0-9]{16}$/);
    expect(hash1).toBe(hash2);

    const { voiceExamples, calibrationFlops } = loadVoiceAnchorsAndFlops(process.cwd());
    const context = buildGeoffreyEvalContext(voiceExamples, calibrationFlops, 'saturated');
    const pool = buildInterleavedPool(15, { seed: 'seed-sat', scenario: 'saturated' });
    const blockedItems = pool.filter((item) => item.preflightBlocked);
    expect(blockedItems.length).toBeGreaterThan(0);

    const batches = buildCalibrationBatches(pool, 6, context, 'gemini-4-carbon');
    const batchedIds = new Set(batches.flatMap((batch) => batch.batch.map((item) => item.id)));
    for (const blocked of blockedItems) {
      expect(batchedIds.has(blocked.id)).toBe(false);
    }
    for (const batch of batches) {
      expect(batch.prompt).not.toContain('shape_repeat_formulaic_streak');
    }

    const summary = summarizeCohort('known_bad', [], blockedItems.length);
    expect(summary.preflightBlockedCount).toBe(blockedItems.length);

    expect(formatMisclassifiedHeader({ outcomeCount: 0, misclassifiedCount: 0, batchErrorsCount: 6 })).not.toContain('clean separation');
    expect(formatMisclassifiedHeader({ outcomeCount: 12, misclassifiedCount: 0, batchErrorsCount: 1 })).not.toContain('clean separation');
    expect(formatMisclassifiedHeader({ outcomeCount: 12, misclassifiedCount: 0, batchErrorsCount: 0 })).toContain('NONE (clean separation!)');
    expect(formatMisclassifiedHeader({ outcomeCount: 12, misclassifiedCount: 2, batchErrorsCount: 0 })).toBe('Misclassified / Edge items (2):');
  });
});
