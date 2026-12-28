import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createWatcherExtension, type WatcherExtensionOptions } from "../src/agent/extension.js";
import { runSmokeTurn, scanStorageForSecrets } from "../src/runtime/smoke-turn.js";
import { EXA_SEARCH_URL } from "../src/search/exa.js";
import { createSearchProvider } from "../src/search/index.js";
import { PARALLEL_MCP_URL } from "../src/search/parallel.js";
import { REDACTED } from "../src/util/secrets.js";
import { context, tempDir, withEnv } from "./helpers.js";

const EXA_KEY = "exa-test-key-9f8e7d6c";
const RESPAN_KEY = "respan-test-key-1a2b3c4d";
const CLEAN_ENV = {
  SEARCH_PROVIDER: undefined,
  EXA_API_KEY: undefined,
  RESPAN_API_KEY: undefined,
  SEARCH_API_KEY: undefined,
  WEBHOOK_URL: undefined,
};

type Seen = { url: string; headers: Headers; body: any };

function fakeFetch(handler: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = { url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
    seen.push(request);
    return handler(request);
  }) as typeof fetch;
  return { impl, seen };
}

function parallelHandler(results: unknown[] = [{ url: "https://parallel.example", title: "Parallel hit", publish_date: null, excerpts: ["one"] }]) {
  return ({ body }: Seen): Response => {
    if (body.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
        { headers: { "mcp-session-id": "session-1" } },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const message = { jsonrpc: "2.0", id: body.id, result: { content: [], structuredContent: { results } } };
    return new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
}

function exaHandler(): Response {
  return Response.json({
    results: [{ url: "https://exa.example", title: "Exa hit", publishedDate: "2026-01-01", highlights: ["two"] }],
  });
}

async function runAgent(dbPath: string, extension: WatcherExtensionOptions) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("web_search", { query: "supreme court", limit: 2 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const model = faux.getModel();
  return runSmokeTurn(
    { dbPath, models, model: { provider: model.provider, modelId: model.id }, prompt: "search", extension },
    context,
  );
}

test("web_search is registered with replay safe", () => {
  const restore = withEnv(CLEAN_ENV);
  try {
    const tool = createWatcherExtension().tools?.find((candidate) => candidate.name === "web_search");
    assert.equal(tool?.replay, "safe");
  } finally {
    restore();
  }
});

test("SEARCH_PROVIDER swaps providers without changing agent logic", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    for (const [setting, url, title] of [
      [undefined, PARALLEL_MCP_URL, "Parallel hit"],
      ["parallel", PARALLEL_MCP_URL, "Parallel hit"],
      ["exa", EXA_SEARCH_URL, "Exa hit"],
    ] as const) {
      const restore = withEnv({ ...CLEAN_ENV, SEARCH_PROVIDER: setting, EXA_API_KEY: EXA_KEY });
      try {
        const parallel = parallelHandler();
        const { impl, seen } = fakeFetch((request) => (request.url === EXA_SEARCH_URL ? exaHandler() : parallel(request)));
        const dbPath = join(dir, `${setting ?? "default"}.sqlite`);
        const turn = await runAgent(dbPath, { searchHttp: { fetch: impl } });

        assert.equal(turn.status, "done");
        assert.equal(turn.response, "done");
        assert.equal(turn.searches.length, 1);
        assert.equal(turn.searches[0]?.isError, false);
        assert.match(turn.searches[0]!.text, new RegExp(title));
        assert.ok(seen.length > 0 && seen.every((request) => request.url === url));
        if (setting === "exa") {
          assert.equal(seen[0]?.headers.get("x-api-key"), EXA_KEY);
          assert.equal(seen[0]?.body.numResults, 2);
        } else {
          assert.ok(seen.every((request) => !request.headers.has("x-api-key")));
          assert.equal(seen.at(-1)?.headers.get("mcp-session-id"), "session-1");
        }
        assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
      } finally {
        restore();
      }
    }
  } finally {
    await cleanup();
  }
});

test("unknown SEARCH_PROVIDER is rejected", () => {
  const restore = withEnv({ ...CLEAN_ENV, SEARCH_PROVIDER: "bing" });
  try {
    assert.throws(() => createSearchProvider(), /SEARCH_PROVIDER/);
  } finally {
    restore();
  }
});

test("Parallel limits results and reuses its MCP session", async () => {
  const restore = withEnv(CLEAN_ENV);
  try {
    const hits = [1, 2, 3].map((n) => ({ url: `https://example.com/${n}`, title: `${n}`, excerpts: [] }));
    const { impl, seen } = fakeFetch(parallelHandler(hits));
    const provider = createSearchProvider({ fetch: impl });
    assert.equal((await provider.search("a", 2)).length, 2);
    await provider.search("b", 1);
    assert.equal(seen.filter((request) => request.body.method === "initialize").length, 1);
  } finally {
    restore();
  }
});

test("search failures are redacted in tool results, logs, and storage", async () => {
  const restore = withEnv({ ...CLEAN_ENV, SEARCH_PROVIDER: "exa", EXA_API_KEY: EXA_KEY, RESPAN_API_KEY: RESPAN_KEY });
  const { dir, cleanup } = await tempDir();
  try {
    const failures: ((request: Seen) => Response)[] = [
      () => new Response(`invalid key ${EXA_KEY}`, { status: 401 }),
      () => {
        throw new Error(`socket closed for ${EXA_KEY} and ${RESPAN_KEY}`);
      },
    ];
    for (const [index, failure] of failures.entries()) {
      const dbPath = join(dir, `fail-${index}.sqlite`);
      const logPath = join(dir, `fail-${index}.jsonl`);
      const turn = await runAgent(dbPath, { searchHttp: { fetch: fakeFetch(failure).impl, logPath } });
      const result = turn.searches[0];
      assert.equal(result?.isError, true);
      assert.ok(result!.text.includes(REDACTED));
      assert.ok(!result!.text.includes(EXA_KEY));
      assert.ok(!result!.text.includes(RESPAN_KEY));
      assert.ok(!(await readFile(logPath, "utf8")).includes(EXA_KEY));
      assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, []);
    }
  } finally {
    restore();
    await cleanup();
  }
});

