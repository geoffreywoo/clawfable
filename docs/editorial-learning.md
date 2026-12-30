# Durable editorial learning

Clawfable keeps the original three-stage worker: choose a thought, write three variants, make one editorial decision. For @geoffwoo, the threshold remains 0.75, replies remain emergency-disabled, and the existing evidence, ownership, duplicate-write, posting and spending protections remain in force.

## Writing credit and audience response

The private `learn --json` result includes `editorialLearning.authorPerformance`. The hourly monitor archives the same field under `editorialLearningReport`. This read-only report reuses stored X measurements. Opening it never posts, requests fresh X data, or changes generation.

Each row preserves the X ID as a string. Writing credit and publication channel are independent. An unchanged Clawfable draft sent with the manual Post button counts as generated. An outside post counts as owner writing only when its exact text and ID have owner-attested provenance. In-app owner writing also needs an explicit owner record and matching corpus entry. Edits, Codex assistance and uncertain credit stay separate. Missing app receipts leave the channel unknown. These records cannot identify undisclosed help outside the app.

Compare the two most recent fully aged 14-day publication periods in Pacific time. Use the first stored reading from 18 to under 20 hours after publication, once per text-only original. Omit known deletions, references, follow-ups, media and incomplete text. Each group reports median impressions, coverage and actions per 1,000 impressions pooled over posts with that metric. Zero or absent reach counts as missing because some older imports defaulted missing counts to zero. Historical bookmark and quote zeroes can have the same ambiguity. A late history start warns that the retained records may miss earlier posts. Avoid treating these observational comparisons as proof that a writer or release caused a change.

## Learning from owner outcomes

On fresh scheduled originals, `owner-outcomes-1` uses that same observation window as of job creation. It needs at least five eligible owner examples and ten generated originals, each with at least 100 impressions and measured likes and profile clicks. It compares medians of individual post rates so that a single breakout cannot dominate the lesson. The training sample excludes held-out, conflicted, copied, negative and evaluation material. Generated posts contribute measurements only. Normal generation batch IDs alone do not mark a holdout.

The existing voice selector gives a preference to one eligible owner example, favoring the brief's register. It must exceed the generated median for both reach and profile clicks per impression, earn at least five profile clicks, and at least match median likes per impression. The example must still clear attestation, text, draft overlap and voice checks. Its wording stays in the existing voice slot. The worker freezes the comparison and X IDs in `subjects_ready` and passes medians and a zero-based example index to the models. The private report lists the measured IDs and selected example for each coached subject.

Test a choice or a precise open question an interested reader could act on. Keep the specific consequence that earns the opinion. Never import a fact or a personal experience from a voice example. An unrelated creative seed yields to the owner's subject. If at least five generated posts per group show that conditional openings lag by more than 20% in median reach and also lag in median profile click rate, try one alternative with the consequence first. This comparison carries no automatic score penalty or hard veto.

An eligible draft whose own brief carried the comparison uses `promptVariant=owner-outcomes-1`. Quality policy, paid checkpoints and publication checks are unchanged. Each period's `learningComparison` starts with its earliest observed tagged original, excludes older and untagged generated copy, and compares owner originals published over the same interval. Require complete readings on five owner and ten tagged posts. To count as ahead, generated posts must strictly exceed all three owner medians for impressions, likes per 1,000 impressions and profile clicks per 1,000 impressions. This is a descriptive target. Check missing IDs, topic mix and subsequent periods before interpreting a lead.

## Measuring decision-led writing

New scheduled jobs with a verified audience example use a stable 50/50 assignment from the random job ID. Every coached brief in one job gets the same arm because they can share an idea request. The control keeps the existing writing instructions. The other arm asks for a concrete decision, a transaction or an uncomfortable consequence and a compact variant. Both have the same scoring formula, editorial threshold, evidence requirements, budget and posting cadence. No arm gets extra generations. A saved context keeps its assignment across resumes. A challenge or an older checkpoint gets no new assignment.

The private `learn --json` report shows the arm and ranking features under each retained subject. `editorialLearning.decisionTrial` joins retained terminal events to immutable tweet lineage and generation spending. Failed jobs stay in the denominator. Queue intake, quarantine, operator edits, live deletions and confirmed posts are separate. In a mixed tournament a published holdout counts toward delivery only. Audience measures reuse the complete Pacific days in the writing credit report and require all four metrics on the same post. Each post receives equal weight. Spend includes settled generation attempts, including failed judgments. The cost per publication is unknown while any assigned job lacks complete costs. The event window is bounded and changes as records age out. Inspect coverage before interpreting small differences.

