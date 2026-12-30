# Durable Court Watcher design

Target runtime: `@earendil-works/pi-durable@1.12.0`, with `pi-ai`, `chord`, and `pi-schema` pinned to the same version. API background is in [sdk-and-portals.md](sdk-and-portals.md).

The watcher tracks Indian court cases by CNR. Case data comes only from the three official portals:

| Court | Portal |
|---|---|
| Supreme Court | `https://www.sci.gov.in` |
| High Court | `https://hcservices.ecourts.gov.in/hcservices/` |
| District Court | `https://services.ecourts.gov.in/ecourtindia_v6/` |

Whenever a portal presents a CAPTCHA, the work parks durably until a person answers it. The watcher never bypasses, solves, or forwards a CAPTCHA to a model or solver.

## 1. Execution model

There is no daemon. Each CLI invocation takes an exclusive process lock, opens the Harness, does its work, closes the Harness, and exits.

### Process lock

Before opening storage, every command opens a separate `data/watcher.lock.sqlite` with `node:sqlite` and runs `BEGIN EXCLUSIVE` with `timeout: 0`. If that fails, the command prints that another invocation is running and exits with code 75. This is an OS-level file lock, so the operating system releases it when the process dies, including on `kill -9`. Recovery does not depend on cleanup handlers or PID checks. A sidecar `watcher.lock.sqlite.pid` file records the holder for diagnostics only. The lock is held until `harness.close()` has resolved.

### Opening

1. Acquire the lock.
2. Build the registry and install the watcher extension.
3. `openNodeSqliteStorage("data/watcher.sqlite")`.
4. `Harness.open(storage, options, context)` with:
   - `models` from the Respan provider factory
   - `registry`
   - `onWake`, which feeds the runner and stops the SDK from arming its own sleep timer
   - `onReport`, which logs a scrubbed report
   - `settings: { toolExecution: "sequential", afterFailedRun: "withdraw" }`
5. Bind the host writer used by hooks (section 4).
6. Reconcile stored agent models with the current `MODEL_ID`.

### Run until idle

```text
harness.resume()
loop:
  wait for an onWake change or a 1s fallback tick
  if harness.closed settled with "failed": exit 1
  wake = harness.wake()
  if wake.active: continue
  if wake.at is within 2 minutes: sleep until wake.at, harness.resume(), continue
  yield one macrotask and re-read wake(); if still idle: break

inspect = harness.inspect()
print wake.at in IST (or "no scheduled wake")
print unresolved PendingWaitDoc entries
print any blocked tasks from inspect
await harness.close(context)
release lock
```

- The 2-minute grace covers the SDK's model retry backoff (capped at 60 seconds by default), so a transient model error is retried in the same invocation.
- The runner closes only when idle. Closing during an active tool call leaves that call's intent recorded, and an unsafe tool is then reported as `interrupted` on the next open. On SIGINT the runner waits for idle up to 30 seconds before closing.
- `wake()` does not count tasks blocked on a missing definition, so the runner checks `inspect()` for them.
- Something outside the app, such as cron or Task Scheduler, starts the next `run`.

### CLI

| Command | Behavior |
|---|---|
| `run` | Opens read-write and runs until idle. |
| `add <cnr>` | Parses the CNR and records the case in one commit. Does not call `resume()`. The first check happens on the next `run`. |
| `pending` | Opens with `readOnly: true`, lists unresolved waits, and exits. |
| `signal <waitId> <answer>` | Delivers a person's CAPTCHA answer, then runs until idle so the answer is used while the portal session is fresh. |
| `approve <waitId> [--deny]` | Delivers a download decision, then runs until idle. |

`add` and `pending` never start tasks. `signal` and `approve` write through `tx.signal` inside their own commit and then call `resume()`.

## 2. Orchestration

Each valid case gets:

- one ownerless conversation for its agent, so a case parked on a CAPTCHA does not block other cases
- one `watcher.case` task, owned by the root conversation with `background: true`

The `watcher.case` task is the scheduler for that case:

| Phase | Action |
|---|---|
| `due` | If `now < nextCheckAt`, `sleepUntil(nextCheckAt)`. If the daily budget is spent, sleep until the next IST midnight. Otherwise move to `reset`. |
| `reset` | In one commit, admit a `pi.reset` write on the case conversation with `requestId: "reset:<cnr>:<cycle>"` and move to `dispatch`. |
| `dispatch` | In one commit, admit the check input with `requestId: "check:<cnr>:<cycle>"` and `notify: { taskId, key: "check-<cycle>" }`, initialize `CheckDoc`, and sleep on `SubmissionSettled.key("check-<cycle>")`. |
| `settle` | Read the settled submission and `CheckDoc`, update scheduling fields on `CaseDoc`, and sleep until the new `nextCheckAt`, or finish if the case is retired. |

