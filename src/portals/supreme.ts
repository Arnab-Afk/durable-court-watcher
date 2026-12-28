import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { Order } from "../state/docs.js";
import { istDate } from "../util/time.js";
import { SCI_DOCUMENT_HOST, type PortalClient } from "./client.js";
import {
  checkRoute,
  guarded,
  isPdf,
  MAX_PDF_BYTES,
  parseJsonObject,
  PortalFailure,
  portalError,
  PortalSession,
  str,
} from "./common.js";
import { ancestor, cellsOf, find, findAll, hasClass, parseHtml, textOf, type HtmlNode } from "./html.js";
import { earliest, identifyOrders, latest, parsePortalDate, sortOrders, type OrderDraft } from "./snapshot.js";
import type { CaptchaAnswer, CaptchaChallenge, CaseSnapshot, PortalAdapter } from "./types.js";

const ORIGIN = "https://www.sci.gov.in";
const FORM_URL = `${ORIGIN}/case-status-cnr-number/`;
const AJAX_URL = `${ORIGIN}/wp-admin/admin-ajax.php`;
const FORM_ID = "sciapi-services-case-status-cnr-no";
const NOT_FOUND = /no records? found|nothing found|record not found|no data|no result/i;

export type SupremeSearch =
  | { kind: "found"; diaryNo: string; diaryYear: string; tabName: string }
  | { kind: "not_found" }
  | { kind: "captcha" }
  | { kind: "error"; message: string };

function envelope(body: string): { ok: true; html: string } | { ok: false; message: string } | null {
  const reply = parseJsonObject(body);
  if (reply === null || typeof reply.success !== "boolean") return null;
  const data = reply.data;
  if (reply.success) {
    if (typeof data === "string") return { ok: true, html: data };
    if (typeof data === "object" && data !== null) return { ok: true, html: str((data as Record<string, unknown>).resultsHtml) };
    return { ok: true, html: "" };
  }
  const detail = typeof data === "string" ? parseJsonObject(data) : (data as Record<string, unknown> | null);
  const message = str(detail?.message) || (typeof data === "string" && detail === null ? data : "");
  return { ok: false, message: textOf(parseHtml(message)) };
}

export function parseSupremeSearch(body: string): SupremeSearch {
  const reply = envelope(body);
  if (reply === null) return { kind: "error", message: "Supreme Court portal returned an unexpected response" };
  if (!reply.ok) {
    if (/captcha/i.test(reply.message)) return { kind: "captcha" };
    if (reply.message === "" || NOT_FOUND.test(reply.message)) return { kind: "not_found" };
    return { kind: "error", message: `Supreme Court portal: ${reply.message.slice(0, 200)}` };
  }
  const root = parseHtml(reply.html);
  const row = find(root, (n) => /^\d+$/.test(n.attrs["data-diary-no"] ?? "") && /^\d{4}$/.test(n.attrs["data-diary-year"] ?? ""));
  if (row === undefined) {
    const text = textOf(root);
    if (text === "" || NOT_FOUND.test(text)) return { kind: "not_found" };
    return { kind: "error", message: "Supreme Court search result layout changed" };
  }
  return {
    kind: "found",
    diaryNo: row.attrs["data-diary-no"]!,
    diaryYear: row.attrs["data-diary-year"]!,
    tabName: row.attrs["data-tab-name"] ?? "",
  };
}

export function supremeTabs(html: string): string[] {
  return findAll(parseHtml(html), (n) => hasClass(n, "caseDetailsTabHeading") && !!n.attrs["data-tab-name"]).map(
    (n) => n.attrs["data-tab-name"]!,
  );
}

/** Returns a stable, official PDF URL, or null. */
export function supremePdfUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href, ORIGIN);
  } catch {
    return null;
  }
  if (url.protocol === "http:") url.protocol = "https:";
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if ((url.host === SCI_DOCUMENT_HOST || url.origin === ORIGIN) && /\.pdf$/i.test(url.pathname)) {
    return `${url.origin}${url.pathname}`;
  }
  if (url.origin === ORIGIN && (url.pathname === "/view-pdf/" || url.pathname === "/sci-get-pdf/")) {
    const params = new URLSearchParams();
    for (const name of ["diary_no", "order_date", "type", "from"]) {
      const value = url.searchParams.get(name);
      if (value !== null && /^[A-Za-z0-9_-]{1,40}$/.test(value)) params.set(name, value);
    }
    return params.has("diary_no") ? `${ORIGIN}/sci-get-pdf/?${params}` : null;
  }
  return null;
}

