# Phase 3 architect handoff

The frozen December 8, 2026 snapshot gives outcome calibration **zero production weight**. It contains 69 generated observations across the fixture cohorts and supplies no matching saved editorial assessments for fitting. The 89-post mature human reference sets P90 at 336 endorsement-weighted engagements. Forward predictive skill for @geoffwoo remains unmeasured. [Frozen measurements](../test/fixtures/virality-measurements.json) · [Benchmark](../test/virality-calibration-benchmark.test.ts)

## Calibration and anti-inversion

The weekly fit takes one mature measurement per published X ID. Only generated originals with a saved critic assessment for the exact copy contribute feature rows. The receipt supplies the critic scores, and saved prepublication features retain the original topic and arm priors. Generated experiment holdouts stay out of fitting. The full eligible human reference sets the target before any generated-cohort split. Ties count at P50 and P90, and a P90 hit requires positive spread. A regression control with 200 engagements stays below the frozen P90 in every split. [Sample construction](../lib/growth-calibration.ts) · [Human baseline](../lib/human-spread.ts)

`ridge-logistic-spread-2` fits a zero-centered L2 logistic model for each target. All coefficients can take either sign. Each head has five deterministic, class-stratified folds. Each fold estimates its own centers, scales and coefficients from its training partition. Pooled out-of-fold predictions supply the head’s AUROC. The full fit retains coefficients, class counts, AUROCs, activation flags and the editorial-inversion flag for inspection. Five-fold AUROC is unavailable if either class has fewer than five rows. [Model](../lib/outcome-calibrator.ts)

A head earns ranking weight with at least **30 generated samples**, **10 positive labels**, out-of-fold AUROC `>= max(0.60, 0.50 + 3·sqrt((n + 1) / (12·pos·neg)))`, a standardized editorial-score coefficient of **−0.05 or higher**, and a summed five-axis critic coefficient (editorialScore + interest + originality + conviction + substance) of **−0.05 or higher**. With both heads active, P50 supplies 12% of the final rank, P90 supplies 18%, and the empirical/editorial rank supplies 70%. An inactive head’s share returns to the empirical rank. With both heads inactive, the empirical rank supplies 100%. The explicit 0.15 editorial hedge penalty applies in the breakout score. Each durable job freezes its model and stores each published draft’s raw input features and effective prediction provenance. [Editorial policy](../lib/original-editorial-policy.ts) · [Draft ranking](../lib/generation-v2.ts) · [Weekly storage](../lib/kv-storage.ts)

### Validation results

The earlier eight-control comparison combined differences in authorship with an explicit editorial opener penalty. The replacement benchmark measures model discrimination on synthetic posts from one generated author. A noisy prepublication critic, topic prior and posture carry signal about a separately drawn audience response. The 480 training posts and 200 independently drawn held-out posts use the same frozen human P50 and P90 thresholds. The training set contains 329 P50 positives and 109 P90 positives. Fifty deterministic refits shuffle the paired training labels and retain their prevalence and nesting. [Reproducible benchmark](../test/virality-calibration-benchmark.test.ts)

| AUROC | Human P50 target | Human P90 target |
| --- | ---: | ---: |
| Synthetic signal, five-fold out-of-fold | 0.950522 | 0.959346 |
| Synthetic signal, independently held out | 0.967529 | 0.908178 |
| Permuted labels, mean out-of-fold | 0.494163 | 0.482392 |
| Permuted labels, mean on the same held-out posts | 0.478924 | 0.525389 |

Both genuine-signal heads activated at `n = 480`. **0 of 50 permutation fits activated at `n = 480`** (and `<= 1` of 50 at small-sample null cohorts `n = 60` and `n = 120` under the sample-size-aware CV floor), with all 100 null heads at `n = 480` below the CV threshold. Held-out scores use the fitted probabilities, including shadow probabilities for the null models, so the outcome measures discrimination independently of the ranking-weight fallback.

The missing-critic anti-inversion control supplied 60 human posts and 120 scored generated posts across 50 seeded uncorrelated critic draws (≤ 1 spurious activation across all 50 seeds and **0 rank inversions** of a 0.95-critic draft below a 0.80-critic draft). Raising only the editorial score from 0.80 to 0.95 left or raised the rank cleanly, and separate regression tests with negative `editorialScore` or summed critic-axis weights triggered the inversion guard even at high out-of-fold discrimination. [Benchmark](../test/virality-calibration-benchmark.test.ts) · [Activation tests](../test/outcome-calibrator.test.ts)

