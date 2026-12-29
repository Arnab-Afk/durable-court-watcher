import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createHttpClient, HostNotAllowedError, type PortalClient, type RequestMeta } from "../src/portals/client.js";
import { createDistrictAdapter, parseDistrictHeaders, parseDistrictReply } from "../src/portals/district.js";
import { createHighAdapter, parseHighReply } from "../src/portals/high.js";
import { orderListHash, parsePortalDate } from "../src/portals/snapshot.js";
import { createSupremeAdapter, parseSupremeCase, parseSupremeSearch } from "../src/portals/supreme.js";
import type { CaseSnapshot, PortalResult } from "../src/portals/types.js";
import { createMemoryBackoffGate } from "../src/state/backoff.js";
import * as f from "./fixtures/portals.js";
import { context, tempDir } from "./helpers.js";

const NOW = Date.parse("2026-12-28T12:00:00+05:30");
const COOKIE = "fixture-session-cookie-7781";

type Call = { url: URL; method: string; headers: Headers; form: URLSearchParams; meta: RequestMeta };

function fakePortal(handler: (call: Call) => Response | string | Uint8Array) {
  const calls: Call[] = [];
  const client: PortalClient = {
    async request(url, init, meta) {
      const call: Call = {
        url: new URL(url),
        method: init.method ?? "GET",
        headers: new Headers(init.headers),
        form: new URLSearchParams(typeof init.body === "string" ? init.body : ""),
        meta,
      };
      calls.push(call);
      const out = handler(call);
      if (out instanceof Response) return out;
      return new Response(typeof out === "string" ? out : Buffer.from(out));
    },
  };
  return { client, calls };
}

function withCookie(body: string, name: string): Response {
  return new Response(body, { headers: { "set-cookie": `${name}=${COOKIE}; path=/; secure; HttpOnly` } });
}

function ok(result: PortalResult<CaseSnapshot>): CaseSnapshot {
  assert.equal(result.kind, "ok", JSON.stringify(result));
  return (result as { value: CaseSnapshot }).value;
}

function challenge(result: PortalResult<unknown>) {
  assert.equal(result.kind, "captcha", JSON.stringify(result));
  return (result as Extract<PortalResult<unknown>, { kind: "captcha" }>).challenge;
}

describe("portal dates and hashes", () => {
  it("normalizes portal date formats", () => {
    assert.equal(parsePortalDate("06th December 2025"), "2025-12-06");
    assert.equal(parsePortalDate(" 07-08-2026 "), "2026-08-07");
    assert.equal(parsePortalDate("24-Apr-2026"), "2026-04-24");
    assert.equal(parsePortalDate("2026-12-27T20:00:00Z"), "2026-12-28");
    assert.equal(parsePortalDate("31-02-2026"), null);
    assert.equal(parsePortalDate(""), null);
  });

  it("hashes order lists independently of order and URL", () => {
    const a = { orderId: "a", orderDate: "2026-01-01", title: "Order", url: null };
    const b = { orderId: "b", orderDate: "2026-02-01", title: "Order", url: null };
    assert.equal(orderListHash([a, b]), orderListHash([{ ...b, url: "https://x" }, a]));
    assert.notEqual(orderListHash([a]), orderListHash([a, b]));
  });
});

