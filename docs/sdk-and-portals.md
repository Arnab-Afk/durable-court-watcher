# pi-durable SDK and court portal findings

Recorded 2026-12-27. SDK details come from the installed `@earendil-works/pi-durable@1.12.0` (`README.md`, `dist/*.d.ts`, and `dist/*.js` where the README was ambiguous) and its pinned dependencies `@earendil-works/pi-ai@1.12.0` and `@earendil-works/chord@1.12.0`. The TypeScript snippets below were type-checked against those packages.

## Package setup

- ESM only. Requires Node `>=22.19.0`.
- The README's install line also names `@earendil-works/pi-ai` and `@earendil-works/chord`. They are installed transitively today. Declare them, and `@earendil-works/pi-schema`, as direct dependencies pinned to `1.12.0` before importing them from app code.
- Almost every async call takes a Chord `Context` as its last required argument: `import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"`. Cancelling a wait cancels only that wait.
- Core root exports: `Harness`, `createRegistry`, `defineExtension`, `defineTool`, `defineTask`, `defineDoc`, `defineDocFamily`, `defineSignal`, `SubmissionSettled`, `defineEntry`, `hook`, `hookTask`, `section`, `wrapTool`, `wrapSection`, `configure`, `MemoryStorage`, `GenerationTask`, `ToolTask`, `CompactionTask`.
- `Harness.open(storage, { models, registry, ... }, context)` requires `models` and `registry`. Optional: `settings`, `env`, `now`, `setTimer`, `onWake`, `onReport`, `readOnly`, `identity`, `telemetry`, `conversationCreated`.
- IDs (`ConversationId`, `TaskId`, `EntryId`, ...) are branded numbers.
- The README links to `test/examples/*`, which are not shipped in the npm package.

## 1. SQLite storage

```ts
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const storage = await openNodeSqliteStorage("./data/watcher.sqlite", {
  prefix: "pi_",              // optional table/index prefix
  busyTimeoutMs: 5_000,       // default
  walAutoCheckpointPages: 1_000, // default; 0 disables
});
const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
const root = await harness.root(context); // same root conversation across restarts
harness.resume();                         // continue unfinished work and due sleeps
await harness.close(context);             // also closes storage
```

- Uses Node's built-in `node:sqlite`, so no native dependency is needed. It creates the parent directory and the file.
- Opens in WAL mode with `synchronous = NORMAL`. Commits survive process crashes; the newest may be lost on power or host failure. Closing checkpoints the WAL.
- Schema migrations run automatically on open (current schema version 3). Tables: `durable_schema`, `durable_metadata`, `record_ids`, `conversations`, `entries`, `tasks`, `submissions`, `documents`, `document_revisions`.
- `prefix` must be a SQLite identifier not starting with `sqlite_`. Changing it does not migrate existing data.
- One writing process per storage. There is no cross-process locking of the Harness.
- For a viewer, open storage normally and pass `readOnly: true` to `Harness.open`. The adapter's `mode: "read-only"` option fails inside `openNodeSqliteStorage` with "attempt to write a readonly database".
- To share a database with host tables, use `openNodeSqliteDatabase(path)` and `SqliteStorage.open(database, { prefix })` (from `@earendil-works/pi-durable/storage/sqlite`), and run host queries through that same adapter.
- A storage error fails the Harness. Watch `harness.closed` for `{ kind: "failed", error }` and reopen.
- `harness.root(context, { agent })` applies `agent` only when creating the root. Use `root.configure(...)` to change an existing one.

## 2. Documents, commits, durable sleep, signals

### Documents

Typed JSON objects stored alongside the transcript. `T` must satisfy `JsonObject`, so use `type` aliases rather than interfaces.

```ts
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

type CaseState = { cnr: string; status: string | null };

const Watchlist = defineDoc<{ cnrs: string[] }>({
  kind: "app.watchlist",
  version: 1,
  scope: "session",
  initial: () => ({ cnrs: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

const Cases = defineDocFamily<CaseState, string>({
  kind: "app.case",
  version: 1,
  scope: "session",
  family: true,
  initial: (cnr) => ({ cnr, status: null }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});
```