The agent is told to call `fetch_case` for that CNR, then `notify` if something changed, and optionally `download_order_pdf` or `web_search`. Each case conversation uses `maxTurns: 8`.

Only tools can call tools, so all portal access goes through the agent's tool calls. That keeps every call under the replay policy and the hooks.

## 3. State model

Persisted document shapes are `type` aliases because `defineDoc` and `defineDocFamily` require `T extends JsonObject`, which an `interface` does not satisfy. Runtime contracts use `interface`. Timestamps are epoch milliseconds. Hearing and order dates are `YYYY-MM-DD` strings in IST. Absent values are `null`.

```ts
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";

type CourtType = "supreme" | "high" | "district";
type CaseStatus = "active" | "dormant" | "disposed" | "not_found" | "invalid";

type Order = {
  orderId: string;
  orderDate: string;
  title: string;
  url: string | null;
};

type EffectRecord = {
  state: "claimed" | "done" | "uncertain";
  taskId: TaskId;
  at: number;
};

type CaseState = {
  cnr: string;
  courtType: CourtType | null; // null only when status is "invalid"
  status: CaseStatus;
  lastHearingDate: string | null;
  nextHearingDate: string | null;
  orderListHash: string | null;
  orders: Order[];
  lastCheckedAt: number | null;
  nextCheckAt: number | null; // null when no further checks are scheduled
  consecutiveErrors: number;
  backoffUntil: number | null;
  sentNotifications: Record<string, EffectRecord>;
  downloadedOrders: Record<string, EffectRecord>;
  pendingNotify: { changeHash: string; summary: string; newOrderIds: string[] } | null;
};

type CaptchaMetadata = {
  imagePath: string | null;
  prompt: string | null; // text challenge, when the portal shows one
  sessionRef: string;    // file name under data/sessions, never the cookie itself
  attempt: number;
};

type ApprovalMetadata = {
  orderId: string;
  orderDate: string;
  idempotencyKey: string;
};

type PendingWait = {
  waitId: string;
  cnr: string;
  taskId: TaskId;
  token: "watcher.captcha" | "watcher.approval";
  signalKey: string;
  createdAt: number;
  expiresAt: number;
  resolved: boolean;
} & (
  | { type: "captcha"; metadata: CaptchaMetadata }
  | { type: "download_approval"; metadata: ApprovalMetadata }
);

type Budget = {
  dailyLimit: number;
  usedToday: number;
  windowDateIST: string;
  totalRequests: number;
};
```

| Document | Definition | Key |
|---|---|---|
| `CaseDoc` | `defineDocFamily<CaseState, CaseSeed>`, `scope: "session"` | CNR |
| `PendingWaitDoc` | `defineDocFamily<PendingWait, PendingWait>`, `scope: "session"` | `waitId` |
| `BudgetDoc` | `defineDoc<Budget>`, `scope: "session"` | singleton |

`token` stores the name of the signal definition. The CLI maps it back to the `SignalToken` object. `sentNotifications` and `downloadedOrders` are keyed by idempotency key. The `state` field records whether the side effect finished.

Two supporting documents are needed because the SDK has no public way to list family members and `CaseDoc` keeps only the latest snapshot:

```ts
type WatchIndex = {
  cases: Record<string, {
    conversationId: ConversationId | null;
    taskId: TaskId | null;
    lastChangeAt: number | null;
    disposedAt: number | null;
    notFoundCount: number;
  }>;
  openWaits: Record<string, true>;
  approvalsByKey: Record<string, string>; // idempotencyKey -> waitId of the call that owns it
};

type CheckState = {
  cnr: string;
  cycle: number;
  fetched: boolean;
  outcome: "ok" | "not_found" | "error" | "budget" | "captcha_expired" | null;
  changeHash: string | null;
  summary: string | null;
  newOrderIds: string[];
  retryAfter: number | null;
  reviewContinuations: number;
};
```

- `WatchIndexDoc`: session singleton.
- `CheckDoc`: conversation singleton with `history: "latest"` and `fork: "initial"`, one per case conversation.

