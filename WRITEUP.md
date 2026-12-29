# Durable Court Watcher

## Architecture and durability

Each CLI command takes an OS exclusive lock on `data/watcher.lock.sqlite`, opens one SQLite Harness, and exits when idle. The OS releases the lock if the process dies, even on `kill -9`. A concurrent command exits 75.

Each CNR gets an ownerless conversation and a background `watcher.case` task, so one parked case does not block the others. pi-durable Documents hold the case snapshot, current check, watch index, daily budget, and open human waits. A check resets the conversation and asks the model to call `fetch_case`. On a CAPTCHA, the tool keeps the session and image in `data/sessions/`, records a wait, and sleeps durably until `signal` delivers an answer or the wait expires. Downloads wait the same way for `approve`.

## Idempotency and crash recovery

`fetch_case` and `web_search` use `replay: "safe"`. `notify` and `download_order_pdf` use `replay: "unsafe"`, keyed by a SHA-256 of the case and change, or the case, order, and date. The ledger stores `claimed` before the effect, then `done`, or `uncertain` if the effect may have happened. Claimed and uncertain actions are never retried automatically. A download stays claimed until its PDF is saved and its `download` event is delivered.

Because `fetch_case` saves the snapshot before notification, it also stores `pendingNotify`. A later unchanged check re-offers that change only if no ledger record exists.

`npm run test:crash` kills real processes. An interrupted fetch resumes and notifies once, a parked CAPTCHA survives a kill, and an interrupted download becomes `uncertain` while a double approval downloads once.

## Portal compliance, budget, and secrets

Case data comes only from the three official portals and `api.sci.gov.in` for PDFs. Humans answer every CAPTCHA, and Supreme Court robots rules are enforced. Requests carry a descriptive User-Agent, run one at a time per host, and are spaced three seconds apart. The daily budget defaults to 200 requests, including redirects, and resets at IST midnight. Failures back off exponentially up to 24 hours, and 403 or 429 pauses that host for the invocation.

Secrets are read from the environment at runtime, never passed as tool arguments, and scrubbed from errors and logs. `npm run audit:secrets` scans live storage, logs, and saved artifacts.

## Live portals, tradeoffs, and next steps

`npm run smoke` passed with `deepseek/deepseek-flash`. All five test cases were parsed live. The Supreme Court case had 38 orders, Delhi High Court 12, and the disposed North Delhi district case 17. The disposed Allahabad case and the pending Punjab and Haryana case had none. I compared each result with the raw response and found no parser mismatch.

Quirks: `/hcservices/` returns 403, so the adapter opens `/hcservices/main.php`. An accepted High Court lookup redirects to a separate history page. Two High Court pages had no hearing history, and one still listed an October 2026 date as its next hearing. One connection dropped after an accepted CAPTCHA, and the retry succeeded. A wrong Supreme Court answer produced a fresh challenge.

To test effects, I removed one order from a separate copy of the Supreme Court snapshot. The next live check sent one notification and, after approval, downloaded a 46 KB PDF. A second approval did nothing. The follow-up check was not completed because its CAPTCHA expired unanswered, so only automated tests cover duplicate suppression. The `download` event was added after this live run.

The main tradeoff is at-most-once delivery: uncertain effects need human review. Each case keeps one pending change. Tools run sequentially, so a download requested before `notify` delayed the live notification until approval. With more time I would require notification before downloads, add a command to check a case early, and complete the live follow-up check.
