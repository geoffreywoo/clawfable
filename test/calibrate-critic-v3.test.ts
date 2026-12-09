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
  loadVoiceAnchorsAndFlops,
  parseCliArgs,
  runCalibrateCriticCli,
  stripKvEnv,
} from '@/scripts/calibrate-critic-v3';

function norm(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('calibrate-critic-v3 harness', () => {
  it('loads 6 non-overlapping human voice anchors (top 2 breakout) and 2 measured calibrationFlops', () => {
    const { voiceExamples, calibrationFlops } = loadVoiceAnchorsAndFlops(process.cwd());
    expect(voiceExamples).toHaveLength(6);
    const nativeEvalSet = new Set(GEOFFREY_NATIVE_EVAL.map(norm));
    for (const example of voiceExamples) {
      expect(example.provenance).toBe('operator_composed');
      expect(nativeEvalSet.has(norm(example.content))).toBe(false);
    }
    expect(voiceExamples.slice(0, 2).every((ex) => ex.selectionReason === 'breakout')).toBe(true);
    expect(voiceExamples.slice(2).every((ex) => ex.selectionReason === 'authored_range')).toBe(true);

    expect(calibrationFlops).toHaveLength(2);
    for (const flop of calibrationFlops) {
      expect(flop.id.startsWith('flop:')).toBe(true);
      expect(flop.text.length).toBeGreaterThan(10);
      expect(flop.likes).toBeGreaterThanOrEqual(0);
    }
  });

  it('interleaves native, known_bad, and dual-half near_miss items with anonymized IDs', () => {
    const pool = buildInterleavedPool(15);
    expect(pool).toHaveLength(GEOFFREY_NATIVE_EVAL.length + GEOFFREY_KNOWN_BAD_EVAL.length + 15);
    expect(pool[0].id).toBe('c01');
    expect(pool[pool.length - 1].id).toBe('c36');
    expect(pool[0].cohort).toBe('native');
    expect(pool[1].cohort).toBe('known_bad');
    expect(pool[2].cohort).toBe('near_miss');

    const nearMissContents = new Set(pool.filter((item) => item.cohort === 'near_miss').map((item) => item.content));
    const hasClassicHalf = GEOFFREY_NEAR_MISS_EVAL.slice(0, 20).some((text) => nearMissContents.has(text));
    const hasWordyHalf = GEOFFREY_NEAR_MISS_EVAL.slice(20).some((text) => nearMissContents.has(text));
    expect(hasClassicHalf).toBe(true);
    expect(hasWordyHalf).toBe(true);
  });

  it('builds Geoffrey editorial context and assessment payloads with groundedTakePolicy, authoredVoicePolicy, and calibrationFlops', () => {
    const { voiceExamples, calibrationFlops } = loadVoiceAnchorsAndFlops(process.cwd());
    const context = buildGeoffreyEvalContext(voiceExamples, calibrationFlops);
    expect(context.groundedTakePolicy).toBe(GROUNDED_TAKE_POLICY_VERSION);
    expect(context.authoredVoicePolicy).toBe(AUTHORED_VOICE_POLICY_VERSION);
    expect(context.calibrationFlops).toHaveLength(2);

    const request = editorialAssessmentRequest({
      stage: 'final',
      context,
      variants: [{ id: 'c01', content: GEOFFREY_NATIVE_EVAL[0] }],
      model: 'claude-fable-5',
      assessmentContext: {
        originalEditorialContext: {
          ...context,
          ownerRestrictions: context.ownerRestrictions.map((r) => r.text),
          stylePreferences: context.stylePreferences.map((p) => p.text),
          breakoutExampleIndices: [0, 1],
        } as unknown as Parameters<typeof editorialAssessmentRequest>[0]['assessmentContext'] extends infer T ? T extends { originalEditorialContext: infer O } ? O : never : never,
        calibrationFlops: context.calibrationFlops,
        selectedThought: {
          id: 'eval-1',
          takeMode: 'one_liner',
          publicMove: 'Standalone calibration item.',
          contentMode: 'opinion',
          evidenceIds: [],
          evidenceMode: 'operator_opinion',
        },
        sourceComparators: [],
      } as Parameters<typeof editorialAssessmentRequest>[0]['assessmentContext'],
    });

    expect(request.system).toContain(GROUNDED_TAKE_ASSESSMENT);
    expect(request.system).toContain(AUTHORED_VOICE_POLICY_VERSION);
    expect(request.prompt).toContain('calibrationFlops');

    const pool = buildInterleavedPool(15);
    const batches = buildCalibrationBatches(pool, 6, context, 'gemini-4-carbon');
    expect(batches).toHaveLength(6);
    expect(batches.every((b) => b.batch.length === 6 && b.system.includes(GROUNDED_TAKE_ASSESSMENT))).toBe(true);
    expect(batches[0].prompt).toContain('calibrationFlops');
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

  it('parses valid CLI args and rejects invalid provider or batch size values', async () => {
    const parsed = parseCliArgs(['--provider', 'google', '--dry-run', '--json', '--near-miss-limit', '12', '--batch-size', '9']);
    expect(parsed).toEqual({
      provider: 'google',
      dryRun: true,
      json: true,
      nearMissLimit: 12,
      batchSize: 9,
      envFile: undefined,
    });

    expect(() => parseCliArgs(['--provider', 'cohere'])).toThrow(/--provider/);
    expect(() => parseCliArgs(['--batch-size', '0'])).toThrow(/--batch-size/);
    expect(() => parseCliArgs(['--batch-size', '20'])).toThrow(/--batch-size/);

    const lines: string[] = [];
    const result = await runCalibrateCriticCli(
      ['--dry-run', '--provider', 'google', '--json'],
      process.cwd(),
      (line) => lines.push(line),
    );
    expect(result).toMatchObject({
      dryRun: true,
      targetModel: { provider: 'google', model: 'gemini-4-carbon' },
      poolSize: 36,
      batchCount: 6,
      voiceExampleCount: 6,
      calibrationFlopsCount: 2,
    });
    expect(lines).toHaveLength(1);
    const jsonOut = JSON.parse(lines[0]);
    expect(jsonOut.dryRun).toBe(true);
    expect(jsonOut.batches).toHaveLength(6);
  });
});
