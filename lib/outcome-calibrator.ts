import { classifyDraftShapeSignature, isPrescriptiveDraft } from './shape-signature';
import { seededBanditRandom } from './bandit-sampling';
import type { EditorialAssessment } from './editorial-contract';

export const CALIBRATED_OUTCOME_WEIGHT = 0.30;
export const OUTCOME_CALIBRATOR_VERSION = 'ridge-logistic-spread-4';
export const CALIBRATOR_FEATURE_NAMES = ['editorialScore', 'interest', 'originality', 'conviction', 'substance',
  'topicP90Prior', 'armBreakoutPrior', 'boldPosture', 'hasConcreteStake', 'hedgedOpener', 'charLenBucket'] as const;
const boldPostures = new Set(['civilizational_bet', 'status_takedown', 'dinner_provocation', 'high_voltage_shitpoast', 'short_punch']);
const KNOWN_POSTURES = new Set(['civilizational_bet', 'status_takedown', 'one_liner', 'dinner_provocation', 'named_conviction', 'question', 'high_voltage_shitpoast', 'short_punch', 'personal_wishlist']);
const stake = /\b(?:dollars?|price[sd]?|costs?|rent|budget|bill|seats?|capital|money|equity|revenue|ownership|scarce|scarcity|land|labor|customers?|buyers?|jobs?|energy|power|currency|hegemony|deadline|20\d{2})\b/i;
const unit = (value: number | undefined, fallback: number) => Number.isFinite(value) ? Math.max(0, Math.min(1, value!)) : fallback;

export interface CalibratorInput {
  content: string;
  assessment?: EditorialAssessment | null;
  posture?: string | null;
  topicP90Prior?: number;
  armBreakoutPrior?: number;
}

export function textCalibratorSignals(content: string, posture?: string | null) {
  const text = content.trim();
  const shape = classifyDraftShapeSignature(text);
  const hedgedOpener = isPrescriptiveDraft(text);
  const shapeBold = ['short_punch', 'first_person_bet', 'conditional_either'].includes(shape.openingClass);
  const knownExplicitPosture = posture && KNOWN_POSTURES.has(posture)
    && posture !== 'named_conviction' && posture !== 'one_liner';
  const boldPosture = !hedgedOpener && (
    knownExplicitPosture
      ? boldPostures.has(posture!)
      : shapeBold
  );
  return { boldPosture, hedgedOpener, hasConcreteStake: stake.test(text) };
}

export function criticCalibratorFeatures(assessment?: EditorialAssessment | null): number[] {
  const dimensions = assessment?.dimensions;
  return [unit(assessment?.editorialScore, .5), unit(dimensions?.interest?.score, .5),
    unit(dimensions?.originality?.score, .5), unit(dimensions?.conviction?.score, .5), unit(dimensions?.substance?.score, .5)];
}

/** Only information available before publication. Training separately requires an observed editorial assessment. */
export function extractCalibratorFeatures(input: CalibratorInput): number[] {
  const { boldPosture, hedgedOpener, hasConcreteStake } = textCalibratorSignals(input.content, input.posture);
  return [...criticCalibratorFeatures(input.assessment), unit(input.topicP90Prior, .1), unit(input.armBreakoutPrior, .1), Number(boldPosture), Number(hasConcreteStake),
    Number(hedgedOpener), Math.min(4, Math.floor(Array.from(input.content.trim()).length / 80)) / 4];
}

export interface CalibratorSample { features: number[]; beatHumanP50: boolean; hitHumanP90: boolean }
interface LogisticHead { intercept: number; weights: number[] }
type Target = 'beatHumanP50' | 'hitHumanP90';
export interface OutcomeCalibrator {
  version: typeof OUTCOME_CALIBRATOR_VERSION;
  sampleCount: number;
  fittedAt: string | null;
  calibrated: boolean;
  calibratedWeight: number;
  nestedTargets: boolean;
  positivesP50: number;
  positivesP90: number;
  cvAurocP50: number | null;
  cvAurocP90: number | null;
  inversionGuarded?: boolean;
  centers: number[];
  scales: number[];
  p50: LogisticHead & { active: boolean };
  p90: LogisticHead & { active: boolean };
}

const FOLDS = 5;
const CRITIC_AXIS_COUNT = 5;
const EDITORIAL_SCORE = CALIBRATOR_FEATURE_NAMES.indexOf('editorialScore');
const MIN_EDITORIAL_WEIGHT = -.05;
const MAX_NEGATIVE_PRIMARY_WEIGHT = -.20;
const MIN_RAW_CRITIC_SLOPE = -.35;
const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

export function minimumQualifiedCvAuroc(n: number, positives: number): number {
  const negatives = n - positives;
  if (!Number.isInteger(n) || n < 24 || !Number.isInteger(positives) || positives < 6 || negatives <= 0) return 1;
  return Math.max(.60, .50 + 3 * Math.sqrt((n + 1) / (12 * positives * negatives)));
}

