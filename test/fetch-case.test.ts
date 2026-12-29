import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Harness, ToolResultEntry, type Conversation, type SubmissionId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWatcherExtension, createWatcherRegistry } from "../src/agent/extension.js";
import { createBindableWriter } from "../src/runtime/host.js";
import { Captcha } from "../src/agent/signals.js";
import { BackoffActiveError, BudgetExhaustedError } from "../src/portals/client.js";
import { createSessionStore, type SessionStore } from "../src/portals/sessions.js";
import { orderListHash } from "../src/portals/snapshot.js";
import type { CaptchaAnswer, CaseSnapshot, PortalAdapter, PortalResult } from "../src/portals/types.js";
import { scanStorageForSecrets } from "../src/runtime/smoke-turn.js";
import { CaseDoc, CheckDoc, WatchIndexDoc, type CheckState, type PendingWait } from "../src/state/docs.js";
import { notifyKey } from "../src/state/effects.js";
import { CAPTCHA_WAIT_MS, getWait, listOpenWaits, resolveWait } from "../src/state/waits.js";
import { HIGH_CNR as CNR, PNG } from "./fixtures/portals.js";
import { context, tempDir, withEnv } from "./helpers.js";

const SESSION = "HCSERVICES_SESSID=stub-session-cookie-55120";
const SECRET = "respan-fetch-secret-998877";

const baseline: CaseSnapshot = {
  status: "active",
  lastHearingDate: "2026-11-01",
  nextHearingDate: "2027-01-10",
  orders: [{ orderId: "o1", orderDate: "2026-11-01", title: "Order", url: null }],
};

const captcha = (): PortalResult<CaseSnapshot> => ({
  kind: "captcha",
  challenge: { image: PNG, prompt: null, session: SESSION },
});

type Handler = (answer: CaptchaAnswer | null, signal: AbortSignal | undefined) => PortalResult<CaseSnapshot> | Promise<PortalResult<CaseSnapshot>>;

