import type { Context } from "@earendil-works/chord/context";
import { Approval } from "../agent/signals.js";
import { deliverAndRun, type DeliveryResult } from "./deliver.js";

export function approveDownload(waitId: string, deny: boolean, context: Context): Promise<DeliveryResult> {
  return deliverAndRun(
    "approve",
    waitId,
    "download_approval",
    (tx, wait) => tx.signal(wait.taskId, Approval, wait.signalKey, { allow: !deny }),
    context,
  );
}
