# Durable Court Watcher

## Architecture and durability

Each CLI command takes an OS exclusive lock on `data/watcher.lock.sqlite`, opens one SQLite Harness, and exits. The lock is released if the process dies, including on `kill -9`. A second command exits 75 while the lock is held.

Each CNR gets its own ownerless conversation and one background `watcher.case` task. Case state lives in pi-durable Documents: the snapshot, the current check, the watch index, the daily budget, and open human waits. One parked CAPTCHA does not block the other cases.

A check resets the conversation, asks the model to call `fetch_case`, and reviews the result. A CAPTCHA stores the session and image under `data/sessions/`, writes a pending wait, and sleeps on a signal until a person runs `signal` or the wait expires. A download waits on an approval signal the same way. `run` then exits and prints the next wake time.

## Idempotency and crash recovery

`fetch_case` and `web_search` use `replay: "safe"`. `notify` and `download_order_pdf` use `replay: "unsafe"`. Their keys are a SHA-256 of the case and the change, or of the case and the order. The key is stored as `claimed` before the side effect, then `done` on success, or `uncertain` if the request may already have been sent. Claimed and uncertain records are never retried automatically.

`fetch_case` saves the new snapshot in the same commit that records a change. That would hide an unsent change on the next cycle, so the case also stores `pendingNotify`. A later unchanged fetch returns that `changeHash` again only while `sentNotifications` has no record for it. A missing `WEBHOOK_URL` releases the claim. A successful notify clears the pending change.

`npm run test:crash` kills real child processes. It checks that an interrupted fetch resumes and notifies once, that a parked CAPTCHA can still be answered after the kill, and that an interrupted download becomes `uncertain` and a repeated approval does not download again. It also scans storage and logs for the test secrets.

## Portal compliance, budget, and secrets

Case data comes only from the three official portals, plus `api.sci.gov.in` for Supreme Court order PDFs. Supreme Court robots rules are enforced. Requests use a descriptive User-Agent, one in-flight call per portal, and at least three seconds between calls to the same host. Redirects count against a daily budget of 200, reset at IST midnight. HTTP 403 and 429 pause that portal for the rest of the invocation. Failures back off up to 24 hours.

API keys and `WEBHOOK_URL` are read from the environment inside the provider and tools. They are not tool arguments, and they are scrubbed from errors, logs, and stored results. Portal cookies stay in `data/sessions/`. `npm run audit:secrets` checks the live database, the request log, and the webhook sink log for those values and for cookie values taken from the session files.

## Live portals, tradeoffs, and next steps

A live CAPTCHA session opened for the Supreme Court and the district portal, and both returned a PNG. High Court `/hcservices/` now returns HTTP 403 with an empty body. `/hcservices/main.php` still serves the CAPTCHA and the CNR form, so the adapter opens that page.

The case parsers have unit fixtures, but a live case body needs a person to answer the CAPTCHA, and a watcher run needs `RESPAN_API_KEY`. Neither is available here, so a live notification, one real PDF approval, and a second check with no duplicate effect are unfinished. `npm run smoke` stops because the key is unset, so Respan acceptance of `deepseek/deepseek-flash` is unconfirmed.

The main tradeoff is at-most-once notifications and downloads: an uncertain effect is left for a person. One pending change is kept per case. With more time I would confirm the live case layouts after human CAPTCHA answers and keep a short history of unsent changes.
