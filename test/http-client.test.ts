import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Session } from "@earendil-works/pi-durable";
import { DEFAULT_USER_AGENT } from "../src/config.js";
import { BACKOFF_BASE_MS, BACKOFF_CAP_MS, backoffDelay } from "../src/policy/backoff.js";
import {
  BackoffActiveError,
  BudgetExhaustedError,
  createHttpClient,
  HostNotAllowedError,
  type HttpClientOptions,
  type RequestLogEntry,
} from "../src/portals/client.js";
import { createCaseBackoffGate } from "../src/state/backoff.js";
import { createBudgetGate } from "../src/state/budget.js";
import { BudgetDoc, CaseDoc, WatchIndexDoc } from "../src/state/docs.js";
import { context, memorySession, readJsonl, tempDir, withEnv } from "./helpers.js";

const CNR = "DLHC010012342023";
const URL_ = "https://hcservices.ecourts.gov.in/hcservices/main.php";
const META = { reason: "fetch_case", cnr: CNR };

describe("outbound HTTP client", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let session: Session;
  let clock: number;
  let calls: Array<{ url: string; headers: Headers }>;
  let respond: () => Response | Promise<Response>;

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    session = memorySession();
    clock = Date.parse("2026-12-28T10:00:00+05:30");
    calls = [];
    respond = () => new Response("ok", { status: 200 });
    await session.commit(async (tx) => {
      await tx.doc(CaseDoc, CNR, { cnr: CNR, courtType: "high", now: clock });
      (await tx.doc(WatchIndexDoc)).cases[CNR] = {
        conversationId: null,
        taskId: null,
        lastChangeAt: null,
        disposedAt: null,
        notFoundCount: 0,
      };
    }, context);
  });
  afterEach(async () => {
    await session.close(context);
    await cleanup();
  });

  const now = () => clock;
  const logPath = () => join(dir, "logs", "requests.jsonl");

  function client(limit = 10, extra: Partial<HttpClientOptions> = {}) {
    return createHttpClient({
      budget: createBudgetGate({ writer: session, dailyLimit: limit, now }),
      backoff: createCaseBackoffGate(session, now),
      logPath: logPath(),
      minIntervalMs: 0,
      now,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers) });
        return respond();
      }) as typeof fetch,
      ...extra,
    });
  }

  it("sends a descriptive User-Agent and logs each call", async () => {
    await client().request(URL_, { headers: { "user-agent": "spoofed" } }, META, context);
    assert.equal(calls[0]!.headers.get("user-agent"), DEFAULT_USER_AGENT);
    assert.deepEqual(await readJsonl<RequestLogEntry>(logPath()), [
      { timestamp: new Date(clock).toISOString(), url: URL_, status: 200, reason: "fetch_case", cnr: CNR },
    ]);

    await client(10, { userAgent: "custom-agent/1" }).request(URL_, {}, META, context);
    assert.equal(calls[1]!.headers.get("user-agent"), "custom-agent/1");
  });

  it("enforces the daily budget and resets at IST midnight", async () => {
    const http = client(2);
    await http.request(URL_, {}, META, context);
    await http.request(URL_, {}, META, context);
    await assert.rejects(http.request(URL_, {}, META, context), BudgetExhaustedError);
    assert.equal(calls.length, 2);
    assert.equal((await readJsonl(logPath())).length, 2);
    assert.deepEqual(await session.snapshot(BudgetDoc, context), {
      dailyLimit: 2,
      usedToday: 2,
      windowDateIST: "2026-12-28",
      totalRequests: 2,
    });

    clock = Date.parse("2026-12-29T00:00:01+05:30");
    await http.request(URL_, {}, META, context);
    const budget = await session.snapshot(BudgetDoc, context);
    assert.equal(budget?.usedToday, 1);
    assert.equal(budget?.totalRequests, 3);
    assert.equal(budget?.windowDateIST, "2026-12-29");
  });

  it("does not overspend the budget under concurrent requests", async () => {
    const http = client(3);
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => http.request(URL_, {}, { reason: "burst", cnr: `C${i}` }, context)),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
    assert.equal(calls.length, 3);
  });

  it("applies exponential backoff after failures and blocks requests until it passes", async () => {
    const http = client();
    respond = () => new Response("down", { status: 503 });
    await http.request(URL_, {}, META, context);

    let state = (await session.snapshot(CaseDoc, CNR, context))!;
    assert.equal(state.consecutiveErrors, 1);
    assert.equal(state.backoffUntil, clock + backoffDelay(1, CNR));

    await assert.rejects(http.request(URL_, {}, META, context), BackoffActiveError);
    assert.equal(calls.length, 1);
    assert.equal((await session.snapshot(BudgetDoc, context))?.usedToday, 1);

    clock = state.backoffUntil!;
    await http.request(URL_, {}, META, context);
    state = (await session.snapshot(CaseDoc, CNR, context))!;
    assert.equal(state.consecutiveErrors, 2);
    assert.equal(state.backoffUntil, clock + backoffDelay(2, CNR));
    assert.ok(backoffDelay(2, CNR) >= 2 * BACKOFF_BASE_MS);
    assert.equal(backoffDelay(20, CNR), BACKOFF_CAP_MS);
  });

  it("honors a longer Retry-After and pauses the host on 429", async () => {
    const http = client();
    respond = () => new Response("slow down", { status: 429, headers: { "retry-after": "7200" } });
    await http.request(URL_, {}, META, context);
    assert.equal((await session.snapshot(CaseDoc, CNR, context))?.backoffUntil, clock + 7_200_000);
    await assert.rejects(http.request(URL_, {}, { reason: "other", cnr: "OTHER" }, context), BackoffActiveError);
  });

  it("records network failures with a null status and redacted error", async () => {
    const restore = withEnv({ SEARCH_API_KEY: "super-secret-search" });
    try {
      respond = () => {
        throw new Error("connect failed for super-secret-search");
      };
      await assert.rejects(client().request(`${URL_}?k=super-secret-search`, {}, META, context), (error: Error) => {
        assert.ok(!error.message.includes("super-secret-search"));
        return true;
      });
      const [entry] = await readJsonl<RequestLogEntry>(logPath());
      assert.equal(entry!.status, null);
      assert.ok(!JSON.stringify(entry).includes("super-secret-search"));
      assert.equal((await session.snapshot(CaseDoc, CNR, context))?.consecutiveErrors, 1);
    } finally {
      restore();
    }
  });

  it("counts and logs redirects and refuses other hosts", async () => {
    let n = 0;
    respond = () => (n++ === 0 ? new Response(null, { status: 302, headers: { location: "/hcservices/next.php" } }) : new Response("ok"));
    const http = client();
    await http.request(URL_, {}, META, context);
    assert.deepEqual((await readJsonl<RequestLogEntry>(logPath())).map((e) => e.status), [302, 200]);
    assert.equal((await session.snapshot(BudgetDoc, context))?.usedToday, 2);

    await assert.rejects(http.request("https://example.com/", {}, META, context), HostNotAllowedError);
    respond = () => new Response(null, { status: 302, headers: { location: "https://example.com/" } });
    await assert.rejects(http.request(URL_, {}, META, context), HostNotAllowedError);
    assert.equal(calls.length, 3);
  });
});