describe("district portal", () => {
  const reply = (fields: Record<string, unknown>) => JSON.stringify({ app_token: "next-token", ...fields });

  it("parses a pending case", () => {
    const parsed = parseDistrictReply(reply({ casetype_list: f.districtPending }), f.DISTRICT_CNR);
    assert.equal(parsed.kind, "case");
    if (parsed.kind !== "case") return;
    const { snapshot } = parsed.value;
    assert.equal(snapshot.status, "active");
    assert.equal(snapshot.lastHearingDate, "2026-12-01");
    assert.equal(snapshot.nextHearingDate, "2027-01-15");
    assert.deepEqual(snapshot.orders.map((o) => [o.orderDate, o.title, o.url]), [
      ["2026-10-05", "Copy of Order", null],
      ["2026-12-01", "Copy of Order", null],
    ]);
    assert.equal(parsed.value.links.get(snapshot.orders[1]!.orderId)?.filename, "fn2");
  });

  it("parses a disposed case", () => {
    const parsed = parseDistrictReply(reply({ casetype_list: f.districtDisposed }), f.DISTRICT_CNR);
    assert.equal(parsed.kind === "case" && parsed.value.snapshot.status, "disposed");
    assert.equal(parsed.kind === "case" && parsed.value.snapshot.nextHearingDate, null);
  });

  it("detects not found, CAPTCHA, and errors", () => {
    assert.equal(parseDistrictReply(reply({ casetype_list: "" }), f.DISTRICT_CNR).kind, "not_found");
    assert.equal(
      parseDistrictReply(reply({ casetype_list: "<span>This Case Code does not exists</span>" }), f.DISTRICT_CNR).kind,
      "not_found",
    );
    const captcha = parseDistrictReply(reply({ errormsg: "Invalid Captcha", div_captcha: f.districtCaptchaDiv }), f.DISTRICT_CNR);
    assert.deepEqual(captcha, { kind: "captcha", imageSrc: "/ecourtindia_v6/vendor/securimage/securimage_show.php?abc123" });
    assert.equal(parseDistrictReply(reply({ errormsg: "Invalid Request" }), f.DISTRICT_CNR).kind, "error");
    assert.equal(parseDistrictReply("<html>Security Page</html>", f.DISTRICT_CNR).kind, "error");
    assert.equal(parseDistrictReply(reply({ casetype_list: f.districtPending }), "DLNT010000012023").kind, "error");
  });

  it("reads the page's request headers", () => {
    assert.deepEqual(parseDistrictHeaders(f.districtScript), { delimeter: "fixturedelim", FixtureHdr: "fixturedelim" });
  });

  it("runs the CAPTCHA flow and downloads an order in the same session", async () => {
    let token = 0;
    const portal = fakePortal(({ url, form }) => {
      const p = url.searchParams.get("p");
      if (url.pathname.endsWith("components.js")) return f.districtScript;
      if (url.pathname.endsWith("securimage_show.php")) return f.PNG;
      if (url.pathname.includes("/reports/")) return f.PDF;
      if (p === null) return withCookie(f.districtPage, "SERVICES_SESSID");
      const app_token = `district-token-${++token}`;
      if (p === "casestatus/getCaptcha") return JSON.stringify({ div_captcha: f.districtCaptchaDiv, app_token });
      if (p === "home/display_pdf") return JSON.stringify({ order: "reports/abc.pdf", app_token });
      if (form.get("fcaptcha_code") !== "good") {
        return JSON.stringify({ errormsg: "Invalid Captcha", div_captcha: f.districtCaptchaDiv, app_token });
      }
      return JSON.stringify({ casetype_list: f.districtPending, app_token });
    });
    const adapter = createDistrictAdapter(portal.client);
    const first = challenge(await adapter.fetchCase(f.DISTRICT_CNR, null, context));
    assert.deepEqual(first.image, f.PNG);
    const second = challenge(await adapter.fetchCase(f.DISTRICT_CNR, { session: first.session, answer: "bad" }, context));
    const snapshot = ok(await adapter.fetchCase(f.DISTRICT_CNR, { session: second.session, answer: "good" }, context));

    const search = portal.calls.find((c) => c.url.searchParams.get("p") === "cnr_status/searchByCNR/")!;
    assert.equal(search.method, "POST");
    assert.equal(search.form.get("cino"), f.DISTRICT_CNR);
    assert.equal(search.form.get("app_token"), "district-token-1");
    assert.equal(search.form.get("ajax_req"), "true");
    assert.equal(search.headers.get("cookie"), `SERVICES_SESSID=${COOKIE}`);
    assert.equal(search.headers.get("FixtureHdr"), "fixturedelim");
    assert.ok(portal.calls.every((c) => c.meta.cnr === f.DISTRICT_CNR && c.meta.reason.startsWith("district:")));

    const again = challenge(await adapter.fetchOrderPdf(f.DISTRICT_CNR, snapshot.orders[0]!, null, context));
    const pdf = await adapter.fetchOrderPdf(f.DISTRICT_CNR, snapshot.orders[0]!, { session: again.session, answer: "good" }, context);
    assert.equal(pdf.kind, "ok");
  });
});

