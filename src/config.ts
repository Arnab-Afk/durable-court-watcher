import { resolve } from "node:path";

export const DEFAULT_MODEL_ID = "deepseek/deepseek-flash";
export const DEFAULT_DAILY_REQUEST_LIMIT = 200;
export const DEFAULT_USER_AGENT =
  "durable-court-watcher/0.1.0 (personal court case status monitor; low-frequency polling; CAPTCHA answered by a human)";
export const DEFAULT_WEBHOOK_SINK_PORT = 8787;

export interface Config {
  readonly modelId: string;
  readonly dailyRequestLimit: number;
  readonly userAgent: string;
  readonly dataDir: string;
  readonly logDir: string;
  readonly webhookSinkPort: number;
}

function read(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function readInt(name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = read(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** Loads non-secret configuration. Secrets are read only through util/secrets.ts. */
export function loadConfig(): Config {
  const userAgent = read("WATCHER_USER_AGENT") ?? DEFAULT_USER_AGENT;
  if (/[\r\n]/.test(userAgent)) throw new Error("WATCHER_USER_AGENT must be a single line");
  return {
    modelId: read("MODEL_ID") ?? DEFAULT_MODEL_ID,
    dailyRequestLimit: readInt("DAILY_REQUEST_LIMIT", DEFAULT_DAILY_REQUEST_LIMIT, 1),
    userAgent,
    dataDir: resolve(read("WATCHER_DATA_DIR") ?? "data"),
    logDir: resolve(read("WATCHER_LOG_DIR") ?? "logs"),
    webhookSinkPort: readInt("WEBHOOK_SINK_PORT", DEFAULT_WEBHOOK_SINK_PORT, 0, 65535),
  };
}
