# Threads distribution pilot

The X editorial pipeline remains the source of truth: approved, successfully published original posts can be mirrored to one explicitly connected Threads profile. This is a distribution worker, not a second generator, and it does not change the X cadence, rankings, or learning signals.

## Activation (operator only, default disabled)

1. Create a Meta developer app with the Threads use case, add the intended Threads account as a tester, and authorize `threads_basic` and `threads_content_publish` through the official authorization flow.
2. Retrieve the profile ID from the authorized Threads token and exchange the token for a long-lived one. Keep tokens in server-only deployment secrets; never paste them into chat or use a NEXT_PUBLIC setting.
3. Configure the following server-side environment variables (the first rollout should be a single explicitly selected account):
   - `THREADS_X_HANDLE`: the source Clawfable X handle without @.
   - `THREADS_USER_ID`: the exact destination Threads ID.
   - `THREADS_ACCESS_TOKEN`: authorized token for that ID.
   - `THREADS_CROSSPOST_START_AT`: UTC ISO timestamp marking the beginning of the pilot (no historical backfill).
   - `THREADS_CROSSPOST_ENABLED=true`: enable only after account mapping and consent are verified.
4. The protected `/api/cron/threads` worker runs independently from X publishing. It checks successful autopilot originals and their official X receipt, stages the Threads media container, then publishes in a later tick, after at least 30 seconds. Test with one approved original and verify the Threads receipt and profile.
5. Set enabled to false for immediate worker opt-out (or pause X autopilot). Refresh/re-authorize tokens before expiry; the first pilot has no automated token refresh.

The worker only mirrors eligible fresh text originals whose exact X text and owner are verified. It skips replies, quotes, media briefs, portably unsafe X mentions/links, and content exceeding a conservative byte limit. Durable per-post receipt state prevents repeat writes on overlapping ticks or ambiguous network/storage outcomes. An uncertain receipt requires operator reconciliation, not an automatic retry. No actual Threads writes are performed by tests. Metrics remain separate; per-user OAuth, richer media, failed-receipt reconciliation UI, token refresh, and Threads-native analytics are follow-on work.

Official docs: https://developers.facebook.com/documentation/threads/posts and https://www.postman.com/meta/threads/documentation/dht3nzz/threads-api