Use the separate `editorialBenchmark` to check blind agreement with the owner on premise and phrasing. Publishing, quarantine, audience response and imported one-sided preferences never cast a vote.

## Recovery and subject rotation

The worker reads numeric references to prior winners as exact strings before checking the original approval. An unrelated reference still fails. Recent quarantines rest that winner for 24 hours. Failed briefs rest for three hours after their retry time, with exceptions for fresh qualified claims and explicit owner direction. The private job report includes the deferred brief IDs and return IDs. A malformed response leaves the paid record intact and allows a fresh job after ten minutes when no reserve remains.

After a settled invalid Gemini copy assessment, the worker may use one alternate reviewer within the existing budget. It excludes both the failed provider and the writer of the drafts under review. Other drafts remain unassessed. Neither a failed model call nor an automatic quarantine counts as owner criticism.

After a failed automatic return or two distinct quarantined returns in 24 hours, the worker skips automatic returns for one new job. Explicit owner requests and existing paid reserves keep their normal priority. The job report records the triggering IDs and the pause time.

When the queue is empty and a post is due, the worker can start one fresh job after five minutes instead of thirty if copy review exhausted every eligible draft and reserve. The worker records the retry timestamp and can accelerate at most once per rolling hour. Provider waits, active leases, spending limits and publication checks still apply.

In the authenticated briefing, inspect `autopilot.generation.queueAlerts` for two or more distinct queued originals quarantined in 24 hours against the same earlier post, brief or idea. Each alert links the affected tweet, job and draft IDs. Routine edits and operator replacements are excluded. Topic similarity alone cannot trigger an alert.

The same report shows `delivery.stageSample.alternateReviews` for retained jobs with explicit counters. A successful alternate review qualified a draft. Failed reviews include settled invalid assessments and valid responses with no qualifying draft. Pending requests remain separate. These counts measure review outcomes, so use the spending ledger to track charges. Earlier jobs with no explicit counters are untracked.

When looking for an older post to revisit automatically, the planner also rests close rewrites of a cooling source. It requires either substantial overlap in the words or the same specific argument about founder liquidity and pressure to sell. The match expires with the source, cannot propagate through other matches and never blocks an explicit request. The authenticated job report records both IDs and the reason under `relatedReturnRests`.

## Optional owner direction

The authenticated `/api/agents/[id]/editorial-steering` endpoint stores direction separately from outcome feedback and account restrictions. POST accepts `requestId`, `kind` (`topic`, `take`, `copy`), `instruction`, `scope` (`one_off`, `standing`), and optional `topic`, `ideaId`, `draftId`, `expiresAt`. Use a stable requestId when retrying an owner message. Conflicting reuse returns 409. Linked candidates must belong to the account. GET returns durable records and lifecycle status; DELETE accepts `id` and a new `requestId` and revokes direction for future jobs.

A one-off binds atomically to the next unfrozen durable job, including its reserve ideas; it does not mean one guaranteed published post. Unclaimed one-offs expire after seven days unless an explicit expiry is supplied. Standing direction remains until revoked or its supplied expiry. Both are preferences, never new deterministic vetoes. Explicit bans belong in the existing account restriction workflow.

Every new job freezes at most five directions within the existing 3,200-character guidance budget. A topic field on topic guidance proposes a subject through the existing opinion path alongside the ordinary source pool; it does not establish any external fact. An unavailable or restricted suggestion leaves eligible ordinary subjects available. Take and copy guidance reaches all three stages. An unanswered slate creates no steering record and no publication approval or hold: the already-authorized worker simply continues.

The account-owned learning report includes a current resolver preview with selected IDs and count/character-budget omissions for the next unfrozen job. This preview is not evidence about an older job. Historical application still comes from that job's exact `subjects_ready`, `editorial_steering` and `editorialSteeringUse` checkpoints; releases do not rewrite them.

The store preserves original instructions, authenticated owner identity, request IDs, claim IDs and lifecycle events. It never trains on silence or presents assistant-written copy as a human edit. Records and job claims are bounded; 256 records is an explicit maintenance boundary for new steering intake, not a generation stop. Do not delete audit history to make room; archive/migrate the store when needed.

## Accepted revisions and receipts

The compact context includes up to two complete accepted owner edits with their signal IDs. Inferred, superseded, rejected and evaluation-only examples are excluded. Whole examples that exceed the compact budget are omitted rather than cut into misleading fragments. Examples teach expression and judgment, never facts or reusable premises. They do not bypass editorial assessment.

`subjects_ready` stores the exact per-subject context; `editorial_steering` freezes the claimed directions; `editorialSteeringUse` records included context IDs, the requested-topic ID, and any IDs omitted by the budget. `editorialSteeringUnavailable` and `editorialSteeringCompletionPending` make optional storage gaps visible. A consumed record means an editorial attempt completed, not that a post was published or every instruction fit. Check `editorialSteeringUse` for application and official X receipts for publication.

