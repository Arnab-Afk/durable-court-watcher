import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  configure,
  GenerationTask,
  Harness,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type HarnessSettings,
  type ModelRef,
  type Report,
  type Wake,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWatcherRegistry, type WatcherExtensionOptions } from "../agent/extension.js";
import { loadConfig, type Config } from "../config.js";
import { createRespanModels, createRespanProvider, RESPAN_PROVIDER_ID } from "../model/respan.js";
import { createSessionStore, type SessionStore } from "../portals/sessions.js";
import { createBudgetGate } from "../state/budget.js";
import { BudgetDoc, WatchIndexDoc, type PendingWait } from "../state/docs.js";
import { CAPTCHA_WAIT_MS, getWait, listOpenWaits, resolveWait } from "../state/waits.js";
import { createLogger } from "../util/log.js";
import { errorMessage, redactValue } from "../util/secrets.js";
import { formatIst } from "../util/time.js";
import { createBindableWriter, type BindableWriter } from "./host.js";
import { acquireLock } from "./lock.js";

export const DB_FILE = "watcher.sqlite";
export const LOCK_FILE = "watcher.lock.sqlite";

export interface WakeSignal {
  notify(): void;
  /** Resolves on the next wake notification, or after `ms`. */
  wait(ms: number): Promise<void>;
}

export function createWakeSignal(): WakeSignal {
  let pending = false;
  let waiter: (() => void) | undefined;
  return {
    notify() {
      if (waiter !== undefined) waiter();
      else pending = true;
    },
    wait(ms) {
      if (pending) {
        pending = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          if (waiter === done) waiter = undefined;
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, ms));
        waiter = done;
      });
    },
  };
}

export interface OpenWatcherOptions {
  readonly readOnly?: boolean;
  readonly config?: Config;
  /** Test seams. Production always uses the Respan provider and the official portals. */
  readonly models?: { models: MutableModels; model: ModelRef };
  readonly portals?: WatcherExtensionOptions["portals"];
  readonly now?: () => number;
  readonly onReport?: (report: Report) => void;
}

export interface OpenWatcher {
  readonly harness: Harness;
  readonly config: Config;
  readonly sessions: SessionStore;
  readonly writer: BindableWriter;
  readonly models: MutableModels;
  readonly model: ModelRef;
  readonly wakeSignal: WakeSignal;
  readonly now: () => number;
  close(context: Context): Promise<void>;
}

const logger = createLogger();

function logReport(report: Report): void {
  const { error, ...info } = report;
  logger.warn("harness report", { ...(redactValue(info) as Record<string, unknown>), error: errorMessage(error) });
}

function checkpointModel(checkpoint: unknown): ModelRef | undefined {
  if (typeof checkpoint !== "object" || checkpoint === null) return undefined;
  const value = checkpoint as { model?: Partial<ModelRef>; poll?: { model?: Partial<ModelRef> } };
  const ref = value.model ?? value.poll?.model;
  if (ref === undefined || typeof ref.modelId !== "string" || typeof ref.provider !== "string") return undefined;
  return { provider: ref.provider, modelId: ref.modelId };
}

/**
 * Points every stored conversation at the current model and keeps any model a live
 * generation checkpoint still names available to the provider.
 */
export async function reconcileModels(
  harness: Harness,
  models: MutableModels,
  model: ModelRef,
  context: Context,
): Promise<void> {
  const ids = new Set<string>([model.modelId]);
  for (const { record } of (await harness.inspect(context)).tasks) {
    if (record.kind !== GenerationTask.definition.name) continue;
    const ref = checkpointModel(record.state.checkpoint);
    if (ref !== undefined && ref.provider === RESPAN_PROVIDER_ID) ids.add(ref.modelId);
  }
  if (model.provider === RESPAN_PROVIDER_ID) models.setProvider(createRespanProvider([...ids]));

  const index = await harness.snapshot(WatchIndexDoc, context);
  const conversations: ConversationId[] = [ROOT_CONVERSATION_ID];
  for (const entry of Object.values(index?.cases ?? {})) {
    if (entry.conversationId !== null) conversations.push(entry.conversationId);
  }
  const stale: ConversationId[] = [];
  for (const id of conversations) {
    const agent = await harness.snapshot(AgentDoc, id, context);
    if (agent === undefined) continue;
    if (agent.model?.provider !== model.provider || agent.model.modelId !== model.modelId) stale.push(id);
  }
  if (stale.length === 0) return;
  await harness.commit(async (tx) => {
    for (const id of stale) await configure(tx, id, { model });
  }, context);
}

