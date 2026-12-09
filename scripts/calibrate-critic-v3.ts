import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUTHORED_VOICE_POLICY_VERSION } from '../lib/authored-voice-policy';
import {
  EDITORIAL_ASSESSMENT_SCHEMA,
  candidateEditorialDecision,
  editorialAssessmentRequest,
  parseEditorialAssessment,
  type EditorialAssessment,
} from '../lib/editorial-contract';
import { GROUNDED_TAKE_POLICY_VERSION } from '../lib/grounded-take-policy';
import {
  ORIGINAL_EDITORIAL_CONTEXT_VERSION,
  eligibleOriginalVoiceExamples,
  type OriginalEditorialContext,
  type OriginalVoiceExample,
} from '../lib/original-editorial-context';
import {
  ORIGINAL_EDITORIAL_CRITIC_VERSION,
  ORIGINAL_EDITORIAL_QUALITY_THRESHOLD,
  breakoutTakeRankScore,
  originalEditorialPreflightBlockers,
} from '../lib/original-editorial-policy';
import { originalModelContext } from '../lib/original-prompts';
import {
  assessRollingShapeDiversity,
  classifyDraftShapeSignature,
  getSaturatedShapes,
  isPrescriptiveDraft,
} from '../lib/shape-signature';
import {
  GEOFFREY_KNOWN_BAD_EVAL,
  GEOFFREY_NATIVE_EVAL,
  GEOFFREY_NEAR_MISS_EVAL,
} from '../test/fixtures/geoffrey-quality-eval';
import { loadEnvFileIntoProcess } from './clawfable';

export type EvalCohort = 'native' | 'known_bad' | 'near_miss';
export type CalibrationProvider = 'anthropic' | 'openai' | 'google';

export interface CliArgs {
  envFile?: string;
  provider: CalibrationProvider;
  nearMissLimit: number;
  batchSize: number;
  dryRun: boolean;
  json: boolean;
}

export interface EvalItem {
  id: string;
  cohort: EvalCohort;
  content: string;
  diagnosticCodes: string[];
  prescriptive: boolean;
}

export interface EvalOutcome {
  id: string;
  cohort: EvalCohort;
  content: string;
  editorialScore: number;
  breakoutRank: number;
  voice: number;
  substance: number;
  conviction: number;
  interest: number;
  originality: number;
  shapeNovelty: number;
  hardBlockers: string[];
  deterministicBlockers: string[];
  prescriptive: boolean;
  diagnosticCodes: string[];
  accepted: boolean;
  explanation: string;
}

export const KV_ENV_KEYS = [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'KV_REST_API_READ_ONLY_TOKEN',
  'KV_URL',
  'REDIS_URL',
] as const;

export function stripKvEnv(targetEnv: Record<string, string | undefined> = process.env): string[] {
  const removed: string[] = [];
  for (const key of KV_ENV_KEYS) {
    if (key in targetEnv && targetEnv[key] !== undefined) {
      removed.push(key);
    }
    delete targetEnv[key];
  }
  return removed;
}

const RECENT_ORIGINALS_SAMPLE = [
  'gpus are cheap until you try to wire a hundred megawatts to a substation.',
  'build the boring battery supply chain first, worry about the humanoid demo later.',
  'every hardware founder thinks speed is tapeout.\n\nthe actual bottleneck is six months of qualification.',
  'nuclear timelines compress fast once utilities stop pretending software margins apply to concrete.',
  'why does every defense startup pitch software when the procurement bottleneck is forging capacity?',
];

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    provider: 'anthropic',
    nearMissLimit: 15,
    batchSize: 6,
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') {
      args.json = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--env-file') {
      args.envFile = argv[++i];
      if (!args.envFile) throw new Error('Missing value after --env-file');
    } else if (token === '--provider') {
      const value = argv[++i];
      if (value !== 'anthropic' && value !== 'openai' && value !== 'google') {
        throw new Error('--provider must be "anthropic", "openai", or "google"');
      }
      args.provider = value;
    } else if (token === '--near-miss-limit') {
      const raw = Number(argv[++i]);
      if (!Number.isInteger(raw) || raw < 0 || raw > GEOFFREY_NEAR_MISS_EVAL.length) {
        throw new Error(`--near-miss-limit must be an integer between 0 and ${GEOFFREY_NEAR_MISS_EVAL.length}`);
      }
      args.nearMissLimit = raw;
    } else if (token === '--batch-size') {
      const raw = Number(argv[++i]);
      if (!Number.isInteger(raw) || raw < 1 || raw > 12) {
        throw new Error('--batch-size must be an integer between 1 and 12');
      }
      args.batchSize = raw;
    } else if (token === '--help' || token === '-h') {
      console.log('Usage: tsx scripts/calibrate-critic-v3.ts [--env-file .env.astra-audit.local] [--provider anthropic|openai|google] [--near-miss-limit 15] [--batch-size 6] [--dry-run] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${token}`);
    }
  }
  return args;
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function parseJsonRoot(text: string): Record<string, unknown> | null {
  const candidates = [text.trim()];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  const stripped = text.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  if (stripped !== candidates[0]) candidates.push(stripped);
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(stripped.slice(firstBrace, lastBrace + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next JSON fragment.
    }
  }
  return null;
}