- Required fields: `kind`, `version` (positive integer), `scope`, `initial`, `checkpointWhen`. Optional `migrate(value, fromVersion)`.
- `checkpointWhen` returning `true` stores a full base instead of a delta. `() => false` never checkpoints.
- Scopes:
  - `session`: one per storage.
  - `conversation`: requires `history` and `fork`. `history: "latest"` allows `fork: "current" | "initial"`. `history: "rewindable"` also allows `fork: "asOf"` and supports `snapshotAsOf(token, conversationId, entryId, context)`.
  - `task`: retired when its task ends.
- `defineDocFamily` gives keyed documents; `initial(seed)` runs only when a member is absent.
- Write with `tx.doc(token[, ownerId][, key, seed])`, which returns a mutable draft and creates the document if absent. Remove with `tx.retireDoc(token[, ownerId][, key])`.
- Read with `harness.snapshot(token[, ownerId][, key], context)`, which returns `Readonly<T> | undefined`. `watchDoc` and `observeDoc` follow changes.
- Built-in documents: `pi.agent`, `pi.provider`, `pi.live`, `pi.inbox`, `pi.usage`.

### Atomic commits

`harness.commit(fn, context)`, `conversation.commit(fn, context)`, `toolApi.commit(fn, context)`, and `runtime.commit(fn, context)` each run one atomic transaction on a single serialized line.

- `Tx` can read records, append entries (`appendEntry`), create tasks (`createTask`), create or fork conversations, edit documents, and deliver signals.
- Do all table reads (`tx.task`, `tx.entry`, `tx.scan*`, `tx.signal`, `conversation.admit(tx, ...)`) before the first table write (`appendEntry`, `createTask`, `createSubmission`, `createConversation`, `forkConversation`, ...). Otherwise it throws `ReadAfterWrite`. `tx.doc` may be used before or after.
- Inside a commit callback, read only through `tx`. Calling `harness.snapshot` or other Session reads there can deadlock.
- A throwing callback rolls back that commit. `commit()` resolves after the commit is stored and published.
- `{ persistence: { kind: "deferred", withinMs } }` is only for lossy progress on existing `latest`/`initial` conversation documents.
- `requestId` on a submission makes resubmission idempotent within a conversation.

### Durable sleep

Sleep is a stored task state. The task holds no invocation while asleep and resumes at the given checkpoint.

```ts
import { defineExtension, defineTask } from "@earendil-works/pi-durable";

const Poller = defineTask<{ cnr: string }, { phase: "poll"; n: number }, null>({
  name: "app.poller",
  version: 1,
  initial: () => ({ phase: "poll", n: 0 }),
  phases: {
    poll: async (task, runtime, context) => {
      // ... do the poll ...
      await runtime.commit(async (tx) => {
        // ... write results through tx ...
        return {
          status: "sleeping",
          until: runtime.now() + 60 * 60 * 1000,
          checkpoint: { phase: "poll", n: task.state.checkpoint.n + 1 },
        };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const Watcher = defineExtension({ name: "watcher", tasks: [Poller] });
// registry.install(Watcher);
// await root.commit((tx) => tx.createTask(Poller, { cnr }, { ownership: { kind: "conversation" }, background: true }), context);
```

