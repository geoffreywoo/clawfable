import type { FeedbackEntry, LearningSignal, Tweet } from './types';

export const LEARNING_DERIVATION_VERSION = 'learning-2026-12-14-v7';

/** Historical timeline absence was recorded as a deletion without verification. */
export function isUnverifiedRemovalSignal(signal: LearningSignal): boolean {
  return signal.signalType === 'deleted_from_x'
    && signal.inferred === true
    && signal.metadata?.verifiedRemoval !== true;
}

export function isOperationalLearningSignal(signal: LearningSignal): boolean {
  const metadata = signal.metadata || {};
  return metadata.softArchive === true || metadata.qualityGate != null
    || ['x_post_rejected','tweet_like_failed'].includes(signal.signalType)
    || ['operational','model_criticism','selection'].includes(String(metadata.evidenceCategory || ''));
}

/** Apply before deduplication so a later housekeeping event cannot hide a real decision. */
export function isEditorialLearningSignal(signal: LearningSignal): boolean {
  return !isUnverifiedRemovalSignal(signal) && !isOperationalLearningSignal(signal);
}

export function filterLearningEvidence(signals: LearningSignal[], feedback: FeedbackEntry[] = [], tweets: Tweet[] = []) {
  const uncertain = new Set(signals.filter(isUnverifiedRemovalSignal).map((signal) => String(signal.tweetId || '')));
  const verified = new Set(signals.filter((signal) => signal.signalType === 'deleted_from_x' && !isUnverifiedRemovalSignal(signal)).map((signal) => String(signal.tweetId || '')));
  const operational = new Set(signals.filter(isOperationalLearningSignal).map(signal => String(signal.tweetId || '')));
  for (const tweet of tweets) {
    if (tweet.status === 'deleted_from_x' && (tweet.xRemovalConfirmationCount || 0) < 2 && !verified.has(String(tweet.id))) {
      // Legacy signals can have fallen out of the bounded ledger. An inferred
      // feedback row is still not editorial evidence without a verification.
      uncertain.add(String(tweet.id));
    }
  }
  return {
    signals: signals.filter(isEditorialLearningSignal),
    feedback: feedback.filter(entry => !(entry.tweetId && operational.has(String(entry.tweetId)) && entry.userProvidedReason === false))
      .filter((entry) => !(entry.tweetId && uncertain.has(String(entry.tweetId))
      && !verified.has(String(entry.tweetId)) && entry.rating === 'down'
      && entry.userProvidedReason === false && entry.source === 'queue_delete')),
  };
}