function detailRows(root: HtmlNode): Map<string, string> {
  const rows = new Map<string, string>();
  for (const row of findAll(root, (n) => n.tag === "tr")) {
    const cells = cellsOf(row);
    if (cells.length !== 2) continue;
    const key = textOf(cells[0]!).toLowerCase().replace(/:$/, "");
    if (key !== "" && !rows.has(key)) rows.set(key, textOf(cells[1]!));
  }
  return rows;
}

function lookupRow(rows: Map<string, string>, ...prefixes: string[]): string {
  for (const prefix of prefixes) {
    for (const [key, value] of rows) if (key.startsWith(prefix)) return value;
  }
  return "";
}

function listingDates(html: string): string[] {
  const dates: string[] = [];
  for (const row of findAll(parseHtml(html), (n) => n.tag === "tr")) {
    const cells = cellsOf(row);
    if (cells.length < 2 || cells.some((c) => c.tag === "th")) continue;
    for (const cell of cells.slice(0, 2)) {
      const date = parsePortalDate(textOf(cell));
      if (date !== null) {
        dates.push(date);
        break;
      }
    }
  }
  return dates;
}

function orderDrafts(html: string): OrderDraft[] {
  const drafts: OrderDraft[] = [];
  const seen = new Set<string>();
  for (const anchor of findAll(parseHtml(html), (n) => n.tag === "a" && !!n.attrs.href)) {
    const url = supremePdfUrl(anchor.attrs.href!);
    if (url === null || seen.has(url)) continue;
    const row = ancestor(anchor, "tr");
    const text = textOf(anchor);
    const rowText = row === undefined ? text : textOf(row);
    const orderDate =
      parsePortalDate(text) ?? parsePortalDate(rowText) ?? parsePortalDate(new URL(url).searchParams.get("order_date"));
    if (orderDate === null) continue;
    seen.add(url);
    const kind = /judg/i.test(rowText) || /_Judgement_|type=j/i.test(url) ? "Judgement" : "Order";
    drafts.push({ orderDate, title: kind, url, key: url });
  }
  return drafts;
}