- `runtime.sleepUntil(until, checkpoint, context)` is the same sleep without other writes. It resolves once stored, so return from the phase right after.
- There is no mid-phase sleep. A phase reruns from the top after a crash, so put post-sleep work in the next phase and its inputs in the checkpoint.
- Each phase must commit progress; returning without it faults the task.
- `until` is epoch milliseconds on `HarnessOptions.now` (default `Date.now`). Every process opening the storage must share that clock.
- Without `onWake`, an internal timer wakes due tasks and keeps the Node process alive. With `onWake`, the host schedules wakeups from `harness.wake()` (`{ active, at? }`) and calls `resume()`.
- Custom tasks must be registered in an extension's `tasks` on every start. `createTask` requires `ownership`. `background: true` keeps a conversation-owned task out of idle waits and ordinary aborts.
- `task.state.wake` reports why it woke: `time`, `expired`, `signal`, or `tasks`.
- Tools can sleep by returning `{ kind: "sleep", until?, signals?, checkpoint? }` from `execute()`. On wake, `execute()` reruns with `api.wake` and `api.checkpoint` set.

### Signals

A signal is a typed JSON value delivered to one task under a key.

```ts
import { defineSignal } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";

const Approval = defineSignal({ name: "app.approval", version: 1, schema: obj({ allow: bool() }) });

// In a task phase:
// await runtime.commit(() => ({
//   status: "sleeping",
//   signals: [Approval.key("decision")],
//   until: runtime.now() + 3_600_000, // optional deadline
//   checkpoint: { phase: "decided" },
// }), context);

// After waking:
// const s = await runtime.readSignal(Approval, "decision", context); // { kind: "value", value } | { kind: "expired" } | undefined

// From outside:
// const result = await harness.signal(taskId, Approval, "decision", { allow: true }, context);
```

- `defineSignal({ name, version, schema, migrate? })`. `name` cannot contain `/`.
- Results: `delivered`, `duplicate`, `invalid`, `closed`, `not_found`. `harness.signal` enables scheduling. `tx.signal` delivers inside your own commit, before table writes.
- Early signals are kept and wake the later sleep immediately.
- Each key serves one wait. Use a fresh key for the next wait.
- On deadline expiry, listed keys without a value become `expired`.
- Values live in the task record, so send small values or references.
- Senders are not authenticated by the SDK.
- A submission with `notify: { taskId, key }` delivers the built-in `SubmissionSettled` signal when it settles.

## 3. Tool replay safety and hooks

### Replay safety

```ts
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const lookup = defineTool({
  name: "lookup",
  description: "Look up a case.",
  parameters: obj({ cnr: str() }),
  replay: "safe", // "safe" | "unsafe"; default "unsafe"
  execute: async ({ cnr }, api, context) => {
    const key = await api.memo("lookup.key", crypto.randomUUID(), context); // stable across reruns
    return { output: [{ type: "text", text: `${cnr} (${key})` }] };
  },
});
```

- Each call is a durable `pi.tool` task. Intent, including the final arguments and replay policy, is committed before `execute()` runs.
- After an interruption, `execute()` reruns only if both the stored policy and the currently registered tool say `"safe"`.
- `"unsafe"` (the default) produces an `interrupted` error result with the output committed so far.
- Safe reruns are capped by `settings.restartLimit` (default 5), after which the call ends with `restart_limit`.
- Replay safety is at-least-once. External side effects still need idempotency, for example a key from `api.memo(name, candidate, context)`.
- Nested calls (`api.executeTool`) reattach by key on a safe rerun, but an interrupted nested call follows its own policy. Unfinished nested calls and child tasks of unsafe tools are abandoned on restart.
- A restart while a tool is parked runs no tool code for either policy. `cancel` cleans up parked work and may run more than once.
- The bundled `read`, `write`, `edit`, and `bash` tools do not set `replay`, so they are unsafe. `codemode` and `tool_search` are safe.
- Other tool options: `executionMode`, `prepareArguments`, `structuredOutputSchema`, `callers`, `deferred`, `outputLimits`, `subject`, `cancel`.

### Hooks

Hooks are registered in an extension with `hook(TaskDefinition, handlers)` and run in extension order for conversations that select that extension.

```ts
import { defineExtension, GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";

const Guard = defineExtension({
  name: "guard",
  hooks: [
    hook(ToolTask, {
      beforeTool: (call) => (call.name === "bash" ? { block: "disabled" } : undefined),
      afterTool: (_call, result) => result,
    }),
    hook(GenerationTask, {
      onRunEnd: (end, api) => console.log(api.conversationId, end.kind),
    }),
  ],
});
```

