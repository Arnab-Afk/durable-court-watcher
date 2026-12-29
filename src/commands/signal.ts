import type { Context } from "@earendil-works/chord/context";
import { Captcha } from "../agent/signals.js";
import { deliverAndRun, type DeliveryResult } from "./deliver.js";

export function signalCaptcha(waitId: string, answer: string, context: Context): Promise<DeliveryResult> {
  const value = answer.trim();
  if (value === "" || value.length > 32) throw new Error("CAPTCHA answer must be 1 to 32 characters");
  return deliverAndRun(
    "signal",
    waitId,
    "captcha",
    (tx, wait) => tx.signal(wait.taskId, Captcha, wait.signalKey, { answer: value }),
    context,
  );
}
