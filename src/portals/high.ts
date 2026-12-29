import type { Context } from "@earendil-works/chord/context";
import type { Order } from "../state/docs.js";
import { captchaImageSrc, parseCisCase, type CisCase } from "./cis.js";
import type { PortalClient } from "./client.js";
import { checkRoute, guarded, isPdf, MAX_PDF_BYTES, PortalFailure, portalError, PortalSession } from "./common.js";
import { parseHtml, textOf, type HtmlNode } from "./html.js";
import type { CaptchaAnswer, CaptchaChallenge, CaseSnapshot, PortalAdapter, PortalResult } from "./types.js";

const ORIGIN = "https://hcservices.ecourts.gov.in";
// The directory URL /hcservices/ now returns HTTP 403. The live entry page is main.php.
const BASE = `${ORIGIN}/hcservices/main.php`;

export type HighReply =
  | { kind: "case"; value: CisCase<string> }
  | { kind: "not_found" }
  | { kind: "captcha" }
  | { kind: "error"; message: string };

function pdfLink(anchor: HtmlNode): string | null {
  const href = anchor.attrs.href ?? "";
  return /(^|\/)cases\/display_(nc_)?pdf\.php\?/.test(href) ? href : null;
}

export function parseHighReply(body: string, cnr: string): HighReply {
  const text = body.replace(/^\ufeff/, "").trim();
  if (text === "") return { kind: "not_found" };
  if (/^invalid captcha/i.test(text)) return { kind: "captcha" };
  if (text.includes("ERROR_VAL") || text === "THERE IS AN ERROR") {
    return { kind: "error", message: "High Court portal reported an error" };
  }
  const parsed = parseCisCase(text, cnr, pdfLink);
  if ("error" in parsed) {
    const visible = textOf(parseHtml(text));
    if (visible.length < 500) {
      if (/captcha/i.test(visible)) return { kind: "captcha" };
      if (/record not found|no record|does not exist/i.test(visible)) return { kind: "not_found" };
    }
    return { kind: "error", message: parsed.error };
  }
  return { kind: "case", value: parsed };
}

export function createHighAdapter(client: PortalClient): PortalAdapter {
  const challenge = async (session: PortalSession, src: string): Promise<CaptchaChallenge> => {
    const image = await session.image(session.resolve(src, BASE), "high:captcha-image", BASE);
    return { image, prompt: null, session: session.serialize() };
  };

  type Lookup = { kind: "case"; value: CisCase<string>; session: PortalSession } | Exclude<PortalResult<never>, { kind: "ok" }>;

  const lookup = async (
    cnr: string,
    captcha: CaptchaAnswer | null,
    context: Context,
    track: (s: PortalSession) => PortalSession,
  ): Promise<Lookup> => {
    if (captcha === null) {
      const session = track(PortalSession.fresh(client, ORIGIN, context, "high", cnr));
      const src = captchaImageSrc(await session.text(new URL(BASE), "high:open-session"));
      if (src === null) throw new PortalFailure("High Court portal page layout changed");
      return { kind: "captcha", challenge: await challenge(session, src) };
    }
    const session = track(PortalSession.restore(client, ORIGIN, context, "high", cnr, captcha.session));
    const body = await session.text(new URL("cases_qry/index_qry.php", BASE), "high:fetch-case", {
      form: {
        captcha: captcha.answer,
        cino: cnr,
        appFlag: "web",
        action_code: "fetchStateDistCourtNew",
        caseStatusSearchType: "CNRNumber",
      },
      headers: { "x-requested-with": "XMLHttpRequest", referer: BASE },
    });
    const reply = parseHighReply(body, cnr);
    switch (reply.kind) {
      case "case":
        return { kind: "case", value: reply.value, session };
      case "captcha":
        return { kind: "captcha", challenge: await challenge(session, `securimage/securimage_show.php?${Date.now()}`) };
      case "not_found":
        return reply;
      case "error":
        return portalError(reply.message);
    }
  };

  return {
    courtType: "high",
    origin: ORIGIN,
    async fetchCase(input, captcha, context) {
      const route = checkRoute(input, "high");
      if ("failure" in route) return route.failure;
      return guarded<CaseSnapshot>(context, async (track) => {
        const found = await lookup(route.cnr, captcha, context, track);
        return found.kind === "case" ? { kind: "ok", value: found.value.snapshot } : found;
      });
    },
    async fetchOrderPdf(input, order: Order, captcha, context) {
      const route = checkRoute(input, "high");
      if ("failure" in route) return route.failure;
      return guarded<Uint8Array>(context, async (track) => {
        // Order links are bound to the session that listed them.
        const found = await lookup(route.cnr, captcha, context, track);
        if (found.kind !== "case") return found;
        const link = found.value.links.get(order.orderId);
        if (link === undefined) return { kind: "not_found" };
        const bytes = await found.session.request(found.session.resolve(link, BASE), "high:order-pdf", {
          headers: { referer: BASE },
          limit: MAX_PDF_BYTES,
        });
        return isPdf(bytes) ? { kind: "ok", value: bytes } : portalError("High Court portal returned a non-PDF order");
      });
    },
  };
}