- `ToolTask`:
  - `beforeTool(call, api, ctx)` returns `{ arguments?, block?, sleep?: { until?, signals? } }`. The first `block` or `sleep` stops the chain, and a throw blocks. A sleeping gate reruns every `beforeTool` on each wake and registry change.
  - `afterTool(call, result, api, ctx)` may return a replacement result. It also sees SDK-generated errors, identified by diagnostic `code`.
- `GenerationTask`: `beforeRequest`, `beforeProviderRequest`, `afterResponse`, `onYield`, `afterTools`, `afterRun`, `onRunEnd`.
  - `onYield` returns `{ kind: "continue", continue }` or `{ kind: "tasks", tasks: [hookTask(...)] }`. The README example omits `kind: "tasks"`, but the type and runtime require it.
  - `afterTools` and `afterRun` return `{ tasks: [hookTask(...)] }`. `afterRun` runs only after a successful answer.
  - `onRunEnd` is observe-only, never awaited, and can be lost on a crash.
- `CompactionTask`: `beforeCompact` returns `{ kind: "decline" }` or `{ kind: "summary", summary }`.
- `HookApi` offers committed reads (`snapshot`, `entry`, `entries`), `agent`, `models`, `now`, `memo`, and `readSignal`. It has no `commit`. Durable writes belong in a `hookTask`.
- A throwing hook is reported through `onReport` and skipped, except `beforeTool`, which blocks.
- Custom tasks can define their own hooks via `TaskDefinition.hooks` and dispatch them with `runtime.hooks.each(...)`.

## 4. OpenAI-compatible gateway (Respan)

pi-durable gets models from a pi-ai `Models` collection. Build a custom provider with `createProvider` and the `openai-completions` API.

```ts
import { createModels, createProvider, envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

const baseUrl = "https://gateway.respan.ai/v1";

const deepseekFlash: Model<"openai-completions"> = {
  id: "deepseek/deepseek-flash",
  name: "DeepSeek Flash (Respan)",
  api: "openai-completions",
  provider: "respan",
  baseUrl,
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // USD per 1M tokens; fill in
  contextWindow: 1_000_000, // placeholder; confirm for this route
  maxTokens: 32_000,        // placeholder; confirm for this route
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    maxTokensField: "max_tokens",
  },
};

const models = createModels();
models.setProvider(createProvider({
  id: "respan",
  name: "Respan",
  baseUrl,
  auth: { apiKey: envApiKeyAuth("Respan API key", ["RESPAN_API_KEY"]) },
  models: [deepseekFlash],
  api: openAICompletionsApi(),
}));

// Harness.open(storage, { models, registry }, context)
// harness.root(context, { agent: { model: { provider: "respan", modelId: "deepseek/deepseek-flash" } } })
```

- Requests go to `model.baseUrl`, so set it on each model. `model.provider` must match the provider `id`.
- `envApiKeyAuth` sends the key as a bearer token, which is what Respan documents.
- `compat` is auto-detected from the provider id and base URL. `respan` gets generic defaults (`store` enabled, `max_completion_tokens`). Respan's chat-completions docs list `max_tokens` and the `system` role, hence the overrides above. Confirm them with a live call.
- The conversation's `thinkingLevel` defaults to `"off"`.
- `contextWindow` drives compaction, so use the real value.
- Extra headers: `model.headers`. `settings.stream.headers` also works, but `settings.stream` is stored in the generation checkpoint, so keep secrets out of it. Respan-specific body fields such as `respan_params` can be added in a `beforeProviderRequest` hook.
- **Model ID to verify:** `deepseek/deepseek-flash` does not appear in Respan's public catalog (`https://api.respan.ai/api/v1/models`). The only `deepseek/`-pinned entries listed are `deepseek/deepseek-v4.1-flash-1017` and `deepseek/deepseek-v4-pro`. It may still work as an alias. Check with an authenticated call before relying on it.
- For reference, pi-ai's built-in DeepSeek entry `deepseek-flash` ("DeepSeek V4.1 Flash") has a 1,000,000 context window, 384,000 max tokens, and `thinkingFormat: "deepseek"`.

