import { onTestFinished, vi } from 'vitest';

/** Exercise the August portfolio snapshot within its validity window. */
export function useCurrentPortfolioFixtureDate() {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-08-22T12:00:00.000Z');
  onTestFinished(() => { vi.useRealTimers(); });
}
