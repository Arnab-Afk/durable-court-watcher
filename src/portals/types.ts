import type { Context } from "@earendil-works/chord/context";
import type { CourtType, Order } from "../state/docs.js";

export interface CaptchaChallenge {
  image: Uint8Array | null;
  prompt: string | null;
  /** Opaque portal session state. Only ever persisted through sessions.ts. */
  session: string;
}

export interface CaseSnapshot {
  status: "active" | "disposed";
  lastHearingDate: string | null;
  nextHearingDate: string | null;
  orders: Order[];
}

export type PortalResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "not_found" }
  | { kind: "captcha"; challenge: CaptchaChallenge }
  | { kind: "error"; message: string; retryAfter: number | null };

export interface CaptchaAnswer {
  session: string;
  answer: string;
}

export interface PortalAdapter {
  readonly courtType: CourtType;
  readonly origin: string;
  fetchCase(cnr: string, captcha: CaptchaAnswer | null, context: Context): Promise<PortalResult<CaseSnapshot>>;
  fetchOrderPdf(
    cnr: string,
    order: Order,
    captcha: CaptchaAnswer | null,
    context: Context,
  ): Promise<PortalResult<Uint8Array>>;
}