Every document uses `checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50`.

### Commit rules

- Inside a commit, read only through `tx`.
- Do table reads first. `tx.signal` and `admit(tx, ...)` count as table writes once they succeed, so each commit performs at most one of them, after any `tx.task` or `tx.submissionByRequest` reads.
- `tx.doc` creates a missing document. Check existence through `WatchIndexDoc` before calling `tx.doc` on a family member.
- Never do network or file I/O inside a commit.

`add` in one commit:

1. Read `WatchIndexDoc`. If the CNR is present, return without changes.
2. Create `CaseDoc`.
3. If valid, `tx.createConversation({ ownership: { kind: "ownerless" } })`, `configure(tx, id, agent)`, and `tx.createTask(CaseWatch, { cnr }, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true })`.
4. Record the IDs in `WatchIndexDoc`.

## 4. Signals, tools, and hooks

### Signals

```ts
// defineSignal({ name: "watcher.captcha", version: 1, schema: obj({ answer: str() }) })
// defineSignal({ name: "watcher.approval", version: 1, schema: obj({ allow: bool() }) })
```

Every wait gets a unique `waitId` of `<type>-<taskId>-<n>`, and `signalKey` equals `waitId`. For CAPTCHA waits, `n` is the attempt number carried in the tool's park checkpoint. An approval wait uses `n = 1`. A fresh wait always gets a fresh key. Re-evaluating the same unresolved gate after a reopen reuses that wait's key, which is valid because a reopen does not consume an unanswered key.

Delivery from `signal` or `approve` is one commit:

1. Read the wait's `taskId` with `harness.snapshot` before the commit.
2. In the commit, `tx.task(taskId)`, then read `PendingWaitDoc`.
3. If `resolved` is true or `now >= expiresAt`, change nothing and report that.
4. Call `tx.signal(taskId, token, signalKey, value)`.
5. If the result is `delivered`, set `resolved = true` and remove the wait from `openWaits`.
6. If the result is `closed`, `duplicate`, or `not_found`, mark the wait resolved and report the result. On `invalid`, leave the wait open.

### Tools

| Tool | Replay | Arguments |
|---|---|---|
| `fetch_case` | `"safe"` | `{ cnr }` |
| `web_search` | `"safe"` | `{ query }` |
| `download_order_pdf` | `"unsafe"` | `{ cnr, orderId, orderDate }` |
| `notify` | `"unsafe"` | `{ cnr, changeHash, message }` |

**`fetch_case`**

- If `CheckDoc.fetched` is already true for this cycle, return the stored outcome without another request.
- Otherwise call the portal adapter for the case's `courtType`.
- On success, in one commit update `CaseDoc` and record the change in `CheckDoc`. The first successful fetch sets the baseline and produces no change. A detected change is also stored on `CaseDoc.pendingNotify`. If a later fetch sees the same snapshot and `sentNotifications` has no record for that change, `fetch_case` returns the stored `changeHash` again. A `claimed`, `done`, or `uncertain` notification is not re-offered. A successful `notify` clears `pendingNotify`.
- `changeHash` is `sha256` of the canonical JSON of the new status, hearing dates, and `orderListHash`.
- On CAPTCHA, save the challenge image and session, write a `PendingWaitDoc`, and return `{ kind: "sleep", signals: [Captcha.key(signalKey)], until: expiresAt, checkpoint: { waitId, attempt } }`.
- On wake, read the answer with `api.readSignal`. If the memo `captcha-used:<waitId>` already exists, request a new challenge. Otherwise set that memo and then submit the answer once.
- A rejected answer opens a new wait with a new key, up to 3 attempts per check. After that, or on expiry, the check ends as `captcha_expired`.
- `cancel` resolves any open wait and deletes its session and image files.

**`web_search`** returns supplementary public web results. It is never a source of case status and never updates `CaseDoc`.

**`download_order_pdf`**

- Key: `sha256(JSON.stringify([cnr, orderId, orderDate]))`.
- Recompute the key from the matching `CaseDoc.orders` entry. Reject arguments that do not match a known order.
- Require an approved `watcher.approval` signal on this same task, so the download stays gated even if the hook were missing.
- In one commit, if `downloadedOrders[key]` exists, return the existing state. Otherwise write `claimed`.
- Download to a temp file, check the `%PDF` header and a 50 MB limit, rename to `data/orders/<cnr>/<key>.pdf`, POST one `{ type: "download", ... }` event to `WEBHOOK_URL` with the key in `X-Idempotency-Key`, then mark `done`. If delivery fails, keep the PDF and mark `uncertain`. The event is skipped when `WEBHOOK_URL` is unset.
- If the portal asks for a CAPTCHA, release this task's claim and park for a person. On wake, claim the key again before submitting the answer.

