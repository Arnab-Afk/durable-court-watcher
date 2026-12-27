import { createHash } from "node:crypto";

export const BACKOFF_BASE_MS = 15 * 60 * 1000;
export const BACKOFF_CAP_MS = 24 * 60 * 60 * 1000;

/** A stable fraction in [0, 1) derived from a string. */
export function stableFraction(seed: string): number {
  return createHash("sha256").update(seed).digest().readUInt32BE(0) / 2 ** 32;
}

/** Delay after `consecutiveErrors` failures (1-based), with up to 10% deterministic jitter. */
export function backoffDelay(consecutiveErrors: number, seed: string): number {
  if (consecutiveErrors <= 0) return 0;
  const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(consecutiveErrors - 1, 30), BACKOFF_CAP_MS);
  const jitter = Math.floor(base * 0.1 * stableFraction(`${seed}:${consecutiveErrors}`));
  return Math.min(base + jitter, BACKOFF_CAP_MS);
}

export function nextBackoffUntil(now: number, consecutiveErrors: number, seed: string, retryAfter: number | null): number {
  const computed = now + backoffDelay(consecutiveErrors, seed);
  return retryAfter !== null && retryAfter > computed ? retryAfter : computed;
}

/** Parses a Retry-After header into an absolute epoch-millisecond time. */
export function parseRetryAfter(header: string | null, now: number): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return now + Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : date;
}
