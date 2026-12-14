# Codex Driver Guide (`@geoffwoo`)

Use Codex as the interactive editorial driver while Clawfable's backend handles topic discovery, editorial qualification, voice/claim-evidence/slop gating, queue lineage, X posting receipts, and outcome learning.

## 1. Two Modes of Operation

### Remote Production (`https://clawfable.com`)
Codex authenticates directly via Bearer token (`CLAWFABLE_OPERATOR_TOKEN` preferred, falling back to `CRON_SECRET`) against `POST /api/internal/operator` and `GET /api/internal/operator?action=...`.

```bash
export CLAWFABLE_URL=https://www.clawfable.com
export CLAWFABLE_OPERATOR_TOKEN="$CRON_SECRET"

npm run clawfable -- briefing --json
```

### Local / Direct KV
When `--url` / `CLAWFABLE_URL` is unset (or `--local` is passed), the CLI calls `lib/operator-driver.ts` directly against local/in-memory KV or `--env-file`:

```bash
npm run clawfable -- --env-file .env.local briefing
```

## 2. Standard 5-Step Codex Editorial Loop

1. **Inspect current state & queue health**
   ```bash
   npm run clawfable -- briefing --json
   ```
   Check autopilot status, daily AI budget, queued drafts, quarantined drafts, X deletions needing reasons, active steering directives, and recent post performance.

