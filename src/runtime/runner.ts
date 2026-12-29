import type { Context } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import type { PendingWait } from "../state/docs.js";
import { listOpenWaits } from "../state/waits.js";
import { errorMessage, redact } from "../util/secrets.js";
import { formatIst } from "../util/time.js";
import { formatWait, prepareRun, type OpenWatcher } from "./harness.js";

export interface RunSummary {
  nextWakeAt: number | null;
  pendingWaits: readonly PendingWait[];
  blockedTasks: readonly TaskId[];
}

export interface RunnerOptions {
  readonly graceMs?: number;
  readonly tickMs?: number;
  readonly shutdownMs?: number;
  readonly write?: (line: string) => void;
  /** Aborts to request a clean shutdown. Defaults to listening for SIGINT. */
  readonly interrupt?: AbortSignal;
}

export const WAKE_GRACE_MS = 2 * 60 * 1000;
export const TICK_MS = 1000;
export const SHUTDOWN_MS = 30_000;

const yieldMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

export class HarnessFailedError extends Error {
  constructor(cause: unknown) {
    super(`Harness failed: ${errorMessage(cause)}`);
    this.name = "HarnessFailedError";
  }
}

/** Prepares the watcher, resumes it, and waits until no work is runnable or due within the grace period. */
export async function runUntilIdle(
  watcher: OpenWatcher,
  context: Context,
  options: RunnerOptions = {},
): Promise<RunSummary> {
  const { harness, wakeSignal, now } = watcher;
  const graceMs = options.graceMs ?? WAKE_GRACE_MS;
  const tickMs = options.tickMs ?? TICK_MS;
  const shutdownMs = options.shutdownMs ?? SHUTDOWN_MS;
  const write = options.write ?? ((line: string) => process.stdout.write(`${redact(line)}\n`));

  await prepareRun(watcher, context);

  let failure: { error: unknown } | null = null;
  void harness.closed.then((end) => {
    if (end.kind === "failed") {
      failure = { error: end.error };
      wakeSignal.notify();
    }
  });

  let shutdownAt: number | null = null;
  const interrupt = () => {
    shutdownAt ??= Date.now() + shutdownMs;
    wakeSignal.notify();
  };
  if (options.interrupt !== undefined) {
    options.interrupt.addEventListener("abort", interrupt, { once: true });
    if (options.interrupt.aborted) interrupt();
  } else {
    process.on("SIGINT", interrupt);
  }

  const due = (at: number | undefined) => at !== undefined && at - now() <= graceMs;

  try {
    harness.resume();
    wakeSignal.notify();
    for (;;) {
      const limit = shutdownAt === null ? tickMs : Math.min(tickMs, shutdownAt - Date.now());
      await wakeSignal.wait(limit);
      if (failure !== null) throw new HarnessFailedError((failure as { error: unknown }).error);

      let wake = harness.wake();
      if (shutdownAt !== null) {
        if (!wake.active || Date.now() >= shutdownAt) break;
        continue;
      }
      if (wake.active) continue;
      if (due(wake.at)) {
        await wakeSignal.wait(Math.max(1, wake.at! - now() + 1));
        harness.resume();
        wakeSignal.notify();
        continue;
      }
      await yieldMacrotask();
      wake = harness.wake();
      if (wake.active || due(wake.at)) {
        wakeSignal.notify();
        continue;
      }
      break;
    }
  } finally {
    if (options.interrupt !== undefined) options.interrupt.removeEventListener("abort", interrupt);
    else process.off("SIGINT", interrupt);
  }

  const inspection = await harness.inspect(context);
  const blocked = inspection.tasks.filter((task) => task.state.kind === "blocked");
  const pendingWaits = await listOpenWaits(harness, context);
  const nextWakeAt = harness.wake().at ?? null;

  write(nextWakeAt === null ? "no scheduled wake" : `next wake ${formatIst(nextWakeAt)}`);
  write(pendingWaits.length === 0 ? "unresolved waits: none" : "unresolved waits:");
  for (const wait of pendingWaits) write(formatWait(wait));
  if (blocked.length === 0) write("blocked tasks: none");
  for (const task of blocked) {
    const reason = task.state.kind === "blocked" ? task.state.reason : "blocked";
    write(`blocked task ${task.record.id} (${task.record.kind}): ${reason}`);
  }

  return { nextWakeAt, pendingWaits, blockedTasks: blocked.map((task) => task.record.id) };
}
