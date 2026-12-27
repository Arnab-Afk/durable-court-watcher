import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { startWebhookSink, type WebhookEventLog, type WebhookSink } from "../src/webhook-sink.js";
import { readJsonl, tempDir } from "./helpers.js";

describe("webhook sink", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let sink: WebhookSink;
  let logPath: string;

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    logPath = join(dir, "logs", "webhook-events.jsonl");
    sink = await startWebhookSink({ port: 0, logPath });
  });
  afterEach(async () => {
    await sink.close();
    await cleanup();
  });

  const post = (key: string | null, body: unknown) =>
    fetch(sink.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key === null ? {} : { "X-Idempotency-Key": key }) },
      body: JSON.stringify(body),
    });

  it("logs notify and download events and flags duplicates", async () => {
    assert.equal((await post("k1", { type: "notify", cnr: "A" })).status, 201);
    assert.equal((await post("k2", { type: "download", cnr: "A" })).status, 201);
    const again = await post("k1", { type: "notify", cnr: "A" });
    assert.deepEqual(await again.json(), { ok: true, duplicate: true });

    const events = await readJsonl<WebhookEventLog>(logPath);
    assert.deepEqual(
      events.map((e) => [e.idempotencyKey, e.type, e.duplicate]),
      [["k1", "notify", false], ["k2", "download", false], ["k1", "notify", true]],
    );
  });

  it("detects concurrent duplicates and remembers keys across restarts", async () => {
    await Promise.all(Array.from({ length: 5 }, () => post("same", { type: "notify" })));
    let events = await readJsonl<WebhookEventLog>(logPath);
    assert.equal(events.filter((e) => !e.duplicate).length, 1);
    assert.equal(events.filter((e) => e.duplicate).length, 4);

    await sink.close();
    sink = await startWebhookSink({ port: 0, logPath });
    await post("same", { type: "notify" });
    events = await readJsonl<WebhookEventLog>(logPath);
    assert.equal(events.at(-1)!.duplicate, true);
  });

  it("rejects requests without a key or with an unknown type", async () => {
    assert.equal((await post(null, { type: "notify" })).status, 400);
    assert.equal((await post("k", { type: "other" })).status, 400);
    assert.equal((await fetch(sink.url)).status, 405);
    assert.equal((await readJsonl(logPath)).length, 0);
  });
});
