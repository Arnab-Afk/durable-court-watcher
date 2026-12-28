import { createHash } from "node:crypto";
import type { Order } from "../state/docs.js";
import { istDate } from "../util/time.js";
import type { CaseSnapshot } from "./types.js";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function iso(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return null;
  return date.toISOString().slice(0, 10);
}

function monthIndex(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

/** Finds the first date in portal text and returns it as an IST YYYY-MM-DD. */
export function parsePortalDate(text: string | null | undefined): string | null {
  if (!text) return null;
  const zoned = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/.exec(text);
  if (zoned !== null) {
    const ms = Date.parse(zoned[0]);
    if (!Number.isNaN(ms)) return istDate(ms);
  }
  const patterns: [RegExp, (m: RegExpExecArray) => string | null][] = [
    [/(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/, (m) => iso(+m[1]!, +m[2]!, +m[3]!)],
    [/(?<!\d)(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/, (m) => iso(+m[3]!, +m[2]!, +m[1]!)],
    [/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})(?!\d)/, (m) => iso(+m[3]!, monthIndex(m[2]!), +m[1]!)],
    [/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/, (m) => iso(+m[3]!, monthIndex(m[1]!), +m[2]!)],
  ];
  let best: { index: number; value: string } | null = null;
  for (const [pattern, convert] of patterns) {
    const global = new RegExp(pattern.source, "g");
    for (const match of text.matchAll(global)) {
      const value = convert(match);
      if (value === null) continue;
      if (best === null || match.index < best.index) best = { index: match.index, value };
      break;
    }
  }
  return best?.value ?? null;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface OrderDraft {
  orderDate: string;
  title: string;
  url: string | null;
  /** Stable identity when the portal offers one. */
  key?: string;
}

/**
 * Assigns stable order IDs. Portal order numbers are positions that shift when an
 * order is uploaded late, so identity comes from the date and title.
 */
export function identifyOrders<T extends OrderDraft>(drafts: readonly T[]): { order: Order; draft: T }[] {
  const seen = new Map<string, number>();
  return drafts.map((draft) => {
    const base = draft.key ?? `${draft.orderDate}|${draft.title.toLowerCase()}`;
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    const orderId = `${draft.orderDate}-${sha256(`${base}#${occurrence}`).slice(0, 12)}`;
    return { order: { orderId, orderDate: draft.orderDate, title: draft.title, url: draft.url }, draft };
  });
}

export function sortOrders(orders: readonly Order[]): Order[] {
  return [...orders].sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.orderId.localeCompare(b.orderId));
}

/** Deterministic hash of an order list. URLs are excluded because portals rotate them. */
export function orderListHash(orders: readonly Order[]): string {
  return sha256(JSON.stringify(sortOrders(orders).map((o) => [o.orderId, o.orderDate, o.title])));
}

export function snapshotHash(snapshot: CaseSnapshot): string {
  return sha256(
    JSON.stringify({
      lastHearingDate: snapshot.lastHearingDate,
      nextHearingDate: snapshot.nextHearingDate,
      orderListHash: orderListHash(snapshot.orders),
      status: snapshot.status,
    }),
  );
}

export function latest(dates: readonly (string | null)[]): string | null {
  let out: string | null = null;
  for (const date of dates) if (date !== null && (out === null || date > out)) out = date;
  return out;
}

export function earliest(dates: readonly (string | null)[]): string | null {
  let out: string | null = null;
  for (const date of dates) if (date !== null && (out === null || date < out)) out = date;
  return out;
}
