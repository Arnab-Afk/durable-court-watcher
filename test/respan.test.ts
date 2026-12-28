import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, createModels, fauxAssistantMessage, type ProviderStreams } from "@earendil-works/pi-ai";
import { createRespanModels, createRespanProvider, RESPAN_BASE_URL } from "../src/model/respan.js";
import { runSmokeTurn, scanStorageForSecrets } from "../src/runtime/smoke-turn.js";
import { REDACTED } from "../src/util/secrets.js";
import { context, tempDir, withEnv } from "./helpers.js";

const KEY = "respan-secret-abcdef123456";

test("Respan provider uses MODEL_ID with a default", () => {
  let restore = withEnv({ MODEL_ID: undefined });
  try {
    assert.equal(createRespanModels().model.modelId, "deepseek/deepseek-flash");
  } finally {
    restore();
  }
  restore = withEnv({ MODEL_ID: "vendor/custom" });
  try {
    const { models, model } = createRespanModels();
    assert.equal(model.modelId, "vendor/custom");
    assert.equal(models.getModel(model.provider, model.modelId)?.baseUrl, RESPAN_BASE_URL);
  } finally {
    restore();
  }
});

test("Respan reads its key at request time and scrubs gateway errors", async () => {
  const restore = withEnv({ RESPAN_API_KEY: undefined });
  try {
    const { models, model } = createRespanModels("vendor/custom");
    process.env.RESPAN_API_KEY = KEY;
    let url = "";
    let auth: string | null = null;
    let sentModel = "";
    const message = await models.completeSimple(
      models.getModel(model.provider, model.modelId)!,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      {
        maxRetries: 0,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          url = request.url;
          auth = request.headers.get("authorization");
          sentModel = ((await request.json()) as { model: string }).model;
          return Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 });
        }) as typeof fetch,
      },
    );
    assert.equal(url, `${RESPAN_BASE_URL}/chat/completions`);
    assert.equal(auth, `Bearer ${KEY}`);
    assert.equal(sentModel, "vendor/custom");
    assert.equal(message.stopReason, "error");
    assert.ok(!JSON.stringify(message).includes(KEY));
    assert.ok(message.errorMessage?.includes(REDACTED));
  } finally {
    restore();
  }
});

test("Respan errors stored by pi-durable contain no key", async () => {
  const restore = withEnv({ RESPAN_API_KEY: KEY, SEARCH_PROVIDER: undefined });
  const { dir, cleanup } = await tempDir();
  try {
    const stream = () => {
      const out = createAssistantMessageEventStream();
      out.push({
        type: "error",
        reason: "error",
        error: fauxAssistantMessage([], { stopReason: "error", errorMessage: `401 rejected ${KEY}` }),
      });
      return out;
    };
    const api: ProviderStreams = { stream, streamSimple: stream };
    const models = createModels();
    models.setProvider(createRespanProvider("vendor/custom", api));
    const dbPath = join(dir, "respan.sqlite");
    const turn = await runSmokeTurn(
      { dbPath, models, model: { provider: "respan", modelId: "vendor/custom" }, prompt: "hi" },
      context,
    );
    assert.equal(turn.status, "unanswered");
    assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
  } finally {
    restore();
    await cleanup();
  }
});
