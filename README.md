# Durable Court Watcher

Watches Indian court cases by CNR and reports changes from the official portals only:

- Supreme Court: `https://www.sci.gov.in`
- High Courts: `https://hcservices.ecourts.gov.in`
- District Courts: `https://services.ecourts.gov.in`

A CAPTCHA or an order PDF download pauses until a person answers it. The watcher never solves a CAPTCHA.

## Prerequisites

- Node.js 24 (`node:sqlite` is required; the package engine is `>=22.19.0`)
- A Respan API key
- Network access to the three portals and `https://gateway.respan.ai/v1`

```powershell
npm install
Copy-Item .env.example .env
```

Fill in `.env`. Do not commit it.

| Variable | Purpose |
|---|---|
| `RESPAN_API_KEY` | Respan gateway key. Read from the environment at request time. |
| `MODEL_ID` | Gateway model id. Default `deepseek/deepseek-flash`. |
| `WEBHOOK_URL` | Notification endpoint. For the local sink use `http://127.0.0.1:8787/events`. |
| `SEARCH_PROVIDER` | `parallel` (default, keyless) or `exa`. |
| `EXA_API_KEY` | Required only when `SEARCH_PROVIDER=exa`. |
| `DAILY_REQUEST_LIMIT` | Portal and search request budget. Default `200`. |
| `WATCHER_DATA_DIR` | Default `data`. |
| `WATCHER_LOG_DIR` | Default `logs`. |

`.env.example` lists the same variables. `MODEL_ID` is sent to the gateway as-is. Respan accepts `deepseek/deepseek-flash`, which was verified with `npm run smoke`.

## Storage

| Path | Contents |
|---|---|
| `data/watcher.sqlite` | Durable Harness storage: case documents, conversations, and tasks. |
| `data/watcher.lock.sqlite` | Exclusive process lock. A second command exits 75. |
| `data/sessions/` | Portal cookies and CAPTCHA images for an open wait. Gitignored. |
| `data/orders/` | Downloaded order PDFs. |
| `logs/requests.jsonl` | Outbound request log. Query tokens are redacted. |
| `logs/webhook-events.jsonl` | Events received by the local webhook sink. |

`.env`, `data/` (including `data/sessions/`), and `logs/` stay out of git.

### Saved live-run artifacts

Secret-audited copies from the live run are tracked in the repo:

- `artifacts/watcher.sqlite`: the main database, with baselines for all five test cases.
- `artifacts/requests.jsonl`: the outbound request log. It also includes requests from the smoke test and from the separate notification and download test.

## Commands

Every watcher command takes the process lock, does its work, and exits. `run` stops when no task is active and the next wake is more than two minutes away.

Start the local webhook sink in one terminal:

```powershell
npm run webhook-sink -- --port 8787
```

In another terminal:

```powershell
npm run watcher -- add SCIN010067792025
npm run watcher -- run
npm run watcher -- pending
npm run watcher -- signal <waitId> <captchaAnswer>
npm run watcher -- approve <waitId>
npm run watcher -- approve <waitId> --deny
```

- `add <cnr>` records the case. The first check happens on the next `run`.
- `run` continues due checks until idle. A CAPTCHA or download approval is left parked.
- `pending` lists unresolved waits, including the CAPTCHA image path.
- `signal <waitId> <answer>` delivers the CAPTCHA answer and continues the check.
- `approve <waitId>` allows one order PDF download. `--deny` refuses it. After the PDF is saved, the watcher posts one `download` event with its idempotency key to `WEBHOOK_URL`. If that delivery fails, the PDF is kept, the action is marked `uncertain`, and it is not retried.

CNRs are passed on the command line. They are not stored in `src/`.

## Web UI

```powershell
npm run ui
```

Open `http://127.0.0.1:4173` (change the port with `npm run ui -- --port <n>`). The page in `ui/index.html` covers the same commands: add cases, run or stop due checks, answer CAPTCHAs, and approve or deny downloads. It also shows case details, saved PDFs, the latest agent transcript, request and webhook logs, and the action ledger. From **Tools** you can start the webhook sink, run the secret audit, and run the tests. The server listens on localhost only and takes the same process lock as the CLI.

## Tests and checks

```powershell
npm test
npm run test:crash
npm run smoke
npm run audit:secrets
npm run build
```

- `npm test` runs the unit suite.
- `npm run test:crash` kills the watcher during a fetch, a parked CAPTCHA, and an interrupted download, then checks recovery and a secret scan.
- `npm run smoke` needs `RESPAN_API_KEY`. It asks the configured model to call `web_search` once and scans the smoke database for secrets.
- `npm run audit:secrets` scans `data/watcher.sqlite` (and its WAL files), `logs/requests.jsonl`, `logs/webhook-events.jsonl`, and every file in `artifacts/` for `RESPAN_API_KEY`, `WEBHOOK_URL`, `EXA_API_KEY`, and portal session cookies. Cookies are matched by the values in open session files and by known eCourts and Supreme Court cookie names, since session files are deleted after use. Unset variables are reported as skipped. The command exits non-zero if anything leaks. Run it with the same `.env` the watcher used. On a fresh clone with no live database, it scans `artifacts/` alone.

## Live check

1. Put `RESPAN_API_KEY` and `WEBHOOK_URL=http://127.0.0.1:8787/events` in `.env`.
2. Start `npm run webhook-sink -- --port 8787`.
3. Add each CNR, then `npm run watcher -- run`.
4. When `run` exits with a parked CAPTCHA, open the image from `pending`, then `signal` the answer.
5. The first check only records a baseline. When a later check finds a new order, `approve` its download wait.
6. Run `npm run watcher -- run` again after the printed wake time. An unchanged case produces no further notification or download.
7. Run `npm run audit:secrets`.