**`notify`**

- Key: `sha256(JSON.stringify([cnr, changeHash]))`.
- `changeHash` must equal the current `CheckDoc.changeHash`.
- Claim the key in `sentNotifications` before sending, POST `{ type: "notify", ... }` to `WEBHOOK_URL` with an `X-Idempotency-Key` header, then mark `done`.
- `src/webhook-sink.ts` is a local test receiver for `notify` and `download` events.

For both unsafe tools, a failure after the request may have been sent marks the record `uncertain`. Claimed and uncertain records are never retried automatically.

### Hooks

`HookApi` cannot commit. The extension factory receives a `HostWriter` that the runner binds to `harness.commit` before calling `resume()`.

**`beforeTool`**

1. Block any call whose `cnr` differs from the conversation's `CheckDoc.cnr`.
2. For `download_order_pdf`:
   - Block if the order is unknown.
   - Block if `downloadedOrders[key]` exists.
   - This task's wait ID is `download_approval-<taskId>-1`.
   - If that wait does not exist and `approvalsByKey[key]` names another live call, block as already pending. The entry is cleared when the owning call ends.
   - If that wait does not exist, create it through `HostWriter`.
   - If its signal has no value, sleep on its key until `expiresAt`.
   - If the signal allows, pass. If it denies or expired, block.
   - Return `{ arguments: { cnr, orderId, orderDate } }` from the stored order so the approved values are the ones executed.

Approving twice downloads once because the second `approve` finds `resolved: true`, a second delivery to the same key returns `duplicate`, and the download claim refuses an existing key.

**`afterTool`**

- Scrub secrets from `output`, `details`, and `diagnostics`.
- If `download_order_pdf` or `notify` ended `interrupted`, `aborted`, or `restart_limit` with a `claimed` record, mark it `uncertain`.
- Resolve any wait still open for this task and clear its `approvalsByKey` entry.

**`onYield`** returns `{ kind: "tasks", tasks: [hookTask(CheckReview, { cnr, cycle })] }`. `CheckReview` reads `CheckDoc` and completes with `{ continue }` when:

- `fetch_case` has not run in this cycle, or
- a `changeHash` exists and `sentNotifications` has no record for it.

It allows at most 2 continuations per cycle, counted in `CheckDoc.reviewContinuations`. Otherwise it completes with `{}` and the answer stands.

## 5. CNR routing and restraint

### CNR parser

```ts
type CnrParse =
  | { ok: true; cnr: string; courtType: CourtType }
  | { ok: false; cnr: string; courtType: null; status: "invalid"; reason: string };
```

1. Trim and uppercase the input.
2. Require `^[A-Z]{4}[0-9]{12}$`, with the last four digits a year from 1900 through the current IST year.
3. `SCIN` prefix: `supreme`.
4. Characters 3 and 4 equal to `HC`: `high`.
5. Any other valid CNR: `district`.
6. Malformed input is stored with `status: "invalid"`, `courtType: null`, and `nextCheckAt: null`. No conversation or task is created and no network call is made. Empty input or input containing NUL is rejected at the CLI, because those cannot be document keys.

Portal adapters re-check the parsed route before any request.

### Check schedule

All times are IST. Each scheduled time gets a deterministic offset of 0 to 30 minutes derived from the CNR hash.

| Condition | Status | Next check |
|---|---|---|
| Active: next hearing within 7 days, or a change in the last 7 days | `active` | 6 hours |
| Normal pending: any other pending case | `active` | 24 hours |
| Dormant: no next hearing and no hearing or change for 180 days, or next hearing more than 180 days away | `dormant` | 7 days |
| Disposed | `disposed` | 30 days, for 90 days after `disposedAt`, then stop |
| Not found | `not_found` | 24 hours, then 72 hours, then stop after 3 misses |
| Invalid | `invalid` | never |

If a next hearing falls before the computed check, the check moves to 08:00 IST on the hearing date, but never sooner than 6 hours after the last check.

### Backoff

