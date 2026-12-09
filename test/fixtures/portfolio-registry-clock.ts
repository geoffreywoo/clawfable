import { onTestFinished, vi } from 'vitest';

/** Anchor portfolio-policy tests to the public registry verification date. */
export function useCurrentPortfolioFixtureDate() {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-12-08T12:00:00.000Z');
  onTestFinished(() => { vi.useRealTimers(); });
}
