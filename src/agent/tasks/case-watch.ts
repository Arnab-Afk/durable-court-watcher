import type { Context } from "@earendil-works/chord/context";
import {
  defineTask,
  ResetEntry,
  SubmissionSettled,
  type ConversationHandle,
  type NextTaskState,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import { nextBackoffUntil } from "../../policy/backoff.js";
import { budgetWakeAt, captchaExpiredAt, scheduleFromCase } from "../../policy/schedule.js";
import {
  BudgetDoc,
  CaseDoc,
  CheckDoc,
  WatchIndexDoc,
  type Budget,
  type CaseState,
  type CheckState,
  type WatchIndexEntry,
} from "../../state/docs.js";
import { istDate } from "../../util/time.js";

export type CaseWatchInput = { cnr: string };

export type CaseWatchCheckpoint =
  | { phase: "due"; cycle: number }
  | { phase: "reset"; cycle: number }
  | { phase: "dispatch"; cycle: number }
  | { phase: "settle"; cycle: number; errorsBefore: number };

export type CaseWatchResult = { cnr: string; cycles: number };

type Runtime = TaskRuntime<CaseWatchInput, CaseWatchCheckpoint, CaseWatchResult, object>;
type Next = NextTaskState<CaseWatchCheckpoint, CaseWatchResult>;

export const CASE_MAX_TURNS = 8;

export function caseInstructions(cnr: string): string {
  return [
    `You monitor the Indian court case with CNR ${cnr}.`,
    `First call fetch_case with cnr "${cnr}".`,
    "Call notify only if that result has a changeHash, passing the same cnr and changeHash and a short message about what changed.",
    "For orders listed in newOrderIds you may request download_order_pdf with that order's orderId and orderDate from the result's orders.",
    "Use web_search only for supplementary context; it is never a source of case status.",
    "Then reply with a one or two sentence summary.",
  ].join(" ");
}

function checkPrompt(cnr: string, cycle: number): string {
  return `Run check ${cycle} for CNR ${cnr}.`;
}

const checkKey = (cycle: number) => `check-${cycle}`;

function retired(cnr: string, cycles: number): Next {
  return { status: "terminal", outcome: { status: "completed", result: { cnr, cycles } } };
}

async function caseConversation(runtime: Runtime, cnr: string, context: Context): Promise<ConversationHandle | null> {
  const index = await runtime.snapshot(WatchIndexDoc, context);
  const id = index?.cases[cnr]?.conversationId ?? null;
  if (id === null) return null;
  return (await runtime.conversation(id, context)) ?? null;
}

async function caseDoc(tx: Tx, cnr: string, now: number): Promise<{ state: CaseState; entry: WatchIndexEntry } | null> {
  const index = await tx.doc(WatchIndexDoc);
  if (!Object.hasOwn(index.cases, cnr)) return null;
  const state = await tx.doc(CaseDoc, cnr, { cnr, courtType: null, now });
  return { state: state as CaseState, entry: index.cases[cnr] as WatchIndexEntry };
}

function budgetSpent(budget: Budget | undefined, now: number): boolean {
  return budget !== undefined && budget.windowDateIST === istDate(now) && budget.usedToday >= budget.dailyLimit;
}

export interface SettleInput {
  readonly check: CheckState | undefined;
  readonly cycle: number;
  readonly answered: boolean;
  readonly errorsBefore: number;
  readonly now: number;
}

/** Applies the outcome of one check to the case's scheduling fields. */
export function settleCase(state: CaseState, entry: WatchIndexEntry, input: SettleInput): void {
  const { check, cycle, answered, errorsBefore, now } = input;
  const current = check !== undefined && check.cnr === state.cnr && check.cycle === cycle && check.fetched ? check : null;
  const outcome = current?.outcome ?? "error";

  if (outcome === "budget") {
    state.nextCheckAt = budgetWakeAt(now, state.cnr);
    return;
  }
  if (outcome === "captcha_expired") {
    state.nextCheckAt = captchaExpiredAt(now, state.cnr);
    return;
  }
  if ((outcome === "ok" || outcome === "not_found") && answered) {
    state.consecutiveErrors = 0;
    state.backoffUntil = null;
    const next = scheduleFromCase(state, entry, now);
    state.status = next.status;
    state.nextCheckAt = next.nextCheckAt;
    return;
  }

  const retryAfter = current?.retryAfter ?? null;
  const seenByClient = state.consecutiveErrors > errorsBefore && state.backoffUntil !== null;
  if (seenByClient || (state.backoffUntil !== null && state.backoffUntil > now && state.consecutiveErrors > 0)) {
    state.backoffUntil = Math.max(state.backoffUntil ?? now, retryAfter ?? 0);
  } else {
    state.consecutiveErrors += 1;
    state.backoffUntil = nextBackoffUntil(now, state.consecutiveErrors, state.cnr, retryAfter);
  }
  state.nextCheckAt = Math.max(state.backoffUntil, now);
}

export const CaseWatch = defineTask<CaseWatchInput, CaseWatchCheckpoint, CaseWatchResult>({
  name: "watcher.case",
  version: 1,
  initial: () => ({ phase: "due", cycle: 0 }),
  phases: {
    due: async (task, runtime, context) => {
      const { cnr } = task.input;
      const { cycle } = task.state.checkpoint;
      const now = runtime.now();
      const state = await runtime.snapshot(CaseDoc, cnr, context);
      if (state === undefined || state.nextCheckAt === null || state.status === "invalid") {
        await runtime.commit(() => retired(cnr, cycle), context);
        return;
      }
      if (now < state.nextCheckAt) {
        await runtime.sleepUntil(state.nextCheckAt, { phase: "due", cycle }, context);
        return;
      }
      if (budgetSpent(await runtime.snapshot(BudgetDoc, context), now)) {
        const until = budgetWakeAt(now, cnr);
        await runtime.commit(async (tx) => {
          const found = await caseDoc(tx, cnr, now);
          if (found === null) return retired(cnr, cycle);
          found.state.nextCheckAt = until;
          return { status: "sleeping", until, checkpoint: { phase: "due", cycle } };
        }, context);
        return;
      }
      await runtime.commit(() => ({ status: "running", checkpoint: { phase: "reset", cycle: cycle + 1 } }), context);
    },

    reset: async (task, runtime, context) => {
      const { cnr } = task.input;
      const { cycle } = task.state.checkpoint;
      const conversation = await caseConversation(runtime, cnr, context);
      if (conversation === null) {
        await runtime.commit(() => retired(cnr, cycle - 1), context);
        return;
      }
      await runtime.commit(async (tx) => {
        await conversation.admit(tx, {
          type: "write",
          requestId: `reset:${cnr}:${cycle}`,
          entry: { kind: ResetEntry.kind, head: "self" },
        });
        return { status: "running", checkpoint: { phase: "dispatch", cycle } };
      }, context);
    },

    dispatch: async (task, runtime, context) => {
      const { cnr } = task.input;
      const { cycle } = task.state.checkpoint;
      const conversation = await caseConversation(runtime, cnr, context);
      if (conversation === null) {
        await runtime.commit(() => retired(cnr, cycle - 1), context);
        return;
      }
      const key = checkKey(cycle);
      await runtime.commit(async (tx) => {
        await conversation.admit(tx, {
          type: "input",
          requestId: `check:${cnr}:${cycle}`,
          content: checkPrompt(cnr, cycle),
          notify: { taskId: runtime.taskId, key },
        });
        const found = await caseDoc(tx, cnr, runtime.now());
        const check = await tx.doc(CheckDoc, conversation.id);
        if (check.cycle !== cycle || check.cnr !== cnr) {
          Object.assign(check, {
            cnr,
            cycle,
            fetched: false,
            outcome: null,
            changeHash: null,
            summary: null,
            newOrderIds: [],
            retryAfter: null,
            reviewContinuations: 0,
          } satisfies CheckState);
        }
        return {
          status: "sleeping",
          checkpoint: { phase: "settle", cycle, errorsBefore: found?.state.consecutiveErrors ?? 0 },
          signals: [SubmissionSettled.key(key)],
        };
      }, context);
    },

    settle: async (task, runtime, context) => {
      const { cnr } = task.input;
      const { cycle, errorsBefore } = task.state.checkpoint;
      const now = runtime.now();
      const signal = await runtime.readSignal(SubmissionSettled, checkKey(cycle), context);
      const index = await runtime.snapshot(WatchIndexDoc, context);
      const conversationId = index?.cases[cnr]?.conversationId ?? null;

      await runtime.commit(async (tx) => {
        const submission =
          signal?.kind === "value"
            ? signal.value
            : conversationId === null
              ? undefined
              : await tx.submissionByRequest(conversationId, `check:${cnr}:${cycle}`);
        const found = await caseDoc(tx, cnr, now);
        if (found === null) return retired(cnr, cycle);
        const check =
          conversationId === null ? undefined : ((await tx.doc(CheckDoc, conversationId)) as CheckState);
        settleCase(found.state, found.entry, {
          check,
          cycle,
          answered: submission?.status === "done",
          errorsBefore,
          now,
        });
        if (found.state.nextCheckAt === null) return retired(cnr, cycle);
        return { status: "sleeping", until: found.state.nextCheckAt, checkpoint: { phase: "due", cycle } };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", reason: "aborted" } }), context),
});