- The HTTP client increments `consecutiveErrors` on network errors and on 403, 408, 429, and 5xx responses, and refuses further requests for that case while `backoffUntil` is in the future.
- The `watcher.case` task increments it for failures the client did not see, such as model or parse errors, and resets it after a successful check.
- Delay = `min(15 minutes * 2^(consecutiveErrors - 1), 24 hours)` plus up to 10% deterministic jitter.
- If the portal sends `Retry-After`, use the larger of that and the computed delay.
- Store `backoffUntil` and set `nextCheckAt` to it.
- A successful check resets both fields.
- HTTP 403 or 429 also pauses that portal for the rest of the current invocation.
- An expired CAPTCHA reschedules after 6 hours without incrementing `consecutiveErrors`.

### Budget

- `BudgetDoc.dailyLimit` defaults to 200, overridable by `DAILY_REQUEST_LIMIT` on the next `run`.
- Every outbound portal request and every `web_search` request reserves one unit in a commit before it is sent. Redirects count.
- When `windowDateIST` differs from today's IST date, the same commit resets `usedToday` to 0.
- If `usedToday >= dailyLimit`, the tool makes no request and records `budget`. The case sleeps until the next IST midnight plus its offset. This is not an error.
- Model calls and webhook notifications are not counted.
- The HTTP client allows one in-flight request per portal and spaces requests to the same portal by at least 3 seconds.

### Human wait expiry

- CAPTCHA: 10 minutes.
- Download approval: 7 days.

## 6. Configuration and secrets

| Variable | Use |
|---|---|
| `RESPAN_API_KEY` | Respan gateway key |
| `MODEL_ID` | Gateway model ID, default `deepseek/deepseek-flash` |
| `WEBHOOK_URL` | Notification endpoint |
| `SEARCH_API_KEY` | `web_search` provider key |
| `DAILY_REQUEST_LIMIT` | Daily request budget |
| `WATCHER_DATA_DIR` | Data directory, default `data/` |
| `WATCHER_LOG_DIR` | Log directory, default `logs/` |
| `WATCHER_USER_AGENT` | Outbound User-Agent |
| `WEBHOOK_SINK_PORT` | Local webhook sink port, default 8787 |
| `WEBHOOK_SINK_HOST` | Standalone sink bind address, default `127.0.0.1`. Docker Compose sets `0.0.0.0` |

- The model provider is built as in `sdk-and-portals.md`, with `id` taken from `MODEL_ID`.
- Because each conversation stores its model in `pi.agent`, `run` reconfigures any case conversation whose stored `modelId` differs. A generation already in flight keeps the model ID in its checkpoint, so before `resume()` the runner calls `models.setProvider` again with every model ID found in live generation checkpoints added.
- Secrets are read from `process.env` only inside the provider and tool runtime code, at the point of use.
- Tool argument schemas contain no credential or URL fields. `notify` takes no destination.
- Secrets are never written to documents, checkpoints, memos, signals, transcripts, or `settings.stream`.
- `scrub(text)` replaces every configured secret value, its URL-encoded form, and `Bearer` tokens with `[redacted]`.
- Each tool wraps `execute` and converts thrown errors into scrubbed error results, because the SDK stores a thrown error's message in the transcript.
- The provider wraps `openAICompletionsApi()` and scrubs `errorMessage` and diagnostics on error events before forwarding them.
- `afterTool` scrubs results again as a backstop. The logger and `onReport` scrub everything they print.
- Portal session cookies live only in files under `data/sessions/` and are deleted when the wait ends.

## 7. Runtime interfaces

```ts
import type { Context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";

interface HostWriter {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
}

interface BudgetGate {
  reserve(context: Context): Promise<boolean>;
}

interface RequestMeta {
  readonly reason: string;
  readonly cnr: string | null;
}

interface PortalClient {
  request(url: string, init: RequestInit, meta: RequestMeta, context: Context): Promise<Response>;
}

interface CaptchaChallenge {
  image: Uint8Array | null;
  prompt: string | null;
  session: string;
}

interface CaseSnapshot {
  status: "active" | "disposed";
  lastHearingDate: string | null;
  nextHearingDate: string | null;
  orders: Order[];
}

type PortalResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "not_found" }
  | { kind: "captcha"; challenge: CaptchaChallenge }
  | { kind: "error"; message: string; retryAfter: number | null };

interface CaptchaAnswer {
  session: string;
  answer: string;
}

interface PortalAdapter {
  readonly courtType: CourtType;
  readonly origin: string;
  fetchCase(cnr: string, captcha: CaptchaAnswer | null, context: Context): Promise<PortalResult<CaseSnapshot>>;
  fetchOrderPdf(cnr: string, order: Order, captcha: CaptchaAnswer | null, context: Context): Promise<PortalResult<Uint8Array>>;
}

interface RunSummary {
  nextWakeAt: number | null;
  pendingWaits: readonly PendingWait[];
  blockedTasks: readonly TaskId[];
}
```

