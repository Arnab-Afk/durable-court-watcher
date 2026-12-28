import type { TaskId, Tx } from "@earendil-works/pi-durable";
import { sha256 } from "../portals/snapshot.js";
import { CaseDoc, WatchIndexDoc, type CaseState, type EffectRecord } from "./docs.js";

export type EffectField = "downloadedOrders" | "sentNotifications";

export function downloadKey(cnr: string, orderId: string, orderDate: string): string {
  return sha256(JSON.stringify([cnr, orderId, orderDate]));
}

export function notifyKey(cnr: string, changeHash: string): string {
  return sha256(JSON.stringify([cnr, changeHash]));
}

function copy(record: EffectRecord): EffectRecord {
  return { state: record.state, taskId: record.taskId, at: record.at };
}

async function caseDoc(tx: Tx, cnr: string): Promise<CaseState | null> {
  const index = await tx.doc(WatchIndexDoc);
  if (!Object.hasOwn(index.cases, cnr)) return null;
  return (await tx.doc(CaseDoc, cnr, { cnr, courtType: null, now: 0 })) as CaseState;
}

export type ClaimResult =
  | { kind: "existing"; record: EffectRecord }
  | { kind: "claimed"; record: EffectRecord }
  | { kind: "missing" };

/** Returns an existing record, or writes `claimed` when the key is free. */
export async function claimEffect(
  tx: Tx,
  cnr: string,
  field: EffectField,
  key: string,
  taskId: TaskId,
  now: number,
): Promise<ClaimResult> {
  const state = await caseDoc(tx, cnr);
  if (state === null) return { kind: "missing" };
  const existing = state[field][key];
  if (existing !== undefined) return { kind: "existing", record: copy(existing) };
  const record: EffectRecord = { state: "claimed", taskId, at: now };
  state[field][key] = record;
  return { kind: "claimed", record: copy(record) };
}

/** Drops this task's claim so a CAPTCHA pause can claim the key again. */
export async function releaseClaim(
  tx: Tx,
  cnr: string,
  field: EffectField,
  key: string,
  taskId: TaskId,
): Promise<boolean> {
  const state = await caseDoc(tx, cnr);
  const existing = state?.[field][key];
  if (state === null || existing === undefined || existing.state !== "claimed" || existing.taskId !== taskId) return false;
  delete state[field][key];
  return true;
}

/** Moves this task's `claimed` record to `done` or `uncertain`. Other states stay unchanged. */
export async function finishEffect(
  tx: Tx,
  cnr: string,
  field: EffectField,
  key: string,
  taskId: TaskId,
  next: "done" | "uncertain",
  now: number,
): Promise<EffectRecord | null> {
  const state = await caseDoc(tx, cnr);
  const existing = state?.[field][key];
  if (state === null || existing === undefined) return null;
  if (existing.state === "claimed" && existing.taskId === taskId) {
    existing.state = next;
    existing.at = now;
  }
  return copy(existing);
}

/** Marks every claim this task still holds as `uncertain`. */
export async function abandonClaims(tx: Tx, cnr: string, taskId: TaskId, now: number): Promise<number> {
  const state = await caseDoc(tx, cnr);
  if (state === null) return 0;
  let changed = 0;
  for (const field of ["downloadedOrders", "sentNotifications"] as const) {
    for (const record of Object.values(state[field])) {
      if (record.state === "claimed" && record.taskId === taskId) {
        record.state = "uncertain";
        record.at = now;
        changed++;
      }
    }
  }
  return changed;
}