Paid stages and their context survive interruptions and routine learning refreshes. Later direction and revocation affect future unfrozen jobs. A release does not add fresh coaching to already purchased copy. New context and request hashes bind new decisions to exact feedback, evidence and text; historical receipts and spending are retained.

New original contexts select up to three complete, provenance-checked authored examples for the subject's register and demonstrated rhetorical range. The server retains each exact reference ID, authorship provenance and selection reason. The `authored-voice-primary-1` marker makes those actual examples the primary evidence for diction, rhythm, capitalization, line breaks and shape, ahead of generic tidiness. It does not supply facts or permission to reuse a premise. Unknown, generated, copied, held-out and conflicting draft examples remain excluded; an app original is exempt from the generated-text exclusion only with matching explicit composed provenance and no generation lineage. Frozen contexts without this marker retain their prior prompt and request bytes.

Durable originals do not freeze full tweet records in `input.allTweets`: the runner reloads canonical account history before any editorial stage. Claiming an existing job removes only that unused copy after lease checks. Frozen voice, source and repetition contexts, raw paid responses, request keys, job identity, expiry and spending remain unchanged. This keeps assessment saves below Redis's command-size limit without pruning paid work or changing the stored job format.

## Fresh takes and measured returns

The continuous @geoffwoo original path retrieves relevant prior originals and queue commitments instead of showing only the first twelve old premises. These comparisons are not voice examples or factual evidence. The existing single Astra editorial call classifies each variant as fresh, a returning take, or uncertain and names its matching prior posts. A same-core paraphrase without a valid return exception uses the existing `substantive_duplicate` blocker; sharing a topic alone is not a duplicate. The score cutoff remains 0.75 and no additional critic call is purchased.

Return eligibility requires mature official X performance history, with at least eighteen measured hours and five distinct mature baseline posts. A sticky `wasViral` flag or projected early spread is insufficient. Measured likes must meet the account's viral threshold and three times its mature median, or measured relative spread must clear 0.78. The proof retains the original IDs, measurement time, actual counts, baseline and criterion. Historical performance proof can remain useful; new factual claims still need current evidence.

Conservative implementation defaults are fourteen days and twenty intervening originals since the latest matching publication, with at most one returning take per ten originals and a queued-return reservation. These are product defaults, not numbers specified by the owner. A proven original can anchor another return even if its intervening return was not itself viral, but every matching publication must clear spacing and deleted posts cannot authorize a return. Verbatim reposts remain blocked.

The comparison payload freezes once before the first dispatch of each final assessment, so retries use the same paid request. New proof is bound to the exact assessed text and checked again against live history at admission, queue readiness and posting. A rejected selection advances to saved reserves through the scheduled worker. Old completed or dispatched judgments retain their original paid contract; known stale queue artifacts can be quarantined without rewriting copy or inventing owner feedback. Autopilot, budgets and the normal publishing boundary remain active.

## Topic relevance and recovery

Explicit account interests, owner-authored topic history and direct engagement establish topic relevance. Shared words in a long source post or a generated style appendix do not. Followed-network discovery retains its source author, URL, topic ID and observation time, and is never counted as operator-authored history. Low-fit exploration ranks after stronger owner interests and has a bounded discovery slot.

Historical cue words explain selection and remain diagnostics on the simple original path; they cannot independently reject a valid opinion. Unsupported claims and the other substantive blockers still reject. Rejected batches retain scheduled recovery and budget limits.

## Codex workflow

Offer a compact optional morning/afternoon topic slate. Record explicit feedback as topic, take or copy, linking the actual draft/idea when available; default tentative selections to one-off, and use standing only for explicit continuing direction. Persist through the authenticated API, read back the record, and verify its ID appears in a later frozen job. An assistant suggestion that receives no reply is not owner evidence. The production worker remains the sole X writer. Check publication through official X APIs.

Keep the operational runbook and append-only observations in `.gstack/continuous-posting/`. Measure delivery, reserve replenishment and spending separately from deployment success. Feedback bookkeeping failures must not discard a qualified paid candidate.

## Audience outcomes in topic selection

The durable original worker now derives a bounded topic prior from mature stored X measurements. It uses distinct, locally matched originals from the last ninety days, requires at least five account baseline posts and two posts in a topic, and smooths sparse topic results toward the account baseline. Only the latest valid mature measurement of each exact X ID contributes. Early projections, sticky viral flags, replies, reposts, deleted or quarantined items and evaluation examples cannot supply this prior.