`PortalClient` enforces the host allowlist, backoff, the budget, and per-portal spacing, and appends every outbound call to `logs/requests.jsonl`. Adapters only parse portal responses and report a CAPTCHA when they see one.

## 8. Proposed layout

```text
src/
  cli.ts                  argument parsing and exit codes
  config.ts               non-secret configuration, including MODEL_ID
  webhook-sink.ts         standalone local webhook receiver
  commands/
    run.ts
    add.ts
    pending.ts
    signal.ts
    approve.ts
  runtime/
    lock.ts               exclusive process lock
    host.ts               HostWriter interface
    harness.ts            open, bind HostWriter, reconcile MODEL_ID, close
    runner.ts             run-until-idle loop
  model/
    respan.ts             provider factory and scrubbing stream wrapper
  state/
    docs.ts               CaseDoc, PendingWaitDoc, BudgetDoc, WatchIndexDoc, CheckDoc
    waits.ts              create, resolve, and list waits
    budget.ts             BudgetGate
    backoff.ts            BackoffGate
    effects.ts            idempotency keys and claims
  policy/
    cnr.ts
    schedule.ts
    backoff.ts
  portals/
    client.ts             allowlist, budget, spacing
    supreme.ts
    high.ts
    district.ts
    sessions.ts           CAPTCHA session and image files
  agent/
    extension.ts          defineExtension wiring
    signals.ts
    hooks.ts
    tasks/
      case-watch.ts
      check-review.ts
    tools/
      fetch-case.ts
      web-search.ts
      download-order-pdf.ts
      notify.ts
  util/
    secrets.ts            env access and scrub
    log.ts
    time.ts               IST helpers
```

## 9. What pi-durable 1.12.0 does not guarantee

| Gap | Our handling |
|---|---|
| No cross-process writer lock. | Exclusive lock file around every command. |
| Nothing restarts the process when a sleep comes due. | Print the next wake time for an external scheduler. |
| `wake().active === false` can hide blocked tasks. | Check `inspect()` before exiting. |
| Closing mid-call interrupts unsafe tools. | Close only when idle. |
| Replay safety is at-least-once for safe tools and at-most-once for unsafe ones. External effects are not exactly-once. | Deterministic idempotency keys, claims written before the effect, and `uncertain` records. |
| A tool's document writes and its result are separate commits. | Store the cycle outcome in `CheckDoc` so a rerun returns it. |
| Writing a wait and parking are separate commits. | Derive the wait ID from the task and attempt so a rerun reuses it, and resolve waits whose task has ended at the start of each `run`. |
| Signal delivery is not authenticated. | Only the local CLI delivers signals. |
| A signal key can be waited on once. | Unique key per wait. |
| Gates are re-run on every reopen. | Make `beforeTool` idempotent and reuse the open wait. |
| Hooks cannot commit. | Inject `HostWriter`. |
| A throwing hook other than `beforeTool` is skipped. | Scrub inside tools and the provider first. |
| `onRunEnd` can be lost on a crash. | Do not rely on it. |
| Document families cannot be listed from the Harness. | `WatchIndexDoc`. |
| `tx.doc` silently creates missing documents. | Check the index first. |
| Document values are not schema-validated at runtime. | Validate at tool and CLI boundaries and version documents with `migrate`. |
| No global concurrency limit across tasks. | Per-portal spacing and the daily budget in `PortalClient`. |
| Thrown tool errors and model errors are stored verbatim. | Scrub before they reach the SDK. |
| `settings.stream` is persisted in generation checkpoints. | Keep secrets out of it. |
| Stored agent models do not follow environment changes. | Reconcile `MODEL_ID` on each `run`. |
| Transcripts grow without bound. | Reset context each cycle. Pruning storage is out of scope. |
| SQLite with `synchronous = NORMAL` can lose the newest commit on power loss. | Accept this, and keep external effects idempotent. |
| A storage error ends the Harness. | Exit nonzero and let the next invocation reopen. |
