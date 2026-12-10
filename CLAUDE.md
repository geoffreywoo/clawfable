# CLAUDE.md

This file gives Claude Code the operating context for Clawfable. Treat it as the project-specific source of truth, then verify details against the code before changing behavior.

## Project Snapshot

Clawfable is a dedicated learning, iterative, viral X writer exclusively for `@geoffwoo` (Agent `13`), paired with a generic static Writing Research Lab homepage at `/`. Multi-tenant SaaS signup, Stripe billing, public soul pages, `@AntiHunterAI` operator tooling, and browser-companion/Engage bloat have been shut down and removed.

Core operator loop:

1. Authenticate as `@geoffwoo` (`geoffreywoo` alias supported) via X OAuth at `/control-room`.
2. Curate voice rules, SOUL.md, and editorial steering in `/agent/13` (four tabs: `Today`, `Review`, `Learn`, `Settings`).
3. Research cron ingests qualified primary/network context and distills fresh idea premises.
4. Generation cron runs the durable 3-stage original pipeline (`subjects` -> `ideas` -> `drafts` -> `assessment` -> `queue`) with strict claim-evidence, voice-fidelity, and repetition gates.
5. Operator approvals, edits, queue deletions, and 18h+ post spread outcomes feed back into future topic prioritization and draft selection.

## Operating Principles

- Start by checking worktree state and reading the relevant guidance. Preserve unrelated user changes, especially in dirty main checkouts or detached automation worktrees.
- Prefer one concrete, high-leverage improvement per run over broad refactors. The best changes usually improve creative quality, learning speed, ranking correctness, survivability, or end-user trust.
- Keep learning and ranking changes auditable. Preserve raw and adjusted scores, provenance fields, blockers, preference hints, memory signals, and structured metadata instead of hiding behavior inside final text.
- Do not overclaim root cause from one plausible path. For production incidents, inspect queue state, KV truth, cron/post logs, provider health, and live surfaces before declaring the diagnosis complete.
- If the request includes shipping, pushing live, production recovery, automation, or "check again", carry it through commit/push/deploy/live verification unless explicitly told to stop.
- Avoid unofficial X scraping or browser automation against X. Use official APIs, stored app data, KV inspection, and safe public-site verification.
- For production Vercel checks, inspect the specific deployment until it is `Ready`, confirm aliases, then smoke-check the live domain. Do not trust only the newest `vercel ls` row.
- When reporting completion, say what changed, why it improves end-user utility or creative learning, what passed, what could not be verified, and the next bottleneck if one is obvious.

## Product Taste

Clawfable should feel like a trustworthy publishing teammate, not a bot farm, command center, or AI infrastructure demo. The product earns trust when it helps one real account sound more like itself, make better editorial decisions, and learn from outcomes.

Default product judgment:

- Optimize directly for `@geoffwoo`'s creative quality, taste learning speed, ranking accuracy, and queue reliability.
- Value fewer, sharper posts with real premises over queue volume or filler drafts.
- Treat operator edits, approvals, deletes, live deletions, and mature spread outcomes as the highest-signal learning inputs.
- Keep public `/` quiet and generic ("Writing Research Lab") with zero SaaS conversion copy or `@geoffwoo` branding.
- Prefer mechanisms that make quality visible: score provenance, judge notes, queue health, slop risk, authority proof, duplicate gates, and learning summaries.

## Account Voice And Generation Quality

No Clawfable account should read like generic AI advice with the handle swapped in. Generation and ranking should actively avoid recognizable generated-post cadence for every account, while preserving each account's own SOUL.md, topics, risk boundaries, and human examples. @geoffreywoo is one visible example of this bar, not a special-case exception.

For generated posts:

