import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import { DEFAULT_USER_AGENT } from "../config.js";
import { parseRetryAfter } from "../policy/backoff.js";
import type { BackoffGate } from "../state/backoff.js";
import type { BudgetGate } from "../state/budget.js";
import { appendJsonl } from "../util/log.js";
import { errorMessage, redact, redactError } from "../util/secrets.js";

export const OFFICIAL_PORTAL_HOSTS = ["www.sci.gov.in", "hcservices.ecourts.gov.in", "services.ecourts.gov.in"] as const;

export interface RequestMeta {
  readonly reason: string;
  readonly cnr: string | null;
}

export interface PortalClient {
  request(url: string, init: RequestInit, meta: RequestMeta, context: Context): Promise<Response>;
}

export interface RequestLogEntry {
  timestamp: string;
  url: string;
  status: number | null;
  reason: string;
  cnr: string | null;
  error?: string;
}

export class BudgetExhaustedError extends Error {
  constructor() {
    super("Daily request budget exhausted");
    this.name = "BudgetExhaustedError";
  }
}

export class BackoffActiveError extends Error {
  constructor(readonly until: number) {
    super(`Request held back by backoff until ${new Date(until).toISOString()}`);
    this.name = "BackoffActiveError";
  }
}

export class HostNotAllowedError extends Error {
  constructor(host: string) {
    super(`Host ${redact(host)} is not allowed`);
    this.name = "HostNotAllowedError";
  }
}

export interface HttpClientOptions {
  readonly budget: BudgetGate;
  readonly backoff: BackoffGate;
  readonly logPath: string;
  readonly userAgent?: string;
  readonly allowedHosts?: readonly string[];
  readonly minIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function isFailure(status: number): boolean {
  return status === 403 || status === 408 || status === 429 || status >= 500;
}

export function createHttpClient(options: HttpClientOptions): PortalClient {
  const {
    budget,
    backoff,
    logPath,
    userAgent = DEFAULT_USER_AGENT,
    allowedHosts = OFFICIAL_PORTAL_HOSTS,
    minIntervalMs = 3_000,
    timeoutMs = 30_000,
    maxRedirects = 5,
    fetch: doFetch = globalThis.fetch,
    now = Date.now,
  } = options;
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const hostQueues = new Map<string, Promise<void>>();
  const lastRequestAt = new Map<string, number>();
  const pausedHosts = new Map<string, number>();

  function checkUrl(raw: string | URL): URL {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new HostNotAllowedError(url.protocol);
    if (!allowed.has(url.host.toLowerCase())) throw new HostNotAllowedError(url.host);
    return url;
  }

  /** Runs one request per host at a time, spaced by minIntervalMs. */
  async function onHost<T>(host: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    const previous = hostQueues.get(host) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = previous.then(() => mine);
    hostQueues.set(host, tail);
    await previous;
    try {
      const last = lastRequestAt.get(host);
      if (last !== undefined && minIntervalMs > 0) {
        const wait = last + minIntervalMs - now();
        if (wait > 0) await delay(wait, undefined, { signal });
      }
      return await fn();
    } finally {
      release();
      if (hostQueues.get(host) === tail) hostQueues.delete(host);
    }
  }

  async function log(entry: RequestLogEntry) {
    await appendJsonl(logPath, { ...entry });
  }

  async function hop(url: URL, init: RequestInit, meta: RequestMeta, context: Context): Promise<Response> {
    const host = url.host.toLowerCase();
    const key = meta.cnr ?? `host:${host}`;
    return onHost(host, context.abortSignal, async () => {
      context.abortSignal?.throwIfAborted();
      const pausedUntil = pausedHosts.get(host);
      if (pausedUntil !== undefined) throw new BackoffActiveError(pausedUntil);
      const until = await backoff.blockedUntil(key, context);
      if (until !== null) throw new BackoffActiveError(until);
      if (!(await budget.reserve(context))) throw new BudgetExhaustedError();

      const headers = new Headers(init.headers);
      headers.set("user-agent", userAgent);
      const signals = [AbortSignal.timeout(timeoutMs)];
      if (context.abortSignal) signals.push(context.abortSignal);
      if (init.signal) signals.push(init.signal);

      const startedAt = now();
      lastRequestAt.set(host, startedAt);
      const base = { timestamp: new Date(startedAt).toISOString(), url: url.href, reason: meta.reason, cnr: meta.cnr };

      let response: Response;
      try {
        response = await doFetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.any(signals) });
      } catch (error) {
        await log({ ...base, status: null, error: errorMessage(error) });
        if (!context.abortSignal?.aborted && !init.signal?.aborted) await backoff.recordFailure(key, null, context);
        throw redactError(error);
      }
      await log({ ...base, status: response.status });

      if (isFailure(response.status)) {
        const retryAt = await backoff.recordFailure(key, parseRetryAfter(response.headers.get("retry-after"), now()), context);
        if (response.status === 403 || response.status === 429) pausedHosts.set(host, retryAt);
      }
      return response;
    });
  }

  return {
    async request(rawUrl, init, meta, context) {
      let url = checkUrl(rawUrl);
      let current: RequestInit = { ...init };
      for (let redirects = 0; ; redirects++) {
        const response = await hop(url, current, meta, context);
        const location = response.headers.get("location");
        if (!REDIRECTS.has(response.status) || location === null) return response;
        await response.body?.cancel();
        if (redirects >= maxRedirects) throw new Error(`Too many redirects for ${redact(url.href)}`);
        const next = checkUrl(new URL(location, url));
        if (next.origin !== url.origin) {
          const headers = new Headers(current.headers);
          headers.delete("cookie");
          headers.delete("authorization");
          current = { ...current, headers };
        }
        url = next;
        const method = (current.method ?? "GET").toUpperCase();
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          const headers = new Headers(current.headers);
          headers.delete("content-type");
          current = { ...current, method: "GET", body: null, headers };
        }
      }
    },
  };
}
