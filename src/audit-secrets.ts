import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, loadEnvFile } from "./config.js";
import { DB_FILE } from "./runtime/harness.js";
import { errorMessage, secretVariants } from "./util/secrets.js";

export interface AuditResult {
  readonly files: readonly string[];
  readonly checked: readonly string[];
  /** Expected secrets that are not set, so their values could not be searched for. */
  readonly unset: readonly string[];
  readonly leaked: readonly string[];
}

const EXPECTED = ["RESPAN_API_KEY", "WEBHOOK_URL", "EXA_API_KEY"];
const COOKIE_LABEL = "portal session cookie";

/** Session files are deleted after use, so known cookie names are matched by pattern as well. */
const COOKIE_PATTERNS = [
  /(?:HCSERVICES_SESSID|SERVICES_SESSID|PHPSESSID|JSESSION(?:ID)?)(?:=|%3[dD])(?!\[redacted\]|%5[bB]redacted)[A-Za-z0-9%._~+/=-]{6,}/,
  /(?:HCSERVICES_SESSID|SERVICES_SESSID|PHPSESSID|JSESSION(?:ID)?)\\*"\s*,\s*\\*"value\\*"\s*:\s*\\*"[^"\\[]{6,}/,
];

function needlesFor(value: string): Buffer[] {
  const variants = new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]);
  const out: Buffer[] = [];
  for (const variant of variants) {
    out.push(Buffer.from(variant, "utf8"), Buffer.from(variant, "utf16le"));
  }
  return out;
}

function contains(bytes: Buffer, value: string): boolean {
  return needlesFor(value).some((needle) => needle.length > 0 && bytes.includes(needle));
}

/** Cookie values stored only in session files, so a leak into durable output can be detected. */
export async function sessionCookieValues(sessionsDir: string): Promise<string[]> {
  const values = new Set<string>();
  let names: string[] = [];
  try {
    names = await readdir(sessionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(await readFile(join(sessionsDir, name), "utf8")) as { session?: unknown };
      if (typeof parsed.session !== "string") continue;
      const session = JSON.parse(parsed.session) as { cookies?: { value?: unknown }[] };
      for (const cookie of session.cookies ?? []) {
        if (typeof cookie.value === "string" && cookie.value.length >= 6) values.add(cookie.value);
      }
    } catch {
      // A torn session file is ignored; the audit only needs values that are present.
    }
  }
  return [...values];
}

async function sqliteFiles(dbPath: string): Promise<string[]> {
  const dir = dirname(dbPath);
  const base = basename(dbPath);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Storage file ${base} was not found`);
    throw error;
  }
  const files = names.filter((name) => name === base || name.startsWith(`${base}-`)).map((name) => join(dir, name));
  if (!files.some((path) => basename(path) === base)) throw new Error(`Storage file ${base} was not found`);
  return files;
}

async function artifactFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function auditSecrets(options: {
  dbPath: string;
  requestLog: string;
  webhookLog: string;
  sessionsDir: string;
  /** Saved copies to scan as well. With copies present, the live database may be absent. */
  artifactsDir?: string;
}): Promise<AuditResult> {
  const artifacts = options.artifactsDir === undefined ? [] : await artifactFiles(options.artifactsDir);
  const live = artifacts.length > 0 && !existsSync(options.dbPath) ? [] : await sqliteFiles(options.dbPath);
  const candidates = [...live, options.requestLog, options.webhookLog, ...artifacts];
  const files: string[] = [];
  const secrets = secretVariants();
  const cookies = await sessionCookieValues(options.sessionsDir);
  const leaked = new Set<string>();

  for (const path of candidates) {
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    files.push(path);
    for (const [name, variants] of secrets) {
      if (variants.some((variant) => contains(bytes, variant))) leaked.add(name);
    }
    const text = bytes.toString("latin1");
    if (cookies.some((cookie) => contains(bytes, cookie)) || COOKIE_PATTERNS.some((p) => p.test(text))) {
      leaked.add(COOKIE_LABEL);
    }
  }

  return {
    files,
    checked: [...secrets.keys(), COOKIE_LABEL],
    unset: EXPECTED.filter((name) => !secrets.has(name)),
    leaked: [...leaked],
  };
}

async function main(): Promise<number> {
  loadEnvFile();
  const config = loadConfig();
  const result = await auditSecrets({
    dbPath: join(config.dataDir, DB_FILE),
    requestLog: join(config.logDir, "requests.jsonl"),
    webhookLog: join(config.logDir, "webhook-events.jsonl"),
    sessionsDir: join(config.dataDir, "sessions"),
    artifactsDir: resolve("artifacts"),
  });
  console.log(`Scanned: ${result.files.map((file) => relative(process.cwd(), file).replaceAll("\\", "/")).join(", ")}`);
  if (result.unset.length > 0) console.log(`Not set, skipped: ${result.unset.join(", ")}`);
  if (result.leaked.length > 0) {
    console.error(`FAIL: found ${result.leaked.join(", ")}`);
    return 1;
  }
  console.log(`PASS: none of ${result.checked.join(", ")} found`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Secret audit failed: ${errorMessage(error)}`);
      process.exitCode = 1;
    },
  );
}