## 5. Court portals

Fetched 2026-12-27 with ordinary GET requests to each homepage, its linked policy pages, and a few search pages and scripts. No searches were submitted and no rate limits were probed.

### services.ecourts.gov.in (district courts)

- Redirects to `https://services.ecourts.gov.in/ecourtindia_v6/`.
- `/robots.txt` returns HTTP 404, so no robots rules are published. The homepage has `<meta name="robots" content="index, follow">`.
- Copyright Policy: reproduction requires prominent source acknowledgment; no misleading, objectionable, or derogatory use; third-party copyrighted material needs authorization from the courts concerned.
- Disclaimer: verify information against the official record; it is not legal evidence; no liability for inaccuracy or delay.
- Hyperlinking Policy: covers outbound links only.
- No separate Terms and Conditions or Privacy Policy link was found in the footer.
- Rate limits: none published in the pages or response headers. Case search requires a CAPTCHA. The `csrf-magic.js` include is commented out; requests instead carry an `app_token` (see below).

### hcservices.ecourts.gov.in (High Courts)

- Redirects to `https://hcservices.ecourts.gov.in/hcservices/main.php`. A GET of `/hcservices/` now returns HTTP 403, so the adapter opens `main.php` directly.
- `/robots.txt` returns HTTP 404, so no robots rules are published.
- Terms and Conditions: content is for reference only and is not a legal document; no liability; governed by Indian law with exclusive jurisdiction of Indian courts.
- Copyright Policy, Disclaimer, and Hyper Linking Policy match the district-court portal.
- Privacy Policy: logs visitor address, domain, browser, time, and pages accessed. It states the site uses no cookies, although the responses set session cookies.
- Rate limits: none published in the pages or response headers. Case status, order, and cause-list searches require a CAPTCHA.

### sci.gov.in (Supreme Court of India)

- `https://sci.gov.in` 301-redirects every path to the `https://www.sci.gov.in` homepage, so `/robots.txt` on the bare host lands on HTML. The actual file is at `https://www.sci.gov.in/robots.txt`:

  ```text
  User-agent: *
  Disallow: /wp-admin/
  Allow: /wp-admin/admin-ajax.php
  ```

  No `Crawl-delay` or sitemap is declared.
