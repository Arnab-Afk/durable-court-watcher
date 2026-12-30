import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { appendJsonl, createLogger } from "./util/log.js";
import { errorMessage } from "./util/secrets.js";

export const WEBHOOK_EVENT_TYPES = ["notify", "download"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

const MAX_BODY_BYTES = 1024 * 1024;

export interface WebhookEventLog {
  timestamp: string;
  idempotencyKey: string;
  type: WebhookEventType;
  duplicate: boolean;
  event: Record<string, unknown>;
}

export interface WebhookSinkOptions {
  readonly port?: number;
  /** Bind address. Defaults to loopback; containers need 0.0.0.0. */
  readonly host?: string;
  readonly logPath: string;
}

export interface WebhookSink {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

async function loadSeenKeys(logPath: string): Promise<Set<string>> {
  const seen = new Set<string>();
  let text: string;
  try {
    text = await readFile(logPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return seen;
    throw error;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const key = (JSON.parse(line) as Partial<WebhookEventLog>).idempotencyKey;
      if (typeof key === "string") seen.add(key);
    } catch {
      // Skip a torn line left by a crash.
    }
  }
  return seen;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseEvent(body: string): { type: WebhookEventType; event: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const event = parsed as Record<string, unknown>;
  const type = event.type;
  if (!WEBHOOK_EVENT_TYPES.includes(type as WebhookEventType)) {
    throw new HttpError(400, `type must be one of: ${WEBHOOK_EVENT_TYPES.join(", ")}`);
  }
  return { type: type as WebhookEventType, event };
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export async function startWebhookSink({ port = 8787, host = "127.0.0.1", logPath }: WebhookSinkOptions): Promise<WebhookSink> {
  const seen = await loadSeenKeys(logPath);
  let queue: Promise<unknown> = Promise.resolve();

  function record(idempotencyKey: string, type: WebhookEventType, event: Record<string, unknown>): Promise<boolean> {
    const task = queue.then(async () => {
      const duplicate = seen.has(idempotencyKey);
      const entry: WebhookEventLog = { timestamp: new Date().toISOString(), idempotencyKey, type, duplicate, event };
      await appendJsonl(logPath, { ...entry });
      seen.add(idempotencyKey);
      return duplicate;
    });
    queue = task.catch(() => undefined);
    return task;
  }

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path !== "/events") return reply(res, 404, { error: "Not found" });
      if (req.method !== "POST") return reply(res, 405, { error: "Use POST" });
      const header = req.headers["x-idempotency-key"];
      const key = typeof header === "string" ? header.trim() : "";
      if (!key) return reply(res, 400, { error: "X-Idempotency-Key header is required" });
      const { type, event } = parseEvent(await readBody(req));
      const duplicate = await record(key, type, event);
      reply(res, duplicate ? 200 : 201, { ok: true, duplicate });
    })().catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (!res.headersSent) reply(res, status, { error: errorMessage(error) });
      else res.end();
    });
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      ok();
    });
  });
  const bound = (server.address() as AddressInfo).port;
  return {
    port: bound,
    url: `http://127.0.0.1:${bound}/events`,
    close: () =>
      new Promise<void>((ok, fail) => {
        server.close((error) => (error ? fail(error) : ok()));
        server.closeAllConnections();
      }),
  };
}

function cliPort(argv: readonly string[]): number | undefined {
  const index = argv.indexOf("--port");
  const inline = argv.find((a) => a.startsWith("--port="));
  const raw = inline?.slice("--port=".length) ?? (index >= 0 ? argv[index + 1] : undefined);
  if (raw === undefined) {
    if (index >= 0) throw new Error("--port needs a value");
    return undefined;
  }
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port > 65535) throw new Error("--port must be an integer between 0 and 65535");
  return port;
}

async function main() {
  const logger = createLogger();
  const config = loadConfig();
  const logPath = join(config.logDir, "webhook-events.jsonl");
  const host = process.env.WEBHOOK_SINK_HOST?.trim() || "127.0.0.1";
  const sink = await startWebhookSink({ port: cliPort(process.argv.slice(2)) ?? config.webhookSinkPort, host, logPath });
  logger.info("webhook sink listening", { url: sink.url, logPath });
  const stop = () => void sink.close().then(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exit(1);
  });
}
