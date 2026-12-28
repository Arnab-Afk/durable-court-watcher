import type { Context } from "@earendil-works/chord/context";
import {
  GenerationTask,
  hook,
  hookTask,
  ToolTask,
  type HookApi,
  type HookRegistration,
  type ToolExecutionResult,
  type ToolHookCall,
} from "@earendil-works/pi-durable";
import type { SessionStore } from "../portals/sessions.js";
import type { HostWriter } from "../runtime/host.js";
import { CaseDoc, CheckDoc, WatchIndexDoc, type CaseState, type CheckState, type PendingWait } from "../state/docs.js";
import { abandonClaims, downloadKey } from "../state/effects.js";
import { APPROVAL_WAIT_MS, createWait, getWait, listOpenWaits, resolveWait } from "../state/waits.js";
import { redact, redactValue } from "../util/secrets.js";
import { Approval } from "./signals.js";
import { CheckReview } from "./tasks/check-review.js";
import { approvalWaitId } from "./tools/download-order-pdf.js";

const CASE_TOOLS = new Set(["fetch_case", "download_order_pdf", "notify"]);
const INTERRUPTED = new Set(["interrupted", "aborted", "restart_limit"]);

export interface HookDeps {
  readonly writer: HostWriter;
  readonly sessions: SessionStore;
}

function arg(call: ToolHookCall, name: string): string | null {
  const value = call.arguments[name];
  return typeof value === "string" ? value : null;
}

function scrubResult(result: ToolExecutionResult): ToolExecutionResult {
  return {
    ...result,
    ...(result.output === undefined
      ? {}
      : { output: result.output.map((part) => (part.type === "text" ? { ...part, text: redact(part.text) } : part)) }),
    ...(result.details === undefined ? {} : { details: redactValue(result.details) as ToolExecutionResult["details"] }),
    ...(result.diagnostics === undefined
      ? {}
      : { diagnostics: result.diagnostics.map((item) => ({ ...item, message: redact(item.message) })) }),
  };
}

export function createWatcherHooks({ writer, sessions }: HookDeps): HookRegistration[] {
  const beforeTool = async (call: ToolHookCall, api: HookApi, context: Context) => {
    if (!CASE_TOOLS.has(call.name)) return undefined;
    const cnr = arg(call, "cnr");
    const check = (await api.snapshot(CheckDoc, api.conversationId, context)) as CheckState | undefined;
    if (cnr === null || check === undefined || check.cnr === "" || cnr !== check.cnr) {
      return { block: "This call does not match the case being checked" };
    }
    if (call.name !== "download_order_pdf") return undefined;

    const orderId = arg(call, "orderId");
    const orderDate = arg(call, "orderDate");
    const state = (await api.snapshot(CaseDoc, cnr, context)) as CaseState | undefined;
    const order = state?.orders.find((item) => item.orderId === orderId && item.orderDate === orderDate);
    if (state === undefined || order === undefined) return { block: "Unknown order" };

    const key = downloadKey(cnr, order.orderId, order.orderDate);
    if (Object.hasOwn(state.downloadedOrders, key)) return { block: "This order was already claimed" };

    const waitId = approvalWaitId(api.taskId);
    let wait = await getWait(api, waitId, context);
    if (wait === null) {
      const index = await api.snapshot(WatchIndexDoc, context);
      const ownerId = index?.approvalsByKey[key];
      if (ownerId !== undefined && ownerId !== waitId && index !== undefined && Object.hasOwn(index.openWaits, ownerId)) {
        return { block: "A download of this order is already waiting for approval" };
      }
      const created = await writer.commit(async (tx) => {
        const index = await tx.doc(WatchIndexDoc);
        const current = index.approvalsByKey[key];
        if (current !== undefined && current !== waitId && Object.hasOwn(index.openWaits, current)) return null;
        const now = api.now();
        const stored = await createWait(tx, {
          waitId,
          type: "download_approval",
          cnr,
          taskId: api.taskId,
          token: "watcher.approval",
          signalKey: waitId,
          metadata: { orderId: order.orderId, orderDate: order.orderDate, idempotencyKey: key },
          createdAt: now,
          expiresAt: now + APPROVAL_WAIT_MS,
          resolved: false,
        });
        index.approvalsByKey[key] = waitId;
        return stored;
      }, context);
      if (created === null) return { block: "A download of this order is already waiting for approval" };
      wait = created;
    }

    const signal = await api.readSignal(Approval, wait.signalKey, context);
    if (signal === undefined && api.now() < wait.expiresAt && !wait.resolved) {
      return { sleep: { signals: [Approval.key(wait.signalKey)], until: wait.expiresAt } };
    }
    if (signal?.kind !== "value" || signal.value.allow !== true) {
      return { block: signal?.kind === "value" ? "Download was denied" : "Download approval expired" };
    }
    return { arguments: { cnr, orderId: order.orderId, orderDate: order.orderDate } };
  };

  const afterTool = async (call: ToolHookCall, result: ToolExecutionResult, api: HookApi, context: Context) => {
    const scrubbed = scrubResult(result);
    const check = (await api.snapshot(CheckDoc, api.conversationId, context)) as CheckState | undefined;
    const cnr = arg(call, "cnr") ?? check?.cnr ?? "";
    const code = result.diagnostics?.find((item) => item.code !== undefined)?.code;
    if (
      (call.name === "download_order_pdf" || call.name === "notify") &&
      code !== undefined &&
      INTERRUPTED.has(code) &&
      cnr !== ""
    ) {
      await writer.commit((tx) => abandonClaims(tx, cnr, api.taskId, api.now()), context);
    }

    const waits = new Map<string, PendingWait>();
    for (const wait of await listOpenWaits(api, context)) {
      if (wait.taskId === api.taskId) waits.set(wait.waitId, wait);
    }
    const approval = await getWait(api, approvalWaitId(api.taskId), context);
    if (approval !== null && approval.taskId === api.taskId) waits.set(approval.waitId, approval);

    for (const wait of waits.values()) {
      await writer.commit(async (tx) => {
        const index = await tx.doc(WatchIndexDoc);
        if (!wait.resolved) await resolveWait(tx, wait);
        else if (Object.hasOwn(index.openWaits, wait.waitId)) delete index.openWaits[wait.waitId];
        if (wait.type === "download_approval" && index.approvalsByKey[wait.metadata.idempotencyKey] === wait.waitId) {
          delete index.approvalsByKey[wait.metadata.idempotencyKey];
        }
      }, context);
      if (wait.type === "captcha") await sessions.remove(wait.metadata.sessionRef, wait.metadata.imagePath);
    }
    if (call.name === "download_order_pdf" || call.name === "fetch_case") await sessions.removePrefix(`captcha-${api.taskId}-`);
    return scrubbed;
  };

  return [
    hook(ToolTask, { beforeTool, afterTool }),
    hook(GenerationTask, {
      onYield: async (_answer, api, context) => {
        const check = (await api.snapshot(CheckDoc, api.conversationId, context)) as CheckState | undefined;
        return { kind: "tasks", tasks: [hookTask(CheckReview, { cnr: check?.cnr ?? "", cycle: check?.cycle ?? 0 })] };
      },
    }),
  ];
}