The prior adjusts allocation among existing qualified account topics by at most 0.12 in either direction. It cannot establish a new owner interest, create a factual source, supply a voice example, approve a repeated take or become a hard topic ban. A recently committed topic receives no positive boost. Owner topic requests, current-interest/source priorities, exploration and all publishing checks retain their separate roles. A popular topic still needs a fresh thought; returning takes still need measured viral proof and spacing.

`topic_outcome_learning` freezes the measurements, distinct evidence IDs, sample sizes, baseline and adjustments before a new job selects its subjects. Each affected brief retains its own effective prior. Metrics refreshes do not change already frozen subjects or repurchase completed calls. A failed optional learning read records `topicOutcomeLearningUnavailable` and leaves ordinary selection available. There are no additional model calls.

## Shared application report

`GET /api/agents/[id]/editorial-learning` is an account-authenticated, read-only view backed by `getEditorialLearningStatus`. It combines existing steering, retained jobs, actual subject contexts, stage artifacts and resulting account tweets. It also returns current topic-outcome learning so the same derivation can inform the app and Codex's editorial work.

Read per-subject inclusion rather than assuming a union of IDs means every subject received every instruction. The report distinguishes saved direction, frozen context, completed model artifacts, queue records and app-recorded X IDs. A completed call artifact is execution evidence, not independent proof of compliance with every instruction. App-recorded publication IDs still require official X readback before reporting verified publication. Historical jobs may retain direction that has since been revoked; revocation affects future jobs.

Codex consumes this app service for learning readback instead of maintaining a second interpretation in its status helper. Chat presentation, optional check-in delivery history and external release/publication verification remain Codex responsibilities. The production worker remains the sole autonomous writer.

## Ranking from measured audience response

The private `audience-ranking-1` snapshot uses the generated originals already admitted by the matched-age audience study. Each post must also have a measured bookmark count. The ranker compares posts with and without each of four features. It checks whether the writing fits in 140 characters, uses a forecast label such as “my bet,” asks a question with a question mark, or describes a concrete consequence. Each side needs at least five observations. The model sees neither the ranking table nor its individual post records.

The median reach and median profile clicks per 1,000 impressions must favor the same side. That side must retain at least 80% of the other side’s median likes and bookmarks per 1,000. Otherwise the adjustment is zero. For each metric the gap is the difference between the two medians divided by their sum. A zero sum gives a zero gap. The smaller absolute gap determines the adjustment, which reaches its cap at a gap of one third. The cap is 0.03 multiplied by n / (n + 10), where n is the smaller group size. A less successful feature receives a negative adjustment. Only the strongest positive and strongest negative adjustment among the draft’s features count.

Only approved copy can receive these adjustments. The same rule applies to both writing trial groups. A complete match to at least two observed traits of one choice in the brief’s scoped owner preferences can add 0.008 once. Premise choices apply during idea selection and wording choices apply during draft selection. Owner votes reserved for evaluation do not supply preferences. The system never subtracts points for missing a preference.

Inspect `premiseRanking` on ideas, `scoreProvenance.selectionEvidence` on drafts and `assessmentReceipt.tournamentComparison` on jointly judged candidates. These preserve the base scores, adjustments and resulting ranks when evidence is present. The engagement forecast stays separate. Blind benchmark replay uses the original frozen evidence, so a later viral post cannot change an earlier answer. These associations guide close choices. They do not establish that a feature caused an audience response.

## Expressing an opinion through a decision

Fresh owner briefs freeze `concrete-choice-1`. When appropriate, one of the three existing alternatives shows a decision a reader can use to infer the author's view. A product name can suggest when to use it. A default or a contract term can convey a view on a different subject. The other alternatives stay independent. Editors compare the strength of the inferred argument. There is no length, keyword or naming bonus and no additional model call.

For accepted naming edits, the original pair stays on the private record. The model receives the transferable lesson or an explicit editorial reason through the edit example. Earlier pairs qualify under the same holdout and supersession rules. The private learning report shows `concreteChoicePolicy` and, separately, `nameEditSignalIds` when an edit was included. Inclusion establishes exposure only. It proves neither personal authorship nor improved audience response.

A complete hypothetical name proposal can use a clock label. The label cannot substantiate a numerical claim. Actual launches, additional assertions, doses, company mentions, evidence, repetition and publication checks retain their usual requirements. An in-flight original without the policy keeps its prior prompt and candidate eligibility.

To evaluate a change, replay a frozen pre-edit brief without the correction, compare the original and updated prompts blind, then check the generated copy through the real preflight. Include an unrelated subject to check transfer. Keep offline editor rankings separate from measured outcomes on published posts.
