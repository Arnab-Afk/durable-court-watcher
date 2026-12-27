import type { Context } from "@earendil-works/chord/context";
import type { HostWriter } from "../runtime/host.js";
import { istDate } from "../util/time.js";
import { BudgetDoc } from "./docs.js";

export interface BudgetGate {
  reserve(context: Context): Promise<boolean>;
}

export interface BudgetGateOptions {
  readonly writer: HostWriter;
  readonly dailyLimit?: number;
  readonly now?: () => number;
}

export function createBudgetGate({ writer, dailyLimit, now = Date.now }: BudgetGateOptions): BudgetGate {
  return {
    reserve: (context) =>
      writer.commit(async (tx) => {
        const budget = await tx.doc(BudgetDoc);
        if (dailyLimit !== undefined && budget.dailyLimit !== dailyLimit) budget.dailyLimit = dailyLimit;
        const today = istDate(now());
        if (budget.windowDateIST !== today) {
          budget.windowDateIST = today;
          budget.usedToday = 0;
        }
        if (budget.usedToday >= budget.dailyLimit) return false;
        budget.usedToday += 1;
        budget.totalRequests += 1;
        return true;
      }, context),
  };
}
