import { defineTask, type YieldDecision } from "@earendil-works/pi-durable";
import { CaseDoc, CheckDoc, WatchIndexDoc, type CheckState } from "../../state/docs.js";
import { notifyKey } from "../../state/effects.js";

export const MAX_REVIEW_CONTINUATIONS = 2;

export type CheckReviewInput = { cnr: string; cycle: number };

function decision(check: CheckState, notified: boolean): YieldDecision {
  if (check.reviewContinuations >= MAX_REVIEW_CONTINUATIONS) return {};
  if (!check.fetched) {
    return { continue: "The case has not been fetched in this check. Call fetch_case before answering." };
  }
  if (check.changeHash !== null && !notified) {
    return { continue: "A case change has not been notified. Call notify with the current changeHash before answering." };
  }
  return {};
}

export const CheckReview = defineTask<CheckReviewInput, { phase: "review" }, YieldDecision>({
  name: "watcher.check-review",
  version: 1,
  initial: () => ({ phase: "review" }),
  phases: {
    review: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const check = (await tx.doc(CheckDoc, runtime.conversationId)) as CheckState;
        const index = await tx.doc(WatchIndexDoc);
        let notified = true;
        if (check.changeHash !== null && Object.hasOwn(index.cases, check.cnr)) {
          const state = await tx.doc(CaseDoc, check.cnr, { cnr: check.cnr, courtType: null, now: runtime.now() });
          notified = Object.hasOwn(state.sentNotifications, notifyKey(check.cnr, check.changeHash));
        } else if (check.changeHash !== null) {
          notified = false;
        }
        const same = check.cnr === task.input.cnr && check.cycle === task.input.cycle && check.cnr !== "";
        const next = same ? decision(check, notified) : {};
        if (next.continue !== undefined) check.reviewContinuations += 1;
        return { status: "terminal", outcome: { status: "completed", result: next } };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", reason: "aborted" } }), context),
});
