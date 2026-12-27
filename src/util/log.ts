import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { redactValue } from "./secrets.js";

const queues = new Map<string, Promise<void>>();

/** Appends one redacted JSON line. Writes to the same file are serialized. */
export function appendJsonl(path: string, record: Record<string, unknown>): Promise<void> {
  const line = `${JSON.stringify(redactValue(record))}\n`;
  const previous = queues.get(path) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, "utf8");
    });
  queues.set(path, next);
  void next.finally(() => {
    if (queues.get(path) === next) queues.delete(path);
  }).catch(() => undefined);
  return next;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  log(level: LogLevel, message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createLogger(write: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): Logger {
  const log = (level: LogLevel, message: string, fields: Record<string, unknown> = {}) => {
    write(JSON.stringify(redactValue({ ...fields, timestamp: new Date().toISOString(), level, message })));
  };
  return {
    log,
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
  };
}