- Prefer lived-in, account-specific observations over polished abstraction.
- Use concrete evidence appropriate to the account: screenshots, workflow before/after, support queues, exception logs, customer language, metrics, failure modes, source material, field notes, and ownership details.
- Avoid default AI cadence: "not X, but Y", "the real edge/moat/question", "most people don't realize", "the winners will be", and clean consultant scaffolds that could fit any AI account.
- Be careful with abstract words like leverage, moat, signal, optics, systems, velocity, feedback loop, playbook, narrative, and compounding. They need concrete proof or a fresh angle.
- Human rhythm can be asymmetric. Fragments are fine when the voice supports them. Perfectly balanced advice often reads generated.
- Publishing-quality work should usually touch `lib/generation-v2.ts`, `lib/publishing-v2.ts`, `lib/virality-signals.ts`, deterministic eligibility gates, and focused tests.
- If regenerating production queue content, delete or demote the stale queued drafts, record the negative learning signal, then refill through the app/autopilot path that uses current ranking rules. Verify queue depth and slop scores afterward.

## Commands

```bash
npm run dev          # Start local dev server at http://localhost:3000
npm run typecheck    # TypeScript type checking (tsc --noEmit --pretty false)
npm test             # Run Vitest once
npm run test:watch   # Run Vitest in watch mode
npm run build        # Next.js production build
npm run audit        # Typecheck + production build
npm start            # Start production server
npm run clawfable -- briefing --json   # Codex CLI operator driver (local KV or CLAWFABLE_URL)
```

No linter is configured. TypeScript strict mode is off. Use `npm run typecheck` and focused Vitest runs as the default verification path; use `npm run audit` before broad or release-oriented changes.

## Codex Driver Workflow

Codex is the primary interactive operator driver for `@geoffwoo`, backed by Clawfable's topic intelligence, safety/editorial gates, queue lineage, publishing receipts, and outcome learning (see `docs/codex-driver.md`):

- **Entry points:** `scripts/clawfable.ts` (`npm run clawfable -- <cmd> --json`) for local KV or remote execution, and `GET`/`POST /api/internal/operator` (`app/api/internal/operator/route.ts`) secured by `CLAWFABLE_OPERATOR_TOKEN` or `CRON_SECRET` Bearer auth.
- **Standard loop:** `briefing` -> `topics [--refresh]` -> draft / `preview` + `check --strict` -> `queue add` / `queue edit` / `queue delete` / `queue refill` / `queue post [--confirm-post]` -> `steer`, `agenda`, `learn [--refresh]`, `settings`, `soul`.
- **Safety invariants:** Always pass edits through `lib/queue-mutations.ts` so immutable V2 child lineage and learning signals stay intact, pass `--reason` on deletions so semantic blocks compound, and never pass `--confirm-post` to live-publish on X without explicit confirmation.

## Tech Stack

- Next.js 16 App Router with React 19 and TypeScript.
- Plain CSS in `app/globals.css`; no Tailwind and no component library.
- Vercel KV via `@vercel/kv`, with automatic in-memory fallback for local development.
- X/Twitter integration through `twitter-api-v2` and OAuth 1.0a.
- AI providers through `openai` and `@anthropic-ai/sdk`.
- Markdown parsing through `gray-matter` and `marked`.
- Vitest with React plugin for tests.

## Architecture

Keep business logic in `lib/`. Route handlers and React components should be thin adapters around library functions when possible.

Primary layers:

- `app/` - Next.js App Router pages, layouts, API routes, and client/server components.
- `app/api/` - REST-style route handlers. Agent-scoped routes live under `app/api/agents/[id]/`.
- `app/components/` - Client and shared UI components for the single-account workspace (`Today`, `Review`, `Learn`, `Settings`).
- `lib/` - Business logic, persistence helpers, AI routing, Twitter/X wrappers, primary-account lockdown, learning, ranking, survivability, and domain types.
- `test/` - Vitest coverage for library behavior and API routes.

Important app surfaces:

- `app/page.tsx` - Static generic Writing Research Lab homepage (`/`).
- `app/control-room/page.tsx` - Primary-owner redirect or private workspace sign-in gate.
- `app/agent/[id]/page.tsx` - Dedicated `@geoffwoo` workspace entry.