describe("fetch_case", () => {
  let dir: string;
  let cleanupDir: () => Promise<void>;
  let restoreEnv: () => void;
  let dbPath: string;
  let sessions: SessionStore;
  let clock: number;
  let calls: (CaptchaAnswer | null)[];
  let handler: Handler;
  let harness: Harness;
  let root: Conversation;
  let faux: ReturnType<typeof fauxProvider>;

  const adapter: PortalAdapter = {
    courtType: "high",
    origin: "https://hcservices.ecourts.gov.in",
    async fetchCase(cnr, answer, ctx) {
      assert.equal(cnr, CNR);
      calls.push(answer);
      return handler(answer, ctx.abortSignal);
    },
    async fetchOrderPdf() {
      return { kind: "not_found" };
    },
  };

  async function open() {
    faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const writer = createBindableWriter();
    const registry = createWatcherRegistry({
      search: { name: "none", search: async () => [] },
      portals: { adapters: { high: adapter }, sessions },
      writer,
    });
    harness = await Harness.open(
      await openNodeSqliteStorage(dbPath),
      { models, registry, now: () => clock, onWake: () => {}, settings: { toolExecution: "sequential" } },
      context,
    );
    writer.bind(harness);
    root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
  }

  async function idle() {
    harness.resume();
    for (let i = 0; i < 500; i++) {
      await delay(5);
      if (!harness.wake().active) {
        await delay(5);
        if (!harness.wake().active) return;
      }
    }
    throw new Error("Harness did not become idle");
  }

  async function startCheck(cycle: number, repeats = 1): Promise<SubmissionId> {
    await harness.commit(async (tx) => {
      Object.assign(await tx.doc(CheckDoc, root.id), {
        cnr: CNR, cycle, fetched: false, outcome: null, changeHash: null, summary: null, newOrderIds: [], retryAfter: null,
      });
    }, context);
    faux.setResponses([
      ...Array.from({ length: repeats }, () =>
        fauxAssistantMessage(fauxToolCall("fetch_case", { cnr: CNR }), { stopReason: "toolUse" }),
      ),
      fauxAssistantMessage("done"),
      fauxAssistantMessage("done"),
      fauxAssistantMessage("done"),
    ]);
    const submission = await root.submit({ type: "input", content: "check" }, context);
    await idle();
    return submission.id;
  }

  async function finish(id: SubmissionId) {
    const submission = await harness.submission(id, context);
    const settled = await submission!.wait(context);
    assert.equal(settled.status, "done");
  }

  async function check(): Promise<CheckState> {
    return (await harness.snapshot(CheckDoc, root.id, context)) as CheckState;
  }

  async function openWait(): Promise<PendingWait> {
    const waits = await listOpenWaits(harness, context);
    assert.equal(waits.length, 1);
    return waits[0]!;
  }

  async function answer(wait: PendingWait, value: string) {
    assert.equal(await harness.signal(wait.taskId, Captcha, wait.signalKey, { answer: value }, context), "delivered");
    await idle();
  }

  async function sessionFiles() {
    return readdir(sessions.dir).catch(() => [] as string[]);
  }

  async function lastToolResult() {
    const { items } = await root.entries({}, 20, undefined, context);
    const message = items.find((e) => ToolResultEntry.is(e))?.model?.[0];
    assert.equal(message?.role, "toolResult");
    return message!.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  }

  async function assertNoLeaks() {
    await harness.close(context);
    for (const name of await readdir(dir)) {
      if (!name.startsWith("watcher.sqlite")) continue;
      const bytes = await readFile(join(dir, name));
      assert.ok(!bytes.includes("stub-session-cookie-55120"), `session cookie in ${name}`);
      assert.ok(!bytes.includes(SECRET), `secret in ${name}`);
    }
    assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
  }

  beforeEach(async () => {
    ({ dir, cleanup: cleanupDir } = await tempDir());
    restoreEnv = withEnv({ RESPAN_API_KEY: SECRET });
    dbPath = join(dir, "watcher.sqlite");
    sessions = createSessionStore(dir);
    clock = Date.parse("2026-12-28T10:00:00+05:30");
    calls = [];
    handler = () => ({ kind: "ok", value: baseline });
    await open();
    await harness.commit(async (tx) => {
      await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: clock });
      (await tx.doc(WatchIndexDoc)).cases[CNR] = {
        conversationId: root.id, taskId: null, lastChangeAt: null, disposedAt: null, notFoundCount: 0,
      };
    }, context);
  });

  afterEach(async () => {
    await harness.close(context).catch(() => {});
    restoreEnv();
    await cleanupDir();
  });

  it("is registered as replay safe", () => {
    const tool = createWatcherExtension({
      search: { name: "none", search: async () => [] },
      portals: { adapters: { high: adapter }, sessions },
      writer: createBindableWriter(),
    }).tools?.find((t) => t.name === "fetch_case");
    assert.equal(tool?.replay, "safe");
  });

  it("records a baseline and then reports changes", async () => {
    await finish(await startCheck(1, 2));
    assert.equal(calls.length, 1, "second call in the same cycle reuses the outcome");
    let state = await check();
    assert.equal(state.fetched, true);
    assert.equal(state.outcome, "ok");
    assert.equal(state.changeHash, null);
    assert.deepEqual(state.newOrderIds, []);
    const stored = await harness.snapshot(CaseDoc, CNR, context);
    assert.equal(stored?.orderListHash, orderListHash(baseline.orders));
    assert.equal(stored?.lastCheckedAt, clock);

    await finish(await startCheck(2));
    assert.equal((await check()).changeHash, null);

    handler = () => ({
      kind: "ok",
      value: {
        ...baseline,
        lastHearingDate: "2027-01-10",
        nextHearingDate: "2027-02-10",
        orders: [...baseline.orders, { orderId: "o2", orderDate: "2027-01-10", title: "Order", url: null }],
      },
    });
    await finish(await startCheck(3));
    state = await check();
    assert.match(state.changeHash ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(state.newOrderIds, ["o2"]);
    assert.match(state.summary ?? "", /Next hearing changed from 2027-01-10 to 2027-02-10/);
    assert.equal((await harness.snapshot(WatchIndexDoc, context))?.cases[CNR]?.lastChangeAt, clock);
  });

  it("keeps an unsent change visible until notify is claimed", async () => {
    await finish(await startCheck(1));
    const changed: CaseSnapshot = {
      ...baseline,
      nextHearingDate: "2027-03-01",
    };
    handler = () => ({ kind: "ok", value: changed });
    await finish(await startCheck(2));
    const changeHash = (await check()).changeHash;
    assert.match(changeHash ?? "", /^[0-9a-f]{64}$/);
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.pendingNotify?.changeHash, changeHash);

    await finish(await startCheck(3));
    const resurfaced = await check();
    assert.equal(resurfaced.changeHash, changeHash);
    assert.match(resurfaced.summary ?? "", /Unsent change/);

    const key = notifyKey(CNR, changeHash!);
    let cycle = 4;
    for (const state of ["claimed", "uncertain", "done"] as const) {
      await harness.commit(async (tx) => {
        (await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: clock })).sentNotifications[key] = {
          state,
          taskId: 1 as never,
          at: clock,
        };
      }, context);
      await finish(await startCheck(cycle++));
      assert.equal((await check()).changeHash, null, state);
    }
  });

  it("parks on a CAPTCHA and resumes after reopening", async () => {
    handler = (a) => (a?.answer === "abc" ? { kind: "ok", value: baseline } : captcha());
    const id = await startCheck(1);
    const wait = await openWait();
    assert.equal(wait.waitId, `captcha-${wait.taskId}-1`);
    assert.equal(wait.signalKey, wait.waitId);
    assert.equal(wait.expiresAt, clock + CAPTCHA_WAIT_MS);
    assert.equal(wait.type, "captcha");
    if (wait.type !== "captcha") return;
    assert.equal(wait.metadata.sessionRef, `${wait.waitId}.json`);
    assert.deepEqual(new Uint8Array(await readFile(wait.metadata.imagePath!)), PNG);
    assert.equal(harness.wake().at, wait.expiresAt);

    await harness.close(context);
    await open();
    faux.setResponses([fauxAssistantMessage("done")]);
    await idle();
    assert.equal(calls.length, 1);

    // The CLI marks the wait resolved in the same commit that delivers the answer.
    await harness.commit(async (tx) => {
      assert.equal(await tx.signal(wait.taskId, Captcha, wait.signalKey, { answer: "abc" }), "delivered");
      await resolveWait(tx, wait);
    }, context);
    await idle();
    await finish(id);
    assert.deepEqual(calls, [null, { session: SESSION, answer: "abc" }]);
    assert.equal((await check()).outcome, "ok");
    assert.deepEqual(await sessionFiles(), []);
    assert.equal((await getWait(harness, wait.waitId, context))?.resolved, true);
    await assertNoLeaks();
  });

  it("never resubmits an answer after an interruption", async () => {
    let started!: () => void;
    const submitting = new Promise<void>((r) => (started = r));
    handler = (a, signal) => {
      if (a === null) return captcha();
      started();
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const id = await startCheck(1);
    const first = await openWait();
    await harness.signal(first.taskId, Captcha, first.signalKey, { answer: "abc" }, context);
    await submitting;
    await harness.close(context);

    handler = (a) => (a === null ? captcha() : { kind: "ok", value: baseline });
    await open();
    faux.setResponses([fauxAssistantMessage("done")]);
    await idle();
    const second = await openWait();
    assert.equal(second.waitId, `captcha-${first.taskId}-2`);
    assert.deepEqual(calls.map((c) => c?.answer ?? null), [null, "abc", null]);
    await answer(second, "xyz");
    await finish(id);
    assert.deepEqual(calls.map((c) => c?.answer ?? null), [null, "abc", null, "xyz"]);
    assert.deepEqual(await sessionFiles(), []);
    await assertNoLeaks();
  });

  it("expires an unanswered CAPTCHA", async () => {
    handler = () => captcha();
    const id = await startCheck(1);
    const wait = await openWait();
    clock = wait.expiresAt + 1;
    await idle();
    await finish(id);
    assert.equal((await check()).outcome, "captcha_expired");
    assert.equal(calls.length, 1);
    assert.deepEqual(await listOpenWaits(harness, context), []);
    assert.deepEqual(await sessionFiles(), []);
    await assertNoLeaks();
  });

  it("stops after three rejected CAPTCHA answers", async () => {
    handler = () => captcha();
    const id = await startCheck(1);
    for (let n = 1; n <= 3; n++) {
      const wait = await openWait();
      assert.equal(wait.waitId, `captcha-${wait.taskId}-${n}`);
      await answer(wait, `wrong${n}`);
    }
    await finish(id);
    assert.equal((await check()).outcome, "captcha_expired");
    assert.equal(calls.length, 4);
    assert.deepEqual(await listOpenWaits(harness, context), []);
    assert.deepEqual(await sessionFiles(), []);
  });

  it("cleans up when a parked call is cancelled", async () => {
    handler = () => captcha();
    await startCheck(1);
    const wait = await openWait();
    assert.equal((await sessionFiles()).length, 2);
    await root.abort(context);
    await idle();
    assert.equal((await getWait(harness, wait.waitId, context))?.resolved, true);
    assert.deepEqual(await listOpenWaits(harness, context), []);
    assert.deepEqual(await sessionFiles(), []);
    await assertNoLeaks();
  });

  it("records budget, backoff, not found, and scrubbed errors", async () => {
    handler = () => {
      throw new BudgetExhaustedError();
    };
    await finish(await startCheck(1));
    assert.equal((await check()).outcome, "budget");

    const until = clock + 60_000;
    handler = () => {
      throw new BackoffActiveError(until);
    };
    await finish(await startCheck(2));
    assert.equal((await check()).outcome, "error");
    assert.equal((await check()).retryAfter, until);

    handler = () => ({ kind: "error", message: `portal said ${SECRET}`, retryAfter: until });
    await finish(await startCheck(3));
    assert.equal((await check()).retryAfter, until);
    assert.ok(!(await lastToolResult()).includes(SECRET));

    handler = () => {
      throw new Error(`boom ${SECRET}`);
    };
    await finish(await startCheck(4));
    assert.equal((await check()).outcome, "error");
    assert.ok(!(await lastToolResult()).includes(SECRET));

    handler = () => ({ kind: "not_found" });
    await finish(await startCheck(5));
    assert.equal((await check()).outcome, "not_found");
    assert.equal((await harness.snapshot(CaseDoc, CNR, context))?.status, "not_found");
    await assertNoLeaks();
  });
});
