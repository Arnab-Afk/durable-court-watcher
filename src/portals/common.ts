import type { Context } from "@earendil-works/chord/context";
import { parseRetryAfter } from "../policy/backoff.js";
import { parseCnr } from "../policy/cnr.js";
import type { CourtType } from "../state/docs.js";
import { errorMessage, REDACTED, redact } from "../util/secrets.js";
import { BackoffActiveError, BudgetExhaustedError, type PortalClient } from "./client.js";
import type { PortalResult } from "./types.js";

export const MAX_HTML_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 1024 * 1024;
export const MAX_PDF_BYTES = 50 * 1024 * 1024;

type Cookie = { name: string; value: string; path: string };

export type SessionState = {
  courtType: CourtType;
  cnr: string;
  cookies: Cookie[];
  fields: Record<string, string>;
};

export class PortalFailure extends Error {
  constructor(
    message: string,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "PortalFailure";
  }
}

export function portalError(
  message: string,
  retryAfter: number | null = null,
): Extract<PortalResult<never>, { kind: "error" }> {
  return { kind: "error", message: redact(message), retryAfter };
}

export function checkRoute(cnr: string, courtType: CourtType): { cnr: string } | { failure: PortalResult<never> } {
  const parsed = parseCnr(cnr);
  if (!parsed.ok) return { failure: portalError(`Invalid CNR: ${parsed.reason}`) };
  if (parsed.courtType !== courtType) {
    return { failure: portalError(`CNR routes to ${parsed.courtType}, not ${courtType}`) };
  }
  return { cnr: parsed.cnr };
}

export function isPdf(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-");
}

export function isImage(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 4)).toString("hex");
  return head === "89504e47" || head.startsWith("ffd8ff") || head.startsWith("474946");
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text.replace(/^\ufeff/, "").trim());
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

async function readBytes(response: Response, limit: number): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new PortalFailure("Portal response was too large");
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** One portal session: a cookie jar and form tokens, sent only through PortalClient. */
export class PortalSession {
  readonly state: SessionState;
  private readonly secrets = new Set<string>();

  constructor(
    private readonly client: PortalClient,
    private readonly origin: string,
    private readonly context: Context,
    state: SessionState,
  ) {
    this.state = state;
    for (const cookie of state.cookies) this.remember(cookie.value);
    for (const value of Object.values(state.fields)) this.remember(value);
  }

  static fresh(client: PortalClient, origin: string, context: Context, courtType: CourtType, cnr: string) {
    return new PortalSession(client, origin, context, { courtType, cnr, cookies: [], fields: {} });
  }

  static restore(
    client: PortalClient,
    origin: string,
    context: Context,
    courtType: CourtType,
    cnr: string,
    serialized: string,
  ): PortalSession {
    const parsed = parseJsonObject(serialized) as SessionState | null;
    if (
      parsed === null ||
      parsed.courtType !== courtType ||
      parsed.cnr !== cnr ||
      !Array.isArray(parsed.cookies) ||
      typeof parsed.fields !== "object" ||
      parsed.fields === null
    ) {
      throw new PortalFailure("Stored portal session does not match this case");
    }
    return new PortalSession(client, origin, context, parsed);
  }

  serialize(): string {
    return JSON.stringify(this.state);
  }

  remember(value: string): void {
    if (value.length >= 6) {
      this.secrets.add(value);
      this.secrets.add(encodeURIComponent(value));
    }
  }

  setField(name: string, value: string): void {
    this.state.fields[name] = value;
    this.remember(value);
  }

  scrub(text: string): string {
    let out = redact(text);
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join(REDACTED);
    return out;
  }

  /** Resolves a portal-relative URL and requires it to stay on this portal. */
  resolve(path: string, base = `${this.origin}/`): URL {
    const url = new URL(path, base);
    if (url.origin !== this.origin) throw new PortalFailure("Portal linked to an unexpected host");
    return url;
  }

  private cookieHeader(url: URL): string {
    return this.state.cookies
      .filter((c) => url.pathname.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  private storeCookies(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const [pair = "", ...attrs] = header.split(";");
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      const pathAttr = attrs.map((a) => a.trim()).find((a) => /^path=/i.test(a));
      const path = pathAttr?.slice(5) || "/";
      this.state.cookies = this.state.cookies.filter((c) => !(c.name === name && c.path === path));
      if (value === "" || value === "deleted") continue;
      this.state.cookies.push({ name, value, path });
      this.remember(value);
    }
  }

  async request(
    url: URL,
    reason: string,
    options: { form?: Record<string, string>; headers?: Record<string, string>; limit?: number } = {},
  ): Promise<Uint8Array> {
    const headers: Record<string, string> = { ...options.headers };
    const sameOrigin = url.origin === this.origin;
    if (sameOrigin) {
      const cookie = this.cookieHeader(url);
      if (cookie !== "") headers.cookie = cookie;
    }
    const init: RequestInit = { method: "GET", headers };
    if (options.form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
      headers.origin = this.origin;
      init.method = "POST";
      init.body = new URLSearchParams(options.form).toString();
    }
    const response = await this.client.request(url.href, init, { reason, cnr: this.state.cnr }, this.context);
    if (sameOrigin) this.storeCookies(response);
    if (!response.ok) {
      await response.body?.cancel();
      throw new PortalFailure(
        `Portal returned HTTP ${response.status} for ${reason}`,
        parseRetryAfter(response.headers.get("retry-after"), Date.now()),
      );
    }
    return readBytes(response, options.limit ?? MAX_HTML_BYTES);
  }

  async text(url: URL, reason: string, options: { form?: Record<string, string>; headers?: Record<string, string> } = {}) {
    return Buffer.from(await this.request(url, reason, options)).toString("utf8");
  }

  async image(url: URL, reason: string, referer: string): Promise<Uint8Array> {
    const bytes = await this.request(url, reason, { headers: { referer }, limit: MAX_IMAGE_BYTES });
    if (!isImage(bytes)) throw new PortalFailure("Portal did not return a CAPTCHA image");
    return bytes;
  }
}

/** Runs adapter work, turning failures into scrubbed error results. Gate errors propagate. */
export async function guarded<T>(
  context: Context,
  work: (track: (session: PortalSession) => PortalSession) => Promise<PortalResult<T>>,
): Promise<PortalResult<T>> {
  const sessions: PortalSession[] = [];
  const scrub = (text: string) => sessions.reduce((out, s) => s.scrub(out), redact(text));
  try {
    const result = await work((session) => {
      sessions.push(session);
      return session;
    });
    return result.kind === "error" ? { ...result, message: scrub(result.message) } : result;
  } catch (error) {
    if (error instanceof BudgetExhaustedError || error instanceof BackoffActiveError) throw error;
    if (context.abortSignal?.aborted) throw error;
    const retryAfter = error instanceof PortalFailure ? error.retryAfter : null;
    return { kind: "error", message: scrub(errorMessage(error)).slice(0, 300), retryAfter };
  }
}