Important components:

- `agent-dashboard-client.tsx` / `agent-dashboard-shell.tsx` - 4-tab `@geoffwoo` workspace shell (`Today`, `Review`, `Learn`, `Settings`).
- `compose-tab.tsx`, `review-tab.tsx`, `queue-tab.tsx` - Draft review, provenance explanations, and publishing workflow.
- `autopilot-tab.tsx`, `learning-tab.tsx`, `insights-tab.tsx`, `metrics-tab.tsx` - Autopilot state, learning loop, and performance.
- `settings-tab.tsx` - Agent config, X connection, SOUL.md editing.

## Core Domain

The main domain types live in `lib/types.ts`.

- `User` represents the authenticated X user and billing relationship.
- `Session` is stored through signed session cookie helpers.
- `Agent` owns handle, display name, SOUL.md, connection credentials, setup step, and public/private soul state.
- `Tweet` and `TweetJob` represent generated drafts, queue entries, posted items, and lifecycle state.
- `Mention`, `EngagementSession`, and relationship/opportunity types support supervised engagement.
- Learning-related types include voice directives, feedback, reward breakdowns, bandit outcomes, manual examples, and health snapshots.
- Billing types include plan, status, entitlements, and Stripe IDs.

Tweet statuses include `preview`, `draft`, `queued`, `posted`, and `deleted_from_x`. Preserve lifecycle semantics when editing queue or posting code.

## Persistence

`lib/kv-storage.ts` is the persistence abstraction. Use it instead of talking directly to KV from routes or components.

Storage behavior:

- Production uses Vercel KV when KV environment variables are configured.
- Local development falls back to an in-memory `globalThis` store, so `npm run dev` works with zero KV setup.
- The module has a request-scoped read cache; writes and deletes must invalidate relevant keys/namespaces.
- Agent deletion is expected to cascade related agent data.
- Counters generate sequential IDs for entities such as agents, tweets, and mentions.

Key patterns are hierarchical: `agent:${id}`, `agent:${id}:tweets`, `agent:${id}:queue`, and related namespace keys. Preserve this pattern for new storage.

## AI Routing

`lib/ai.ts` centralizes model/provider access. Do not instantiate OpenAI or Anthropic clients ad hoc in feature code.

Current behavior:

- AI tasks are explicit (`tweet_generation`, `creative_variant`, `bulk_judgment`, `final_judgment`, `reply_generation`, `reply_scoring`, `learning`, `classification`, `soul_generation`, `exceptional`, and defaults).
- Model chains are resolved per task, with de-duplication and provider fallback semantics.
- OpenAI uses the Responses API.
- Anthropic uses Messages API.
- Tests can run without real Anthropic credentials.
- OpenAI reasoning effort can be configured globally or per task through environment variables.

Environment variables relevant to AI:

- `OPENAI_API_KEY`
- `ANTHROPIC_API_KEY`
- `OPENAI_REASONING_EFFORT`
- `OPENAI_REASONING_EFFORT_<TASK_NAME>`

When changing models, routing, reasoning effort, or fallback behavior, update and run `test/ai-routing.test.ts`.

## Important Library Modules

