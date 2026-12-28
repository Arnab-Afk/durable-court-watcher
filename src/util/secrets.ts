export const REDACTED = "[redacted]";

export type SecretName = "RESPAN_API_KEY" | "WEBHOOK_URL" | "SEARCH_API_KEY" | "EXA_API_KEY";

const FIXED_SECRETS: readonly SecretName[] = ["RESPAN_API_KEY", "WEBHOOK_URL", "SEARCH_API_KEY", "EXA_API_KEY"];
const SEARCH_SECRET = /^SEARCH_[A-Z0-9_]*(KEY|TOKEN|SECRET)$/;

function secretNames(): string[] {
  const names = new Set<string>(FIXED_SECRETS);
  for (const name of Object.keys(process.env)) {
    if (SEARCH_SECRET.test(name)) names.add(name);
  }
  return [...names];
}

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** Reads a secret from process.env at the point of use. */
export function getSecret(name: SecretName): string | undefined {
  return readEnv(name);
}

export function requireSecret(name: SecretName): string {
  const value = getSecret(name);
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
}

/** Optional search credentials: EXA_API_KEY, SEARCH_API_KEY and any SEARCH_*_KEY, _TOKEN, or _SECRET. */
export function getSearchSecrets(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of secretNames()) {
    if (!name.startsWith("SEARCH_") && name !== "EXA_API_KEY") continue;
    const value = readEnv(name);
    if (value !== undefined) found[name] = value;
  }
  return found;
}

function variants(value: string): string[] {
  const out = new Set<string>([value]);
  const add = (v: string) => {
    if (v.length >= 4 || v === value) out.add(v);
  };
  const encode = (v: string) => {
    const uri = encodeURIComponent(v);
    add(uri);
    add(uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    add(encodeURI(v));
    const form = new URLSearchParams({ v }).toString().slice(2);
    add(form);
    add(form.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    add(JSON.stringify(v).slice(1, -1));
  };
  encode(value);

  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (url && (url.protocol === "http:" || url.protocol === "https:")) {
    add(url.href);
    add(url.href.replace(/\/$/, ""));
    encode(url.href);
    // Webhook URLs often carry their token in the path or query.
    for (const part of [url.username, url.password, ...url.searchParams.values()]) {
      if (part.length >= 8) {
        add(part);
        encode(part);
      }
    }
    for (const segment of url.pathname.split("/")) {
      if (segment.length >= 16) {
        add(segment);
        encode(segment);
      }
    }
  }
  return [...out];
}

/** Every configured secret and its encoded variants, keyed by variable name. */
export function secretVariants(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const name of secretNames()) {
    const value = readEnv(name);
    if (value !== undefined) found.set(name, variants(value));
  }
  return found;
}

function currentVariants(): string[] {
  const all = new Set<string>();
  for (const name of secretNames()) {
    const value = readEnv(name);
    if (value === undefined) continue;
    for (const v of variants(value)) all.add(v);
  }
  return [...all].sort((a, b) => b.length - a.length);
}

function scrubWith(text: string, needles: readonly string[]): string {
  let result = text;
  for (const needle of needles) {
    if (result.includes(needle)) result = result.split(needle).join(REDACTED);
  }
  return result.replace(/\b(Bearer)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
}

export function redact(text: string): string {
  return scrubWith(text, currentVariants());
}

function redactDeep(value: unknown, needles: readonly string[], seen: WeakSet<object>): unknown {
  if (typeof value === "string") return scrubWith(value, needles);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (value instanceof Error) {
      const out: Record<string, unknown> = {
        name: scrubWith(value.name, needles),
        message: scrubWith(value.message, needles),
      };
      if (value.stack) out.stack = scrubWith(value.stack, needles);
      if (value.cause !== undefined) out.cause = redactDeep(value.cause, needles, seen);
      for (const [k, v] of Object.entries(value)) out[scrubWith(k, needles)] = redactDeep(v, needles, seen);
      return out;
    }
    if (value instanceof Date) return value.toISOString();
    if (value instanceof URL) return scrubWith(value.href, needles);
    if (Array.isArray(value)) return value.map((v) => redactDeep(v, needles, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[scrubWith(k, needles)] = redactDeep(v, needles, seen);
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Returns a redacted copy of a structured value. Errors become plain objects. */
export function redactValue(value: unknown): unknown {
  return redactDeep(value, currentVariants(), new WeakSet());
}

export function errorMessage(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

/** A new Error carrying only the redacted message, safe to rethrow. */
export function redactError(error: unknown): Error {
  const safe = new Error(errorMessage(error));
  if (error instanceof Error) {
    safe.name = redact(error.name);
    if (error.stack) safe.stack = redact(error.stack);
  }
  return safe;
}