export function loadVoiceAnchorsAndFlops(cwd: string = process.cwd()): {
  voiceExamples: OriginalVoiceExample[];
  calibrationFlops: Array<{ id: string; text: string; likes: number; reposts: number }>;
} {
  const fixturePath = path.resolve(cwd, 'test/fixtures/virality-measurements.json');
  const parsed = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    nativeCandidates: Array<[string, string, string, string, string, string, number, number, number, number, number, number, unknown, boolean]>;
    decemberLowSpread: Array<[string, string, string, string, string, string, number, number, number, number, number, number, unknown, boolean]>;
  };

  const nativeEvalNormalized = new Set(GEOFFREY_NATIVE_EVAL.map(normalizeText));
  const candidateAnchors = parsed.nativeCandidates
    .filter((row) => typeof row[2] === 'string' && row[2].trim().length > 0 && row[2].length <= 800)
    .filter((row) => !nativeEvalNormalized.has(normalizeText(row[2])));

  // Pick 6 diverse non-overlapping @geoffwoo voice anchors; top 2 by likes get breakout reason.
  const rankedByLikes = [...candidateAnchors].sort((a, b) => Number(b[6] || 0) - Number(a[6] || 0));
  const chosenRows = rankedByLikes.slice(0, 6);
  const voiceExamples: OriginalVoiceExample[] = eligibleOriginalVoiceExamples(
    chosenRows.map((row, idx) => ({
      id: `anchor:${row[0]}`,
      content: row[2],
      provenance: 'operator_composed',
      dispositions: ['diction_anchor'],
      relevance: 1 - idx * 0.05,
      topic: row[3] || 'general',
      selectionReason: idx < 2 ? 'breakout' : 'authored_range',
    })),
  );

  const calibrationFlops = parsed.decemberLowSpread
    .filter((row) => typeof row[2] === 'string' && Number(row[11] || 0) >= 100)
    .slice(0, 2)
    .map((row) => ({
      id: `flop:${row[0]}`,
      text: row[2],
      likes: Number(row[6] || 0),
      reposts: Number(row[7] || 0),
    }));

  return { voiceExamples, calibrationFlops };
}

export function sampleNearMisses(limit: number): string[] {
  if (limit <= 0) return [];
  if (limit >= GEOFFREY_NEAR_MISS_EVAL.length) return [...GEOFFREY_NEAR_MISS_EVAL];
  const classicHalf = GEOFFREY_NEAR_MISS_EVAL.slice(0, 20);
  const wordyHalf = GEOFFREY_NEAR_MISS_EVAL.slice(20);
  const classicCount = Math.ceil(limit * 0.55);
  const wordyCount = Math.min(wordyHalf.length, limit - classicCount);
  const extraClassic = limit - classicCount - wordyCount;
  const pickEvenly = (items: readonly string[], count: number): string[] => {
    if (count <= 0) return [];
    if (count >= items.length) return [...items];
    const selected: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const idx = Math.floor((i * items.length) / count);
      selected.push(items[idx]);
    }
    return selected;
  };
  return [
    ...pickEvenly(classicHalf, classicCount + extraClassic),
    ...pickEvenly(wordyHalf, wordyCount),
  ];
}

