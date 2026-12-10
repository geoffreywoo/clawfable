# AGENTS.md

This file gives Codex and other coding agents the operating context for Clawfable. Treat it as the project-specific source of truth, then verify details against the code before changing behavior.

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
- `generation-v2.ts`, `publishing-v2.ts`, `original-production-adapter.ts`, `research-pipeline.ts`, `virality-signals.ts`, `bandit.ts` - Evidence-backed public-copy generation, deterministic gates, and outcome priors.
- `survivability.ts`, `autopilot.ts`, `autopilot-status.ts`, `autopilot-health.ts`, `queue-healing.ts` - Posting loop, cadence, safety, queue repair, and health.
- `learning-loop.ts`, `learning-snapshot.ts`, `soul-evolution.ts`, `taste-calibration.ts`, `outcome-rewards.ts`, `performance.ts`, `metrics-snapshot.ts`, `voice-tuning-analytics.ts` - Feedback and learning pipeline.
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

Clawfable now focuses solely on `@geoffwoo`'s single-account autonomous writing and learning loop behind a generic static Writing Research Lab homepage (`/`).

Completed platform/product work includes:

- Single-account `@geoffwoo` lockdown and generic lab surface (multi-tenant SaaS marketing, Stripe billing, AntiHunter/probation sidecars, and browser-companion/Engage removed).
- Distributed CAS (`mutateStoredValue`) for `updateProtocolSettings`, request-scoped `AsyncLocalStorage` KV read cache, steering guidance limit raised to 16, proposal/counterfactual claim-evidence refinement, full 5000-row ledger checkpoint lookup, `EditorialContextError` outcome classification, and direct `getPrimaryAgent()` crons.
- Survivability guardrails in `lib/survivability.ts`: jittered posting cadence, daily original-post cap, content diversity gate, near-duplicate detection, max posts-per-day clamp, and policy-risk scoring.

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

Use the `/browse` skill from gstack for web browsing and local app QA. Never use `mcp__Claude_in_Chrome__*` tools.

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
cd .agents/skills/gstack && ./setup
```