2. **Find topics & story packets using Clawfable logic**
   ```bash
   npm run clawfable -- topics --json
   # Force fresh X network intelligence + RSS/GitHub/Exa research + dynamic seeds:
   npm run clawfable -- topics --refresh --count 6 --json
   ```
   Inspect `plannedBriefs` (prioritized by Clawfable's subject planner and outcome priors), qualified `stories` (with verified source claims/URLs), `trending` momentum, `seeds`, and active `steering` / `agenda`.

3. **Draft with Geoff or preview Clawfable V2 candidates, then preflight**
   ```bash
   npm run clawfable -- preview --topic "custom ASIC packaging bottlenecks" --count 2 --json
   npm run clawfable -- check --text "Your draft here" --story-id "<storyId>" --strict
   ```
   `check` runs zero-LLM deterministic and editorial gates: length/completeness, Anti Fund portfolio policy, autopost @mention rules, curated entity handles, claim-evidence grounding, AI-slop writing-pattern detectors, taste risk, near-duplicate check, Geoffrey content mix windows, and original-repetition comparators.

4. **Enqueue, edit, reject, refill, or publish cleanly**
   ```bash
   # Add a Codex/operator-written draft to the queue
   npm run clawfable -- queue add --text "..." --topic "..." --story-id "..."

   # Edit an existing draft (automatically creates immutable child lineage for V2 drafts)
   npm run clawfable -- queue edit --id "<tweetId>" --text "..."

   # Delete/reject a draft with feedback so semantic blocks and bandit/taste weights update
   npm run clawfable -- queue delete --id "<tweetId>" --reason "Too generic" --reason-code bad_writing

   # Refill via Clawfable's durable/autopilot pipeline
   npm run clawfable -- queue refill --count 2

   # Dry-run preflight by default; ONLY publish live to X with explicit confirmation
   npm run clawfable -- queue post --id "<tweetId>"
   npm run clawfable -- queue post --id "<tweetId>" --confirm-post
   ```

5. **Compound taste, steering, agenda, and SOUL**
   ```bash
   # Steer future generation runs (one-off or standing)
   npm run clawfable -- steer add --kind topic --scope standing --instruction "Favor concrete lab/infra bottlenecks over abstract AI commentary"
   npm run clawfable -- steer list
   npm run clawfable -- steer revoke --id "<recordId>"

   # Tune research agenda without losing existing entries
   npm run clawfable -- agenda get
   npm run clawfable -- agenda update --add-topic "robotics actuation" --pin-question "Where is actuator supply actually tight?" --block-topic "token launches"

   # Inspect outcome learning, topic priors, and optional audit findings
   npm run clawfable -- learn --json
   npm run clawfable -- learn --refresh --audit --json

   # Manage autopilot settings & SOUL.md
   npm run clawfable -- settings update --enabled true --posts-per-day 3 --min-queue-size 5 --autonomy-mode balanced
   npm run clawfable -- soul proposals
   npm run clawfable -- soul approve --reason "Matches recent voice edits"
   ```

### Comparing publication outcomes

`learn --json` includes `matchedEditorialOutcomes` for the latest 20 generated originals and the preceding 20. Each post contributes its first stored measurement from 18 hours up to 20 hours after publication. The report shows coverage and pooled likes, reposts, bookmarks and profile clicks per thousand impressions. Each metric uses only rows where it was available. A missing reading stays missing, including when a post was removed or is still young. These rates describe distribution and stay separate from owner preferences.

### Optional blind comparisons

Run `npm run clawfable -- compare next --json` on request. Add `--job-id <jobId>` to limit the search. The authenticated operator returns two distinct premises and drafts from one recent live judgment, without scores, provider names or winner labels. A null comparison means no eligible unanswered pair is available. Reading a pair records nothing.

Ask Geoff which premise he prefers and which wording he prefers. Each choice can be `A`, `B` or `neither`. **Only record his explicit choices**. Never infer answers from silence, engagement, approval or the model’s scores. Pass a reason only if he supplies one, up to 280 characters.

```bash
npm run clawfable -- compare vote --id "<pairId>" --premise "<choice>" --wording "<choice>" --reason "<optional owner explanation>" --json
```

The operator API exposes `compare.next` for reads and `compare.vote` via POST. The opaque ID binds the owner, judgment, order and both texts. Exact retries return the same receipt. Changed choices conflict and stale or altered pairs cannot receive a first vote. This command never approves, queues, edits or publishes a post. New briefs can use up to two matching preferences. Recent answers guide the matching topic for 21 days. A choice without a reason contributes only observed features of the selected text. The writer treats those as weak hints. Neither draft becomes a voice example.

### Recording a prior preference and checking the benchmark

When Geoff supplied a choice outside a blind pair, preserve the exact text and the dimension he actually answered. The private `compare.record` action accepts 1–10 entries. Use `premise` for the claim and `wording` for how it sounds. An exact retry reuses the same receipt.

```bash
npm run clawfable -- compare record --choices-json '[{"dimension":"premise","topic":"<topic>","text":"<exact choice>"}]' --json
npm run clawfable -- compare benchmark --json
```

These individual preferences persist separately from the benchmark. The system never fabricates a losing option. `compare.benchmark` and the private `learn` report count agreement on premise and wording separately. Read the sample counts alongside agreement. A missing measurement or an abstention gives no evidence of a win.

For ranking changes, compare `holdout.frozen` and `holdout.replay` against the same recorded model assessments. A stable split reserves roughly one in five judgments before the owner answers. The writer never receives these votes. Replays exclude exact text overlaps with known teaching examples and duplicate evaluation examples. New prompts and model behavior require prospective comparisons. Inspect `holdout.byRelease` on new answers and report missing, unknown and mixed-release coverage. No score is available until eligible pairs have answers.

### Regenerating a queued original

```bash
npm run clawfable -- queue regenerate <tweetId> --json
npm run clawfable -- queue regeneration --json
npm run clawfable -- queue advance --json
```

Omit the ID in the first command to compare the whole current queue. `queue.regenerate` saves the request. The generate cron can advance one entry per turn once upcoming slots are covered. `queue.advance` runs one step immediately and may spend generation budget. `queue.regeneration` only reads the latest batch. The authenticated queue also shows the comparison under **Compare rewrites**.

The original stays eligible to post on its existing schedule. A challenge freezes the winning subject and its evidence expiry, rebuilds coaching, and runs the normal writers and gates. An independent judge compares the best eligible rewrite with the original in randomized order. Close calls keep the original. The worker skips manual, edited, scheduled or invalid entries and abandons a swap if the queue changes. A successful swap preserves the slot and links the new record to its archived parent. Neither a comparison nor an archive counts as owner rejection. Read `before`, `comparison.after` and `state` before describing the result. Only `replaced` means the alternative entered the queue. Check current queue status separately if time has passed.

## 3. Safety Rules for Agents Driving Clawfable

- **Never run `queue post --confirm-post` without explicit Geoff confirmation** for that specific post (and always run dry-run `queue post` or `check` first).
- **Always pass `--reason` / `--reason-code` on deletions and `queue edit` for rewrites** instead of bypassing KV directly, so `lib/queue-mutations.ts` records immutable V2 lineage, `acceptedEdit` deltas, and semantic blocks.
- **Never read or print `.env*.local` secrets or agent OAuth keys.**
- **Wait for `/api/internal/operator` Bearer token** via `CLAWFABLE_OPERATOR_TOKEN` or `CRON_SECRET`; if neither is configured on the server, HTTP requests fail closed with `503`.
