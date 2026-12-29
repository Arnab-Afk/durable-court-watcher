import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Harness, ToolResultEntry, type Conversation, type SubmissionId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWatcherExtension, createWatcherRegistry } from "../src/agent/extension.js";
import { Approval, Captcha } from "../src/agent/signals.js";
import { createBindableWriter } from "../src/runtime/host.js";
import { createSessionStore, type SessionStore } from "../src/portals/sessions.js";
import type { CaptchaAnswer, PortalAdapter, PortalResult } from "../src/portals/types.js";
import { scanStorageForSecrets } from "../src/runtime/smoke-turn.js";
import { CaseDoc, CheckDoc, WatchIndexDoc, type Order, type PendingWait } from "../src/state/docs.js";
import { downloadKey, notifyKey } from "../src/state/effects.js";
import { APPROVAL_WAIT_MS, getWait, listOpenWaits, resolveWait, SUPREME_CAPTCHA_WAIT_MS } from "../src/state/waits.js";
import { startWebhookSink, type WebhookEventLog, type WebhookSink } from "../src/webhook-sink.js";
import { HIGH_CNR as CNR, PDF, PNG, SUPREME_CNR } from "./fixtures/portals.js";
import { context, readJsonl, tempDir, withEnv } from "./helpers.js";

const ORDER: Order = { orderId: "o1", orderDate: "2026-11-01", title: "Order", url: null };
const CHANGE = "a".repeat(64);
const WEBHOOK = "http://127.0.0.1:9/events/webhook-token-secret-123456";
const SESSION = "HCSERVICES_SESSID=download-session-cookie-7711";

describe("idempotency keys", () => {
  it("hashes the documented tuples", () => {
    assert.equal(downloadKey(CNR, ORDER.orderId, ORDER.orderDate).length, 64);
    assert.notEqual(downloadKey(CNR, "o1", "2026-11-01"), downloadKey(CNR, "o2", "2026-11-01"));
    assert.equal(notifyKey(CNR, CHANGE), notifyKey(CNR, CHANGE));
    assert.notEqual(notifyKey(CNR, CHANGE), notifyKey(CNR, "b".repeat(64)));
  });
});

