import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { basename, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ResetEntry } from "@earendil-works/pi-durable";
import { Approval, Captcha } from "./agent/signals.js";
import { orderPdfPath } from "./agent/tools/download-order-pdf.js";
import { auditSecrets } from "./audit-secrets.js";
import { recordCase } from "./commands/add.js";
import { checkWaitId, deliver, type Deliver, type DeliveryResult } from "./commands/deliver.js";
import { loadConfig, loadEnvFile, type Config } from "./config.js";
import { parseCnr } from "./policy/cnr.js";
import { DB_FILE, openWatcher, prepareRun, type OpenWatcher, type OpenWatcherOptions } from "./runtime/harness.js";
import { LockBusyError } from "./runtime/lock.js";
import { runUntilIdle, type RunnerOptions } from "./runtime/runner.js";
import { BudgetDoc, CaseDoc, CheckDoc, WatchIndexDoc, type CaseState, type EffectRecord, type PendingWait } from "./state/docs.js";
import { downloadKey, notifyKey } from "./state/effects.js";
import { listOpenWaits } from "./state/waits.js";
import { errorMessage, getSecret, redact, redactValue } from "./util/secrets.js";
import { istDate } from "./util/time.js";
import { startWebhookSink, type WebhookSink } from "./webhook-sink.js";

const DEFAULT_PORT = 4173;
const MAX_BODY = 16 * 1024;
const MAX_OUTPUT = 200_000;
const SCRIPTS = ["test", "test:crash", "smoke"] as const;
type ScriptName = (typeof SCRIPTS)[number];
const DOCS: Record<string, string> = {
  readme: "README.md",
  writeup: "WRITEUP.md",
  design: "docs/design.md",
  portals: "docs/sdk-and-portals.md",
};
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type TranscriptItem = { role: "user" | "assistant" | "tool" | "call"; name?: string; text: string; error?: boolean };

type Snapshot = {
  cases: Record<string, unknown>[];
  waits: Record<string, unknown>[];
  budget: { used: number; limit: number; total: number };
  nextWakeAt: number | null;
};

type Activity = { id: number; at: number; level: "info" | "error"; text: string };

type Job = {
  id: number;
  name: ScriptName;
  startedAt: number;
  endedAt: number | null;
  code: number | null;
  output: string;
};

export interface UiServerOptions {
  port?: number;
  root?: string;
  config?: Config;
  watcher?: Omit<OpenWatcherOptions, "config" | "readOnly">;
  runner?: Pick<RunnerOptions, "graceMs" | "tickMs">;
}

export interface UiServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

function text(value: unknown, name: string, max = 100): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new HttpError(400, `${name} is required`);
  return value.trim();
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Request body is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new HttpError(400, "Request body must be a JSON object");
}

