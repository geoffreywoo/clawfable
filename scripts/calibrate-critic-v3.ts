import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { seededBanditRandom } from '../lib/bandit-sampling';
import {
  EDITORIAL_ASSESSMENT_SCHEMA,
  GROUNDED_TAKE_ASSESSMENT,
  candidateEditorialDecision,
  editorialAssessmentRequest,
  parseEditorialAssessment,
  type EditorialAssessment,
} from '../lib/editorial-contract';
import {
  buildOriginalEditorialContext,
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
  isPrescriptiveDraft,
  PRODUCT_WISHLIST_TEMPLATE,
} from '../lib/shape-signature';
import type { VoiceProfile } from '../lib/soul-parser';
import type { SubjectPacket } from '../lib/subject-packet';
import {
  GEOFFREY_KNOWN_BAD_EVAL,
  GEOFFREY_NATIVE_EVAL,
  GEOFFREY_NEAR_MISS_EVAL,
} from '../test/fixtures/geoffrey-quality-eval';
import { loadEnvFileIntoProcess } from './clawfable';

export type EvalCohort = 'native' | 'known_bad' | 'near_miss';
export type CalibrationProvider = 'anthropic' | 'openai' | 'google' | 'all';
export type CalibrationScenario = 'baseline' | 'saturated';

export interface CliArgs {
  envFile?: string;
  provider: CalibrationProvider;
  scenario: CalibrationScenario;
  nearMissLimit: number;
  batchSize: number;
  repeats: number;
  seed: string;
  preserveCase: boolean;
  dryRun: boolean;
  json: boolean;
}

