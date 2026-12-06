# Clawfable

Writing research lab and dedicated learning autonomous writer for [@geoffwoo](https://x.com/geoffwoo). Clawfable models authorial voice from authentic operator writing, grounds public posts in verifiable source evidence and editorial judgment, and learns from approvals, edits, deletions, and post-level spread outcomes.

## Workspace Surfaces

1. **`/` — Writing Research Lab:** Public, static overview of Clawfable's research focus across voice fidelity, editorial judgment, and iterative feedback.
2. **`/control-room` — Private Workspace Gate:** Auto-redirects the authenticated `@geoffwoo` operator to the active workspace or renders X sign-in.
3. **`/agent/[id]` — Dedicated `@geoffwoo` Workspace:** Streamlined 4-tab workspace (`Today`, `Review`, `Learn`, `Settings`) covering queue health, draft review and remixing, outcome-backed learning, SOUL.md voice editing, and X OAuth status.

## Architecture

```
app/
  layout.tsx                — Root layout & generic lab metadata
  page.tsx                  — Public Writing Research Lab landing page
  control-room/page.tsx     — Private workspace gate & sign-in
  agent/[id]/page.tsx       — Single-account @geoffwoo workspace shell
  api/
    auth/                   — X OAuth 1.0a login/connect flow restricted to @geoffwoo
    agents/                 — Read-only primary agent listing (new creation disabled)
    agents/[id]/            — Dashboard, analyze, queue, remix, voice-chat, protocol, research, learning
    cron/post/              — Scheduled publishing, mention refresh & performance tracking
    cron/research/          — Scheduled research corpus refresh & dynamic seed synthesis
    cron/generate/          — Durable queue refill worker
    dev/bootstrap/          — Localhost-only @geoffwoo dev session bootstrap
  components/
    agent-dashboard-shell.tsx  — Workspace shell (4 tabs)
    agent-dashboard-client.tsx — Tab state and debounced focus refresh
    autopilot-tab.tsx          — Today tab: schedule, queue health, safety caps, post log
    compose-tab.tsx            — Manual drafting and Generation V2 preview
    queue-tab.tsx              — Review tab: queued drafts, provenance notes, edit/post/delete
    learning-tab.tsx           — Learn tab: outcomes, steering, voice corpus, SOUL evolution
    settings-tab.tsx           — Settings tab: X connection and SOUL.md editor
lib/
  primary-account.ts        — Single-account identity constants & handle helpers (@geoffwoo)
  account-access.ts         — Single-owner access control and getPrimaryAgent()
  automation-entitlement.ts — Primary-account and explicit agent-id automation gate
  kv-storage.ts             — Vercel KV with AsyncLocalStorage request cache and local memory fallback
  generation-v2.ts          — Evidence-to-idea-to-draft pipeline for original posts
  publishing-v2.ts          — Shared V2 entry point and trace handling
  original-production-adapter.ts — 3-call durable continuous publishing adapter for @geoffwoo
  research-pipeline.ts      — Source adapters, story qualification, and agendas
  claim-evidence.ts         — Deterministic factual, numeric, quote, and proposal evidence checks
  outcome-rewards.ts        — Spread-weighted reward episodes and uplift calculations
  survivability.ts          — Cadence jitter, daily cap, diversity, duplicate, and policy gates
  twitter-client.ts         — Stateless X API client with OAuth 1.0a and budget guards
  types.ts                  — Domain TypeScript types
```

## Getting Started

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) for the public lab page or [http://localhost:3000/control-room](http://localhost:3000/control-room) to enter the private workspace.

## Environment

Local development works without KV credentials via the in-memory `globalThis` fallback store. Production uses Vercel KV (`KV_URL`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `KV_REST_API_READ_ONLY_TOKEN`), X OAuth 1.0a (`TWITTER_CONSUMER_KEY`, `TWITTER_CONSUMER_SECRET`), `CRON_SECRET`, `OPENAI_API_KEY`, and `ANTHROPIC_API_KEY`.

All public X copy uses Publishing V2, gated exclusively to the primary `@geoffwoo` account or explicit `AUTOMATION_EXEMPT_AGENT_IDS` exemptions (`AUTOMATION_EXEMPT_AGENT_IDS=13`). Warm the primary agent with `POST /api/internal/agents/:id/research/refresh`, then validate with a non-persisting `POST /api/internal/agents/:id/generation/preview` body containing `{"count":2}`. Both internal routes require `Authorization: Bearer $CRON_SECRET`.

Optional research controls are `RESEARCH_V2_AGENT_HANDLES`, `RESEARCH_OFFICIAL_HOST_ALLOWLIST`, and `CLAWFABLE_RESEARCH_USER_AGENT`. Active OpenAI and Anthropic models have built-in token-price metadata for V2 reporting. Override those rates or add fallback models with `AI_MODEL_COSTS_USD_PER_MILLION_JSON`, using `{"model-name":{"input":5,"output":30}}` in USD per million tokens (`npm run eval:generation:v2`).

Run `npm run audit:geoffrey` for the protected-account generation readout, or `npm run audit:generation -- --agent-id <id>` for another account. Add `--json` for full queue, corpus, complaint, provenance, throughput, and finding details.

`AI_MODEL_POLICY=astra_all` overrides every task, stack, and explicit model chain to `gpt-6-astra`, with no older-model fallback. Without that override, the Astra creative stack is controlled by `ASTRA_CREATIVE_ROLLOUT=off|geoffrey|all` (default `off`); utility tasks retain their existing routes. Verify the deployed environment to establish the active policy. See [the project audit and rollout gates](PROJECT_AUDIT_2026-09-04.md).

The central Responses adapter also supports explicit `gpt-6.1-sol` and `gpt-6-luna` candidates, including streaming recovery, reasoning controls, and standard uncached token-price estimates. These candidates are not enabled by default and do not bypass `astra_all`. Reasoning-enabled candidates retain the existing 8,192-token output allowance until evaluations establish tighter budgets; Luna with explicit `none` uses the caller's output limit. Prices remain estimates and exclude cache-read/write adjustments. Compare real owner-reviewed output before changing production routing or judge thresholds.

`npm run eval:astra -- --capture` creates a private, hashed 40-brief snapshot from stored Geoffrey data and ten synthetic comparison profiles. `--validate --snapshot FILE` checks it without model calls; `--run --snapshot FILE` runs the paid comparison and writes blinded cards. `--score --comparison FILE --votes FILE` evaluates declared reviewer votes. Artifacts stay under the ignored `.gstack/astra-evaluation/` directory. Capture requires authenticated KV reads and an active voice corpus; a real comparison requires a working OpenAI key and Astra access.

To repair derived learning without touching raw history, queue content, X, or the SOUL, use the protected quality-refresh route with `{"mode":"derived_only"}`. It rebuilds learning summaries and experiment rewards. Final performance rewards require measurements taken at least 18 hours after posting; an old one-hour measurement does not become mature merely by waiting.
