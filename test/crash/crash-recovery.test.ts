import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ToolTask } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Approval } from "../../src/agent/signals.js";
import { CaseWatch, type CaseWatchCheckpoint } from "../../src/agent/tasks/case-watch.js";
import { orderPdfPath } from "../../src/agent/tools/download-order-pdf.js";
import { deliver, type Deliver } from "../../src/commands/deliver.js";
import { loadConfig } from "../../src/config.js";
import { orderListHash } from "../../src/portals/snapshot.js";
import { DB_FILE, openWatcher } from "../../src/runtime/harness.js";
import { LOCK_BUSY_EXIT_CODE } from "../../src/runtime/lock.js";
import { CaseDoc, CheckDoc, WatchIndexDoc, type CaseState } from "../../src/state/docs.js";
import { downloadKey } from "../../src/state/effects.js";
import { listOpenWaits } from "../../src/state/waits.js";
import { startWebhookSink, type WebhookEventLog, type WebhookSink } from "../../src/webhook-sink.js";
import { DISTRICT_CNR, HIGH_CNR as CNR } from "../fixtures/portals.js";
import { context, readJsonl, tempDir } from "../helpers.js";
import { CAPTCHA_ANSWER, COOKIE_NAME, COOKIE_VALUE, portalHtml, startMockServers, type MockServers } from "./mock.js";

const CLI = fileURLToPath(new URL("../../src/cli.js", import.meta.url));
const PRELOAD = new URL("./preload.js", import.meta.url).href;
const RESPAN_KEY = "rk-live-crash-4d2f9a7b1c";
const EXA_KEY = "exa-crash-8e3b6d0f5a";
const WEBHOOK_TOKEN = "hooktoken-crash-91ab27cd";

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface Child {
  readonly done: Promise<CliResult>;
  readonly exited: boolean;
  kill(): Promise<CliResult>;
}

interface WaitLine {
  waitId: string;
  cnr: string;
  type: string;
  imagePath?: string;
  orderId?: string;
  expiresAt: string;
}

async function until(label: string, child: Child, ready: () => boolean | Promise<boolean>, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ready()) return;
    if (child.exited) {
      const result = await child.done;
      assert.fail(`process exited while waiting for ${label}: ${result.stdout}${result.stderr}`);
    }
    await delay(25);
  }
  assert.fail(`timed out waiting for ${label}`);
}