export function parseSupremeCase(
  details: string,
  listing: string,
  orders: string,
  cnr: string,
  now: number = Date.now(),
): CaseSnapshot | { error: string } {
  const root = parseHtml(details);
  const rows = detailRows(root);
  const statusText = lookupRow(rows, "status/stage", "status");
  const badgeNode = find(root, (n) => hasClass(n, "caseStatus"));
  const badge = badgeNode === undefined ? "" : textOf(badgeNode);
  if (statusText === "" && badge === "") return { error: "Supreme Court response did not contain a case status" };

  const shown = /[A-Z]{4}\d{12}/i.exec(lookupRow(rows, "cnr"))?.[0];
  if (shown !== undefined && shown.toUpperCase() !== cnr) return { error: "Portal returned a different case" };

  const head = statusText.split(/[[(]/)[0] ?? "";
  const disposal = parsePortalDate(/disposal date\s*:?\s*([\d./-]+)/i.exec(statusText)?.[1]);
  const disposed =
    head.includes("DISPOSED") || disposal !== null || (statusText === "" && /disposed/i.test(badge));

  const today = istDate(now);
  const listed = parsePortalDate(lookupRow(rows, "present/last listed", "last listed"));
  const tentative = parsePortalDate(lookupRow(rows, "tentatively", "next"));
  const all = [...listingDates(listing), ...(listed === null ? [] : [listed])];
  const past = all.filter((d) => d <= today);
  const future = all.filter((d) => d > today);

  return {
    status: disposed ? "disposed" : "active",
    lastHearingDate: disposed ? latest([...past, disposal]) : latest(past),
    nextHearingDate: disposed ? null : earliest([...future, ...(tentative !== null && tentative >= today ? [tentative] : [])]),
    orders: sortOrders(identifyOrders(orderDrafts(orders)).map((x) => x.order)),
  };
}

export function createSupremeAdapter(client: PortalClient, now: () => number = Date.now): PortalAdapter {
  const ajaxHeaders = { "x-requested-with": "XMLHttpRequest", referer: FORM_URL };

  const open = async (cnr: string, context: Context, track: (s: PortalSession) => PortalSession): Promise<CaptchaChallenge> => {
    const session = track(PortalSession.fresh(client, ORIGIN, context, "supreme", cnr));
    const page = parseHtml(await session.text(new URL(FORM_URL), "supreme:open-session"));
    const form = find(page, (n) => n.tag === "form" && n.attrs.id === FORM_ID);
    if (form === undefined) throw new PortalFailure("Supreme Court portal page layout changed");
    for (const input of findAll(form, (n) => n.tag === "input" && n.attrs.type === "hidden" && !!n.attrs.name)) {
      if (input.attrs.value) session.setField(input.attrs.name!, input.attrs.value);
    }
    if (session.state.fields.scid === undefined) throw new PortalFailure("Supreme Court portal did not offer a CAPTCHA");
    // The page replaces the server-rendered CAPTCHA id with a fresh one on load.
    const scid = randomBytes(20).toString("hex");
    session.setField("scid", scid);
    session.remember(scid);
    const image = await session.image(new URL(`${ORIGIN}/?_siwp_captcha&id=${scid}`), "supreme:captcha-image", FORM_URL);
    return { image, prompt: null, session: session.serialize() };
  };

  const details = async (session: PortalSession, found: { diaryNo: string; diaryYear: string }, tab: string, reason: string) => {
    const params = new URLSearchParams({
      diary_no: found.diaryNo,
      diary_year: found.diaryYear,
      tab_name: tab,
      action: "get_case_details",
      es_ajax_request: "1",
      language: "en",
    });
    const reply = envelope(await session.text(new URL(`${AJAX_URL}?${params}`), reason, { headers: ajaxHeaders }));
    if (reply === null) throw new PortalFailure("Supreme Court portal returned an unexpected response");
    if (!reply.ok) {
      if (reply.message === "" || NOT_FOUND.test(reply.message)) return "";
      throw new PortalFailure(`Supreme Court portal: ${reply.message.slice(0, 200)}`);
    }
    return reply.html;
  };

  return {
    courtType: "supreme",
    origin: ORIGIN,
    async fetchCase(input, captcha: CaptchaAnswer | null, context) {
      const route = checkRoute(input, "supreme");
      if ("failure" in route) return route.failure;
      const { cnr } = route;
      return guarded<CaseSnapshot>(context, async (track) => {
        if (captcha === null) return { kind: "captcha", challenge: await open(cnr, context, track) };
        const session = track(PortalSession.restore(client, ORIGIN, context, "supreme", cnr, captcha.session));
        const body = await session.text(new URL(AJAX_URL), "supreme:fetch-case", {
          form: {
            ...session.state.fields,
            cnr_no: cnr,
            siwp_captcha_value: captcha.answer,
            es_ajax_request: "1",
            action: "get_case_status_cnr_no",
            language: "en",
          },
          headers: ajaxHeaders,
        });
        const found = parseSupremeSearch(body);
        if (found.kind === "captcha") return { kind: "captcha", challenge: await open(cnr, context, track) };
        if (found.kind === "not_found") return found;
        if (found.kind === "error") return portalError(found.message);

        const main = await details(session, found, found.tabName, "supreme:case-details");
        if (main === "" || (NOT_FOUND.test(main) && !/<table/i.test(main))) {
          return portalError("Supreme Court portal returned no case details");
        }
        const tabs = supremeTabs(main);
        const listingTab = tabs.find((t) => /listing/.test(t)) ?? "listing_dates";
        const orderTab = tabs.find((t) => /judg/.test(t)) ?? tabs.find((t) => /order/.test(t)) ?? "judgement_orders";
        const listing = await details(session, found, listingTab, "supreme:listing-dates");
        const orders = await details(session, found, orderTab, "supreme:orders");
        const snapshot = parseSupremeCase(main, listing, orders, cnr, now());
        return "error" in snapshot ? portalError(snapshot.error) : { kind: "ok", value: snapshot };
      });
    },
    async fetchOrderPdf(input, order: Order, _captcha, context) {
      const route = checkRoute(input, "supreme");
      if ("failure" in route) return route.failure;
      return guarded<Uint8Array>(context, async (track) => {
        const url = order.url === null ? null : supremePdfUrl(order.url);
        if (url === null) return { kind: "not_found" };
        const session = track(PortalSession.fresh(client, ORIGIN, context, "supreme", route.cnr));
        const bytes = await session.request(new URL(url), "supreme:order-pdf", {
          headers: { referer: `${ORIGIN}/` },
          limit: MAX_PDF_BYTES,
        });
        return isPdf(bytes) ? { kind: "ok", value: bytes } : portalError("Supreme Court portal returned a non-PDF order");
      });
    },
  };
}
