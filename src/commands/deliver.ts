import type { Context } from "@earendil-works/chord/context";
import type { SignalResult, Tx } from "@earendil-works/pi-durable";
import { prepareRun, withWatcher, type OpenWatcher } from "../runtime/harness.js";
import { runUntilIdle } from "../runtime/runner.js";
import { isStorableCnrKey } from "../policy/cnr.js";
import { PendingWaitDoc, WatchIndexDoc, type PendingWait } from "../state/docs.js";
import { getWait, resolveWait } from "../state/waits.js";

export type DeliveryResult = SignalResult | "expired" | "resolved" | "missing" | "wrong_type";

export type Deliver = (tx: Tx, wait: PendingWait) => Promise<SignalResult>;

export function checkWaitId(waitId: string): void {
  if (!isStorableCnrKey(waitId)) throw new Error("waitId must be a non-empty string without NUL characters");
}

/** Delivers a human response to one wait in a single commit. */
export async function deliver(
  watcher: OpenWatcher,
  waitId: string,
  type: PendingWait["type"],
  send: Deliver,
  context: Context,
): Promise<DeliveryResult> {
  checkWaitId(waitId);
  const known = await getWait(watcher.harness, waitId, context);
  if (known === null) return "missing";
  if (known.type !== type) return "wrong_type";

  return watcher.harness.commit(async (tx): Promise<DeliveryResult> => {
    await tx.task(known.taskId);
    const stored = (await tx.doc(PendingWaitDoc, waitId, known)) as PendingWait;
    const wait = JSON.parse(JSON.stringify(stored)) as PendingWait;
    if (wait.resolved) return "resolved";
    if (watcher.now() >= wait.expiresAt) return "expired";

    const result = await send(tx, wait);
    if (result === "invalid") return result;
    await resolveWait(tx, wait);
    if (result !== "delivered" && wait.type === "download_approval") {
      const index = await tx.doc(WatchIndexDoc);
      if (index.approvalsByKey[wait.metadata.idempotencyKey] === wait.waitId) {
        delete index.approvalsByKey[wait.metadata.idempotencyKey];
      }
    }
    return result;
  }, context);
}

/** Delivers, then runs until idle so the response is used immediately. */
export async function deliverAndRun(
  command: string,
  waitId: string,
  type: PendingWait["type"],
  send: Deliver,
  context: Context,
): Promise<DeliveryResult> {
  checkWaitId(waitId);
  return withWatcher(context, {}, async (watcher) => {
    await prepareRun(watcher, context);
    const result = await deliver(watcher, waitId, type, send, context);
    process.stdout.write(`${command} ${result}\n`);
    if (result !== "missing" && result !== "wrong_type" && result !== "invalid") {
      await runUntilIdle(watcher, context);
    }
    return result;
  });
}
