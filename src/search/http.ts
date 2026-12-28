import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../config.js";
import type { BudgetGate } from "../state/budget.js";
import { appendJsonl } from "../util/log.js";
import { redactError } from "../util/secrets.js";

export interface SearchHttpOptions {
  readonly fetch?: typeof fetch;
  readonly userAgent?: string;
  readonly logPath?: string;
  readonly timeoutMs?: number;
  readonly budget?: BudgetGate;
}

export interface SearchHttp {
  post(
    url: string,
    body: unknown,
    options: { headers?: Record<string, string>; reason: string; signal?: AbortSignal | undefined },
  ): Promise<Response>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

export function createSearchHttp(options: SearchHttpOptions = {}): SearchHttp {
  const doFetch = options.fetch ?? fetch;
  const userAgent = options.userAgent ?? loadConfig().userAgent;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return {
    async post(url, body, request) {
      if (options.budget !== undefined && !(await options.budget.reserve(BACKGROUND_CONTEXT))) {
        throw new Error("Daily request budget exhausted");
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      const entry = { timestamp: new Date().toISOString(), url, method: "POST", reason: request.reason, cnr: null };
      try {
        const response = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...request.headers, "user-agent": userAgent },
          body: JSON.stringify(body),
          // Never forward credentials to another location.
          redirect: "error",
          signal,
        });
        if (options.logPath) await appendJsonl(options.logPath, { ...entry, status: response.status });
        return response;
      } catch (error) {
        const clean = redactError(error);
        if (options.logPath) await appendJsonl(options.logPath, { ...entry, status: null, error: clean.message });
        throw clean;
      }
    },
  };
}

export async function readText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("Search response was too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function httpError(provider: string, response: Response): Promise<Error> {
  const detail = (await readText(response).catch(() => "")).trim();
  return new Error(`${provider} search failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
}
