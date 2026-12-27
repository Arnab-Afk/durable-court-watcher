import type { CourtType } from "../state/docs.js";
import { istYear } from "../util/time.js";

export type CnrParse =
  | { ok: true; cnr: string; courtType: CourtType }
  | { ok: false; cnr: string; courtType: null; status: "invalid"; reason: string };

const CNR_PATTERN = /^[A-Z]{4}[0-9]{12}$/;

function invalid(cnr: string, reason: string): CnrParse {
  return { ok: false, cnr, courtType: null, status: "invalid", reason };
}

/** Whether a string can be used as a pi-durable document key. */
export function isStorableCnrKey(cnr: string): boolean {
  return cnr.length > 0 && cnr.isWellFormed() && !cnr.includes("\0");
}

/** Pure, offline CNR validation and routing. */
export function parseCnr(input: string, now: number = Date.now()): CnrParse {
  const cnr = input.trim().replace(/[a-z]/g, (c) => c.toUpperCase());
  if (cnr.length !== 16) return invalid(cnr, "CNR must be 16 characters");
  if (!CNR_PATTERN.test(cnr)) return invalid(cnr, "CNR must be 4 letters followed by 12 digits");
  const year = Number(cnr.slice(12));
  const currentYear = istYear(now);
  if (year < 1900 || year > currentYear) return invalid(cnr, `CNR year must be between 1900 and ${currentYear}`);

  if (cnr.startsWith("SCIN")) return { ok: true, cnr, courtType: "supreme" };
  if (cnr.slice(2, 4) === "HC") return { ok: true, cnr, courtType: "high" };
  return { ok: true, cnr, courtType: "district" };
}