## Frozen editorial and learning controls

- All six standalone native P90 winners entered the corpus as `attested_owner_external`. All 40 diction anchors were human, with zero generated contamination. The corpus audit recovered 5 of 5 human anchors at its own P90 threshold.
- Nine conviction controls cleared opinion preflight, including the SaaS multiples, ASI defense-budget and dated 2027 calls. All four fabricated meeting, quote and realized-number controls were blocked.
- Five unsolicited wishlists and three repeated shapes were blocked. A Nvidia valuation brief accepted “i would pay any price for nvidia here”. A personal-preference brief accepted “i'd pay for peace of mind”. Explicit product requests such as an agent subscription or separate inference queue still match the wishlist rule.
- The arm with seven 25-engagement and three 600-engagement posts beat ten 55-engagement posts on mean reward and seeded Thompson score. Both arms recorded zero trust failures. The `short_punch` posture has its own arm.
- A native human winner outside app tweet storage qualified for a return after 30 days. The approval function rejected a verbatim copy even with a passing critic and an eligible prior winner.

The SaaS and defense-budget lines are synthetic conviction controls. The supplied 2027 wording differs from the archived post. Archived copy, attribution and measured spread determine the corpus checks. [Benchmark](../test/virality-calibration-benchmark.test.ts) · [Wishlist precision](../test/generation-opinion-precision.test.ts) · [Shape diversity](../test/shape-signature.test.ts)

## Routing and recovery

`AI_MODEL_POLICY=tournament_v1` enables Astra and Fable original writers and prefers the other provider for each critique. Sol compares eligible premises from distinct subjects, with Astra and Fable fallbacks. Extraction and classification use Luna, GPT-5.5 and then Sonnet. The generator contributes 30% to the deterministic premise score alongside novelty, consequence, steering and the mature topic breakout prior. An admitted comparison contributes 20% of the final premise score. The ledger caps tournament requests at $3 per job and $20 per day, including days with a top-up. [Router](../lib/ai.ts) · [Budget](../lib/ai-budget.ts)

Each entrant faces its own evidence, repetition checks and raw editorial floors, including 0.78 for voice and 0.72 for substance. When several actual critic provider/model pairs approve contenders, the tournament centers editorial scores and critic dimensions within each judge group before applying the 0.05 editorial band. The comparison preserves the copy penalty and the draft’s local and global priors. The winner’s bound receipt records each participant’s judge, model, group size, and raw and adjusted editorial, breakout and outcome scores. A single entrant for a critic receives the shared batch mean for the critic component. These offsets describe the approved contenders in that batch. [Comparison](../lib/generation-v2.ts) · [Receipts](../lib/original-assessment-receipt.ts)

The durable worker compares every approved reserve across both funded premises. A pending tournament restores the empirical score of a cached contender carrying an older, unvalidated blend before choosing a winner. Replay tests cover a stricter critic’s winning entrant, a refused challenger, duplicate fallback copy, policy changes, expired evidence and acknowledgement of the actual winner. Generation, research, briefing and preflight seed Thompson sampling by agent and UTC date. The durable job snapshot retains its original bandit policy across replay. [Adapter](../lib/original-production-adapter.ts) · [Durable worker](../lib/original-production.ts) · [Bandit](../lib/bandit.ts) · [Replay tests](../test/original-production-adapter.test.ts)

## Diagnostics and verification

Score-to-spread Spearman uses the newest explicitly tagged prediction scale represented among mature scored originals and reports its version and sample count. If every score is untagged, the metric uses that legacy cohort. The 30-day hedge/wishlist rate reports generated originals and their denominator. Opening/posture entropy retains its full original-post window. Other readouts cover bot-to-human P50 and P90 ratios, human-P90 breakout rate and human-anchor recall. [Growth metrics](../lib/growth-calibration.ts) · [Learning snapshot](../lib/learning-snapshot.ts) · [Quality audit](../lib/generation-quality-audit.ts)

Local verification on December 8, 2026 passed route type generation, TypeScript, the Next.js production build and the whitespace check. Vitest passed **2,615 tests across 183 files**, including all eight benchmark gates. Verification used local fixtures, local test storage and mocked provider calls. [Calibration tests](../test/outcome-calibrator.test.ts) · [Editorial policy tests](../test/original-editorial-policy.test.ts)