- `auth.ts`, `session-cookie.ts`, `account-access.ts`, `internal-accounts.ts`, `primary-account.ts`, `automation-entitlement.ts` - Single-owner auth, session validation, primary agent resolution (`@geoffwoo`), and automation entitlement gate.
- `twitter-client.ts`, `twitter-debug.ts`, `twitter-read-backoff.ts`, `x-account-conflicts.ts` - X API access, OAuth credentials, diagnostics, and read backoff.
- `soul-parser.ts`, `learned-soul-section.ts`, `voice-directives.ts`, `temporal-grounding.ts`, `style-mode.ts` - SOUL.md parsing/audit, voice directives, temporal grounding, and voice rules.
- `analysis.ts`, `tweet-features.ts`, `generation-context.ts`, `source-planner.ts`, `trending.ts` - Account/content analysis and source planning.
- `generation-v2.ts`, `publishing-v2.ts`, `research-pipeline.ts`, `virality-signals.ts`, `global-bandit-prior.ts`, `bandit.ts`, `seed-synthesis.ts`, `frontier-idea-seeds.ts` - Evidence-backed public-copy generation, deterministic gates, outcome priors, and idea premises (curated seeds plus research-synthesized dynamic seeds with provenance and a 14-day TTL).
- `survivability.ts`, `autopilot.ts`, `autopilot-status.ts`, `autopilot-health.ts`, `queue-healing.ts`, `setup-launch.ts` - Launch, posting loop, cadence, safety, queue repair, and health.
- `learning-loop.ts`, `learning-snapshot.ts`, `soul-evolution.ts`, `taste-calibration.ts`, `outcome-rewards.ts`, `performance.ts`, `metrics-snapshot.ts`, `voice-tuning-analytics.ts` - Feedback and learning pipeline.

Learning/ranking invariants to preserve (added 2026-08-30):

- Engagement lift is spread-weighted (`weightedSpreadEngagement`: quotes x5, bookmarks x4, retweets x3, replies x2) and every baseline it is compared against must live on that same scale; do not reintroduce a likes+RT-only baseline anywhere in `outcome-rewards.ts` or `bandit.ts`.
- Final draft selection sorts by quality margin plus a bounded viral-upside bonus (`V2_VIRALITY_SELECTION_WEIGHT`); gates never loosen, only ordering among passing drafts changes.
- Idea ranking uses `ideaJudgePriorityScore` (weighted blend); safety lives exclusively in judge floors. Do not restore min-aggregation.
- The bandit observes thumbs-up and thumbs-down, discounts pattern-flagged evidence symmetrically for wins and losses, and normalizes the cross-account global prior per account baseline.
- Quality-passing drafts on under-tested format/hook arms are deterministically flagged `experimentHoldout` (~1 in 3); the reward path shields those experiments from negative lift instead of punishing exploration.
- `cringeRisk` is `blendedCringeRisk` (half weight on the max estimator); the deterministic slop score keeps its own separate hard gate.
- Rejected-draft exclusions expire after 21 days; historical viral tweets are positive references, never novelty penalties.
- Follower snapshots (6h cadence, `agent:${'{'}id{'}'}:follower-snapshots`) and per-tweet `profileClicks` (non-public metrics, opt-in on own-timeline reads) feed growth signals; missing metrics store as null, never fabricated zeros.
- Content-mix window violations defer queued drafts (hold from the tick, stay queued); they are scheduling constraints, never quarantine or learning penalties. Operator-written posts always hold the mix slot over generated drafts.
- Queue-delete feedback observes style arms from the feedback entry's preserved text (the Tweet is hard-deleted); episode-covered tweets are never also fallback-observed. Replied-mention state derives from persisted reply tweets, not only the sliding post log.
- Queue-insert semantic dedup uses the same 0.48 threshold as the autopost gate; do not let the two drift apart.

Contracts added by the 2026-09-02 full-repo audit (each has a pinning test):