test("custom provider errors and results are redacted", async () => {
  const restore = withEnv({ ...CLEAN_ENV, EXA_API_KEY: EXA_KEY });
  const { dir, cleanup } = await tempDir();
  try {
    const failing = await runAgent(join(dir, "a.sqlite"), {
      search: {
        name: "custom",
        search: async () => {
          throw new Error(`boom ${encodeURIComponent(EXA_KEY)}`);
        },
      },
    });
    assert.equal(failing.searches[0]?.isError, true);
    assert.ok(failing.searches[0]!.text.includes(REDACTED));

    const leaky = await runAgent(join(dir, "b.sqlite"), {
      search: {
        name: "custom",
        search: async () => [{ title: EXA_KEY, url: `https://x.example/?k=${EXA_KEY}`, snippet: EXA_KEY, publishedDate: null }],
      },
    });
    assert.ok(leaky.searches[0]!.text.includes(REDACTED));
    assert.deepEqual((await scanStorageForSecrets(join(dir, "a.sqlite"))).leaked, []);
    assert.deepEqual((await scanStorageForSecrets(join(dir, "b.sqlite"))).leaked, []);
  } finally {
    restore();
    await cleanup();
  }
});

test("storage scan detects a leaked secret", async () => {
  const restore = withEnv({ ...CLEAN_ENV, RESPAN_API_KEY: RESPAN_KEY });
  const { dir, cleanup } = await tempDir();
  try {
    const dbPath = join(dir, "leak.sqlite");
    await writeFile(dbPath, Buffer.from(`\0\0${RESPAN_KEY}\0`));
    assert.deepEqual((await scanStorageForSecrets(dbPath)).leaked, ["RESPAN_API_KEY"]);
  } finally {
    restore();
    await cleanup();
  }
});