/** Resolves open waits whose task has already ended. Run before `resume()`. */
export async function resolveOrphanWaits(watcher: OpenWatcher, context: Context): Promise<number> {
  const { harness, sessions } = watcher;
  const index = await harness.snapshot(WatchIndexDoc, context);
  const waits = await listOpenWaits(harness, context);
  const live = new Set(waits.map((wait) => wait.waitId));

  const dangling = Object.keys(index?.openWaits ?? {}).filter((id) => !live.has(id));
  const staleApprovals = Object.entries(index?.approvalsByKey ?? {}).filter(([, id]) => !live.has(id));
  if (dangling.length > 0) {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WatchIndexDoc);
      for (const id of dangling) delete doc.openWaits[id];
    }, context);
  }
  // An approval that was delivered but not yet consumed is resolved and still owns its key.
  for (const [key, waitId] of staleApprovals) {
    const wait = await getWait(harness, waitId, context);
    if (wait !== null && !(await ended(harness, wait, context))) continue;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WatchIndexDoc);
      if (doc.approvalsByKey[key] === waitId) delete doc.approvalsByKey[key];
    }, context);
  }

  let resolved = 0;
  for (const wait of waits) {
    if (!(await ended(harness, wait, context))) continue;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(WatchIndexDoc);
      await resolveWait(tx, wait);
      if (wait.type === "download_approval" && doc.approvalsByKey[wait.metadata.idempotencyKey] === wait.waitId) {
        delete doc.approvalsByKey[wait.metadata.idempotencyKey];
      }
    }, context);
    if (wait.type === "captcha") await sessions.remove(wait.metadata.sessionRef, wait.metadata.imagePath);
    resolved++;
  }
  return resolved;
}

async function ended(harness: Harness, wait: PendingWait, context: Context): Promise<boolean> {
  const task = await harness.getTask(wait.taskId, context);
  return task === undefined || task.state.status === "terminal" || task.state.status === "completing";
}

/** Work every running invocation does before `resume()`. */
export async function prepareRun(watcher: OpenWatcher, context: Context): Promise<void> {
  const { harness, config, sessions } = watcher;
  const budget = await harness.snapshot(BudgetDoc, context);
  if (budget?.dailyLimit !== config.dailyRequestLimit) {
    await harness.commit(async (tx) => {
      (await tx.doc(BudgetDoc)).dailyLimit = config.dailyRequestLimit;
    }, context);
  }
  await resolveOrphanWaits(watcher, context);
  // Sessions are delivered before their answer is used, so the wait may already be resolved.
  // Keep every session that belongs to a live task.
  const liveTasks = (await harness.inspect(context)).tasks.map(({ record }) => `captcha-${record.id}-`);
  const keep = new Set<string>();
  for (const name of await readdir(sessions.dir).catch(() => [] as string[])) {
    if (liveTasks.some((prefix) => name.startsWith(prefix))) keep.add(name);
  }
  await sessions.sweep(keep, CAPTCHA_WAIT_MS);
}

const SETTINGS: HarnessSettings = { toolExecution: "sequential", afterFailedRun: "withdraw" };

/** Takes the process lock, opens storage and the Harness, binds the host writer, and reconciles models. */
export async function openWatcher(context: Context, options: OpenWatcherOptions = {}): Promise<OpenWatcher> {
  const config = options.config ?? loadConfig();
  const lock = acquireLock(join(config.dataDir, LOCK_FILE));
  let harness: Harness | undefined;
  try {
    const writer = createBindableWriter();
    const sessions = createSessionStore(config.dataDir);
    const now = options.now ?? Date.now;
    const budget = createBudgetGate({ writer, dailyLimit: config.dailyRequestLimit, now });
    const { models, model } = options.models ?? createRespanModels(config.modelId);
    const registry = createWatcherRegistry({
      writer,
      portals: { config, sessions, ...options.portals, writer },
      searchHttp: { budget, logPath: join(config.logDir, "requests.jsonl"), userAgent: config.userAgent },
    });
    const wakeSignal = createWakeSignal();
    const readOnly = options.readOnly === true;
    const storage = await openNodeSqliteStorage(join(config.dataDir, DB_FILE));
    try {
      harness = await Harness.open(
        storage,
        {
          models,
          registry,
          now,
          onWake: (_wake: Wake) => wakeSignal.notify(),
          onReport: options.onReport ?? logReport,
          settings: SETTINGS,
          ...(readOnly ? { readOnly: true } : {}),
        },
        context,
      );
    } catch (error) {
      await storage.close(context).catch(() => undefined);
      throw error;
    }
    writer.bind(harness);
    if (!readOnly) {
      await harness.root(context, { agent: { model } });
      await reconcileModels(harness, models, model, context);
    }

    const opened = harness;
    let closed = false;
    return {
      harness: opened,
      config,
      sessions,
      writer,
      models,
      model,
      wakeSignal,
      now,
      async close(ctx) {
        if (closed) return;
        closed = true;
        try {
          await opened.close(ctx);
        } finally {
          lock.release();
        }
      },
    };
  } catch (error) {
    try {
      await harness?.close(context).catch(() => undefined);
    } finally {
      lock.release();
    }
    throw error;
  }
}

/** One JSON line describing an unresolved wait. */
export function formatWait(wait: PendingWait): string {
  const detail =
    wait.type === "captcha"
      ? { imagePath: wait.metadata.imagePath, ...(wait.metadata.prompt ? { prompt: wait.metadata.prompt } : {}) }
      : { orderId: wait.metadata.orderId };
  return JSON.stringify(redactValue({ waitId: wait.waitId, cnr: wait.cnr, type: wait.type, ...detail, expiresAt: formatIst(wait.expiresAt) }));
}

/** Opens the watcher, runs `work`, and always closes the Harness and releases the lock. */
export async function withWatcher<T>(
  context: Context,
  options: OpenWatcherOptions,
  work: (watcher: OpenWatcher) => Promise<T>,
): Promise<T> {
  const watcher = await openWatcher(context, options);
  try {
    return await work(watcher);
  } finally {
    await watcher.close(context);
  }
}
