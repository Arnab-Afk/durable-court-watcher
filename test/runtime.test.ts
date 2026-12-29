import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, ResetEntry } from "@earendil-works/pi-durable";
import { Captcha } from "../src/agent/signals.js";
import { CASE_MAX_TURNS } from "../src/agent/tasks/case-watch.js";
import { recordCase } from "../src/commands/add.js";
import { deliver, type Deliver } from "../src/commands/deliver.js";
import { loadConfig } from "../src/config.js";
import { BudgetExhaustedError } from "../src/portals/client.js";
import { budgetWakeAt, cnrOffsetMs, NORMAL_INTERVAL_MS } from "../src/policy/schedule.js";
import type { CaptchaAnswer, CaseSnapshot, PortalAdapter, PortalResult } from "../src/portals/types.js";
import { openWatcher, type OpenWatcher } from "../src/runtime/harness.js";
import { LOCK_BUSY_EXIT_CODE, LockBusyError } from "../src/runtime/lock.js";
import { runUntilIdle } from "../src/runtime/runner.js";
import { BudgetDoc, CaseDoc, CheckDoc, WatchIndexDoc } from "../src/state/docs.js";
import { createWait, listOpenWaits } from "../src/state/waits.js";
import { istDate } from "../src/util/time.js";
import { HIGH_CNR as CNR, PNG } from "./fixtures/portals.js";
import { context, tempDir } from "./helpers.js";

const snapshot: CaseSnapshot = { status: "active", lastHearingDate: null, nextHearingDate: null, orders: [] };

