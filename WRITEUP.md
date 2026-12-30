# Durable Court Watcher

## Architecture and recovery

Each command takes an OS lock on `data/watcher.lock.sqlite`, opens one SQLite Harness, and exits when idle. The OS drops the lock on `kill -9`. A second command exits 75. Each CNR has an ownerless conversation and a background `watcher.case` task. A CAPTCHA parks that case until a person answers it; a download parks for `approve`.

`fetch_case` and `web_search` are replay-safe. `notify` and `download_order_pdf` are replay-unsafe and keyed by a SHA-256 of the case and change, or the case, order, and date. The ledger writes `claimed` before the effect, then `done` or `uncertain`. Claimed and uncertain actions are never retried automatically. `fetch_case` also stores `pendingNotify` so an unsent change is offered again only when no ledger record exists. `npm run test:crash` kills real processes: an interrupted fetch resumes and notifies once, a parked CAPTCHA survives, and an interrupted download becomes `uncertain`. See `artifacts/crash-recovery-tests.txt`.

## What pi-durable 1.12.0 does not guarantee

The SDK has no cross-process lock, so every command holds the SQLite lock. Nothing restarts the process when a sleep is due, so `run` prints the next wake time. `wake().active === false` can hide blocked tasks, so the runner inspects them before exit. Closing mid-call interrupts unsafe tools, so the runner closes only when idle and, on SIGINT, waits up to 30 seconds. Replay is at-least-once when safe and at-most-once when unsafe, which is why effects use claimed keys. Tool writes and the tool result are separate commits, so `CheckDoc` stores the cycle outcome. Wait writes and parking are separate commits, so wait IDs come from the task and attempt, and each `run` clears waits whose task has ended. Signals are unauthenticated; only the local CLI delivers them, and each wait gets a fresh key because a key can be waited on once. Gates re-run on reopen, so the approval hook is idempotent. Hooks cannot commit, so they use a host writer. Errors are stored verbatim, so this code scrubs them first. Stored models ignore a later `MODEL_ID`, so each `run` reconciles them. Transcripts grow, so each cycle resets context. SQLite `synchronous = NORMAL` can lose the newest commit on power loss; effects stay idempotent.

## Scheduling, caching, backoff, and stopping

Times are IST, plus a 0–30 minute CNR offset so cases do not wake together. A pending case with a hearing in 7 days, or a change in the last 7 days, checks every 6 hours. Other pending cases check every 24 hours. A case with no recent hearing or change for 180 days, or a hearing more than 180 days away, checks every 7 days. Disposed cases check every 30 days for 90 days, then stop. A missing CNR retries after 24 hours, then 72 hours, then stops. An invalid CNR is never scheduled. A hearing before the computed check moves it to 08:00 IST that day, but not sooner than 6 hours after the last check. The longer intervals keep portal traffic low; the 6-hour and hearing-day checks catch orders sooner.

If this cycle already fetched, `fetch_case` returns the stored result and makes no new portal request. Failures wait `min(15 minutes × 2^(n-1), 24 hours)` plus up to 10% jitter, or a longer `Retry-After`. HTTP 403 or 429 also pauses that host for the current command. An unanswered CAPTCHA retries after 6 hours and is not counted as an error. `run` stops when nothing is active and the next wake is more than two minutes away, covering the SDK's model-retry backoff. There is no daemon.

## Search, portals, and secrets

The default search provider is Parallel, which needs no key. To use Exa, set `SEARCH_PROVIDER=exa` and `EXA_API_KEY`. Search is never a source of case status.

Case data comes only from the three official portals, and from `api.sci.gov.in` for Supreme Court PDFs. A 2026-12-27 review found no published crawl rate or polling API. District and High Court `robots.txt` returned 404. Supreme Court `robots.txt` allows `/wp-admin/admin-ajax.php` and otherwise disallows `/wp-admin/`; the client enforces that. eCourts copyright pages require source acknowledgment. High Court and Supreme Court terms say the content is for reference only. All three require a CAPTCHA, which a person answers. Requests use a descriptive User-Agent, one at a time per host, three seconds apart. The daily budget defaults to 200 and resets at IST midnight. Secrets come from the environment and are scrubbed from logs. `npm run audit:secrets` scans storage, logs, and artifacts.

## Live run and tradeoffs

`npm run smoke` passed with `deepseek/deepseek-flash`. All five cases parsed live and matched the raw responses: 38 Supreme Court orders, 12 Delhi High Court orders, 17 on the disposed North Delhi case, and none on the other two. `/hcservices/` returns 403, so the adapter opens `main.php`. One connection dropped after a CAPTCHA; the retry worked.

On a separate copy of the Supreme Court snapshot, one removed order produced one notification and, after approval, one 46 KB PDF. A second approval did nothing. The follow-up check was not finished because its CAPTCHA expired, so duplicate suppression is covered only by tests. The `download` event was added after that run.

Uncertain effects need a person to review them. Tools run one at a time, so a download requested before `notify` delayed that notification until approval. With more time I would send the notification first, add an early check command, and finish the live follow-up.
