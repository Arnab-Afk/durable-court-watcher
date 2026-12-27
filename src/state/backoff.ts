import type { Context } from "@earendil-works/chord/context";
import { nextBackoffUntil } from "../policy/backoff.js";
import type { HostWriter } from "../runtime/host.js";
import { CaseDoc, WatchIndexDoc } from "./docs.js";

export interface BackoffGate {
  /** The time until which requests for this key are held back, or null. */
  blockedUntil(key: string, context: Context): Promise<number | null>;
  recordFailure(key: string, retryAfter: number | null, context: Context): Promise<number>;
  recordSuccess(key: string, context: Context): Promise<void>;
}

interface Entry {
  consecutiveErrors: number;
  backoffUntil: number | null;
}

export function createMemoryBackoffGate(now: () => number = Date.now): BackoffGate {
  const entries = new Map<string, Entry>();
  return {
    async blockedUntil(key) {
      const until = entries.get(key)?.backoffUntil ?? null;
      return until !== null && until > now() ? until : null;
    },
    async recordFailure(key, retryAfter) {
      const consecutiveErrors = (entries.get(key)?.consecutiveErrors ?? 0) + 1;
      const backoffUntil = nextBackoffUntil(now(), consecutiveErrors, key, retryAfter);
      entries.set(key, { consecutiveErrors, backoffUntil });
      return backoffUntil;
    },
    async recordSuccess(key) {
      entries.delete(key);
    },
  };
}

/**
 * Persists backoff on CaseDoc for indexed cases. Keys that are not indexed cases
 * fall back to an in-memory gate for the life of the process.
 */
export function createCaseBackoffGate(writer: HostWriter, now: () => number = Date.now): BackoffGate {
  const fallback = createMemoryBackoffGate(now);

  async function withCase<T>(key: string, context: Context, fn: (state: Entry) => T): Promise<{ value: T } | null> {
    return writer.commit(async (tx) => {
      const index = await tx.doc(WatchIndexDoc);
      if (!Object.hasOwn(index.cases, key)) return null;
      const state = await tx.doc(CaseDoc, key, { cnr: key, courtType: null, now: now() });
      return { value: fn(state) };
    }, context);
  }

  return {
    async blockedUntil(key, context) {
      const found = await withCase(key, context, (s) => s.backoffUntil);
      if (found === null) return fallback.blockedUntil(key, context);
      return found.value !== null && found.value > now() ? found.value : null;
    },
    async recordFailure(key, retryAfter, context) {
      const found = await withCase(key, context, (s) => {
        s.consecutiveErrors += 1;
        s.backoffUntil = nextBackoffUntil(now(), s.consecutiveErrors, key, retryAfter);
        return s.backoffUntil;
      });
      return found === null ? fallback.recordFailure(key, retryAfter, context) : found.value;
    },
    async recordSuccess(key, context) {
      const found = await withCase(key, context, (s) => {
        if (s.consecutiveErrors !== 0) s.consecutiveErrors = 0;
        if (s.backoffUntil !== null) s.backoffUntil = null;
      });
      if (found === null) await fallback.recordSuccess(key, context);
    },
  };
}
