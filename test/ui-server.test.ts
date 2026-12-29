import assert from "node:assert/strict";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { loadConfig } from "../src/config.js";
import { orderListHash } from "../src/portals/snapshot.js";
import type { PortalAdapter } from "../src/portals/types.js";
import { withWatcher, type OpenWatcherOptions } from "../src/runtime/harness.js";
import { CaseDoc } from "../src/state/docs.js";
import { startUiServer, type UiServer } from "../src/ui-server.js";
import { HIGH_CNR as CNR, PDF, PNG } from "./fixtures/portals.js";
import { context, tempDir, withEnv } from "./helpers.js";

const ORDER = { orderId: "o1", orderDate: "2026-11-01", title: "Order", url: null };
const SECRET = "ui-test-secret-key-123";

describe("ui server", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let restore: () => void;
  let ui: UiServer;
  let options: OpenWatcherOptions;

  const adapter: PortalAdapter = {
    courtType: "high",
    origin: "https://hcservices.ecourts.gov.in",
    async fetchCase(_cnr, answer) {
      if (answer === null) return { kind: "captcha", challenge: { image: PNG, prompt: null, session: "hidden-session-cookie" } };
      return { kind: "ok", value: { status: "active", lastHearingDate: "2026-11-01", nextHearingDate: null, orders: [ORDER] } };
    },
    async fetchOrderPdf() {
      return { kind: "ok", value: PDF };
    },
  };

  const step = (ctx: { messages: readonly { role: string; content: unknown }[] }) => {
    const results = ctx.messages.filter((m) => m.role === "toolResult");
    const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
    if (results.length === 0) return call("fetch_case", { cnr: CNR });
    const first = JSON.parse((results[0]!.content as { text: string }[])[0]!.text) as { changeHash: string | null };
    if (first.changeHash && results.length === 1) return call("notify", { cnr: CNR, changeHash: first.changeHash, message: "New order" });
    if (first.changeHash && results.length === 2) return call("download_order_pdf", { cnr: CNR, orderId: ORDER.orderId, orderDate: ORDER.orderDate });
    return fauxAssistantMessage("All done");
  };

  type Json = any;
  const get = async (path: string): Promise<Json> => (await fetch(ui.url + path)).json();
  const post = async (path: string, body: unknown = {}): Promise<{ status: number; body: Json }> => {
    const res = await fetch(ui.url + path, { method: "POST", headers: { "x-watcher-ui": "1" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const settled = async (): Promise<Json> => {
    for (let i = 0; i < 200; i++) {
      const state = await get("/api/state");
      if (state.run === null) return state;
      await delay(25);
    }
    throw new Error("run did not finish");
  };

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    restore = withEnv({ RESPAN_API_KEY: SECRET, WEBHOOK_URL: undefined });
    const faux = fauxProvider();
    faux.setResponses(Array.from({ length: 30 }, () => step));
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const config = { ...loadConfig(), dataDir: join(dir, "data"), logDir: join(dir, "logs"), webhookSinkPort: 0 };
    options = { config, models: { models, model: { provider: model.provider, modelId: model.id } }, portals: { adapters: { high: adapter } } };
    ui = await startUiServer({ port: 0, config, watcher: options, runner: { graceMs: 0, tickMs: 10 } });
  });

  afterEach(async () => {
    await ui.close();
    restore();
    await cleanup();
  });

  it("serves the page and refuses foreign requests", async () => {
    const page = await fetch(ui.url);
    assert.equal(page.status, 200);
    assert.ok(!(await page.text()).includes("__NONCE__"));
    assert.equal((await fetch(`${ui.url}/api/run`, { method: "POST" })).status, 403);
    assert.equal((await fetch(`${ui.url}/api/run`, { method: "POST", headers: { "x-watcher-ui": "1", origin: "https://evil.test" } })).status, 403);
    const status = await new Promise((ok) => request({ host: "127.0.0.1", port: ui.port, headers: { host: "evil.test" } }, (r) => ok(r.statusCode)).end());
    assert.equal(status, 403);
    assert.equal((await post("/api/jobs", { name: "build" })).status, 400);
    assert.equal((await fetch(`${ui.url}/api/docs?name=../.env`)).status, 404);
    assert.equal((await get("/api/docs?name=readme")).file, "README.md");
  });

  it("drives a case from add through CAPTCHA, approval, and audit", async () => {
    assert.deepEqual((await get("/api/state")).cases, []);
    assert.equal((await post("/api/cases", { cnr: "nope" })).status, 400);
    assert.equal((await post("/api/cases", { cnr: CNR })).body.kind, "added");
    assert.equal((await post("/api/cases", { cnr: CNR })).body.kind, "exists");

    const sink = (await post("/api/sink", { on: true })).body;
    assert.equal(sink.state, "running");
    process.env.WEBHOOK_URL = `http://127.0.0.1:${sink.port}/events`;
    await withWatcher(context, options, (w) =>
      w.harness.commit(async (tx) => {
        (await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: 0 })).orderListHash = orderListHash([]);
      }, context),
    );

    assert.equal((await post("/api/run")).status, 200);
    let state = await settled();
    const [captcha] = state.waits;
    assert.equal(captcha.type, "captcha");
    assert.match(captcha.image, /^data:image\/png;base64,/);
    assert.ok(!JSON.stringify(state).includes("hidden-session-cookie"));
    assert.ok(!JSON.stringify(state).includes(SECRET));

    assert.equal((await post("/api/signal", { waitId: captcha.waitId, answer: "abc" })).body.result, "delivered");
    state = await settled();
    const [approval] = state.waits;
    assert.equal(approval.type, "download_approval");
    assert.equal((await post("/api/approve", { waitId: approval.waitId, allow: true })).body.result, "delivered");
    assert.equal((await post("/api/approve", { waitId: approval.waitId, allow: true })).body.result, "resolved");

    state = await settled();
    const [c] = state.cases;
    assert.equal(c.check.outcome, "ok");
    assert.equal(state.nextWakeAt, c.nextCheckAt);
    assert.equal(c.notifications[0].state, "done");
    assert.equal(c.orders[0].hasPdf, true);
    assert.equal(c.transcript.at(-1).text, "All done");
    const pdf = await fetch(`${ui.url}/api/pdf/${CNR}/${c.orders[0].key}`);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal((await get("/api/logs")).events.total, 2);
    assert.deepEqual((await post("/api/audit")).body.leaked, []);
    assert.equal((await post("/api/sink", { on: false })).body.state, "stopped");
  });
});