describe("high court portal", () => {
  it("parses pending and disposed cases", () => {
    const parsed = parseHighReply(f.highPending, f.HIGH_CNR);
    assert.equal(parsed.kind, "case");
    if (parsed.kind !== "case") return;
    const { snapshot } = parsed.value;
    assert.equal(snapshot.status, "active");
    assert.equal(snapshot.lastHearingDate, "2026-11-11");
    assert.equal(snapshot.nextHearingDate, "2027-02-20");
    assert.deepEqual(snapshot.orders.map((o) => [o.orderDate, o.title, o.url]), [["2026-11-11", "Order - WP/1/2023", null]]);
    const disposed = parseHighReply(f.highDisposed, f.HIGH_CNR);
    assert.equal(disposed.kind === "case" && disposed.value.snapshot.status, "disposed");
  });

  it("detects not found, CAPTCHA, and errors", () => {
    assert.equal(parseHighReply("", f.HIGH_CNR).kind, "not_found");
    assert.equal(parseHighReply("\ufeffInvalid Captcha", f.HIGH_CNR).kind, "captcha");
    assert.equal(parseHighReply("ERROR_VAL", f.HIGH_CNR).kind, "error");
    assert.equal(parseHighReply("THERE IS AN ERROR", f.HIGH_CNR).kind, "error");
  });

  it("runs the CAPTCHA flow and downloads an order", async () => {
    const portal = fakePortal(({ url, form }) => {
      if (url.pathname.endsWith("securimage_show.php")) return f.PNG;
      if (url.pathname.endsWith("display_pdf.php")) return f.PDF;
      if (url.pathname.endsWith("index_qry.php")) return form.get("captcha") === "good" ? f.highPending : "Invalid Captcha";
      return withCookie(f.highPage, "HCSERVICES_SESSID");
    });
    const adapter = createHighAdapter(portal.client);
    const first = challenge(await adapter.fetchCase(f.HIGH_CNR, null, context));
    assert.equal(portal.calls[0]?.url.pathname, "/hcservices/main.php");
    const second = challenge(await adapter.fetchCase(f.HIGH_CNR, { session: first.session, answer: "bad" }, context));
    const snapshot = ok(await adapter.fetchCase(f.HIGH_CNR, { session: second.session, answer: "good" }, context));
    const post = portal.calls.find((c) => c.method === "POST")!;
    assert.equal(post.url.pathname, "/hcservices/cases_qry/index_qry.php");
    assert.equal(post.form.get("action_code"), "fetchStateDistCourtNew");
    assert.equal(post.form.get("caseStatusSearchType"), "CNRNumber");
    assert.equal(post.form.get("appFlag"), "web");
    assert.equal(post.headers.get("cookie"), `HCSERVICES_SESSID=${COOKIE}`);
    const pdf = await adapter.fetchOrderPdf(f.HIGH_CNR, snapshot.orders[0]!, { session: second.session, answer: "good" }, context);
    assert.equal(pdf.kind, "ok");
  });
});

