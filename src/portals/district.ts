import type { Context } from "@earendil-works/chord/context";
import type { Order } from "../state/docs.js";
import { captchaImageSrc, parseCisCase, type CisCase } from "./cis.js";
import type { PortalClient } from "./client.js";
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
import { find, jsCallArgs, parseHtml, textOf, type HtmlNode } from "./html.js";
import type { CaptchaAnswer, CaptchaChallenge, CaseSnapshot, PortalAdapter, PortalResult } from "./types.js";

const ORIGIN = "https://services.ecourts.gov.in";
const BASE = `${ORIGIN}/ecourtindia_v6/`;
const PDF_FIELDS = ["normal_v", "case_val", "court_code", "filename", "appFlag"] as const;

type PdfLink = Record<(typeof PDF_FIELDS)[number], string>;

export type DistrictReply =
  | { kind: "case"; value: CisCase<PdfLink> }
  | { kind: "not_found" }
  | { kind: "captcha"; imageSrc: string | null }
  | { kind: "error"; message: string };

const NOT_FOUND = /does not exist|doesn'?t exist|record not found|no record|not found|invalid cnr/i;

function pdfLink(anchor: HtmlNode): PdfLink | null {
  const args = jsCallArgs(anchor.attrs.onclick ?? anchor.attrs.href ?? "", "displayPdf");
  if (args === null || args.length < 4) return null;
  return Object.fromEntries(PDF_FIELDS.map((name, i) => [name, args[i] ?? ""])) as PdfLink;
}

