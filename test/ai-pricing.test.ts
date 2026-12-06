import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateAiUsageCostUsd, hasAiModelPricing } from '@/lib/ai-pricing';

describe('GPT-6.1 Sol and GPT-6 Luna API pricing', () => {
  beforeEach(() => vi.stubEnv('AI_MODEL_COSTS_USD_PER_MILLION_JSON', ''));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { model: 'gpt-6.1-sol', input: 0.002, output: 0.01, combined: 0.012 },
    { model: 'gpt-6-luna', input: 0.0001, output: 0.0005, combined: 0.0006 },
  ])('prices $model with uncached standard input and output rates', ({ model, input, output, combined }) => {
    expect(hasAiModelPricing(model)).toBe(true);
    expect(estimateAiUsageCostUsd(model, 1000, 0)).toBe(input);
    expect(estimateAiUsageCostUsd(model, 0, 1000)).toBe(output);
    expect(estimateAiUsageCostUsd(model, 1000, 1000)).toBe(combined);
    expect(estimateAiUsageCostUsd(model, 0, 0)).toBe(0);
  });

  it.each([
    { model: 'gpt-6.1-sol', atThreshold: 0.554, aboveThreshold: 1.103004, longContext: 1.215 },
    { model: 'gpt-6-luna', atThreshold: 0.0277, aboveThreshold: 0.05515, longContext: 0.06075 },
  ])('applies whole-request long-context rates to $model only above 272K input', ({ model, atThreshold, aboveThreshold, longContext }) => {
    expect(estimateAiUsageCostUsd(model, 272000, 1000)).toBe(atThreshold);
    expect(estimateAiUsageCostUsd(model, 272001, 1000)).toBe(aboveThreshold);
    expect(estimateAiUsageCostUsd(model, 300000, 1000)).toBe(longContext);
  });

  it.each(['gpt-6.1-sol', 'gpt-6-luna'])('rejects missing and invalid token counts for %s', (model) => {
    for (const value of [null, undefined, -1, NaN, Infinity]) {
      expect(estimateAiUsageCostUsd(model, value, 1000)).toBeNull();
      expect(estimateAiUsageCostUsd(model, 1000, value)).toBeNull();
    }
  });

  it('does not infer rates for unconfigured model names or snapshots', () => {
    for (const model of ['gpt-6.1-sol-mini', 'gpt-6-luna-mini', 'gpt-6.1-sol-unknown', 'unknown-model']) {
      expect(hasAiModelPricing(model)).toBe(false);
      expect(estimateAiUsageCostUsd(model, 1000, 1000)).toBeNull();
    }
  });

  it('preserves exact-model overrides and long-context multipliers', () => {
    vi.stubEnv('AI_MODEL_COSTS_USD_PER_MILLION_JSON', JSON.stringify({
      'gpt-6.1-sol': { input: 3, output: 12 },
      'gpt-6-luna': { input: -1, output: 0.5 },
    }));
    expect(estimateAiUsageCostUsd('gpt-6.1-sol', 1000, 1000)).toBe(0.015);
    expect(estimateAiUsageCostUsd('gpt-6.1-sol', 272001, 1000)).toBe(1.650006);
    expect(estimateAiUsageCostUsd('gpt-6-luna', 1000, 1000)).toBe(0.0006);
    expect(estimateAiUsageCostUsd('gpt-6-astra', 1000, 1000)).toBe(0.06);
  });
});

describe('GPT-5.6 Sol API pricing', () => {
  beforeEach(() => vi.stubEnv('AI_MODEL_COSTS_USD_PER_MILLION_JSON', ''));
  afterEach(() => vi.unstubAllEnvs());

  it.each(['gpt-5.6', 'gpt-5.6-sol'])('prices %s at the current $4 input/$20 output rates per million tokens', (model) => {
    expect(hasAiModelPricing(model)).toBe(true);
    expect(estimateAiUsageCostUsd(model, 1000, 0)).toBe(0.004);
    expect(estimateAiUsageCostUsd(model, 0, 1000)).toBe(0.02);
    expect(estimateAiUsageCostUsd(model, 1000, 1000)).toBe(0.024);
  });

  it.each(['gpt-5.6', 'gpt-5.6-sol'])('applies long-context rates to all %s tokens only above 272K input', (model) => {
    expect(estimateAiUsageCostUsd(model, 272000, 1000)).toBe(1.108);
    expect(estimateAiUsageCostUsd(model, 272001, 1000)).toBe(2.206008);
    expect(estimateAiUsageCostUsd(model, 300000, 1000)).toBe(2.43);
  });

  it('preserves Astra rates and does not assign Sol pricing to other GPT-5.6 family models', () => {
    expect(estimateAiUsageCostUsd('gpt-6-astra', 1000, 1000)).toBe(0.06);
    expect(estimateAiUsageCostUsd('gpt-6-astra', 300000, 1000)).toBe(6.075);
    for (const model of ['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6-sol-mini']) {
      expect(hasAiModelPricing(model)).toBe(false);
      expect(estimateAiUsageCostUsd(model, 1000, 1000)).toBeNull();
    }
  });

  it('applies GPT-5.5 long-context multipliers without changing its $5/$30 standard rates', () => {
    expect(estimateAiUsageCostUsd('gpt-5.5', 1000, 1000)).toBe(0.035);
    expect(estimateAiUsageCostUsd('gpt-5.5', 272000, 1000)).toBe(1.39);
    expect(estimateAiUsageCostUsd('gpt-5.5', 272001, 1000)).toBe(2.76501);
    expect(estimateAiUsageCostUsd('gpt-5.5', 300000, 1000)).toBe(3.045);
  });

  it('retains valid explicit pricing overrides and rejects missing/invalid token counts', () => {
    vi.stubEnv('AI_MODEL_COSTS_USD_PER_MILLION_JSON', JSON.stringify({ 'gpt-5.6-sol': { input: 6, output: 25 } }));
    expect(estimateAiUsageCostUsd('gpt-5.6-sol', 1000, 1000)).toBe(0.031);
    expect(estimateAiUsageCostUsd('gpt-5.6', 1000, 1000)).toBe(0.024);
    for (const value of [null, undefined, -1, NaN, Infinity]) {
      expect(estimateAiUsageCostUsd('gpt-5.6-sol', value, 1000)).toBeNull();
      expect(estimateAiUsageCostUsd('gpt-5.6-sol', 1000, value)).toBeNull();
    }
  });
});
