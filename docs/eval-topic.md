# Private topic trial

Run a single paid trial from the repository root with Node 22. Use a broad topic and leave out proposed angles, examples and finished wording.

```bash
npm exec -- tsx scripts/eval-topic.ts --topic "business software renewals"
```

The default arm is `discovery`. The CLI reads `CRON_SECRET` from the shell or `.env.astra-audit.local`. Pass `--env-file PATH` to select a file explicitly. Production model keys stay on the deployment. The trial uses the normal evaluation budget and publishing reserve. It does not change the queue or post to X. Keep reports private.

The CLI verifies the production commit and refuses redirects. It prints the trial ID, arm and commit to stderr before submitting once. Generation runs on the server. The CLI checks progress every six seconds for up to 800 seconds and prints the finished report to stdout. If submission loses its connection or the trial is already claimed, only read-only status requests follow. The CLI never retries the paid request.

## Retrieve an existing report

Reports stay in a private cache for one hour. If interrupted, use the recorded values with `--result`. This command only reads status and results. It cannot start another trial.

```bash
npm exec -- tsx scripts/eval-topic.ts --result --trial-id UUID --arm discovery --commit SHA
```

For a paired comparison, run the same topic with `--arm control --trial-id UUID --commit SHA` using the first run's values. Matching IDs pin provider routing across eligible arms. Each arm is a separate paid request.

## Reading a recovery

Fresh discovery trials report `recoveryPolicy`. When a source-free opinion fails only the unsupported fact check, a single additional idea-generation request can propose a hypothetical choice for each such opinion. The original proposal, its score and the rejection stay under `idea.premiseRecovery.original`. A recovered idea gets a new ID and competes for a writing slot. A failed attempt stays rejected with a reason. If an explanation was removed from a name proposal, `fullProposal` retains the model output.

The control arm predates premise discovery. To isolate recovery in a regression test, compare the same saved ideation response with and without the recovery marker, keeping the discovery policy and all other inputs fixed. Count eligibility, entry into writing and final selection separately.

If a writer adds an unsupported explanation after a complete recovered decision, one verbatim opening per writer can compete after fresh preflight. The opening must match the recovered judgment, and the only original blocker must be the unsupported assertion. Check `draft.deterministicRepairs` for `standalone_decision`. The original paid response stays in the stage checkpoint.

The second revision also recognizes an explicit product and quoted name in a launch proposal. It normalizes the private idea to the existing conditional naming form and records the full model wording. This rule cannot infer a name from a launch time. It does not rewrite public drafts.