export interface EvalItem {
  id: string;
  cohort: EvalCohort;
  content: string;
  diagnosticCodes: string[];
  hardDiagnosticCodes: string[];
  softDiagnosticCodes: string[];
  preflightBlocked: boolean;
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

const FROZEN_OBSERVED_AT = '2026-12-01T00:00:00.000Z';
const FROZEN_EXPIRES_AT = '2026-12-04T00:00:00.000Z';

const BASELINE_ORIGINALS_SAMPLE = [
  'gpus are cheap until you try to wire a hundred megawatts to a substation.',
  'why does every defense startup pitch software when the procurement bottleneck is forging capacity?',
  'nuclear timelines compress fast once utilities stop pretending software margins apply to concrete.',
  'if labs keep bidding up transformer lead times, power developers end up owning the margin.',
  'defense procurement rewards whoever already survived a three-year qualification cycle.',
];

// Exercises stacked two-beat saturation, 4-of-5 imperative streak, and wishlist saturation.
const SATURATED_ORIGINALS_SAMPLE = [
  'build the boring battery supplier first.\n\nworry about the demo later.',
  'put telemetry on the factory crane before redesigning the workflow.\n\nthe log reveals the shift failure.',
  'i want an ai agent that reads supplier certs before funding day.',
  'keep the turbine supply contract simple.\n\nqualification takes longer than capital raises.',
  'show the unit cost at volume before claiming deployment speed.',
];

export function getScenarioRecentOriginals(scenario: CalibrationScenario): string[] {
  return scenario === 'saturated' ? [...SATURATED_ORIGINALS_SAMPLE] : [...BASELINE_ORIGINALS_SAMPLE];
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    provider: 'all',
    scenario: 'saturated',
    nearMissLimit: 15,
    batchSize: 6,
    repeats: 1,
    seed: 'critic-v3-bench-1',
    preserveCase: false,
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') {
      args.json = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--preserve-case') {
      args.preserveCase = true;
    } else if (token === '--env-file') {
      args.envFile = argv[++i];
      if (!args.envFile) throw new Error('Missing value after --env-file');
    } else if (token === '--provider') {
      const value = argv[++i];
      if (value !== 'anthropic' && value !== 'openai' && value !== 'google' && value !== 'all') {
        throw new Error('--provider must be "anthropic", "openai", "google", or "all"');
      }
      args.provider = value;
    } else if (token === '--scenario') {
      const value = argv[++i];
      if (value !== 'baseline' && value !== 'saturated') {
        throw new Error('--scenario must be "baseline" or "saturated"');
      }
      args.scenario = value;
    } else if (token === '--seed') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value after --seed');
      args.seed = value;
    } else if (token === '--repeats') {
      const raw = Number(argv[++i]);
      if (!Number.isInteger(raw) || raw < 1 || raw > 10) {
        throw new Error('--repeats must be an integer between 1 and 10');
      }
      args.repeats = raw;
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
      console.log('Usage: tsx scripts/calibrate-critic-v3.ts [--env-file .env.astra-audit.local] [--provider anthropic|openai|google|all] [--scenario baseline|saturated] [--repeats 1] [--seed critic-v3-bench-1] [--preserve-case] [--near-miss-limit 15] [--batch-size 6] [--dry-run] [--json]');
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

export function computeRubricHash(): string {
  return createHash('sha256')
    .update(JSON.stringify({
      criticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION,
      rubric: GROUNDED_TAKE_ASSESSMENT,
    }))
    .digest('hex')
    .slice(0, 16);
}

export function formatMisclassifiedHeader(res: {
  outcomeCount: number;
  misclassifiedCount: number;
  batchErrorsCount: number;
}): string {
  if (res.outcomeCount === 0) {
    return `Misclassified / Edge items: INCOMPLETE (no scored outcomes — ${res.batchErrorsCount} batch error(s))`;
  }
  if (res.batchErrorsCount > 0) {
    return `Misclassified / Edge items (${res.misclassifiedCount}, INCOMPLETE — ${res.batchErrorsCount} batch error(s)):`;
  }
  if (res.misclassifiedCount === 0) {
    return 'Misclassified / Edge items: NONE (clean separation!)';
  }
  return `Misclassified / Edge items (${res.misclassifiedCount}):`;
}

export function loadVoiceAnchorsAndFlops(cwd: string = process.cwd()): {
  voiceExamples: OriginalVoiceExample[];
  calibrationFlops: Array<{ id: string; text: string; likes: number; reposts: number }>;
  fixtureHash: string;
} {
  const fixturePath = path.resolve(cwd, 'test/fixtures/virality-measurements.json');
  const rawFixture = readFileSync(fixturePath, 'utf8');
  const parsed = JSON.parse(rawFixture) as {
    nativeCandidates: Array<[string, string, string, string, string, string, number, number, number, number, number, number, unknown, boolean]>;
    decemberLowSpread: Array<[string, string, string, string, string, string, number, number, number, number, number, number, unknown, boolean]>;
  };

  const nativeEvalNormalized = new Set(GEOFFREY_NATIVE_EVAL.map(normalizeText));
  const candidateAnchors = parsed.nativeCandidates
    .filter((row) => typeof row[2] === 'string' && row[2].trim().length > 0 && row[2].length <= 800)
    .filter((row) => !/https?:\/\/\S+/i.test(row[2]))
    .filter((row) => !nativeEvalNormalized.has(normalizeText(row[2])));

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

  const fixtureHash = createHash('sha256')
    .update(JSON.stringify({
      measurements: createHash('sha256').update(rawFixture).digest('hex'),
      nativeEval: GEOFFREY_NATIVE_EVAL,
      knownBadEval: GEOFFREY_KNOWN_BAD_EVAL,
      nearMissEval: GEOFFREY_NEAR_MISS_EVAL,
      anchors: voiceExamples.map((e) => e.id),
      flops: calibrationFlops.map((f) => f.id),
    }))
    .digest('hex')
    .slice(0, 16);

  return { voiceExamples, calibrationFlops, fixtureHash };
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

export interface PoolOptions {
  seed?: string;
  preserveCase?: boolean;
  scenario?: CalibrationScenario;
}

export function buildInterleavedPool(nearMissLimit: number, options: PoolOptions = {}): EvalItem[] {
  const preserveCase = options.preserveCase ?? false;
  const scenario = options.scenario ?? 'saturated';
  const seed = options.seed ?? 'critic-v3-bench-1';
  const recentOriginals = getScenarioRecentOriginals(scenario);

  const rawPool: Array<{ cohort: EvalCohort; content: string }> = [
    ...GEOFFREY_NATIVE_EVAL.map((text) => ({ cohort: 'native' as const, content: preserveCase ? text : text.toLowerCase() })),
    ...GEOFFREY_KNOWN_BAD_EVAL.map((text) => ({ cohort: 'known_bad' as const, content: preserveCase ? text : text.toLowerCase() })),
    ...sampleNearMisses(nearMissLimit).map((text) => ({ cohort: 'near_miss' as const, content: preserveCase ? text : text.toLowerCase() })),
  ];

  // Seeded Fisher-Yates shuffle decorrelates cohort identity from batch index and slot position.
  const rand = seededBanditRandom(`${seed}:${scenario}:${preserveCase ? 'raw' : 'lower'}`);
  for (let i = rawPool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [rawPool[i], rawPool[j]] = [rawPool[j], rawPool[i]];
  }

  return rawPool.map((entry, idx) => {
    const id = `c${String(idx + 1).padStart(2, '0')}`;
    const shape = assessRollingShapeDiversity(entry.content, recentOriginals);
    const diagnosticCodes = [...shape.diagnosticCodes];
    if (PRODUCT_WISHLIST_TEMPLATE.test(entry.content)) {
      diagnosticCodes.push('generic_product_wishlist');
    }
    const uniqueDiagnostics = [...new Set(diagnosticCodes)];
    const hardDiagnosticCodes = uniqueDiagnostics.filter(
      (code) => originalEditorialPreflightBlockers([code]).length > 0,
    );
    const softDiagnosticCodes = uniqueDiagnostics.filter(
      (code) => !hardDiagnosticCodes.includes(code),
    );
    return {
      id,
      cohort: entry.cohort,
      content: entry.content,
      diagnosticCodes: uniqueDiagnostics,
      hardDiagnosticCodes,
      softDiagnosticCodes,
      preflightBlocked: hardDiagnosticCodes.length > 0,
      prescriptive: isPrescriptiveDraft(entry.content),
    };
  });
}

export function buildGeoffreyEvalContext(
  voiceExamples: OriginalVoiceExample[],
  calibrationFlops: Array<{ id: string; text: string; likes: number; reposts: number }>,
  scenario: CalibrationScenario = 'saturated',
): OriginalEditorialContext {
  // Neutral @geoffwoo VoiceProfile built via production builder with zero rubric-spoiler hints.
  const voiceProfile: VoiceProfile = {
    accountHandle: 'geoffwoo',
    tone: 'technical operator/investor',
    topics: ['AI', 'hardware', 'silicon', 'robotics', 'energy', 'markets', 'startups'],
    antiGoals: [
      'Never invent personal encounters, private conversations, customer quotes, or unverified metrics.',
    ],
    communicationStyle: 'compressed, casual, direct voice on startups, hardware, frontier AI, capital allocation, and industrial bottlenecks.',
    summary: 'Venture investor and founder writing direct, high-conviction observations on startups, AI, hardware, energy, and markets.',
  };

  const subject: SubjectPacket = {
    version: 'subject-packet-1',
    clockKind: 'editorial_horizon',
    subject: 'Standalone @geoffwoo post across AI, hardware, silicon, robotics, energy, markets, and startups',
    sourceIds: [],
    supportedFacts: [],
    unverifiedContext: null,
    permittedModes: ['opinion', 'prediction'],
    observedAt: FROZEN_OBSERVED_AT,
    expiresAt: FROZEN_EXPIRES_AT,
    interest: { kind: 'durable_interest', relevance: 0.9 },
  };

  return buildOriginalEditorialContext({
    voiceProfile,
    subject,
    contentMode: 'opinion',
    voiceExamples,
    recentOriginals: getScenarioRecentOriginals(scenario),
    calibrationFlops,
  });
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

export function summarizeCohort(cohort: EvalCohort, rows: EvalOutcome[], preflightBlockedCount = 0) {
  const scores = rows.map((r) => r.editorialScore);
  const finiteRanks = rows.map((r) => r.breakoutRank).filter((v) => Number.isFinite(v));
  const rejectedByFloorCount = rows.length - finiteRanks.length;
  const highBarCount = rows.filter((r) => r.editorialScore >= 0.85).length;
  const acceptedCount = rows.filter((r) => r.accepted).length;
  return {
    cohort,
    n: rows.length,
    preflightBlockedCount,
    min: rows.length ? Math.min(...scores) : 0,
    median: median(scores),
    mean: mean(scores),
    max: rows.length ? Math.max(...scores) : 0,
    meanBreakoutRank: finiteRanks.length ? mean(finiteRanks) : null,
    rejectedByFloorCount,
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

  const judgeablePool = pool.filter((item) => !item.preflightBlocked);
  for (let start = 0; start < judgeablePool.length; start += batchSize) {
    const batch = judgeablePool.slice(start, start + batchSize);
    const batchIndex = Math.floor(start / batchSize) + 1;
    const diagnosticEntries = batch
      .filter((item) => item.softDiagnosticCodes.length > 0)
      .map((item) => [item.id, item.softDiagnosticCodes] as const);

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

  const targetByProvider = {
    anthropic: { provider: 'anthropic' as const, model: 'claude-fable-5' },
    openai: { provider: 'openai' as const, model: OPENAI_ASTRA_MODEL },
    google: { provider: 'google' as const, model: GEMINI_CARBON_MODEL },
  };
  const targets = args.provider === 'all'
    ? [targetByProvider.anthropic, targetByProvider.openai, targetByProvider.google]
    : [targetByProvider[args.provider]];

  const { voiceExamples, calibrationFlops, fixtureHash } = loadVoiceAnchorsAndFlops(cwd);
  const rubricHash = computeRubricHash();
  const context = buildGeoffreyEvalContext(voiceExamples, calibrationFlops, args.scenario);

  if (args.dryRun) {
    const runs = targets.flatMap((target) =>
      Array.from({ length: args.repeats }, (_, repeatIndex) => {
        const repeatSeed = args.repeats === 1 ? args.seed : `${args.seed}:r${repeatIndex + 1}`;
        const pool = buildInterleavedPool(args.nearMissLimit, {
          seed: repeatSeed,
          preserveCase: args.preserveCase,
          scenario: args.scenario,
        });
        const judgeablePool = pool.filter((item) => !item.preflightBlocked);
        const batches = buildCalibrationBatches(pool, args.batchSize, context, target.model);
        return {
          targetModel: target,
          repeat: repeatIndex + 1,
          seed: repeatSeed,
          poolSize: pool.length,
          judgeablePoolSize: judgeablePool.length,
          preflightBlockedCount: pool.length - judgeablePool.length,
          diagnosticsTriggered: pool.filter((item) => item.diagnosticCodes.length > 0).length,
          softDiagnosticsTriggered: judgeablePool.filter((item) => item.softDiagnosticCodes.length > 0).length,
          cohortCounts: {
            native: pool.filter((item) => item.cohort === 'native').length,
            known_bad: pool.filter((item) => item.cohort === 'known_bad').length,
            near_miss: pool.filter((item) => item.cohort === 'near_miss').length,
          },
          batches: batches.map((b) => ({
            batchIndex: b.batchIndex,
            requestKey: b.requestKey,
            itemIds: b.batch.map((item) => item.id),
            cohorts: b.batch.map((item) => item.cohort),
            systemChars: b.system.length,
            promptChars: b.prompt.length,
          })),
        };
      }),
    );

    const dryRunReport = {
      dryRun: true,
      criticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION,
      threshold: ORIGINAL_EDITORIAL_QUALITY_THRESHOLD,
      fixtureHash,
      rubricHash,
      scenario: args.scenario,
      preserveCase: args.preserveCase,
      saturatedShapes: context.saturatedShapes || [],
      voiceExampleCount: voiceExamples.length,
      calibrationFlopsCount: calibrationFlops.length,
      targets,
      repeats: args.repeats,
      runs,
    };
    if (args.json) {
      stdout(JSON.stringify(dryRunReport, null, 2));
    } else {
      stdout(`\n=== Critic v3 Calibration DRY RUN (${ORIGINAL_EDITORIAL_CRITIC_VERSION} | fixture=${fixtureHash} | rubric=${rubricHash} | scenario=${args.scenario} | lowercase=${!args.preserveCase}) ===`);
      stdout(`Anchors: ${voiceExamples.length} URL-free human examples | Flops: ${calibrationFlops.length} | SaturatedShapes: [${(context.saturatedShapes || []).join(',')}] | Targets: ${targets.map((t) => `${t.provider}:${t.model}`).join(', ')} | Repeats: ${args.repeats}`);
      for (const run of runs) {
        stdout(`  Target ${run.targetModel.provider}:${run.targetModel.model} (repeat=${run.repeat}, seed=${run.seed}, preflightBlk=${run.preflightBlockedCount}, softDiag=${run.softDiagnosticsTriggered}/${run.judgeablePoolSize}):`);
        for (const b of run.batches) {
          stdout(`  - batch ${b.batchIndex}: items=[${b.itemIds.join(',')}] cohorts=[${b.cohorts.join(',')}] reqKey=${b.requestKey.slice(0, 12)}`);
        }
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
  const providerResults: Array<{
    targetModel: { provider: 'anthropic' | 'openai' | 'google'; model: string };
    repeatsRequested: number;
    repeatsCompleted: number;
    batchesTotal: number;
    batchesCompleted: number;
    outcomeCount: number;
    requestKeys: string[];
    tokens: { input: number; output: number };
    summaries: ReturnType<typeof summarizeCohort>[];
    misclassified: EvalOutcome[];
    batchErrors: string[];
  }> = [];

  for (const targetModel of targets) {
    const outcomes: EvalOutcome[] = [];
    const batchErrors: string[] = [];
    const requestKeys: string[] = [];
    let repeatsCompleted = 0;
    let batchesTotal = 0;
    let batchesCompleted = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    const preflightBlockedByCohort: Record<EvalCohort, number> = {
      native: 0,
      known_bad: 0,
      near_miss: 0,
    };

    for (let repeatIndex = 0; repeatIndex < args.repeats; repeatIndex += 1) {
      const repeatSeed = args.repeats === 1 ? args.seed : `${args.seed}:r${repeatIndex + 1}`;
      const pool = buildInterleavedPool(args.nearMissLimit, {
        seed: repeatSeed,
        preserveCase: args.preserveCase,
        scenario: args.scenario,
      });
      for (const item of pool) {
        if (item.preflightBlocked) preflightBlockedByCohort[item.cohort] += 1;
      }
      const batches = buildCalibrationBatches(pool, args.batchSize, context, targetModel.model);
      batchesTotal += batches.length;
      let repeatBatchErrors = 0;

      for (const { batchIndex, batch, system, prompt, requestKey, jsonSchema } of batches) {
        const repeatRequestKey = `${requestKey}:r${repeatIndex + 1}`;
        requestKeys.push(repeatRequestKey);
        try {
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
              requestKey: repeatRequestKey,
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
              throw new Error(`Invalid assessment returned for ${item.id} in batch ${batchIndex}`);
            }
            const deterministicBlockers = originalEditorialPreflightBlockers(item.diagnosticCodes);
            const verdict = candidateEditorialDecision(assessment, ORIGINAL_EDITORIAL_QUALITY_THRESHOLD, deterministicBlockers);
            const breakoutRank = breakoutTakeRankScore(assessment, item.content, item.diagnosticCodes);
            const accepted = verdict.accepted && Number.isFinite(breakoutRank);

            outcomes.push({
              id: args.repeats > 1 ? `r${repeatIndex + 1}:${item.id}` : item.id,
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
          batchesCompleted += 1;
        } catch (error) {
          repeatBatchErrors += 1;
          batchErrors.push(`repeat=${repeatIndex + 1} batch=${batchIndex}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (repeatBatchErrors === 0) {
        repeatsCompleted += 1;
      }
    }

    const summaries = (['native', 'known_bad', 'near_miss'] as EvalCohort[]).map((cohort) =>
      summarizeCohort(cohort, outcomes.filter((o) => o.cohort === cohort), preflightBlockedByCohort[cohort]),
    );
    const misclassified = outcomes.filter((o) =>
      (o.cohort === 'native' && !o.accepted)
      || (o.cohort === 'known_bad' && o.accepted)
      || (o.cohort === 'near_miss' && (o.accepted || o.editorialScore >= 0.85)),
    );

    providerResults.push({
      targetModel,
      repeatsRequested: args.repeats,
      repeatsCompleted,
      batchesTotal,
      batchesCompleted,
      outcomeCount: outcomes.length,
      requestKeys,
      tokens: { input: totalInputTokens, output: totalOutputTokens },
      summaries,
      misclassified,
      batchErrors,
    });
  }

  const report = {
    criticVersion: ORIGINAL_EDITORIAL_CRITIC_VERSION,
    threshold: ORIGINAL_EDITORIAL_QUALITY_THRESHOLD,
    fixtureHash,
    rubricHash,
    scenario: args.scenario,
    preserveCase: args.preserveCase,
    seed: args.seed,
    repeats: args.repeats,
    voiceExampleCount: voiceExamples.length,
    calibrationFlopsCount: calibrationFlops.length,
    providerResults,
  };

  if (args.json) {
    stdout(JSON.stringify(report, null, 2));
    return report;
  }

  for (const res of providerResults) {
    stdout(`\n=== Critic v3 Calibration Benchmark (${ORIGINAL_EDITORIAL_CRITIC_VERSION} | ${res.targetModel.provider}:${res.targetModel.model} | fixture=${fixtureHash} | rubric=${rubricHash} | scenario=${args.scenario} | lowercase=${!args.preserveCase}) ===`);
    stdout(`Anchors: ${voiceExamples.length} human examples | Flops: ${calibrationFlops.length} | Repeats: ${res.repeatsCompleted}/${res.repeatsRequested} | Batches: ${res.batchesCompleted}/${res.batchesTotal} | Tokens: in=${res.tokens.input} out=${res.tokens.output}\n`);
    stdout('Cohort     |  N | PreBlk | Min   | Med   | Mean  | Max   | >=0.85     | Accepted   | FloorRej | Rank  | Voice | Subst | Conv  | Inter | Orig');
    stdout('-----------|----|--------|-------|-------|-------|-------|------------|------------|----------|-------|-------|-------|-------|-------|------');
    for (const s of res.summaries) {
      const rankStr = s.meanBreakoutRank !== null && Number.isFinite(s.meanBreakoutRank) ? s.meanBreakoutRank.toFixed(3) : '  -  ';
      stdout(
        `${s.cohort.padEnd(10)} | ${String(s.n).padStart(2)} | ${String(s.preflightBlockedCount).padStart(6)} | ${s.min.toFixed(3)} | ${s.median.toFixed(3)} | ${s.mean.toFixed(3)} | ${s.max.toFixed(3)} | ${String(s.ge085Count).padStart(2)}/${String(s.n).padEnd(2)} (${(s.ge085Rate * 100).toFixed(0).padStart(3)}%) | ${String(s.acceptedCount).padStart(2)}/${String(s.n).padEnd(2)} (${(s.acceptedRate * 100).toFixed(0).padStart(3)}%) | ${String(s.rejectedByFloorCount).padStart(8)} | ${rankStr} | ${s.meanVoice.toFixed(3)} | ${s.meanSubstance.toFixed(3)} | ${s.meanConviction.toFixed(3)} | ${s.meanInterest.toFixed(3)} | ${s.meanOriginality.toFixed(3)}`,
      );
    }

    if (res.batchErrors.length > 0) {
      stdout(`\nBatch errors (${res.batchErrors.length}):`);
      for (const err of res.batchErrors) stdout(`- ${err}`);
    }

    const header = formatMisclassifiedHeader({
      outcomeCount: res.outcomeCount,
      misclassifiedCount: res.misclassified.length,
      batchErrorsCount: res.batchErrors.length,
    });
    stdout(`\n${header}`);
    for (const item of res.misclassified) {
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