describe("supreme court portal", () => {
  it("parses search results, not found, and CAPTCHA", () => {
    assert.deepEqual(parseSupremeSearch(f.supremeResults), { kind: "found", diaryNo: "6779", diaryYear: "2025", tabName: "" });
    assert.equal(parseSupremeSearch(f.supremeFailure("The captcha code entered was incorrect.")).kind, "captcha");
    assert.equal(parseSupremeSearch(f.supremeFailure("No records found")).kind, "not_found");
    assert.equal(parseSupremeSearch(JSON.stringify({ success: true, data: { resultsHtml: "" } })).kind, "not_found");
    assert.equal(parseSupremeSearch(f.supremeFailure("Nonce Verification Failed")).kind, "error");
  });

  it("parses case details, listings, and orders", () => {
    const pending = parseSupremeCase(f.supremeDetails("Pending[] (Motion Hearing)"), f.supremeListing, f.supremeOrders, f.SUPREME_CNR, NOW);
    assert.ok(!("error" in pending));
    assert.equal(pending.status, "active");
    assert.equal(pending.lastHearingDate, "2026-11-20");
    assert.equal(pending.nextHearingDate, "2027-02-10");
    assert.deepEqual(pending.orders.map((o) => o.orderDate), ["2026-09-02", "2026-11-20"]);
    assert.match(pending.orders[0]!.url!, /^https:\/\/www\.sci\.gov\.in\/sci-get-pdf\//);

    const disposed = parseSupremeCase(
      f.supremeDetails("DISPOSED (Final Hearing) (Disposal Date: 20-11-2026, Month: 11)"),
      f.supremeListing,
      "",
      f.SUPREME_CNR,
      NOW,
    );
    assert.ok(!("error" in disposed));
    assert.equal(disposed.status, "disposed");
    assert.equal(disposed.nextHearingDate, null);
  });

  it("runs the CAPTCHA flow and downloads an order", async () => {
    const portal = fakePortal(({ url, method, form }) => {
      if (url.searchParams.has("_siwp_captcha")) return new Response(Buffer.from(f.PNG), { headers: { "set-cookie": `PHPSESSID=${COOKIE}; path=/` } });
      if (url.pathname.endsWith(".pdf")) return f.PDF;
      if (url.pathname === "/case-status-cnr-number/") return f.supremePage;
      if (method === "POST") {
        return form.get("siwp_captcha_value") === "12" ? f.supremeResults : f.supremeFailure("The captcha code entered was incorrect.");
      }
      const tab = url.searchParams.get("tab_name");
      const data = tab === "listing_dates" ? f.supremeListing : tab === "judgement_orders" ? f.supremeOrders : f.supremeDetails("PENDING");
      return JSON.stringify({ success: true, data });
    });
    const adapter = createSupremeAdapter(portal.client, () => NOW);
    const first = challenge(await adapter.fetchCase(f.SUPREME_CNR, null, context));
    const second = challenge(await adapter.fetchCase(f.SUPREME_CNR, { session: first.session, answer: "1" }, context));
    const snapshot = ok(await adapter.fetchCase(f.SUPREME_CNR, { session: second.session, answer: "12" }, context));
    const post = portal.calls.find((c) => c.method === "POST")!;
    assert.equal(post.form.get("action"), "get_case_status_cnr_no");
    assert.equal(post.form.get("cnr_no"), f.SUPREME_CNR);
    assert.equal(post.form.get("tok_fixture"), "fixture-tok-value");
    assert.equal(post.form.get("sci_form_nonce"), "fixturenonce");
    assert.equal(post.form.get("submit"), null);
    assert.equal(post.form.get("scid"), portal.calls[1]!.url.searchParams.get("id"));
    assert.equal(post.headers.get("cookie"), `PHPSESSID=${COOKIE}`);
    const pdf = await adapter.fetchOrderPdf(f.SUPREME_CNR, snapshot.orders[1]!, null, context);
    assert.equal(pdf.kind, "ok");
  });
});

describe("adapter guards", () => {
  it("refuses misrouted CNRs without a request", async () => {
    const portal = fakePortal(() => "");
    for (const [adapter, wrong] of [
      [createDistrictAdapter(portal.client), f.HIGH_CNR],
      [createHighAdapter(portal.client), f.SUPREME_CNR],
      [createSupremeAdapter(portal.client), f.DISTRICT_CNR],
    ] as const) {
      assert.equal((await adapter.fetchCase(wrong, null, context)).kind, "error");
      assert.equal((await adapter.fetchCase("nope", null, context)).kind, "error");
      const order = { orderId: "x", orderDate: "2026-01-01", title: "x", url: null };
      assert.equal((await adapter.fetchOrderPdf(wrong, order, null, context)).kind, "error");
    }
    assert.equal(portal.calls.length, 0);
  });

  it("reports HTTP failures with retryAfter and scrubs session values", async () => {
    const down = fakePortal(() => new Response("", { status: 503, headers: { "retry-after": "60" } }));
    const result = await createHighAdapter(down.client).fetchCase(f.HIGH_CNR, null, context);
    assert.equal(result.kind, "error");
    assert.ok(result.kind === "error" && result.retryAfter !== null);

    const leaky = fakePortal(({ url }) => {
      if (url.pathname.endsWith("securimage_show.php")) throw new Error(`failed with ${COOKIE}`);
      return withCookie(f.highPage, "HCSERVICES_SESSID");
    });
    const leaked = await createHighAdapter(leaky.client).fetchCase(f.HIGH_CNR, null, context);
    assert.equal(leaked.kind, "error");
    assert.ok(!JSON.stringify(leaked).includes(COOKIE));
  });

  it("keeps query tokens out of logs and enforces SCI robots rules", async () => {
    const { dir, cleanup } = await tempDir();
    try {
      const logPath = join(dir, "requests.jsonl");
      const client = createHttpClient({
        budget: { reserve: async () => true },
        backoff: createMemoryBackoffGate(),
        logPath,
        minIntervalMs: 0,
        fetch: (async () => new Response("ok")) as typeof fetch,
      });
      const meta = { reason: "test", cnr: null };
      await client.request(`https://www.sci.gov.in/?_siwp_captcha&id=${COOKIE}`, {}, meta, context);
      await client.request(`https://hcservices.ecourts.gov.in/hcservices/securimage/securimage_show.php?${COOKIE}`, {}, meta, context);
      assert.ok(!(await readFile(logPath, "utf8")).includes(COOKIE));
      await assert.rejects(client.request("https://www.sci.gov.in/wp-admin/index.php", {}, meta, context), HostNotAllowedError);
      await assert.rejects(client.request("https://api.sci.gov.in/", {}, meta, context), HostNotAllowedError);
      await client.request("https://www.sci.gov.in/wp-admin/admin-ajax.php", {}, meta, context);
    } finally {
      await cleanup();
    }
  });
});