- [Website Policies](https://www.sci.gov.in/website-policies/):
  - Terms and Conditions: reference only, not a legal document; no liability; Indian law and Indian courts.
  - Privacy Policy: logs visitor address, domain, browser, time, and pages accessed.
  - Copyright Policy: same acknowledgment and usage terms as eCourts; third-party material needs the owner's authorization.
- [Disclaimer](https://www.sci.gov.in/disclaimer/): general information only; original records are final; content may be out of date.
- Rate limits: none published in the pages or response headers. The case-status, cause-list, and daily-order pages include a CAPTCHA question.

### CNR lookup flows (update 2026-12-28)

Observed with read-only GET requests to each lookup page, its scripts, and its CAPTCHA image. No lookup was submitted and no CAPTCHA was answered. Submission endpoints and response envelopes come from the portals' own JavaScript. Case-detail markup comes from publicly captured responses and third-party parsers, so it still needs a live, human-answered check.

**District Courts** (`https://services.ecourts.gov.in/ecourtindia_v6/`)

- Cookies: `SERVICES_SESSID` (path `/ecourtindia_v6`) and `JSESSION`.
- Form: `cino` and `fcaptcha_code` (max 6). Hidden `app_token` starts empty.
- CAPTCHA: on load, `common_header.js` POSTs `?p=casestatus/getCaptcha`, which returns `div_captcha` and an `app_token`. The image is `/ecourtindia_v6/vendor/securimage/securimage_show.php?<hash>` (PNG).
- Lookup: `POST /ecourtindia_v6/?p=cnr_status/searchByCNR/` with `cino`, `fcaptcha_code`, `ajax_req=true`, `app_token`.
- Every AJAX call sends `delimeter` and a second, rotating header whose name and value are read from `js/components.js`. Each JSON reply carries the next `app_token`.
- Response: JSON. Failures use `errormsg`; success HTML is in `casetype_list`. Some failures are plain text followed by `#####<app_token>`.
- Orders: `displayPdf(normal_v, case_num, court_code, filename, appFlag)` POSTs `?p=home/display_pdf` and returns `{ order: "reports/<file>.pdf" }`.
- The adapter does not use `cnr_status/viewCNRHistory/`, which the page uses for linked matters without a CAPTCHA.

**High Courts** (`https://hcservices.ecourts.gov.in/hcservices/`)

- Cookies: `HCSERVICES_SESSID` and `JSESSION`. No CSRF token field.
- Form: `cino` and `captcha` (max 6).
- CAPTCHA: `/hcservices/securimage/securimage_show.php?<hash>` (PNG).
- Lookup: `POST /hcservices/cases_qry/index_qry.php` with `captcha`, `cino`, `appFlag=web`, `action_code=fetchStateDistCourtNew`, `caseStatusSearchType=CNRNumber`.
- Response: raw text. Empty means not found, `Invalid Captcha` means a wrong answer, and `ERROR_VAL` or `THERE IS AN ERROR` means an error. Otherwise the body is case history HTML.
- Orders: `cases/display_pdf.php?filename=...&caseno=...&cCode=...&cino=...&state_code=...&appFlag=`.

Both eCourts portals render case details, case status, hearing history, and orders as HTML tables. Their order links are tied to the session, so the adapters store `url: null` and `fetchOrderPdf` reopens the case through the CAPTCHA flow.

**Supreme Court** (`https://www.sci.gov.in/case-status-cnr-number/`)

- Form `#sciapi-services-case-status-cnr-no`: `cnr_no`, `siwp_captcha_value` (max 8), and hidden `scid`, `tok_<hash>`, `sci_form_nonce`, `_wp_http_referer`, `_form_time`, `_form_signature`, `es_ajax_request=1`.
- CAPTCHA: `https://www.sci.gov.in/?_siwp_captcha&id=<scid>` (PNG, sets `PHPSESSID`). The page labels it a CAPTCHA question, replaces `scid` with a fresh 40-character value on load, and refreshes the image every 5 minutes.
- Lookup: `POST /wp-admin/admin-ajax.php` with the non-empty form fields plus `action=get_case_status_cnr_no` and `language=en`.
- Response: `{ success, data }`. Success `data` is HTML or `{ resultsHtml }`; failure `data` is a JSON string `{ message }`. Result rows carry `data-diary-no`, `data-diary-year`, and optionally `data-tab-name`.
- Details: `GET /wp-admin/admin-ajax.php?diary_no=...&diary_year=...&tab_name=...&action=get_case_details&es_ajax_request=1&language=en`. The adapter reads the main table and the `listing_dates` and `judgement_orders` tabs.
- Orders: `/view-pdf/?diary_no=...&type=...&order_date=...&from=...` embeds `/sci-get-pdf/?...`. The site lists `api.sci.gov.in` as an official link host, and public references show order PDFs served from it. `PortalClient` allows that host for `.pdf` paths only.
- `PortalClient` enforces the `robots.txt` rule that only `/wp-admin/admin-ajax.php` is allowed under `/wp-admin/`.

### Implications

- None of the three portals publishes a crawl rate, an API for automated polling, or an explicit scraping clause on the pages reviewed.
- All three gate their case-lookup forms with a CAPTCHA. An unattended watcher should use an authorized data source or official API rather than trying to get around that.
- Attribute reused content to its source and present it as informational.
