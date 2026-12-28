import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, TaskId, Tx } from "@earendil-works/pi-durable";
import { PendingWaitDoc, WatchIndexDoc, type PendingWait } from "./docs.js";

export const CAPTCHA_WAIT_MS = 10 * 60 * 1000;
/** The Supreme Court page refreshes its CAPTCHA every 5 minutes. */
export const SUPREME_CAPTCHA_WAIT_MS = 5 * 60 * 1000;
export const APPROVAL_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

export function captchaWaitMs(courtType: "supreme" | "high" | "district"): number {
  return courtType === "supreme" ? SUPREME_CAPTCHA_WAIT_MS : CAPTCHA_WAIT_MS;
}

export function waitIdFor(type: PendingWait["type"], taskId: TaskId, n: number): string {
  return `${type}-${taskId}-${n}`;
}

function copy(wait: PendingWait): PendingWait {
  return JSON.parse(JSON.stringify(wait)) as PendingWait;
}

/** Creates a wait and indexes it. An existing wait with the same ID is returned unchanged. */
export async function createWait(tx: Tx, wait: PendingWait): Promise<PendingWait> {
  const index = await tx.doc(WatchIndexDoc);
  const stored = await tx.doc(PendingWaitDoc, wait.waitId, wait);
  if (!stored.resolved) index.openWaits[wait.waitId] = true;
  return copy(stored as PendingWait);
}

/**
 * Marks a wait resolved and drops it from the index. `known` is a snapshot read before
 * the commit, so that a missing wait is never created.
 */
export async function resolveWait(tx: Tx, known: PendingWait): Promise<PendingWait> {
  const index = await tx.doc(WatchIndexDoc);
  const stored = await tx.doc(PendingWaitDoc, known.waitId, known);
  if (!stored.resolved) stored.resolved = true;
  if (Object.hasOwn(index.openWaits, known.waitId)) delete index.openWaits[known.waitId];
  return copy(stored as PendingWait);
}

export async function getWait(reader: DocumentReader, waitId: string, context: Context): Promise<PendingWait | null> {
  const wait = await reader.snapshot(PendingWaitDoc, waitId, context);
  return wait === undefined ? null : copy(wait as PendingWait);
}

export async function listOpenWaits(reader: DocumentReader, context: Context): Promise<PendingWait[]> {
  const index = await reader.snapshot(WatchIndexDoc, context);
  const waits: PendingWait[] = [];
  for (const waitId of Object.keys(index?.openWaits ?? {})) {
    const wait = await getWait(reader, waitId, context);
    if (wait !== null && !wait.resolved) waits.push(wait);
  }
  return waits.sort((a, b) => a.createdAt - b.createdAt || a.waitId.localeCompare(b.waitId));
}