async function tailJsonl(path: string, limit: number): Promise<{ total: number; items: unknown[] }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { total: 0, items: [] };
    throw error;
  }
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  const items: unknown[] = [];
  for (const line of lines.slice(-limit).reverse()) {
    try {
      items.push(JSON.parse(line));
    } catch {
      // Skip a partially written line.
    }
  }
  return { total: lines.length, items };
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const finish = (open: boolean) => {
      socket.destroy();
      done(open);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

const effects = (records: Record<string, EffectRecord>) =>
  Object.entries(records)
    .map(([key, r]) => ({ key, state: r.state, at: r.at }))
    .sort((a, b) => b.at - a.at);

/** A read-only harness reports no wake time, so derive it from stored schedules. */
function nextCheck(states: Map<string, CaseState>, waits: Snapshot["waits"]): number | null {
  const parked = new Set(waits.map((w) => w.cnr));
  const times = [...states.values()].filter((s) => !parked.has(s.cnr) && s.nextCheckAt !== null).map((s) => s.nextCheckAt!);
  return times.length ? Math.min(...times) : null;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

async function transcript(watcher: OpenWatcher, id: Parameters<OpenWatcher["harness"]["conversation"]>[0]): Promise<TranscriptItem[]> {
  const conversation = await watcher.harness.conversation(id, context);
  if (conversation === undefined) return [];
  const { items } = await conversation.entries({}, 40, undefined, context);
  const out: TranscriptItem[] = [];
  for (const entry of items) {
    if (ResetEntry.is(entry)) break;
    const message = entry.model?.[0];
    if (message === undefined) continue;
    const current: TranscriptItem[] = [];
    if (message.role === "user") current.push({ role: "user", text: contentText(message.content) });
    else if (message.role === "toolResult") {
      current.push({ role: "tool", name: message.toolName, text: contentText(message.content).slice(0, 4000), error: message.isError });
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text" && part.text.trim() !== "") current.push({ role: "assistant", text: part.text });
        if (part.type === "toolCall") current.push({ role: "call", name: part.name, text: JSON.stringify(part.arguments) });
      }
      if (message.errorMessage) current.push({ role: "assistant", text: message.errorMessage, error: true });
    }
    out.unshift(...current);
  }
  return out;
}

export async function startUiServer(options: UiServerOptions = {}): Promise<UiServer> {
  const root = resolve(options.root ?? ".");
  const config = options.config ?? loadConfig();
  const dbPath = join(config.dataDir, DB_FILE);
  const requestLog = join(config.logDir, "requests.jsonl");
  const webhookLog = join(config.logDir, "webhook-events.jsonl");
  const empty = (): Snapshot => ({ cases: [], waits: [], budget: { used: 0, limit: config.dailyRequestLimit, total: 0 }, nextWakeAt: null });

  let cache: Snapshot = empty();
  let locked = false;
  let queue: Promise<unknown> = Promise.resolve();
  let active: { watcher: OpenWatcher; stop: AbortController; startedAt: number; done: Promise<void>; nudged: boolean } | null = null;
  let sink: WebhookSink | null = null;
  let job: Job | null = null;
  let child: ChildProcess | null = null;
  let seq = 0;
  const activity: Activity[] = [];

  const note = (message: string, level: Activity["level"] = "info") => {
    activity.push({ id: ++seq, at: Date.now(), level, text: redact(message) });
    if (activity.length > 200) activity.shift();
  };

  /** Serializes lock acquisition inside this process. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const open = (readOnly: boolean) => openWatcher(context, { ...options.watcher, config, readOnly });

  async function read(watcher: OpenWatcher): Promise<Snapshot> {
    const { harness } = watcher;
    const now = watcher.now();
    const index = await harness.snapshot(WatchIndexDoc, context);
    const budget = await harness.snapshot(BudgetDoc, context);
    const states = new Map<string, CaseState>();
    const cases: Snapshot["cases"] = [];
    for (const [cnr, entry] of Object.entries(index?.cases ?? {})) {
      const state = (await harness.snapshot(CaseDoc, cnr, context)) as CaseState | undefined;
      if (state === undefined) continue;
      states.set(cnr, state);
      const check = entry.conversationId === null ? undefined : await harness.snapshot(CheckDoc, entry.conversationId, context);
      const pending = state.pendingNotify ?? null;
      cases.push({
        cnr,
        courtType: state.courtType,
        status: state.status,
        hasBaseline: state.orderListHash !== null,
        lastHearingDate: state.lastHearingDate,
        nextHearingDate: state.nextHearingDate,
        lastCheckedAt: state.lastCheckedAt,
        nextCheckAt: state.nextCheckAt,
        lastChangeAt: entry.lastChangeAt,
        consecutiveErrors: state.consecutiveErrors,
        backoffUntil: state.backoffUntil,
        orders: [...state.orders].reverse().map((order) => {
          const key = downloadKey(cnr, order.orderId, order.orderDate);
          const record = state.downloadedOrders[key];
          return { ...order, key, download: record?.state ?? null, hasPdf: record !== undefined && existsSync(orderPdfPath(config.dataDir, cnr, key)) };
        }),
        notifications: effects(state.sentNotifications),
        downloads: effects(state.downloadedOrders),
        pendingNotify: pending !== null && !Object.hasOwn(state.sentNotifications, notifyKey(cnr, pending.changeHash)) ? pending.summary : null,
        check: check && check.cnr !== "" ? { cycle: check.cycle, fetched: check.fetched, outcome: check.outcome, summary: check.summary, changed: check.changeHash !== null } : null,
        transcript: entry.conversationId === null ? [] : await transcript(watcher, entry.conversationId),
      });
    }
    const waits: Snapshot["waits"] = [];
    for (const wait of await listOpenWaits(harness, context)) {
      const base = { waitId: wait.waitId, cnr: wait.cnr, type: wait.type, createdAt: wait.createdAt, expiresAt: wait.expiresAt };
      if (wait.type === "captcha") {
        let image: string | null = null;
        if (wait.metadata.imagePath) {
          const name = basename(wait.metadata.imagePath);
          const type = IMAGE_TYPES[extname(name)];
          const bytes = type ? await readFile(join(watcher.sessions.dir, name)).catch(() => null) : null;
          if (bytes) image = `data:${type};base64,${bytes.toString("base64")}`;
        }
        waits.push({ ...base, image, prompt: wait.metadata.prompt, attempt: wait.metadata.attempt });
      } else {
        const { orderId, orderDate } = wait.metadata;
        const title = states.get(wait.cnr)?.orders.find((o) => o.orderId === orderId)?.title ?? "Order";
        waits.push({ ...base, orderId, orderDate, title });
      }
    }
    return {
      cases,
      waits,
      budget: {
        used: budget?.windowDateIST === istDate(now) ? budget.usedToday : 0,
        limit: config.dailyRequestLimit,
        total: budget?.totalRequests ?? 0,
      },
      nextWakeAt: harness.wake().at ?? nextCheck(states, waits),
    };
  }

  async function refresh(): Promise<void> {
    await serial(async () => {
      if (active !== null) {
        cache = await read(active.watcher).catch(() => cache);
        return;
      }
      if (!existsSync(dbPath)) {
        cache = empty();
        return;
      }
      let watcher: OpenWatcher;
      try {
        watcher = await open(true);
      } catch (error) {
        if (!(error instanceof LockBusyError)) throw error;
        locked = true;
        return;
      }
      locked = false;
      try {
        cache = await read(watcher);
      } finally {
        await watcher.close(context);
      }
    });
  }

  /** Must be called inside `serial`. */
  function startRun(watcher: OpenWatcher): void {
    const stop = new AbortController();
    const run = { watcher, stop, startedAt: Date.now(), done: Promise.resolve(), nudged: false };
    active = run;
    run.done = (async () => {
      for (;;) {
        run.nudged = false;
        let failed = false;
        try {
          await runUntilIdle(watcher, context, { ...options.runner, interrupt: stop.signal, write: (line) => note(line) });
        } catch (error) {
          failed = true;
          note(`Run failed: ${errorMessage(error)}`, "error");
        }
        const again = await serial(async () => {
          // A response delivered while the runner was winding down still needs processing.
          if (run.nudged && !failed && !stop.signal.aborted) return true;
          cache = await read(watcher).catch(() => cache);
          active = null;
          await watcher.close(context).catch((error: unknown) => note(errorMessage(error), "error"));
          return false;
        });
        if (!again) return;
      }
    })();
  }

  async function openForWrite(): Promise<OpenWatcher> {
    try {
      return await open(false);
    } catch (error) {
      if (error instanceof LockBusyError) throw new HttpError(409, "Another watcher command is running. Try again when it finishes.");
      throw error;
    }
  }

  function requireModel(): void {
    if (options.watcher?.models === undefined && getSecret("RESPAN_API_KEY") === undefined) {
      throw new HttpError(400, "RESPAN_API_KEY is not set. Add it to .env and restart the server.");
    }
  }

  async function send(command: string, waitId: string, type: PendingWait["type"], fn: Deliver): Promise<DeliveryResult> {
    requireModel();
    checkWaitId(waitId);
    return serial(async () => {
      if (active !== null) {
        if (active.stop.signal.aborted) throw new HttpError(409, "The current run is stopping. Try again in a moment.");
        const result = await deliver(active.watcher, waitId, type, fn, context);
        note(`${command} ${result}`);
        active.nudged = true;
        active.watcher.harness.resume();
        active.watcher.wakeSignal.notify();
        return result;
      }
      const watcher = await openForWrite();
      let result: DeliveryResult;
      try {
        await prepareRun(watcher, context);
        result = await deliver(watcher, waitId, type, fn, context);
        note(`${command} ${result}`);
        if (result === "missing" || result === "wrong_type" || result === "invalid") {
          await watcher.close(context);
          return result;
        }
        cache = await read(watcher);
      } catch (error) {
        await watcher.close(context);
        throw error;
      }
      startRun(watcher);
      return result;
    });
  }

  function startJob(name: ScriptName): Job {
    if (child !== null) throw new HttpError(409, `${job?.name} is still running`);
    const current: Job = { id: ++seq, name, startedAt: Date.now(), endedAt: null, code: null, output: "" };
    const npm = process.env.npm_execpath;
    const env = { ...process.env, NO_COLOR: "1" };
    const proc =
      npm && /\.c?js$/.test(npm)
        ? spawn(process.execPath, [npm, "run", name], { cwd: root, env })
        : spawn(`npm run ${name}`, { cwd: root, shell: true, env });
    const append = (chunk: Buffer) => {
      current.output = (current.output + redact(chunk.toString("utf8").replace(/\x1b\[[0-9;]*m/g, ""))).slice(-MAX_OUTPUT);
    };
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    const end = (code: number) => {
      if (current.endedAt !== null) return;
      current.endedAt = Date.now();
      current.code = code;
      child = null;
      note(`npm run ${name} exited with code ${code}`, code === 0 ? "info" : "error");
    };
    proc.once("error", (error) => {
      current.output += errorMessage(error);
      end(1);
    });
    proc.once("close", (code) => end(code ?? 1));
    job = current;
    child = proc;
    note(`Started npm run ${name}`);
    return current;
  }

  async function sinkStatus() {
    if (sink !== null) return { state: "running", port: sink.port };
    return { state: (await portOpen(config.webhookSinkPort)) ? "external" : "stopped", port: config.webhookSinkPort };
  }

  const shown = (path: string) => relative(root, path).replaceAll("\\", "/");

  async function post(path: string, body: Record<string, unknown>): Promise<unknown> {
    switch (path) {
      case "/api/cases": {
        const parsed = parseCnr(text(body.cnr, "CNR", 32));
        if (!parsed.ok) throw new HttpError(400, parsed.reason);
        return serial(async () => {
          if (active !== null) throw new HttpError(409, "Wait for the current run to finish before adding a case");
          const watcher = await openForWrite();
          try {
            const result = await recordCase(watcher, parsed.cnr, context);
            note(result.kind === "added" ? `Watching ${result.cnr} (${result.courtType})` : `Already watching ${result.cnr}`);
            cache = await read(watcher);
            return result;
          } finally {
            await watcher.close(context);
          }
        });
      }
      case "/api/run":
        requireModel();
        await serial(async () => {
          if (active !== null) throw new HttpError(409, "A run is already in progress");
          const watcher = await openForWrite();
          note("Run started");
          startRun(watcher);
        });
        return { started: true };
      case "/api/stop":
        active?.stop.abort();
        note("Stop requested");
        return { stopping: active !== null };
      case "/api/signal": {
        const answer = text(body.answer, "CAPTCHA answer", 32);
        const result = await send("signal", text(body.waitId, "waitId"), "captcha", (tx, wait) =>
          tx.signal(wait.taskId, Captcha, wait.signalKey, { answer }),
        );
        return { result };
      }
      case "/api/approve": {
        if (typeof body.allow !== "boolean") throw new HttpError(400, "allow must be true or false");
        const allow = body.allow;
        const result = await send("approve", text(body.waitId, "waitId"), "download_approval", (tx, wait) =>
          tx.signal(wait.taskId, Approval, wait.signalKey, { allow }),
        );
        return { result };
      }
      case "/api/sink":
        if (body.on === true && sink === null) {
          try {
            sink = await startWebhookSink({ port: config.webhookSinkPort, logPath: webhookLog });
          } catch (error) {
            throw new HttpError(409, `Could not start the webhook sink: ${errorMessage(error)}`);
          }
          note(`Webhook sink listening on port ${sink.port}`);
        } else if (body.on === false && sink !== null) {
          await sink.close();
          sink = null;
          note("Webhook sink stopped");
        }
        return sinkStatus();
      case "/api/audit": {
        await serial(() => Promise.resolve());
        try {
          const result = await auditSecrets({
            dbPath,
            requestLog,
            webhookLog,
            sessionsDir: join(config.dataDir, "sessions"),
            artifactsDir: join(root, "artifacts"),
          });
          note(result.leaked.length ? `Secret audit failed: ${result.leaked.join(", ")}` : "Secret audit passed", result.leaked.length ? "error" : "info");
          return { ...result, files: result.files.map(shown) };
        } catch (error) {
          throw new HttpError(400, errorMessage(error));
        }
      }
      case "/api/jobs": {
        const name = SCRIPTS.find((s) => s === body.name);
        if (name === undefined) throw new HttpError(400, "Unknown script");
        return startJob(name);
      }
      default:
        throw new HttpError(404, "Not found");
    }
  }

  let port = 0;
  const hosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(redactValue(value)));

    // Blocks DNS rebinding and cross-site requests from other pages.
    if (!hosts().includes(req.headers.host ?? "")) throw new HttpError(403, "Host not allowed");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const path = url.pathname;

    if (req.method === "POST") {
      const origin = req.headers.origin;
      if (req.headers["x-watcher-ui"] !== "1" || (origin !== undefined && !hosts().some((h) => origin === `http://${h}`))) {
        throw new HttpError(403, "Cross-site request refused");
      }
      json(200, await post(path, await readJson(req)));
      return;
    }
    if (req.method !== "GET") throw new HttpError(405, "Method not allowed");

    if (path === "/" || path === "/index.html") {
      const nonce = randomBytes(16).toString("base64");
      const html = (await readFile(join(root, "ui", "index.html"), "utf8")).replaceAll("__NONCE__", nonce);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      }).end(html);
      return;
    }
    if (path === "/api/state") {
      if (url.searchParams.get("cached") !== "1" || active !== null) await refresh();
      json(200, {
        ...cache,
        now: Date.now(),
        locked,
        run: active === null ? null : { startedAt: active.startedAt, stopping: active.stop.signal.aborted },
        activity,
        sink: await sinkStatus(),
        job,
        config: {
          modelId: config.modelId,
          searchProvider: config.searchProvider,
          dataDir: shown(config.dataDir),
          logDir: shown(config.logDir),
          secrets: {
            RESPAN_API_KEY: getSecret("RESPAN_API_KEY") !== undefined,
            WEBHOOK_URL: getSecret("WEBHOOK_URL") !== undefined,
            EXA_API_KEY: getSecret("EXA_API_KEY") !== undefined,
          },
        },
      });
      return;
    }
    if (path === "/api/logs") {
      json(200, { requests: await tailJsonl(requestLog, 500), events: await tailJsonl(webhookLog, 200) });
      return;
    }
    if (path === "/api/docs") {
      const name = url.searchParams.get("name") ?? "";
      const file = Object.hasOwn(DOCS, name) ? DOCS[name] : undefined;
      if (file === undefined) throw new HttpError(404, "Unknown document");
      json(200, { file, text: await readFile(join(root, file), "utf8") });
      return;
    }
    const pdf = /^\/api\/pdf\/([A-Z]{4}\d{12})\/([0-9a-f]{64})$/.exec(path);
    if (pdf) {
      const bytes = await readFile(orderPdfPath(config.dataDir, pdf[1]!, pdf[2]!)).catch(() => null);
      if (bytes === null) throw new HttpError(404, "PDF not found");
      res.writeHead(200, { "content-type": "application/pdf", "content-disposition": `inline; filename="${pdf[1]}-${pdf[2]!.slice(0, 8)}.pdf"` }).end(bytes);
      return;
    }
    throw new HttpError(404, "Not found");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      const status = error instanceof HttpError ? error.status : 500;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: errorMessage(error) }));
    });
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(options.port ?? DEFAULT_PORT, "127.0.0.1", () => {
      server.off("error", fail);
      ok();
    });
  });
  port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      const closed = new Promise<void>((ok) => server.close(() => ok()));
      server.closeAllConnections();
      await closed;
      await queue;
      if (active !== null) {
        active.stop.abort();
        await active.done;
      }
      child?.kill();
      await sink?.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  (async () => {
    loadEnvFile();
    const at = process.argv.indexOf("--port");
    const port = at >= 0 ? Number(process.argv[at + 1]) : DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be between 0 and 65535");
    const ui = await startUiServer({ port });
    console.log(`Court watcher UI at ${ui.url}`);
    process.once("SIGINT", () => void ui.close().then(() => process.exit(0)));
  })().catch((error: unknown) => {
    console.error(`UI server failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