describe("crash recovery", { timeout: 10 * 60_000 }, () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let mock: MockServers;
  let sink: WebhookSink;
  let webhook: string;
  let env: NodeJS.ProcessEnv;
  let output: string[];
  let children: Set<Child>;
  const audited: string[] = [];

  const dataDir = () => join(dir, "data");
  const dbPath = () => join(dataDir(), DB_FILE);
  const sinkLog = () => join(dir, "webhook-events.jsonl");

  function start(...args: string[]): Child {
    const proc = spawn(process.execPath, ["--import", PRELOAD, CLI, ...args], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    let exited = false;
    const done = new Promise<CliResult>((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (code, signal) => {
        exited = true;
        output.push(stdout, stderr);
        resolve({ code, signal, stdout, stderr });
      });
    });
    const child: Child = {
      done,
      get exited() {
        return exited;
      },
      async kill() {
        assert.equal(exited, false, "process already exited");
        assert.ok(proc.kill("SIGKILL"), "SIGKILL was not delivered");
        const result = await done;
        assert.ok(result.signal === "SIGKILL" || result.code !== 0, "process was not killed");
        return result;
      },
    };
    children.add(child);
    void done.finally(() => children.delete(child)).catch(() => undefined);
    return child;
  }

  async function cli(...args: string[]): Promise<CliResult> {
    const result = await start(...args).done;
    assert.equal(result.code, 0, `watcher ${args.join(" ")} exited ${result.code}\n${result.stdout}${result.stderr}`);
    return result;
  }

  async function pending(): Promise<WaitLine[]> {
    const { stdout } = await cli("pending");
    return stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as WaitLine);
  }

  async function onlyWait(type: string): Promise<WaitLine> {
    const waits = await pending();
    assert.equal(waits.length, 1, JSON.stringify(waits));
    const wait = waits[0]!;
    assert.equal(wait.type, type);
    assert.equal(wait.cnr, CNR);
    assert.match(wait.expiresAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d IST$/);
    if (type === "captcha") assert.ok(wait.imagePath?.endsWith(".png"));
    else assert.ok(wait.orderId);
    return wait;
  }

  async function inspect<T>(fn: (harness: Harness) => Promise<T>, readOnly = true): Promise<T> {
    const harness = await Harness.open(
      await openNodeSqliteStorage(dbPath()),
      { models: createModels(), registry: createRegistry(), readOnly, onWake: () => undefined, onReport: () => undefined },
      context,
    );
    try {
      return await fn(harness);
    } finally {
      await harness.close(context);
    }
  }

  const readCase = () => inspect(async (h) => (await h.snapshot(CaseDoc, CNR, context)) as CaseState);

  const tasks = () =>
    inspect(async (h) => {
      const { tasks: live } = await h.inspect(context);
      const watch = live.find((t) => t.record.kind === CaseWatch.definition.name)?.record;
      const tool = live.find((t) => t.record.kind === ToolTask.definition.name)?.record;
      const waits = await listOpenWaits(h, context);
      const id = (await h.snapshot(WatchIndexDoc, context))?.cases[CNR]?.conversationId;
      const check = id == null ? undefined : await h.snapshot(CheckDoc, id, context);
      return { watch, tool, waits, check };
    });

  /** Adds the case and stores an earlier snapshot so the first check reports a change. */
  async function seedChangedCase() {
    await cli("add", CNR);
    await inspect(
      (h) =>
        h.commit(async (tx) => {
          const state = await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: Date.now() });
          state.lastHearingDate = "2026-10-01";
          state.nextHearingDate = "2026-11-11";
          state.orders = [];
          state.orderListHash = orderListHash([]);
        }, context),
      false,
    );
  }

  const answer = (wait: WaitLine) => cli("signal", wait.waitId, CAPTCHA_ANSWER);

  async function notifications() {
    const events = await readJsonl<WebhookEventLog>(sinkLog());
    assert.equal(events.filter((event) => event.duplicate).length, 0, "duplicate webhook deliveries");
    return events.filter((event) => event.type === "notify");
  }

  async function assertSettled() {
    const state = await readCase();
    assert.ok(state.lastCheckedAt !== null);
    assert.ok(state.nextCheckAt !== null && state.nextCheckAt > state.lastCheckedAt);
    assert.equal(state.consecutiveErrors, 0);
    const { watch } = await tasks();
    assert.equal((watch?.state.checkpoint as CaseWatchCheckpoint).phase, "due");
    assert.deepEqual(await readdir(join(dataDir(), "sessions")).catch(() => []), []);
    return state;
  }

  async function auditSecrets() {
    const sources = new Map<string, Buffer>();
    for (const name of await readdir(dataDir())) {
      if (name === DB_FILE || name.startsWith(`${DB_FILE}-`)) sources.set(name, await readFile(join(dataDir(), name)));
    }
    sources.set("logs/requests.jsonl", await readFile(join(dir, "logs", "requests.jsonl")));
    sources.set("webhook sink log", await readFile(sinkLog()));
    sources.set("CLI output", Buffer.from(output.join("\n")));
    assert.ok((sources.get(DB_FILE)?.byteLength ?? 0) > 0);

    const secrets: Record<string, string> = {
      RESPAN_API_KEY: RESPAN_KEY,
      WEBHOOK_URL: webhook,
      "WEBHOOK_URL token": WEBHOOK_TOKEN,
      EXA_API_KEY: EXA_KEY,
      "portal cookie": COOKIE_VALUE,
      "portal session": `${COOKIE_NAME}=${COOKIE_VALUE}`,
    };
    for (const [source, bytes] of sources) {
      assert.ok(bytes.byteLength > 0, `${source} is empty`);
      for (const [name, value] of Object.entries(secrets)) {
        for (const variant of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
          for (const encoding of ["utf8", "utf16le"] as const) {
            assert.equal(bytes.includes(Buffer.from(variant, encoding)), false, `${name} leaked into ${source}`);
          }
        }
      }
    }
    audited.push(...sources.keys());
  }

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    mock = await startMockServers();
    sink = await startWebhookSink({ port: 0, logPath: sinkLog() });
    webhook = `${sink.url}?token=${WEBHOOK_TOKEN}`;
    output = [];
    children = new Set();
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(WATCHER_|SEARCH_|RESPAN_|EXA_|WEBHOOK_|MODEL_ID|DAILY_|NODE_)/i.test(key)),
    );
    env = {
      ...inherited,
      WATCHER_DATA_DIR: dataDir(),
      WATCHER_LOG_DIR: join(dir, "logs"),
      RESPAN_API_KEY: RESPAN_KEY,
      EXA_API_KEY: EXA_KEY,
      WEBHOOK_URL: webhook,
      SEARCH_PROVIDER: "exa",
      MODEL_ID: "mock/model",
      DAILY_REQUEST_LIMIT: "200",
      CRASH_MOCK_ORIGIN: mock.origin,
    };
  });

  afterEach(async () => {
    for (const child of children) await child.kill().catch(() => undefined);
    await sink.close();
    await mock.close();
    await cleanup();
  });

  after(() => {
    assert.ok(audited.length > 0, "no secret audit ran");
  });

  it("rejects an empty CNR and a concurrent invocation", async () => {
    const empty = await start("add", "").done;
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /non-empty/);
    await cli("add", CNR);
    mock.hold = "open";
    const holder = start("run");
    await until("fetch", holder, () => mock.held === "open");
    const busy = await start("pending").done;
    assert.equal(busy.code, LOCK_BUSY_EXIT_CODE);
    await holder.kill();
    await cli("pending");
  });

  it("A: resumes a check killed mid-fetch and notifies once", async () => {
    await seedChangedCase();
    mock.search = true;
    mock.hold = "open";
    const first = start("run");
    await until("fetch in flight", first, () => mock.held === "open");
    await first.kill();
    mock.hold = null;

    const crashed = await tasks();
    assert.equal((crashed.watch?.state.checkpoint as CaseWatchCheckpoint).phase, "settle");
    assert.ok(crashed.tool, "fetch_case task was checkpointed");
    assert.equal(crashed.check?.fetched, false);
    const modelCalls = mock.modelCalls;

    const second = await cli("run");
    assert.match(second.stdout, /next wake .* IST/);
    const resumed = await tasks();
    assert.equal(resumed.tool?.id, crashed.tool.id, "same fetch_case task resumed");
    assert.equal(resumed.check?.cycle, 1);
    assert.equal(mock.modelCalls, modelCalls, "the model was asked to start the fetch again");

    await answer(await onlyWait("captcha"));
    assert.equal(mock.submissions.length, 1);
    assert.equal((await notifications()).length, 1);
    assert.equal(mock.searches, 1);
    await assertSettled();

    await cli("run");
    assert.equal((await notifications()).length, 1);
    await auditSecrets();
  });

  it("B: answers a CAPTCHA after the parked process is killed", async () => {
    await seedChangedCase();
    // A second case keeps the runner alive after the first one parks.
    await cli("add", DISTRICT_CNR);
    mock.hold = "district";
    const first = start("run");
    await until("CAPTCHA park", first, async () => {
      const names = await readdir(join(dataDir(), "sessions")).catch(() => [] as string[]);
      if (mock.held !== "district" || !names.some((name) => name.endsWith(".png"))) return false;
      return inspect(async (h) => {
        const [wait] = await listOpenWaits(h, context);
        if (wait === undefined) return false;
        return (await h.getTask(wait.taskId, context))?.state.status === "sleeping";
      });
    });
    await first.kill();
    mock.hold = null;

    const wait = await onlyWait("captcha");
    assert.equal(mock.submissions.length, 0);
    const result = await answer(wait);
    assert.match(result.stdout, /signal delivered/);
    assert.equal(mock.submissions.length, 1);
    assert.equal(mock.submissions[0]?.captcha, CAPTCHA_ANSWER);
    assert.ok(mock.submissions[0]?.cookie.includes(COOKIE_VALUE));
    assert.equal((await notifications()).length, 1);
    await assertSettled();

    const again = await start("signal", wait.waitId, CAPTCHA_ANSWER).done;
    assert.equal(again.code, 1);
    assert.match(again.stdout, /signal resolved/);
    assert.equal(mock.submissions.length, 1);
    assert.equal((await notifications()).length, 1);
    await auditSecrets();
  });

  it("C: marks an interrupted download uncertain and honors a double approval once", async () => {
    mock.download = true;
    mock.html = portalHtml(["11-11-2026", "12-12-2026"]);
    await seedChangedCase();
    await cli("run");
    await answer(await onlyWait("captcha"));

    const first = await onlyWait("download_approval");
    await cli("approve", first.waitId);
    assert.equal(mock.pdfs, 0);
    const captcha = await onlyWait("captcha");
    mock.hold = "pdf";
    const downloading = start("signal", captcha.waitId, CAPTCHA_ANSWER);
    await until("pdf in flight", downloading, () => mock.held === "pdf");
    const firstKey = downloadKey(CNR, first.orderId!, "2026-11-11");
    assert.equal((await readCase()).downloadedOrders[firstKey]?.state, "claimed");
    assert.equal((await start("run").done).code, LOCK_BUSY_EXIT_CODE);
    await downloading.kill();
    mock.hold = null;

    await cli("run");
    let state = await readCase();
    assert.equal(state.downloadedOrders[firstKey]?.state, "uncertain");
    assert.equal(mock.pdfs, 1, "interrupted download was retried");

    const fresh = await onlyWait("download_approval");
    assert.notEqual(fresh.orderId, first.orderId);
    const freshKey = downloadKey(CNR, fresh.orderId!, "2026-12-12");

    // Approve twice before anything runs, then twice more through the CLI.
    const config = { ...loadConfig(), dataDir: dataDir(), logDir: join(dir, "logs"), modelId: "mock/model" };
    const watcher = await openWatcher(context, { config });
    try {
      const send: Deliver = (tx, wait) => tx.signal(wait.taskId, Approval, wait.signalKey, { allow: true });
      assert.equal(await deliver(watcher, fresh.waitId, "download_approval", send, context), "delivered");
      assert.equal(await deliver(watcher, fresh.waitId, "download_approval", send, context), "resolved");
    } finally {
      await watcher.close(context);
    }
    const second = await start("approve", fresh.waitId).done;
    assert.equal(second.code, 1);
    assert.match(second.stdout, /approve resolved/);

    await answer(await onlyWait("captcha"));
    const third = await start("approve", fresh.waitId).done;
    assert.equal(third.code, 1);
    assert.equal(mock.pdfs, 2);

    state = await assertSettled();
    assert.equal(state.downloadedOrders[firstKey]?.state, "uncertain");
    assert.equal(state.downloadedOrders[freshKey]?.state, "done");
    const pdf = await readFile(orderPdfPath(dataDir(), CNR, freshKey), "utf8");
    assert.ok(pdf.startsWith("%PDF-"));
    assert.deepEqual(Object.keys(state.downloadedOrders).sort(), [firstKey, freshKey].sort());
    assert.equal((await notifications()).length, 1);
    const downloads = (await readJsonl<WebhookEventLog>(sinkLog())).filter((event) => event.type === "download");
    assert.deepEqual(downloads.map((event) => event.idempotencyKey), [freshKey]);
    await auditSecrets();
  });
});