function isCriticInverted(head: LogisticHead, scales: number[]): boolean {
  const axisSum = head.weights.slice(0, CRITIC_AXIS_COUNT).reduce((sum, w) => sum + w, 0);
  const rawAxisSum = head.weights.slice(0, CRITIC_AXIS_COUNT)
    .reduce((sum, w, j) => sum + w / Math.max(1e-6, scales[j] || .15), 0);
  const primary = head.weights[EDITORIAL_SCORE];
  if (axisSum < MIN_EDITORIAL_WEIGHT || rawAxisSum < MIN_RAW_CRITIC_SLOPE) return true;
  if (primary < MAX_NEGATIVE_PRIMARY_WEIGHT) return true;
  if (primary < MIN_EDITORIAL_WEIGHT && (axisSum < .05 || rawAxisSum < .25)) return true;
  return false;
}
const validVector = (x: unknown): x is number[] =>
  Array.isArray(x) && x.length === CALIBRATOR_FEATURE_NAMES.length && CALIBRATOR_FEATURE_NAMES.every((_, j) => Number.isFinite(x[j]));
export const validCalibratorFeatures = (x: unknown): x is number[] =>
  validVector(x) && x.every(v => v >= 0 && v <= 1);

function dot(a: number[], b: number[]) {
  let sum = 0;
  for (let j = 0; j < a.length; j++) sum += a[j] * b[j];
  return sum;
}

function standardize(features: number[], centers: number[], scales: number[]) {
  return features.map((v, j) => (v - centers[j]) / scales[j]);
}

function trainingDesign(rows: CalibratorSample[]) {
  const n = Math.max(1, rows.length);
  const centers = CALIBRATOR_FEATURE_NAMES.map((_, j) => rows.reduce((sum, row) => sum + row.features[j], 0) / n);
  const scales = centers.map((center, j) =>
    Math.max(.15, Math.sqrt(rows.reduce((sum, row) => sum + (row.features[j] - center) ** 2, 0) / n)));
  const x = rows.map(row => standardize(row.features, centers, scales));
  return { centers, scales, x };
}

/** Batch logistic regression with an unpenalized intercept and zero-centered L2 on every coefficient. */
function fitHead(x: number[][], labels: boolean[], ridge: number): LogisticHead {
  const n = x.length, positives = labels.filter(Boolean).length;
  const weights = CALIBRATOR_FEATURE_NAMES.map(() => 0);
  // Finite shadow intercept for an empty or single-class sample.
  let intercept = Math.log((positives + .5) / (n - positives + .5));
  if (!positives || positives === n) return { intercept, weights };
  const step = 1 / (.25 * (1 + x.reduce((sum, row) => sum + dot(row, row), 0) / n) + ridge);
  for (let iteration = 0; iteration < 180; iteration++) {
    const gradient = weights.map(w => ridge * w);
    let interceptGradient = 0;
    for (let i = 0; i < n; i++) {
      const residual = (sigmoid(intercept + dot(weights, x[i])) - Number(labels[i])) / n;
      interceptGradient += residual;
      for (let j = 0; j < weights.length; j++) gradient[j] += residual * x[i][j];
    }
    intercept -= step * interceptGradient;
    for (let j = 0; j < weights.length; j++) weights[j] -= step * gradient[j];
    if (Math.abs(interceptGradient) < 1e-7 && gradient.every(g => Math.abs(g) < 1e-7)) break;
  }
  return { intercept, weights };
}

/** Mann–Whitney AUROC. A tied positive/negative pair receives half credit. */
function auroc(scores: number[], labels: boolean[], positives: number) {
  const sorted = scores.map((score, i) => ({ score, positive: labels[i] })).sort((a, b) => a.score - b.score);
  let wins = 0, lowerNegatives = 0;
  for (let start = 0; start < sorted.length;) {
    let end = start, hits = 0;
    while (end < sorted.length && sorted[end].score === sorted[start].score) {
      hits += Number(sorted[end].positive);
      end++;
    }
    const negatives = end - start - hits;
    wins += hits * (lowerNegatives + negatives / 2);
    lowerNegatives += negatives;
    start = end;
  }
  return wins / (positives * (labels.length - positives));
}

function outOfFoldAuroc(rows: CalibratorSample[], target: Target, positives: number, ridge: number): number | null {
  if (Math.min(positives, rows.length - positives) < FOLDS) return null;
  const labels = rows.map(row => row[target]);
  const strata: number[][] = [[], []];
  labels.forEach((label, i) => strata[Number(label)].push(i));
  const random = seededBanditRandom(OUTCOME_CALIBRATOR_VERSION + target);
  const folds: number[] = [];
  for (const stratum of strata) {
    for (let i = stratum.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [stratum[i], stratum[j]] = [stratum[j], stratum[i]];
    }
    stratum.forEach((index, i) => { folds[index] = i % FOLDS; });
  }
  const scores: number[] = [];
  for (let fold = 0; fold < FOLDS; fold++) {
    const train = rows.filter((_, i) => folds[i] !== fold);
    const { centers, scales, x } = trainingDesign(train);
    const head = fitHead(x, train.map(row => row[target]), ridge);
    rows.forEach((row, i) => {
      if (folds[i] === fold) scores[i] = head.intercept + dot(head.weights, standardize(row.features, centers, scales));
    });
  }
  return auroc(scores, labels, positives);
}