- Bandit observations for final-stage episodes blend 0.05 immediate + 0.95 delayed (scaled by 0.8) before the [0.02, 0.98] map, so a -0.6 lift lands below the 0.35 failure threshold; operator rejections cap the reward. Continuous original draft selection (`rankContinuousContenders`) ranks strictly by predicted outcome (`rewardPrediction`, with additive spread priors around critic `judge`) and uses editorial score only as an exact tiebreaker. A feedback entry is skipped when the tweet's episode already carries the same signal (episode wins). `totalPulls` counts events; exploit lessons require outcome-backed pulls. The global prior excludes the requesting account.
- Draft selection ordering is `qualityMargin + viralityUpside * V2_VIRALITY_SELECTION_WEIGHT + learnedArmPrior * V2_LEARNED_PRIOR_SELECTION_WEIGHT`, and every ranking site (final selection, merged question-budget demotion) uses that same key. `learnedArmPrior` comes from `scoreLearnedArmPrior` and reads the account's own measured outcomes on the draft's format/hook/tone/structure arms: only arms with at least three outcome-backed pulls contribute, each scaled by its evidence volume, so an arm the account has merely approved or never tested scores zero and exploration is never demoted. Gates never loosen; this only orders drafts that already passed. Persist the raw term in `judgeBreakdown` so the adjustment stays auditable.
- Judge and writer prompts never hardcode Geoffrey identity for other accounts; Geoffrey wording, the casual-startup floor, and the stiffness floor are gated on the Geoffrey profile. Learned voice sections are budgeted by priority (directives first, raw rejected drafts dropped first), never truncated at 600 characters.
- Preflight vetoes only guaranteed failures: cringe uses `blendedCringeRisk([slop, taste, 0])`, the slop gate uses the same `>=` boundary as the final gate, and viral winners are positive spread references, never `previousPremises`.
- Performance checkpoints are `initial_15m`, `early_30m`, `momentum_2h`, `settling_6h`, `full_24h`, `late`; the first read after the momentum window is never recorded as the 24h read. Quote and bookmark baselines are raw medians; the negative floor opens only when the account median is >= 1. Engagement rate is never projected to 24h. Episodes use the latest checkpoint row per tweet.
- Anthropic structured-output requests go through the SDK schema transform (`maxLength` and similar keywords become description hints); GPT-5 requests drop `temperature` when a reasoning effort is configured; Fable requests floor `max_tokens` at 4000 because thinking is billed against it.
- `pickDiverseTweet` returns the top-ranked draft when there is no history. Operator-written and V2 drafts bypass the confidence gate everywhere (autopost, queue inspection, stale sweep, watchdog). The automated cadence cap is `MAX_AUTOMATED_ORIGINAL_POSTS_PER_DAY` (5) from `survivability.ts` for autopilot, status, and health alike. Jitter is deterministic per slot. The tick reads 400 post-log entries and re-reads each pick from storage before posting; a queued tweet whose post-log entry carries an X id is reconciled to posted, never duplicate-quarantined.
- Storage ledgers (signals, outcome events, candidates, feedback, snapshots) are written under per-key locks; with a configured KV client a failed command retries once then throws (no silent memory fallback). Sessions expire server-side at 30 days, OAuth temps at 15 minutes.
- Throughput contracts (2026-09-26): the uncalibrated Geoffrey AI ambition floor is 0.85 (final copy). Idea-stage AI floors are pre-filters below the final floors (ambition = final - 0.2, frontier lead 0.6); final copy gates stay authoritative. A budgeted live run ideates two briefs (six premises) but funds only the single best idea, whose one writer call returns three variants; a brief whose premise passed but lost the funding slot is not recorded as a failure. The efficient policy gets a 360s run deadline and 220s ideation deadline, and skips the legacy fingerprint pause (it has its own). Failure memory rests a brief 3h after one empty run and 24h only after a repeat, feeds that brief's rejected premises from the last 24h back to ideation, pauses only after five distinct empty runs (2h), and never pauses on `no_qualified_context`. Every finished run logs a copy-free `[gen:run]` line with judge scores; every cron tick logs `[cron:autopilot]`. With Geoffrey auto-post off, the tick still refills the queue to its minimum for review (never posts); other accounts do not draft while auto-post is off.
- Durable generation (2026-09-27): on Geoffrey deep-technical subjects, durable ideation and writer prompts require one concrete mechanism, bottleneck, constraint, unit, or artifact (never invented facts), matching the technical-credibility gate. A blocked generation canary records the code policy (`canaryPolicyKey`) it blocked under. A policy bump alone never resumes it. Explicit recovery requires a reviewed offline evaluation reference and SHA-256 receipt for the current policy, preserves campaign spending and attempt history, and cannot reuse the same evaluation after another stop. The verified-handle rule is applied mechanically in `preflightDraft` (`applyVerifiedEntityTags`: first natural reference, never at post start, recorded in `deterministicRepairs`), and durable writers receive `verifiedEntityMentionPolicy` up front.
- Login never attaches X tokens to an agent another user created for that handle; API responses never include stored keys; the connect callback is bound to the user who started it; only primary-owner sessions access the workspace.
- `request-validation.ts`, `request-origin.ts`, `delete-intent.ts`, `oauth-start-error.ts` - Route validation and defensive request handling.