export function buildInterleavedPool(nearMissLimit: number): EvalItem[] {
  const rawByCohort: Array<{ cohort: EvalCohort; items: string[] }> = [
    { cohort: 'native', items: [...GEOFFREY_NATIVE_EVAL] },
    { cohort: 'known_bad', items: [...GEOFFREY_KNOWN_BAD_EVAL] },
    { cohort: 'near_miss', items: sampleNearMisses(nearMissLimit) },
  ];
  const interleaved: Array<{ cohort: EvalCohort; content: string }> = [];
  const maxLen = Math.max(...rawByCohort.map((c) => c.items.length));
  for (let i = 0; i < maxLen; i += 1) {
    for (const bucket of rawByCohort) {
      if (i < bucket.items.length) {
        interleaved.push({ cohort: bucket.cohort, content: bucket.items[i] });
      }
    }
  }
  return interleaved.map((entry, idx) => {
    const id = `c${String(idx + 1).padStart(2, '0')}`;
    const shape = assessRollingShapeDiversity(entry.content, RECENT_ORIGINALS_SAMPLE);
    return {
      id,
      cohort: entry.cohort,
      content: entry.content,
      diagnosticCodes: shape.diagnosticCodes,
      prescriptive: isPrescriptiveDraft(entry.content),
    };
  });
}

export function buildGeoffreyEvalContext(
  voiceExamples: OriginalVoiceExample[],
  calibrationFlops: Array<{ id: string; text: string; likes: number; reposts: number }>,
): OriginalEditorialContext {
  const observedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 72 * 3600_000).toISOString();
  const recentShapes = RECENT_ORIGINALS_SAMPLE.map(classifyDraftShapeSignature);
  const saturatedShapes = getSaturatedShapes(RECENT_ORIGINALS_SAMPLE);

  const ownerRestrictions: OriginalEditorialContext['ownerRestrictions'] = [
    {
      id: 'owner:factual-boundary',
      text: 'Never invent personal encounters, private conversations, customer quotes, or unverified metrics.',
      kind: 'restriction',
      source: 'owner_directive',
    },
  ];
  const stylePreferences: OriginalEditorialContext['stylePreferences'] = [
    {
      id: 'soul:style:0',
      text: 'technical operator/investor; compressed, casual, high-signal lowercase register',
      kind: 'preference',
      source: 'owner_directive',
    },
    {
      id: 'soul:style:1',
      text: 'Prefer concrete market/technical stakes and asymmetric human punches; avoid generic AI consultant scaffolding, balanced antithesis clichés, and polite wishlists.',
      kind: 'preference',
      source: 'owner_directive',
    },
  ];

  return {
    contextVersion: ORIGINAL_EDITORIAL_CONTEXT_VERSION,
    authoredVoicePolicy: AUTHORED_VOICE_POLICY_VERSION,
    groundedTakePolicy: GROUNDED_TAKE_POLICY_VERSION,
    author: {
      accountHandle: 'geoffwoo',
      summary: 'Founder and investor writing with sharp, casual, direct conviction on AI, silicon, hardware, robotics, energy, markets, and startup craft.',
      topics: ['AI', 'hardware', 'silicon', 'robotics', 'energy', 'markets', 'startups'],
    },
    subject: {
      subject: 'Standalone @geoffwoo post calibration across AI, hardware, silicon, robotics, energy, markets, and startups',
      sourceIds: [],
      observedAt,
      expiresAt,
      permittedModes: ['opinion', 'prediction'],
    },
    contentMode: 'opinion',
    modeGuidance: 'Evaluate each standalone post independently on voice authenticity, crispness, conviction, and share-worthiness without demanding topic uniformity across candidates.',
    forecastExpectations: [],
    ownerRestrictions,
    stylePreferences,
    ownerGuidance: [
      ...ownerRestrictions.map((r) => `Restriction: ${r.text}`),
      ...stylePreferences.map((p) => `Style preference, assessed editorially: ${p.text}`),
    ],
    supportedFacts: [],
    unresolvedClaims: [],
    previousPremises: [],
    voiceExamples: voiceExamples.map((e) => e.content),
    exampleRefs: voiceExamples.map((e) => ({
      id: e.id,
      provenance: e.provenance,
      ...(e.selectionReason ? { selectionReason: e.selectionReason } : {}),
    })),
    exampleUse: 'Examples demonstrate diction, rhythm, compression and register only. Judge whether each candidate carries comparable bite and native register.',
    recentShapes,
    saturatedShapes,
    calibrationFlops,
    excludedApplicationSections: [],
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function summarizeCohort(cohort: EvalCohort, rows: EvalOutcome[]) {
  const scores = rows.map((r) => r.editorialScore);
  const finiteRanks = rows.map((r) => r.breakoutRank).filter((v) => Number.isFinite(v));
  const highBarCount = rows.filter((r) => r.editorialScore >= 0.85).length;
  const acceptedCount = rows.filter((r) => r.accepted).length;
  return {
    cohort,
    n: rows.length,
    min: rows.length ? Math.min(...scores) : 0,
    median: median(scores),
    mean: mean(scores),
    max: rows.length ? Math.max(...scores) : 0,
    meanBreakoutRank: mean(finiteRanks),
    ge085Count: highBarCount,
    ge085Rate: rows.length ? highBarCount / rows.length : 0,
    acceptedCount,
    acceptedRate: rows.length ? acceptedCount / rows.length : 0,
    meanVoice: mean(rows.map((r) => r.voice)),
    meanSubstance: mean(rows.map((r) => r.substance)),
    meanConviction: mean(rows.map((r) => r.conviction)),
    meanInterest: mean(rows.map((r) => r.interest)),
    meanOriginality: mean(rows.map((r) => r.originality)),
  };
}

export function buildCalibrationBatches(
  pool: EvalItem[],
  batchSize: number,
  context: OriginalEditorialContext,
  model: string,
) {
  const modelContext = originalModelContext(context, { fullRepetition: false });
  const calibrationFlops = context.calibrationFlops || [];
  const batches: Array<{
    batchIndex: number;
    batch: EvalItem[];
    system: string;
    prompt: string;
    requestKey: string;
    jsonSchema: Record<string, unknown>;
  }> = [];

  for (let start = 0; start < pool.length; start += batchSize) {
    const batch = pool.slice(start, start + batchSize);
    const batchIndex = Math.floor(start / batchSize) + 1;
    const diagnosticEntries = batch
      .filter((item) => item.diagnosticCodes.length > 0)
      .map((item) => [item.id, item.diagnosticCodes] as const);

    const assessmentContext = {
      originalEditorialContext: modelContext,
      ...(diagnosticEntries.length > 0 ? { diagnosticCodes: Object.fromEntries(diagnosticEntries) } : {}),
      ...(calibrationFlops.length > 0 ? { calibrationFlops } : {}),
      selectedThought: {
        id: `eval-batch-${batchIndex}`,
        takeMode: 'one_liner' as const,
        publicMove: 'Standalone @geoffwoo post across AI, hardware, silicon, robotics, energy, and markets. Judge each candidate strictly on its own wording, substance, voice fidelity, and share-worthiness.',
        contentMode: 'opinion' as const,
        evidenceIds: [] as string[],
        evidenceMode: 'operator_opinion' as const,
      },
      sourceComparators: [] as Array<{ id: string; text: string }>,
    };

    const request = editorialAssessmentRequest({
      stage: 'final',
      context,
      variants: batch.map((item) => ({ id: item.id, content: item.content })),
      model,
      assessmentContext: assessmentContext as Parameters<typeof editorialAssessmentRequest>[0]['assessmentContext'],
    });
    const system = `${request.system}\nAssess whether each variant is worthwhile, naturally on voice and ready to publish. Return each supplied id exactly once. ${ORIGINAL_EDITORIAL_CRITIC_VERSION}.`;
    const jsonSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['assessments'],
      properties: {
        assessments: {
          type: 'array',
          minItems: batch.length,
          maxItems: batch.length,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'assessment'],
            properties: {
              id: { type: 'string', enum: batch.map((item) => item.id) },
              assessment: EDITORIAL_ASSESSMENT_SCHEMA,
            },
          },
        },
      },
    };
    batches.push({
      batchIndex,
      batch,
      system,
      prompt: request.prompt,
      requestKey: request.requestKey,
      jsonSchema,
    });
  }

  return batches;
}

