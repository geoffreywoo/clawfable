import type { BanditPolicy } from './bandit';
import type { SourcePlannerPlan } from './source-planner';

export interface ContentStyleConfig {
  lengthMix: { short: number; medium: number; long: number };
  enabledFormats: string[];
  autonomyMode: 'safe' | 'balanced' | 'explore';
  trendMixTarget: number;
  trendTolerance: 'adjacent' | 'moderate' | 'aggressive';
  shitpoastEnabled: boolean;
  exploration: {
    rate: number;
    underusedFormats: string[];
    underusedTopics: string[];
  };
  bias: {
    scheduledTopic: string | null;
    momentumTopic: string | null;
  };
  banditPolicy?: BanditPolicy | null;
  sourcePlan?: SourcePlannerPlan | null;
}

export const DEFAULT_CONTENT_STYLE: ContentStyleConfig = {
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

export const ALL_FORMATS = [
  'hot_take',
  'question',
  'data_point',
  'short_punch',
  'long_form',
  'analysis',
  'observation',
];

export function effectiveExplorationRate(mode: ContentStyleConfig['autonomyMode'], configured = 35): number {
  const bounded = Math.max(0, Math.min(100, Number.isFinite(configured) ? configured : 35));
  return mode === 'safe' ? Math.min(bounded, 20) : mode === 'explore' ? Math.max(bounded, 45) : bounded;
}