## API Route Map

Agent routes are under `app/api/agents/[id]/`:

- Setup and config: `disconnect`, `calibration`.
- Generation and review: `generate-tweet`, `generate-reply`, `remix`, `voice-chat`, `protocol/generate`, `protocol/run`, `protocol/settings`, `editorial-steering`.
- Queue and posting: `queue`, `queue/[tweetId]`, `twitter/post`, `twitter/mentions`.
- Data and learning: `dashboard`, `analyze`, `metrics`, `metrics/timeseries`, `learning`, `learnings`, `learning-signal`, `learning/manual-examples`, `mentions`, `research/agenda`.

Other route groups:

- `app/api/auth/*` - Login, logout, current user, and Twitter OAuth callback flow (restricted to `@geoffwoo` / primary owner).
- `app/api/cron/post`, `app/api/cron/research`, `app/api/cron/generate` - Single-account scheduled posting, research, and durable queue refill.
- `app/api/dev/bootstrap` - Localhost-only `@geoffwoo` development bootstrap.

## Design System

Always read `DESIGN.md` before making visual or UI decisions. The current design direction is a bright creator workspace, not a dark terminal aesthetic.

Key design facts:

- Product mood: friendly publishing teammate, helpful, optimistic, safe to try.
- Audience: creators, founders, operators, and small teams.
- Typography: Outfit for display, Manrope for body, IBM Plex Mono for sparse labels/data/code.
- Background: warm off-white `#f6f1e7`.
- Surface: `#fffdf8`, `#f3ebdf`, `#fbf6ee`, and elevated white.
- Primary: green `#4a8b67`, hover `#3d7556`.
- Accent washes: peach `#ffe4d4`, pale blue `#dcecff`, butter `#f8e7b2`.
- Marketing width: 1180-1240px. Control-room width: 1200px.
- Primary breakpoint: 900px.
- Minimum touch target: 44px.
- Focus: 2px solid green outline with offset.

UI copy should be warm, concrete, and confidence-building. Prefer phrases like "train your voice", "review the first batch", and "turn on autopilot when it feels right". Avoid terminal/infrastructure jargon such as "protocol" or "mission control" on public pages unless the context truly requires it.

Design execution guidance:

- Build the actual usable workflow first. Do not make a generic SaaS landing page when the task calls for a product surface.
- Use dense, calm operational layouts for dashboards and control-room surfaces. Avoid oversized hero treatment, decorative card piles, or marketing composition inside tools.
- Keep cards for repeated items, modals, and framed tools. Do not nest cards inside cards or make whole page sections look like floating cards.
- Use the existing plain CSS system in `app/globals.css`; do not introduce Tailwind or a component library.
- Use familiar controls: icon buttons for tools, toggles for binary settings, segmented controls for modes, tabs for views, sliders/inputs for numbers, and menus for option sets.
- Ensure text fits at mobile and desktop breakpoints. Stable dimensions matter for boards, queues, toolbars, counters, and compact dashboard panels.
- Avoid one-note palettes, dark terminal styling, gradient-orb decoration, and generic AI imagery.
- Public copy should sound warm and concrete. In-product copy can be operational, but should still sound like a teammate, not internal infrastructure.