export async function runCalibrateCriticCli(
  argv: string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
  stdout: (line: string) => void = (line) => console.log(line),
) {
  const args = parseCliArgs(argv);
  if (args.envFile) {
    loadEnvFileIntoProcess(args.envFile, process.env, cwd);
  }
  // Never touch production KV or spend ledgers from offline calibration runs.
  stripKvEnv(process.env);

  const [{ generateText, GEMINI_CARBON_MODEL, OPENAI_ASTRA_MODEL }, { createAgent }] = await Promise.all([
    import('../lib/ai'),
    import('../lib/kv-storage'),
  ]);

  const targetModel = args.provider === 'openai'
    ? { provider: 'openai' as const, model: OPENAI_ASTRA_MODEL }
    : args.provider === 'google'
      ? { provider: 'google' as const, model: GEMINI_CARBON_MODEL }
      : { provider: 'anthropic' as const, model: 'claude-fable-5' };

  const { voiceExamples, calibrationFlops } = loadVoiceAnchorsAndFlops(cwd);
  const context = buildGeoffreyEvalContext(voiceExamples, calibrationFlops);
  const pool = buildInterleavedPool(args.nearMissLimit);
  const batches = buildCalibrationBatches(pool, args.batchSize, context, targetModel.model);

  const cohortCounts = {
    native: pool.filter((item) => item.cohort === 'native').length,
    known_bad: pool.filter((item) => item.cohort === 'known_bad').length,
    near_miss: pool.filter((item) => item.cohort === 'near_miss').length,
  };

  if (args.dryRun) {
    const dryRunReport = {
      dryRun: true,
      criticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION,
      threshold: ORIGINAL_EDITORIAL_QUALITY_THRESHOLD,
      targetModel,
      voiceExampleCount: voiceExamples.length,
      calibrationFlopsCount: calibrationFlops.length,
      poolSize: pool.length,
      cohortCounts,
      batchCount: batches.length,
      batches: batches.map((b) => ({
        batchIndex: b.batchIndex,
        requestKey: b.requestKey,
        itemIds: b.batch.map((item) => item.id),
        cohorts: b.batch.map((item) => item.cohort),
        systemChars: b.system.length,
        promptChars: b.prompt.length,
      })),
    };
    if (args.json) {
      stdout(JSON.stringify(dryRunReport, null, 2));
    } else {
      stdout(`\n=== Critic v3 Calibration DRY RUN (${ORIGINAL_EDITORIAL_CRITIC_VERSION} | ${targetModel.provider}:${targetModel.model} | threshold=${ORIGINAL_EDITORIAL_QUALITY_THRESHOLD}) ===`);
      stdout(`Anchors: ${voiceExamples.length} human examples | Flops: ${calibrationFlops.length} | Pool: ${pool.length} items (native=${cohortCounts.native}, known_bad=${cohortCounts.known_bad}, near_miss=${cohortCounts.near_miss}) | Batches: ${batches.length}`);
      for (const b of dryRunReport.batches) {
        stdout(`- batch ${b.batchIndex}: items=[${b.itemIds.join(',')}] cohorts=[${b.cohorts.join(',')}] sysChars=${b.systemChars} promptChars=${b.promptChars} reqKey=${b.requestKey.slice(0, 12)}`);
      }
      stdout('Dry run completed cleanly without calling generateText.');
    }
    return dryRunReport;
  }

  const agent = await createAgent({
    handle: 'geoffwoo',
    name: 'Geoff Woo Offline Eval',
    soulMd: '# Soul\n',
    soulSummary: null,
    apiKey: null,
    apiSecret: null,
    accessToken: null,
    accessSecret: null,
    isConnected: 0,
    xUserId: null,
  });

  const runId = `critic-v3-cal-${Date.now()}`;
  const outcomes: EvalOutcome[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  for (const { batch, system, prompt, requestKey, jsonSchema } of batches) {
    const result = await generateText({
      task: 'copy_judgment',
      modelChain: [targetModel],
      system,
      prompt,
      maxTokens: 8192,
      timeoutMs: 90_000,
      openAiReasoningEffort: 'medium',
      spendContext: {
        agentId: agent.id,
        runId,
        operation: 'critic_v3_calibration',
        task: 'copy_judgment',
        requestKey,
      },
      jsonSchema,
    });

    totalInputTokens += result.inputTokens ?? 0;
    totalOutputTokens += result.outputTokens ?? 0;

    const root = parseJsonRoot(result.text);
    const rawRows = Array.isArray(root?.assessments) ? root.assessments as Array<{ id?: unknown; assessment?: unknown }> : [];
    for (const item of batch) {
      const row = rawRows.find((r) => r?.id === item.id);
      const assessment: EditorialAssessment | null = parseEditorialAssessment(row?.assessment);
      if (!assessment) {
        throw new Error(`Invalid assessment returned for ${item.id}: ${JSON.stringify(row)}`);
      }
      const deterministicBlockers = originalEditorialPreflightBlockers(item.diagnosticCodes);
      const verdict = candidateEditorialDecision(assessment, ORIGINAL_EDITORIAL_QUALITY_THRESHOLD, deterministicBlockers);
      const breakoutRank = breakoutTakeRankScore(assessment, item.content, item.diagnosticCodes);
      const accepted = verdict.accepted && Number.isFinite(breakoutRank);

      outcomes.push({
        id: item.id,
        cohort: item.cohort,
        content: item.content,
        editorialScore: assessment.editorialScore,
        breakoutRank,
        voice: assessment.dimensions.voice.score,
        substance: assessment.dimensions.substance.score,
        conviction: assessment.dimensions.conviction.score,
        interest: assessment.dimensions.interest.score,
        originality: assessment.dimensions.originality.score,
        shapeNovelty: assessment.dimensions.shapeNovelty.score,
        hardBlockers: assessment.hardBlockers,
        deterministicBlockers,
        prescriptive: item.prescriptive,
        diagnosticCodes: item.diagnosticCodes,
        accepted,
        explanation: assessment.explanation,
      });
    }
  }

  const summaries = (['native', 'known_bad', 'near_miss'] as EvalCohort[]).map((cohort) =>
    summarizeCohort(cohort, outcomes.filter((o) => o.cohort === cohort)),
  );
  const misclassified = outcomes.filter((o) =>
    (o.cohort === 'native' && !o.accepted)
    || (o.cohort === 'known_bad' && o.accepted)
    || (o.cohort === 'near_miss' && (o.accepted || o.editorialScore >= 0.85)),
  );

  const report = {
    criticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION,
    threshold: ORIGINAL_EDITORIAL_QUALITY_THRESHOLD,
    targetModel,
    tokens: { input: totalInputTokens, output: totalOutputTokens },
    voiceExampleCount: voiceExamples.length,
    calibrationFlopsCount: calibrationFlops.length,
    summaries,
    misclassified,
    outcomes,
  };

  if (args.json) {
    stdout(JSON.stringify(report, null, 2));
    return report;
  }

  stdout(`\n=== Critic v3 Calibration Benchmark (${ORIGINAL_EDITORIAL_CRITIC_VERSION} | ${targetModel.provider}:${targetModel.model} | threshold=${ORIGINAL_EDITORIAL_QUALITY_THRESHOLD}) ===`);
  stdout(`Anchors: ${voiceExamples.length} human examples | Flops: ${calibrationFlops.length} | Pool: ${pool.length} items | Tokens: in=${totalInputTokens} out=${totalOutputTokens}\n`);
  stdout('Cohort     |  N | Min   | Med   | Mean  | Max   | >=0.85     | Accepted   | Rank  | Voice | Subst | Conv  | Inter | Orig');
  stdout('-----------|----|-------|-------|-------|-------|------------|------------|-------|-------|-------|-------|-------|------');
  for (const s of summaries) {
    const rankStr = Number.isFinite(s.meanBreakoutRank) ? s.meanBreakoutRank.toFixed(3) : '  -  ';
    stdout(
      `${s.cohort.padEnd(10)} | ${String(s.n).padStart(2)} | ${s.min.toFixed(3)} | ${s.median.toFixed(3)} | ${s.mean.toFixed(3)} | ${s.max.toFixed(3)} | ${String(s.ge085Count).padStart(2)}/${String(s.n).padEnd(2)} (${(s.ge085Rate * 100).toFixed(0).padStart(3)}%) | ${String(s.acceptedCount).padStart(2)}/${String(s.n).padEnd(2)} (${(s.acceptedRate * 100).toFixed(0).padStart(3)}%) | ${rankStr} | ${s.meanVoice.toFixed(3)} | ${s.meanSubstance.toFixed(3)} | ${s.meanConviction.toFixed(3)} | ${s.meanInterest.toFixed(3)} | ${s.meanOriginality.toFixed(3)}`,
    );
  }

  if (misclassified.length === 0) {
    stdout('\nMisclassified / Edge items: NONE (clean separation!)');
  } else {
    stdout(`\nMisclassified / Edge items (${misclassified.length}):`);
    for (const item of misclassified) {
      const rank = Number.isFinite(item.breakoutRank) ? item.breakoutRank.toFixed(3) : '-Inf';
      const blockers = [...new Set([...item.hardBlockers, ...item.deterministicBlockers])];
      stdout(
        `- [${item.cohort}] ${item.id} | ed=${item.editorialScore.toFixed(3)} rank=${rank} v=${item.voice.toFixed(2)} s=${item.substance.toFixed(2)} c=${item.conviction.toFixed(2)} acc=${item.accepted} blockers=[${blockers.join(',')}] diag=[${item.diagnosticCodes.join(',')}]`,
      );
      stdout(`    text: ${JSON.stringify(item.content)}`);
      stdout(`    note: ${item.explanation}`);
    }
  }
  return report;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath && import.meta.url === invokedPath) {
  runCalibrateCriticCli().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
