import { cellsOf, find, findAll, hasClass, headerCells, parseHtml, rowsOf, textOf, walk, type HtmlNode } from "./html.js";
import { identifyOrders, latest, parsePortalDate, sortOrders, type OrderDraft } from "./snapshot.js";
import type { CaseSnapshot } from "./types.js";

/** Parser for the Case Information System layout shared by the district and High Court portals. */

export interface CisOrder<L> extends OrderDraft {
  link: L | null;
}

export interface CisCase<L> {
  snapshot: CaseSnapshot;
  links: Map<string, L>;
}

type Section = "details" | "status" | "history" | "orders" | null;

function sectionOf(table: HtmlNode, heading: string): Section {
  const classes = (table.attrs.class ?? "").toLowerCase();
  if (classes.includes("history_table")) return "history";
  if (classes.includes("order_table")) return "orders";
  if (classes.includes("case_status")) return "status";
  if (classes.includes("case_details")) return "details";
  if (hasClass(table, "table_r") && heading.includes("case status")) return "status";
  if (heading === "case status") return "status";
  if (heading === "case details") return "details";
  if (heading === "case history" || heading === "history of case hearing") return "history";
  if (/^(interim |final |daily )?orders?\b|judg(e)?ments?/.test(heading) && table.attrs.id !== "orderheading") {
    return "orders";
  }
  return null;
}

function label(text: string): string {
  return text.toLowerCase().replace(/[:\s]+$/, "").trim();
}

function column(headers: readonly string[], ...needles: string[]): number {
  for (const needle of needles) {
    const index = headers.findIndex((h) => h.includes(needle));
    if (index >= 0) return index;
  }
  return -1;
}

function grid(table: HtmlNode): { headers: string[]; rows: HtmlNode[][] } {
  const head = headerCells(table);
  const headers = head.map((c) => label(textOf(c)));
  const rows = rowsOf(table)
    .map(cellsOf)
    .filter((cells) => cells.length > 0 && cells[0] !== head[0]);
  return { headers, rows };
}

export function parseCisCase<L>(
  html: string,
  cnr: string,
  linkOf: (anchor: HtmlNode) => L | null,
): CisCase<L> | { error: string } {
  const root = parseHtml(html);
  const fields = new Map<string, string>();
  const business: string[] = [];
  const hearings: string[] = [];
  const drafts: CisOrder<L>[] = [];
  let heading = "";
  let sawStatus = false;

  for (const n of walk(root)) {
    if (n.tag === "h2" || n.tag === "h3" || n.tag === "h4") {
      heading = label(textOf(n));
      continue;
    }
    if (n.tag !== "table") continue;
    const section = sectionOf(n, heading);
    if (section === null) continue;

    if (section === "details" || section === "status") {
      if (section === "status") sawStatus = true;
      for (const row of rowsOf(n)) {
        const cells = cellsOf(row).map(textOf);
        for (let i = 0; i + 1 < cells.length; i += 2) {
          const key = label(cells[i]!);
          if (key !== "" && !fields.has(key)) fields.set(key, cells[i + 1]!);
        }
      }
      heading = "";
    } else if (section === "history") {
      const { headers, rows } = grid(n);
      const b = column(headers, "business");
      const h = column(headers, "hearing date", "next");
      for (const cells of rows) {
        const bd = b >= 0 && cells[b] ? parsePortalDate(textOf(cells[b])) : null;
        const hd = h >= 0 && cells[h] ? parsePortalDate(textOf(cells[h])) : null;
        if (bd !== null) business.push(bd);
        if (hd !== null) hearings.push(hd);
      }
      heading = "";
    } else {
      const { headers, rows } = grid(n);
      const d = column(headers, "date");
      const t = column(headers, "detail", "order type", "description");
      const on = column(headers, "order on");
      const sectionTitle = /judg/.test(heading) ? "Final order" : /interim/.test(heading) ? "Interim order" : "Order";
      for (const cells of rows) {
        const orderDate = d >= 0 && cells[d] ? parsePortalDate(textOf(cells[d])) : null;
        if (orderDate === null) continue;
        const detail = t >= 0 && cells[t] ? textOf(cells[t]) : "";
        const subject = on >= 0 && cells[on] ? textOf(cells[on]) : "";
        const title = (detail === "" || /^view$/i.test(detail)
          ? [sectionTitle, subject].filter(Boolean).join(" - ")
          : detail
        ).slice(0, 200);
        let link: L | null = null;
        for (const cell of cells) {
          for (const anchor of findAll(cell, (x) => x.tag === "a")) link ??= linkOf(anchor);
        }
        drafts.push({ orderDate, title, url: null, link });
      }
      heading = "";
    }
  }

  if (!sawStatus) return { error: "Portal response did not contain a case status" };
  const shown = fields.get("cnr number");
  if (shown !== undefined) {
    const match = /[A-Z]{4}-?\d{2}-?\d{6}-?\d{4}/i.exec(shown);
    if (match !== null && match[0].replace(/-/g, "").toUpperCase() !== cnr) {
      return { error: "Portal returned a different case" };
    }
  }

  const field = (...names: string[]) => {
    for (const name of names) {
      const value = fields.get(name);
      if (value !== undefined && value !== "") return value;
    }
    return null;
  };
  const statusText = field("case status", "status") ?? "";
  const stage = field("case stage", "stage of case", "stage") ?? "";
  const decision = parsePortalDate(field("decision date", "disposal date"));
  const disposed =
    /\bdispos/i.test(statusText) || /^dispos/i.test(stage) || (decision !== null && statusText === "");

  const lastBusiness = latest(business);
  const lastHearingDate = disposed ? latest([lastBusiness, decision]) : lastBusiness;
  let nextHearingDate: string | null = null;
  if (!disposed) {
    nextHearingDate = parsePortalDate(field("next hearing date", "next date", "next hearing"));
    if (nextHearingDate === null) {
      const upcoming = latest(hearings);
      if (upcoming !== null && (lastBusiness === null || upcoming > lastBusiness)) nextHearingDate = upcoming;
      else if (lastBusiness === null) nextHearingDate = parsePortalDate(field("first hearing date"));
    }
  }

  const identified = identifyOrders(drafts);
  const links = new Map<string, L>();
  for (const { order, draft } of identified) if (draft.link !== null) links.set(order.orderId, draft.link);
  return {
    snapshot: {
      status: disposed ? "disposed" : "active",
      lastHearingDate,
      nextHearingDate,
      orders: sortOrders(identified.map((x) => x.order)),
    },
    links,
  };
}

export function captchaImageSrc(html: string): string | null {
  const image = find(parseHtml(html), (n) => n.tag === "img" && /securimage_show|_siwp_captcha/.test(n.attrs.src ?? ""));
  return image?.attrs.src ?? null;
}
