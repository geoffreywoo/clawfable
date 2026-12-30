# Private topic trial

Run a single paid trial from the repository root with Node 22. Use a broad topic and leave out proposed angles, examples and finished wording.

```bash
npm exec -- tsx scripts/eval-topic.ts --topic "business software renewals"
```

The default arm is `discovery`. The CLI reads `CRON_SECRET` from the shell or `.env.astra-audit.local`. Pass `--env-file PATH` to select a file explicitly. Production model keys stay on the deployment. The trial uses the normal evaluation budget and publishing reserve. It does not change the queue or post to X. Keep reports private.

For a paired comparison, record the first run's `trialId` and `gitCommit`. Run the same topic with `--arm control --trial-id UUID --commit SHA` using those values. Matching IDs pin provider routing across eligible arms. Each arm is a separate paid request. The CLI verifies the production commit before dispatch, refuses redirects and never retries. If the connection drops, check spend and trial status before running again.