describe("download, notify, and review", () => {
  let dir: string;
  let cleanupDir: () => Promise<void>;
  let restoreEnv: () => void;
  let dbPath: string;
  let sessions: SessionStore;
  let clock: number;
  let pdfCalls: (CaptchaAnswer | null)[];
  let pdfHandler: (answer: CaptchaAnswer | null, signal: AbortSignal | undefined) => PortalResult<Uint8Array> | Promise<PortalResult<Uint8Array>>;
  let harness: Harness;
  let root: Conversation;
  let faux: ReturnType<typeof fauxProvider>;
  let writer: ReturnType<typeof createBindableWriter>;
  let sink: WebhookSink | undefined;
  let closeReceiver: (() => Promise<void>) | undefined;
  let parallel = false;

  const adapter: PortalAdapter = {
    courtType: "high",
    origin: "https://hcservices.ecourts.gov.in",
    async fetchCase() {
      return { kind: "not_found" };
    },
    async fetchOrderPdf(cnr, order, answer, ctx) {
      assert.equal(cnr, CNR);
      assert.equal(order.orderId, ORDER.orderId);
      pdfCalls.push(answer);
      return pdfHandler(answer, ctx.abortSignal);
    },
  };

  const supreme: PortalAdapter = {
    ...adapter,
    courtType: "supreme",
    origin: "https://www.sci.gov.in",
    async fetchOrderPdf(cnr, _order, answer, ctx) {
      assert.equal(cnr, SUPREME_CNR);
      pdfCalls.push(answer);
      return pdfHandler(answer, ctx.abortSignal);
    },
  };

  async function open(toolExecution: "sequential" | "parallel" = parallel ? "parallel" : "sequential") {
    faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    writer = createBindableWriter();
    const registry = createWatcherRegistry({
      search: { name: "none", search: async () => [] },
      portals: {
        adapters: { high: adapter, supreme },
        sessions,
        config: {
          modelId: "x",
          searchProvider: "parallel",
          dailyRequestLimit: 200,
          userAgent: "test",
          dataDir: dir,
          logDir: join(dir, "logs"),
          webhookSinkPort: 0,
        },
      },
      writer,
    });
    harness = await Harness.open(
      await openNodeSqliteStorage(dbPath),
      { models, registry, now: () => clock, onWake: () => {}, settings: { toolExecution } },
      context,
    );
    writer.bind(harness);
    root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
  }

  async function idle() {
    harness.resume();
    for (let i = 0; i < 800; i++) {
      await delay(5);
      if (!harness.wake().active) {
        await delay(5);
        if (!harness.wake().active) return;
      }
    }
    throw new Error("Harness did not become idle");
  }

  async function seed(cnr: string, courtType: "high" | "supreme", orders: Order[]) {
    await harness.commit(async (tx) => {
      const state = await tx.doc(CaseDoc, cnr, { cnr, courtType, now: clock });
      state.orders = orders.map((order) => ({ ...order }));
      (await tx.doc(WatchIndexDoc)).cases[cnr] = {
        conversationId: root.id,
        taskId: null,
        lastChangeAt: null,
        disposedAt: null,
        notFoundCount: 0,
      };
      Object.assign(await tx.doc(CheckDoc, root.id), { cnr, cycle: 1, fetched: true, changeHash: CHANGE });
    }, context);
  }

  async function submit(calls: { name: string; args: Record<string, string> }[], extraDone = 2): Promise<SubmissionId> {
    faux.setResponses([
      fauxAssistantMessage(
        calls.map((call) => fauxToolCall(call.name, call.args)),
        { stopReason: "toolUse" },
      ),
      ...Array.from({ length: extraDone + 1 }, () => fauxAssistantMessage("done")),
    ]);
    const submission = await root.submit({ type: "input", content: "go" }, context);
    await idle();
    return submission.id;
  }

  async function finish(id: SubmissionId) {
    const settled = await (await harness.submission(id, context))!.wait(context);
    assert.equal(settled.status, "done");
  }

  async function results(): Promise<string[]> {
    const { items } = await root.entries({ order: "ascending" }, 50, undefined, context);
    return items
      .filter((entry) => ToolResultEntry.is(entry))
      .map((entry) => {
        const message = entry.model?.[0];
        assert.equal(message?.role, "toolResult");
        return message!.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      });
  }

  async function approvalWait(): Promise<PendingWait> {
    const waits = (await listOpenWaits(harness, context)).filter((wait) => wait.type === "download_approval");
    assert.equal(waits.length, 1);
    return waits[0]!;
  }

  async function approve(wait: PendingWait, allow: boolean) {
    await harness.commit(async (tx) => {
      assert.equal(await tx.signal(wait.taskId, Approval, wait.signalKey, { allow }), "delivered");
      await resolveWait(tx, wait);
    }, context);
    await idle();
  }

  const downloadCall = { name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } };
  const key = downloadKey(CNR, ORDER.orderId, ORDER.orderDate);
  const downloadState = async () => (await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state;

  function useWebhook(url: string) {
    restoreEnv();
    restoreEnv = withEnv({ WEBHOOK_URL: url, RESPAN_API_KEY: "respan-effects-secret" });
  }

  /** A webhook receiver with scripted responses. Returns the keys it received. */
  async function receiver(respond: (res: ServerResponse) => void): Promise<string[]> {
    const keys: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        keys.push(String(req.headers["x-idempotency-key"]));
        respond(res);
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    closeReceiver = () =>
      new Promise((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      });
    useWebhook(`http://127.0.0.1:${(server.address() as AddressInfo).port}/events`);
    return keys;
  }

  beforeEach(async () => {
    closeReceiver = undefined;
    ({ dir, cleanup: cleanupDir } = await tempDir());
    restoreEnv = withEnv({ WEBHOOK_URL: undefined, RESPAN_API_KEY: "respan-effects-secret" });
    dbPath = join(dir, "watcher.sqlite");
    sessions = createSessionStore(dir);
    clock = Date.parse("2026-12-28T10:00:00+05:30");
    pdfCalls = [];
    pdfHandler = () => ({ kind: "ok", value: PDF });
    parallel = false;
    sink = undefined;
    await open();
    await seed(CNR, "high", [ORDER]);
  });

  afterEach(async () => {
    await harness.close(context).catch(() => {});
    await sink?.close().catch(() => {});
    await closeReceiver?.();
    restoreEnv();
    await cleanupDir();
  });

  it("registers unsafe download and notify tools", () => {
    const tools = createWatcherExtension({
      search: { name: "none", search: async () => [] },
      portals: { adapters: { high: adapter }, sessions },
      writer: createBindableWriter(),
    }).tools;
    assert.equal(tools?.find((tool) => tool.name === "download_order_pdf")?.replay, "unsafe");
    assert.equal(tools?.find((tool) => tool.name === "notify")?.replay, "unsafe");
  });

  it("parks for approval, survives reopen, and downloads once", async () => {
    const id = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    const wait = await approvalWait();
    assert.equal(wait.waitId, `download_approval-${wait.taskId}-1`);
    assert.equal(wait.expiresAt, clock + APPROVAL_WAIT_MS);
    assert.equal(pdfCalls.length, 0);
    assert.equal((await harness.snapshot(WatchIndexDoc, context))?.approvalsByKey[downloadKey(CNR, ORDER.orderId, ORDER.orderDate)], wait.waitId);

    await harness.close(context);
    await open();
    faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await idle();
    assert.equal(pdfCalls.length, 0);
    const again = await getWait(harness, wait.waitId, context);
    assert.equal(again?.resolved, false);

    await approve(wait, true);
    await finish(id);
    assert.equal(pdfCalls.length, 1);
    const key = downloadKey(CNR, ORDER.orderId, ORDER.orderDate);
    const path = join(dir, "orders", CNR, `${key}.pdf`);
    assert.deepEqual(new Uint8Array(await readFile(path)), PDF);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state, "done");
    assert.equal((await harness.snapshot(WatchIndexDoc, context))?.approvalsByKey[key], undefined);

    await approve(wait, true).catch(() => {});
    const second = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: "1999-01-01" } }]);
    await finish(second);
    // Canonical arguments come from the stored order, but a mismatched date is an unknown order and is blocked.
    assert.equal(pdfCalls.length, 1);

    const third = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    await finish(third);
    assert.equal(pdfCalls.length, 1);
  });

  it("posts one download event after an approved PDF is saved", async () => {
    const logPath = join(dir, "webhook.jsonl");
    sink = await startWebhookSink({ port: 0, logPath });
    useWebhook(sink.url);

    const denied = await submit([downloadCall]);
    await approve(await approvalWait(), false);
    await finish(denied);
    assert.deepEqual(await readJsonl(logPath), []);

    const id = await submit([downloadCall]);
    const wait = await approvalWait();
    assert.deepEqual(await readJsonl(logPath), []);
    await approve(wait, true);
    await finish(id);
    assert.equal(await downloadState(), "done");

    await finish(await submit([downloadCall]));
    const events = await readJsonl<WebhookEventLog>(logPath);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "download");
    assert.equal(events[0]!.idempotencyKey, key);
    assert.equal(events[0]!.event.idempotencyKey, key);
    assert.equal(events[0]!.event.cnr, CNR);
    assert.equal(events[0]!.event.orderId, ORDER.orderId);
    assert.equal(events[0]!.event.bytes, PDF.byteLength);
    await harness.close(context);
    assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
  });

  it("marks a failed download event uncertain and does not retry it", async () => {
    const path = join(dir, "orders", CNR, `${key}.pdf`);
    let savedFirst = false;
    const keys = await receiver((res) => {
      savedFirst = existsSync(path);
      res.writeHead(500).end();
    });
    const id = await submit([downloadCall]);
    await approve(await approvalWait(), true);
    await finish(id);
    assert.ok(savedFirst);
    assert.equal(await downloadState(), "uncertain");
    assert.match((await results()).at(-1) ?? "", /HTTP 500/);

    await finish(await submit([downloadCall]));
    assert.deepEqual(keys, [key]);
    assert.equal(pdfCalls.length, 1);
  });

  it("keeps the webhook URL out of download delivery errors", async () => {
    useWebhook(WEBHOOK);
    const id = await submit([downloadCall]);
    await approve(await approvalWait(), true);
    await finish(id);
    assert.equal(await downloadState(), "uncertain");
    await harness.close(context);
    assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
  });

  it("does not resend a download event interrupted in flight", async () => {
    let received!: () => void;
    const inFlight = new Promise<void>((resolve) => (received = resolve));
    const keys = await receiver(() => received());
    await submit([downloadCall]);
    const wait = await approvalWait();
    await harness.commit(async (tx) => {
      await tx.signal(wait.taskId, Approval, wait.signalKey, { allow: true });
      await resolveWait(tx, wait);
    }, context);
    harness.resume();
    await inFlight;
    assert.equal(await downloadState(), "claimed");
    await harness.close(context);

    await open();
    faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await idle();
    assert.equal(await downloadState(), "uncertain");
    await finish(await submit([downloadCall]));
    assert.deepEqual(keys, [key]);
    assert.equal(pdfCalls.length, 1);
  });

  it("blocks a denied download without calling the portal", async () => {
    const id = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    await approve(await approvalWait(), false);
    await finish(id);
    assert.equal(pdfCalls.length, 0);
    assert.deepEqual((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders, {});
    assert.match((await results()).at(-1) ?? "", /denied|blocked|approval/i);
  });

  it("blocks a concurrent second call for the same order", async () => {
    await harness.close(context);
    parallel = true;
    await open("parallel");
    const id = await submit([
      { name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } },
      { name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } },
    ]);
    const waits = await listOpenWaits(harness, context);
    assert.equal(waits.filter((wait) => wait.type === "download_approval").length, 1);
    const blocked = (await results()).some((text) => /already waiting|blocked/i.test(text));
    assert.equal(blocked, true);
    await approve(waits.find((wait) => wait.type === "download_approval")!, true);
    await finish(id);
    assert.equal(pdfCalls.length, 1);
  });

  it("parks on a CAPTCHA during download and writes the PDF after the answer", async () => {
    pdfHandler = (answer) =>
      answer?.answer === "ok"
        ? { kind: "ok", value: PDF }
        : { kind: "captcha", challenge: { image: PNG, prompt: null, session: SESSION } };
    const id = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    await approve(await approvalWait(), true);
    const wait = (await listOpenWaits(harness, context)).find((item) => item.type === "captcha");
    assert.ok(wait);
    assert.equal(wait!.waitId, `captcha-${wait!.taskId}-1`);
    const key = downloadKey(CNR, ORDER.orderId, ORDER.orderDate);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key], undefined);

    await harness.commit(async (tx) => {
      assert.equal(await tx.signal(wait!.taskId, Captcha, wait!.signalKey, { answer: "ok" }), "delivered");
      await resolveWait(tx, wait!);
    }, context);
    await idle();
    await finish(id);
    assert.deepEqual(
      pdfCalls.map((call) => call?.answer ?? null),
      [null, "ok"],
    );
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state, "done");
    assert.deepEqual(await readdir(sessions.dir).catch(() => []), []);
    const raw = await readFile(dbPath);
    assert.ok(!raw.includes("download-session-cookie-7711"));
  });

  it("rejects a non-PDF and an oversized PDF", async () => {
    pdfHandler = () => ({ kind: "ok", value: new TextEncoder().encode("not a pdf") });
    let id = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    await approve(await approvalWait(), true);
    await finish(id);
    const key = downloadKey(CNR, ORDER.orderId, ORDER.orderDate);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state, "uncertain");

    await harness.commit(async (tx) => {
      delete (await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: clock })).downloadedOrders[key];
      Object.assign(await tx.doc(CheckDoc, root.id), { cnr: CNR, cycle: 2, fetched: true, changeHash: CHANGE, reviewContinuations: 0 });
    }, context);
    pdfHandler = () => ({ kind: "ok", value: new Uint8Array(50 * 1024 * 1024 + 1).fill(0x25) });
    id = await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    await approve(await approvalWait(), true);
    await finish(id);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state, "uncertain");
    await assert.rejects(stat(join(dir, "orders", CNR, `${key}.pdf`)));
  });

  it("uses a five minute CAPTCHA wait for the Supreme Court", async () => {
    await seed(SUPREME_CNR, "supreme", [{ ...ORDER, url: "https://www.sci.gov.in/sci-get-pdf/?diary_no=1" }]);
    pdfHandler = () => ({ kind: "captcha", challenge: { image: PNG, prompt: null, session: SESSION } });
    await submit([{ name: "download_order_pdf", args: { cnr: SUPREME_CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    await approve(await approvalWait(), true);
    const wait = (await listOpenWaits(harness, context)).find((item) => item.type === "captcha");
    assert.equal(wait?.expiresAt, clock + SUPREME_CAPTCHA_WAIT_MS);
  });

  it("notifies once and keeps WEBHOOK_URL out of storage", async () => {
    const logPath = join(dir, "webhook.jsonl");
    sink = await startWebhookSink({ port: 0, logPath });
    restoreEnv();
    restoreEnv = withEnv({ WEBHOOK_URL: sink.url, RESPAN_API_KEY: "respan-effects-secret" });

    const id = await submit([{ name: "notify", args: { cnr: CNR, changeHash: CHANGE, message: "Hearing moved" } }]);
    await finish(id);
    const key = notifyKey(CNR, CHANGE);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.sentNotifications[key]?.state, "done");
    let events = await readJsonl<WebhookEventLog>(logPath);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.idempotencyKey, key);
    assert.equal(events[0]!.duplicate, false);
    assert.equal(events[0]!.event.type, "notify");

    const again = await submit([{ name: "notify", args: { cnr: CNR, changeHash: CHANGE, message: "Hearing moved" } }]);
    await finish(again);
    events = await readJsonl<WebhookEventLog>(logPath);
    assert.equal(events.filter((event) => event.duplicate).length, 0);
    assert.equal(events.length, 1);

    await harness.close(context);
    for (const name of await readdir(dir)) {
      if (!name.startsWith("watcher.sqlite")) continue;
      const bytes = await readFile(join(dir, name));
      assert.ok(!bytes.includes(sink.url), `WEBHOOK_URL in ${name}`);
    }
    assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
  });

  it("marks a claimed download uncertain when the tool is interrupted", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    pdfHandler = (_answer, signal) => {
      started();
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await submit([{ name: "download_order_pdf", args: { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate } }]);
    const wait = await approvalWait();
    await harness.commit(async (tx) => {
      assert.equal(await tx.signal(wait.taskId, Approval, wait.signalKey, { allow: true }), "delivered");
      await resolveWait(tx, wait);
    }, context);
    harness.resume();
    await running;
    const key = downloadKey(CNR, ORDER.orderId, ORDER.orderDate);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state, "claimed");
    await harness.close(context);

    pdfHandler = () => ({ kind: "ok", value: PDF });
    await open();
    faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await idle();
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.downloadedOrders[key]?.state, "uncertain");
    assert.equal(pdfCalls.length, 1);
  });

  it("continues a check that skipped fetch or notify and stops after two continuations", async () => {
    await harness.commit(async (tx) => {
      Object.assign(await tx.doc(CheckDoc, root.id), {
        cnr: CNR,
        cycle: 4,
        fetched: false,
        changeHash: null,
        reviewContinuations: 0,
      });
    }, context);
    faux.setResponses([fauxAssistantMessage("skip"), fauxAssistantMessage("skip"), fauxAssistantMessage("skip")]);
    const skipped = await root.submit({ type: "input", content: "go" }, context);
    await idle();
    await finish(skipped.id);
    assert.equal((await harness.snapshot(CheckDoc, root.id, context))?.reviewContinuations, 2);

    await harness.commit(async (tx) => {
      Object.assign(await tx.doc(CheckDoc, root.id), {
        cnr: CNR,
        cycle: 5,
        fetched: true,
        changeHash: CHANGE,
        reviewContinuations: 0,
      });
    }, context);
    faux.setResponses([fauxAssistantMessage("no notify"), fauxAssistantMessage("still no"), fauxAssistantMessage("stop")]);
    const missed = await root.submit({ type: "input", content: "go" }, context);
    await idle();
    await finish(missed.id);
    assert.equal((await harness.snapshot(CheckDoc, root.id, context))?.reviewContinuations, 2);

    const key = notifyKey(CNR, CHANGE);
    await harness.commit(async (tx) => {
      (await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: clock })).sentNotifications[key] = {
        state: "done",
        taskId: 1 as never,
        at: clock,
      };
      Object.assign(await tx.doc(CheckDoc, root.id), { cycle: 6, fetched: true, changeHash: CHANGE, reviewContinuations: 0 });
    }, context);
    faux.setResponses([fauxAssistantMessage("settled")]);
    const done = await root.submit({ type: "input", content: "go" }, context);
    await idle();
    await finish(done.id);
    assert.equal((await harness.snapshot(CheckDoc, root.id, context))?.reviewContinuations, 0);
  });
});