function qualifies(head: LogisticHead, scales: number[], n: number, positives: number, cv: number | null): boolean {
  return Number.isInteger(n) && n >= 24 && Number.isInteger(positives) && positives >= 6 && positives < n
    && Number.isFinite(cv) && cv >= minimumQualifiedCvAuroc(n, positives) && cv <= 1 && !isCriticInverted(head, scales);
}

export function fitOutcomeCalibrator(samples: CalibratorSample[], options: { ridge?: number; fittedAt?: string } = {}): OutcomeCalibrator {
  const rows = samples.filter(row => validCalibratorFeatures(row.features)
    && typeof row.beatHumanP50 === 'boolean' && typeof row.hitHumanP90 === 'boolean');
  const n = rows.length;
  const ridge = Math.max(.001, unit(options.ridge, .08));
  const { centers, scales, x } = trainingDesign(rows);
  function fit(target: Target) {
    const labels = rows.map(row => row[target]);
    const positives = labels.filter(Boolean).length;
    const head = fitHead(x, labels, ridge);
    const cv = outOfFoldAuroc(rows, target, positives, ridge);
    return { positives, cv, head: { ...head, active: qualifies(head, scales, n, positives, cv) } };
  }
  const p50 = fit('beatHumanP50'), p90 = fit('hitHumanP90');
  const share = percentileOutcomeScore(Number(p50.head.active), Number(p90.head.active));
  return {
    version: OUTCOME_CALIBRATOR_VERSION, sampleCount: n, fittedAt: options.fittedAt ?? null,
    centers, scales, p50: p50.head, p90: p90.head, positivesP50: p50.positives, positivesP90: p90.positives,
    cvAurocP50: p50.cv, cvAurocP90: p90.cv, calibrated: share > 0, calibratedWeight: CALIBRATED_OUTCOME_WEIGHT * share,
    inversionGuarded: [p50, p90].some(result => isCriticInverted(result.head, scales)),
    nestedTargets: rows.every(row => !row.hitHumanP90 || row.beatHumanP50),
  };
}

export function percentileOutcomeScore(beatP50: number, hitP90: number): number {
  return .4 * beatP50 + .6 * hitP90;
}

export function predictOutcomeCalibrator(model: OutcomeCalibrator | null | undefined, features: number[]) {
  const valid = model?.version === OUTCOME_CALIBRATOR_VERSION && validCalibratorFeatures(features) && validVector(model.centers)
    && validVector(model.scales) && model.scales.every(s => s > 0)
    && [model.p50, model.p90].every(h => h && Number.isFinite(h.intercept) && validVector(h.weights));
  const x = valid ? standardize(features, model.centers, model.scales) : [];
  const probability = (head: LogisticHead) => sigmoid(head.intercept + dot(head.weights, x));
  const p50Active = Boolean(valid && model.calibrated && model.p50.active && qualifies(model.p50, model.scales, model.sampleCount, model.positivesP50, model.cvAurocP50));
  const p90Active = Boolean(valid && model.calibrated && model.p90.active && qualifies(model.p90, model.scales, model.sampleCount, model.positivesP90, model.cvAurocP90));
  const pBeatHumanP50 = valid ? probability(model.p50) : .5;
  const p90 = valid ? probability(model.p90) : .1;
  // A shadow P50 must never cap a validated P90 used for ranking.
  const pHitHumanP90 = model?.nestedTargets && p50Active && p90Active ? Math.min(p90, pBeatHumanP50) : p90;
  const share = percentileOutcomeScore(Number(p50Active), Number(p90Active));
  const calibratedScore = share ? percentileOutcomeScore(p50Active ? pBeatHumanP50 : 0, p90Active ? pHitHumanP90 : 0) / share
    : percentileOutcomeScore(pBeatHumanP50, pHitHumanP90);
  return { pBeatHumanP50, pHitHumanP90, p50Active, p90Active, calibratedScore, calibrated: share > 0,
    calibratedWeight: CALIBRATED_OUTCOME_WEIGHT * share };
}

export function blendCalibratedOutcome(empirical: number, prediction: ReturnType<typeof predictOutcomeCalibrator>): number {
  if (!prediction.calibrated || !Number.isFinite(prediction.calibratedScore)) return empirical;
  return empirical + prediction.calibratedWeight * (prediction.calibratedScore - empirical);
}