/** Reads the per-page request headers that the site's ajaxCall sends. */
export function parseDistrictHeaders(script: string): Record<string, string> {
  const start = script.indexOf("function ajaxCall(");
  if (start < 0) return {};
  const body = script.slice(start, start + 4000);
  const value = /var\s+delimeter\s*=\s*["']([^"']+)["']/.exec(body)?.[1];
  const block = /headers\s*:\s*\{([^}]*)\}/.exec(body)?.[1];
  if (value === undefined || block === undefined) return {};
  const headers: Record<string, string> = {};
  for (const match of block.matchAll(/["']([A-Za-z0-9_-]+)["']\s*:\s*delimeter/g)) headers[match[1]!] = value;
  return headers;
}

export function parseDistrictReply(body: string, cnr: string): DistrictReply {
  const reply = parseJsonObject(body);
  if (reply === null) {
    // Some failures arrive as plain text followed by ##### and the next app_token.
    const [text = ""] = body.split("#####");
    if (body.includes("#####") && text.length < 500 && /captcha/i.test(text)) return { kind: "captcha", imageSrc: null };
    return { kind: "error", message: "District portal returned an unexpected response" };
  }
  const error = str(reply.errormsg).trim();
  if (error !== "") {
    const message = textOf(parseHtml(error));
    if (/captcha/i.test(message)) return { kind: "captcha", imageSrc: captchaImageSrc(str(reply.div_captcha)) };
    if (NOT_FOUND.test(message)) return { kind: "not_found" };
    return { kind: "error", message: `District portal: ${message.slice(0, 200)}` };
  }
  const html = str(reply.casetype_list) || str(reply.data_list);
  if (html.trim() === "") {
    if (Object.hasOwn(reply, "casetype_list") || Object.hasOwn(reply, "data_list")) return { kind: "not_found" };
    return { kind: "error", message: "District portal response had no case list" };
  }
  const parsed = parseCisCase(html, cnr, pdfLink);
  if ("error" in parsed) {
    const text = textOf(parseHtml(html));
    if (text.length < 500 && NOT_FOUND.test(text)) return { kind: "not_found" };
    if (text.length < 500 && /captcha/i.test(text)) {
      return { kind: "captcha", imageSrc: captchaImageSrc(str(reply.div_captcha)) };
    }
    return { kind: "error", message: parsed.error };
  }
  return { kind: "case", value: parsed };
}

export function createDistrictAdapter(client: PortalClient): PortalAdapter {
  const endpoint = (path: string) => new URL(`${BASE}?p=${path}`);

  const ajax = async (session: PortalSession, path: string, form: Record<string, string>, reason: string) => {
    const { appToken = "", headers = "{}" } = session.state.fields;
    const extra = JSON.parse(headers) as Record<string, string>;
    for (const value of Object.values(extra)) session.remember(value);
    const body = await session.text(endpoint(path), reason, {
      form: { ...form, ajax_req: "true", app_token: appToken },
      headers: { ...extra, "x-requested-with": "XMLHttpRequest", referer: BASE, accept: "application/json, text/javascript, */*; q=0.01" },
    });
    const token = str(parseJsonObject(body)?.app_token) || (/#####([A-Za-z0-9_-]+)\s*$/.exec(body)?.[1] ?? "");
    if (token !== "") session.setField("appToken", token);
    return body;
  };

  const challenge = async (session: PortalSession, src: string | null): Promise<CaptchaChallenge> => {
    const url = session.resolve(src ?? "vendor/securimage/securimage_show.php", BASE);
    const image = await session.image(url, "district:captcha-image", BASE);
    return { image, prompt: null, session: session.serialize() };
  };

  const open = async (cnr: string, context: Context, track: (s: PortalSession) => PortalSession) => {
    const session = track(PortalSession.fresh(client, ORIGIN, context, "district", cnr));
    const page = parseHtml(await session.text(new URL(BASE), "district:open-session"));
    const token = find(page, (n) => n.tag === "input" && n.attrs.id === "app_token");
    const script = find(page, (n) => n.tag === "script" && /components\.js/.test(n.attrs.src ?? ""));
    if (token === undefined || script === undefined) throw new PortalFailure("District portal page layout changed");
    session.setField("appToken", token.attrs.value ?? "");
    const headers = parseDistrictHeaders(await session.text(session.resolve(script.attrs.src!, BASE), "district:page-script", { headers: { referer: BASE } }));
    if (Object.keys(headers).length === 0) throw new PortalFailure("District portal page script changed");
    for (const value of Object.values(headers)) session.remember(value);
    session.setField("headers", JSON.stringify(headers));
    // The page itself loads its CAPTCHA and first app_token this way.
    const reply = parseJsonObject(await ajax(session, "casestatus/getCaptcha", {}, "district:captcha-init"));
    if (reply === null || str(reply.errormsg) !== "") throw new PortalFailure("District portal did not start a session");
    return challenge(session, captchaImageSrc(str(reply.div_captcha)));
  };

  type Lookup = { kind: "case"; value: CisCase<PdfLink>; session: PortalSession } | Exclude<PortalResult<never>, { kind: "ok" }>;

  const lookup = async (
    cnr: string,
    captcha: CaptchaAnswer | null,
    context: Context,
    track: (s: PortalSession) => PortalSession,
  ): Promise<Lookup> => {
    if (captcha === null) return { kind: "captcha", challenge: await open(cnr, context, track) };
    const session = track(PortalSession.restore(client, ORIGIN, context, "district", cnr, captcha.session));
    const body = await ajax(
      session,
      "cnr_status/searchByCNR/",
      { cino: cnr, fcaptcha_code: captcha.answer },
      "district:fetch-case",
    );
    const reply = parseDistrictReply(body, cnr);
    if (reply.kind === "case") return { kind: "case", value: reply.value, session };
    if (reply.kind === "captcha") return { kind: "captcha", challenge: await challenge(session, reply.imageSrc) };
    if (reply.kind === "not_found") return reply;
    return portalError(reply.message);
  };

  return {
    courtType: "district",
    origin: ORIGIN,
    async fetchCase(input, captcha, context) {
      const route = checkRoute(input, "district");
      if ("failure" in route) return route.failure;
      return guarded<CaseSnapshot>(context, async (track) => {
        const found = await lookup(route.cnr, captcha, context, track);
        return found.kind === "case" ? { kind: "ok", value: found.value.snapshot } : found;
      });
    },
    async fetchOrderPdf(input, order: Order, captcha, context) {
      const route = checkRoute(input, "district");
      if ("failure" in route) return route.failure;
      return guarded<Uint8Array>(context, async (track) => {
        // Order links are bound to the session that listed them.
        const found = await lookup(route.cnr, captcha, context, track);
        if (found.kind !== "case") return found;
        const link = found.value.links.get(order.orderId);
        if (link === undefined) return { kind: "not_found" };
        const reply = parseJsonObject(await ajax(found.session, "home/display_pdf", link, "district:order-link"));
        const path = str(reply?.order);
        if (path === "") return portalError("District portal did not provide the order PDF");
        const bytes = await found.session.request(found.session.resolve(path, BASE), "district:order-pdf", {
          headers: { referer: BASE },
          limit: MAX_PDF_BYTES,
        });
        return isPdf(bytes) ? { kind: "ok", value: bytes } : portalError("District portal returned a non-PDF order");
      });
    },
  };
}