describe("watcher runtime", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let clock: number;
  let calls: (CaptchaAnswer | null)[];
  let handler: (answer: CaptchaAnswer | null) => PortalResult<CaseSnapshot>;
  let watcher: OpenWatcher | undefined;
  let lines: string[];
  const faux = fauxProvider();

  const adapter: PortalAdapter = {
    courtType: "high",
    origin: "https://hcservices.ecourts.gov.in",
    async fetchCase(_cnr, answer) {
      calls.push(answer);
      return handler(answer);
    },
    async fetchOrderPdf() {
      return { kind: "not_found" };
    },
  };

  const step = (ctx: { messages: readonly { role: string }[] }) =>
    ctx.messages.some((message) => message.role === "toolResult")
      ? fauxAssistantMessage("done")
      : fauxAssistantMessage(fauxToolCall("fetch_case", { cnr: CNR }), { stopReason: "toolUse" });

  async function open() {
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    watcher = await openWatcher(context, {
      config: { ...loadConfig(), dailyRequestLimit: 5, dataDir: dir, logDir: join(dir, "logs") },
      models: { models, model: { provider: model.provider, modelId: model.id } },
      portals: { adapters: { high: adapter } },
      now: () => clock,
    });
    return watcher;
  }

  const run = (w: OpenWatcher) => runUntilIdle(w, context, { graceMs: 0, tickMs: 10, write: (line) => lines.push(line) });
  const state = async (w: OpenWatcher, cnr = CNR) => (await w.harness.snapshot(CaseDoc, cnr, context))!;

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    clock = Date.now();
    calls = [];
    lines = [];
    handler = () => ({ kind: "ok", value: { ...snapshot, nextHearingDate: istDate(clock + 30 * 86_400_000) } });
    faux.setResponses(Array.from({ length: 40 }, () => step));
  });

  afterEach(async () => {
    await watcher?.close(context);
    watcher = undefined;
    await cleanup();
  });

  it("records valid and invalid cases without starting them", async () => {
    const w = await open();
    await assert.rejects(recordCase(w, "  ", context), /non-empty/);
    await assert.rejects(recordCase(w, "DLHC\0", context), /NUL/);
    assert.equal((await recordCase(w, "nope", context)).kind, "invalid");
    assert.equal((await state(w, "NOPE")).status, "invalid");
    assert.equal((await recordCase(w, CNR.toLowerCase(), context)).kind, "added");
    assert.equal((await recordCase(w, CNR, context)).kind, "exists");

    const index = (await w.harness.snapshot(WatchIndexDoc, context))!;
    assert.equal(index.cases.NOPE?.taskId, null);
    const agent = await w.harness.snapshot(AgentDoc, index.cases[CNR]!.conversationId!, context);
    assert.equal(agent?.maxTurns, CASE_MAX_TURNS);
    assert.match(agent?.instructions ?? "", new RegExp(CNR));
    const inspection = await w.harness.inspect(context);
    assert.equal(inspection.scheduling, "paused");
    assert.equal(calls.length, 0);

    await assert.rejects(open(), (error: LockBusyError) => error.exitCode === LOCK_BUSY_EXIT_CODE);
  });

  it("runs a check cycle, resets context, and sleeps until the next check", async () => {
    const w = await open();
    await recordCase(w, CNR, context);
    const first = await run(w);
    const expected = clock + NORMAL_INTERVAL_MS + cnrOffsetMs(CNR);
    assert.equal((await state(w)).nextCheckAt, expected);
    assert.equal(first.nextWakeAt, expected);
    assert.match(lines[0]!, /^next wake .* IST$/);
    assert.equal(calls.length, 1);

    clock = expected;
    await run(w);
    assert.equal(calls.length, 2);
    const id = (await w.harness.snapshot(WatchIndexDoc, context))!.cases[CNR]!.conversationId!;
    assert.equal((await w.harness.snapshot(CheckDoc, id, context))?.cycle, 2);
    const conversation = (await w.harness.conversation(id, context))!;
    const { items } = await conversation.entries({ order: "ascending" }, 100, undefined, context);
    assert.equal(items.filter((entry) => ResetEntry.is(entry)).length, 2);
  });

  it("parks on a CAPTCHA and resumes after one delivery", async () => {
    handler = (answer) =>
      answer === null
        ? { kind: "captcha", challenge: { image: PNG, prompt: null, session: "session-value" } }
        : { kind: "ok", value: { ...snapshot, lastHearingDate: istDate(clock) } };
    const w = await open();
    await recordCase(w, CNR, context);
    const parked = await run(w);
    const [wait] = parked.pendingWaits;
    assert.equal(wait?.type, "captcha");

    const send: Deliver = (tx, item) => tx.signal(item.taskId, Captcha, item.signalKey, { answer: "abc" });
    assert.equal(await deliver(w, wait!.waitId, "download_approval", send, context), "wrong_type");
    assert.equal(await deliver(w, wait!.waitId, "captcha", send, context), "delivered");
    assert.equal(await deliver(w, wait!.waitId, "captcha", send, context), "resolved");
    const done = await run(w);
    assert.equal(done.pendingWaits.length, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.answer, "abc");
  });

  it("waits for the next IST day when the budget is spent", async () => {
    const w = await open();
    await recordCase(w, CNR, context);
    await w.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BudgetDoc), { dailyLimit: 5, usedToday: 5, windowDateIST: istDate(clock) });
    }, context);
    handler = () => {
      throw new BudgetExhaustedError();
    };
    await run(w);
    assert.equal(calls.length, 0);
    const s = await state(w);
    assert.equal(s.nextCheckAt, budgetWakeAt(clock, CNR));
    assert.equal(s.consecutiveErrors, 0);
  });

  it("backs off on errors and retires after three misses", async () => {
    const w = await open();
    await recordCase(w, CNR, context);
    handler = () => ({ kind: "error", message: "boom", retryAfter: null });
    await run(w);
    let s = await state(w);
    assert.equal(s.consecutiveErrors, 1);
    assert.equal(s.nextCheckAt, s.backoffUntil);

    handler = () => ({ kind: "not_found" });
    for (let i = 0; i < 3; i++) {
      clock = s.nextCheckAt!;
      await run(w);
      s = await state(w);
      assert.equal(s.consecutiveErrors, 0);
    }
    assert.equal(s.status, "not_found");
    assert.equal(s.nextCheckAt, null);
    const taskId = (await w.harness.snapshot(WatchIndexDoc, context))!.cases[CNR]!.taskId!;
    assert.equal((await w.harness.getTask(taskId, context))?.state.status, "terminal");
  });

  it("resolves orphaned waits and reconciles stored models on reopen", async () => {
    let w = await open();
    await recordCase(w, CNR, context);
    const entry = (await w.harness.snapshot(WatchIndexDoc, context))!.cases[CNR]!;
    await (await w.harness.conversation(entry.conversationId!, context))!.configure(
      { model: { provider: "old", modelId: "old" } },
      context,
    );
    await w.harness.commit((tx) =>
      createWait(tx, {
        waitId: "captcha-999999-1",
        type: "captcha",
        cnr: CNR,
        taskId: 999_999 as never,
        token: "watcher.captcha",
        signalKey: "captcha-999999-1",
        metadata: { imagePath: null, prompt: null, sessionRef: "captcha-999999-1.json", attempt: 1 },
        createdAt: clock,
        expiresAt: clock + 60_000,
        resolved: false,
      }),
      context,
    );
    await w.close(context);
    w = await open();
    assert.deepEqual((await w.harness.snapshot(AgentDoc, entry.conversationId!, context))?.model, w.model);
    await run(w);
    assert.equal((await listOpenWaits(w.harness, context)).length, 0);
  });
});