## Product State And Roadmap

From `TODOS.md`, Clawfable operates exclusively as `@geoffwoo`'s single-account autonomous writing and learning workspace, with public `/` serving a minimal generic Writing Research Lab site.

Completed platform/product work includes:

- Single-account `@geoffwoo` lockdown and generic lab surface (multi-tenant SaaS marketing, Stripe billing, AntiHunter/probation sidecars, and browser-companion/Engage removed).
- Distributed CAS (`mutateStoredValue`) for `updateProtocolSettings`, request-scoped `AsyncLocalStorage` KV read cache, steering guidance limit raised to 16, proposal/counterfactual claim-evidence refinement, full 5000-row ledger checkpoint lookup, `EditorialContextError` outcome classification, and direct `getPrimaryAgent()` crons.
- Survivability guardrails in `lib/survivability.ts`: jittered posting cadence, daily original-post cap, content diversity gate, near-duplicate detection, max posts-per-day clamp, and policy-risk scoring.

## Environment

Local dev works without KV credentials because storage falls back to memory.

Production KV variables:

```bash
KV_URL
KV_REST_API_URL
KV_REST_API_TOKEN
KV_REST_API_READ_ONLY_TOKEN
```

Other commonly relevant variables:

```bash
OPENAI_API_KEY
ANTHROPIC_API_KEY
CRON_SECRET
TWITTER_CONSUMER_KEY
TWITTER_CONSUMER_SECRET
```

X account connection is handled through OAuth 1.0a. Agent OAuth credentials are stored per agent; avoid exposing them to client components.

## Testing Guidance

- Prefer focused tests near the changed behavior, then run broader suites when touching shared modules.
- API route tests are common and should cover request validation, ownership, and persistence side effects.
- Storage changes should cover both KV-like behavior and local in-memory fallback assumptions.
- AI routing changes should cover model chain resolution, provider configuration, reasoning effort, and fallback behavior.
- Queue/autopilot changes should cover survivability, ownership, status transitions, and duplicate prevention.

Common verification patterns:

- Generation/ranking changes: focused Vitest for the touched seam, then `npm test`, `npm run typecheck`, and `npm run build`.
- AI routing changes: update and run `test/ai-routing.test.ts`, then typecheck.
- Queue/autopilot or production-recovery changes: inspect KV/queue truth before and after, preserve locks, avoid accidental posting, and verify live app/API surfaces.
- Frontend changes: run focused tests if present, start `npm run dev` when useful, and use `/browse` or browser QA against the local URL.
- Ship/live requests: push the intended commit, inspect Vercel until `Ready`, confirm `clawfable.com` and `www.clawfable.com` aliases, and run HTTP smoke checks.

## Repository Hygiene

- Do not commit secrets, `.env*.local`, `.next`, `node_modules`, or generated local state.
- `.agents/` is ignored and can contain large local/generated skill installs.
- `.claude/settings.local.json` is ignored local state.
- `.claude/skills/` is tracked in this repository; do not delete or regenerate it casually.
- Preserve unrelated user changes in the working tree.

## gstack

Use the `/browse` skill from gstack for web browsing and local app QA. Do not use `mcp__Claude_in_Chrome__*` tools.

Available gstack skills include:

- `/office-hours`
- `/plan-ceo-review`
- `/plan-eng-review`
- `/plan-design-review`
- `/design-consultation`
- `/review`
- `/ship`
- `/land-and-deploy`
- `/canary`
- `/benchmark`
- `/browse`
- `/qa`
- `/qa-only`
- `/design-review`
- `/setup-browser-cookies`
- `/setup-deploy`
- `/retro`
- `/investigate`
- `/document-release`
- `/codex`
- `/cso`
- `/careful`
- `/freeze`
- `/guard`
- `/unfreeze`
- `/gstack-upgrade`

If gstack skills are broken, run:

```bash
cd .claude/skills/gstack && ./setup
```
