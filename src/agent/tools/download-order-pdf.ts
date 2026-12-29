import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineTool,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { parseCnr } from "../../policy/cnr.js";
import { BackoffActiveError, BudgetExhaustedError } from "../../portals/client.js";
import { isPdf, MAX_PDF_BYTES } from "../../portals/common.js";
import type { PortalAdapters } from "../../portals/index.js";
import type { SessionStore } from "../../portals/sessions.js";
import type { CaptchaAnswer, CaptchaChallenge, PortalAdapter, PortalResult } from "../../portals/types.js";
import { CaseDoc, type CourtType, type EffectRecord, type Order, type PendingWait } from "../../state/docs.js";
import { claimEffect, downloadKey, finishEffect, releaseClaim } from "../../state/effects.js";
import { captchaWaitMs, createWait, getWait, listOpenWaits, resolveWait, waitIdFor } from "../../state/waits.js";
import { errorMessage, getSecret, redact, redactError } from "../../util/secrets.js";
import { Approval, Captcha } from "../signals.js";

export const MAX_CAPTCHA_ATTEMPTS = 3;
const WEBHOOK_TIMEOUT_MS = 15_000;

export type DownloadCheckpoint = { waitId: string; attempt: number };

export interface DownloadDeps {
  readonly adapters: PortalAdapters;
  readonly sessions: SessionStore;
  readonly dataDir: string;
}

type Api = ToolExecutionApi<JsonValue, DownloadCheckpoint>;
type Outcome = ToolExecutionResult | ToolPark<DownloadCheckpoint>;

function result(value: Record<string, unknown>, isError = false): ToolExecutionResult {
  return {
    output: [{ type: "text", text: redact(JSON.stringify(value)) }],
    ...(isError ? { isError: true } : {}),
  };
}

function existing(record: EffectRecord, key: string, path: string): ToolExecutionResult {
  return result(
    { outcome: record.state, key, path: record.state === "done" ? path : null },
    record.state !== "done",
  );
}

export function orderPdfPath(dataDir: string, cnr: string, key: string): string {
  return join(dataDir, "orders", cnr, `${key}.pdf`);
}

/** Posts one `download` event. Returns a failure summary, or null on success or when no webhook is configured. */
async function postDownloadEvent(
  cnr: string,
  order: Order,
  key: string,
  bytes: number,
  now: number,
  context: Context,
): Promise<string | null> {
  const url = getSecret("WEBHOOK_URL");
  if (url === undefined) return null;
  const body = JSON.stringify({
    type: "download",
    cnr,
    idempotencyKey: key,
    orderId: redact(order.orderId),
    orderDate: order.orderDate,
    title: redact(order.title),
    bytes,
    timestamp: new Date(now).toISOString(),
  });
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-idempotency-key": key },
      body,
      signal: AbortSignal.any([context.abortSignal ?? new AbortController().signal, AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)]),
      redirect: "manual",
    });
    await response.body?.cancel();
    return response.status >= 200 && response.status < 300 ? null : `Webhook returned HTTP ${response.status}`;
  } catch (error) {
    if (context.abortSignal?.aborted) throw error;
    return `Webhook delivery failed: ${errorMessage(error)}`;
  }
}

export function createDownloadOrderPdfTool({ adapters, sessions, dataDir }: DownloadDeps) {
  const finishWait = async (api: Api, wait: PendingWait, context: Context) => {
    if (!wait.resolved) await api.commit((tx) => resolveWait(tx, wait), context);
    if (wait.type === "captcha") await sessions.remove(wait.metadata.sessionRef, wait.metadata.imagePath);
  };

  const cleanup = async (api: Api, context: Context) => {
    const ids = new Set<string>([waitIdFor("download_approval", api.taskId, 1)]);
    for (let n = 1; n <= MAX_CAPTCHA_ATTEMPTS; n++) ids.add(waitIdFor("captcha", api.taskId, n));
    if (api.checkpoint !== undefined) ids.add(api.checkpoint.waitId);
    for (const wait of await listOpenWaits(api, context)) if (wait.taskId === api.taskId) ids.add(wait.waitId);
    for (const id of ids) {
      const wait = await getWait(api, id, context);
      if (wait !== null && wait.taskId === api.taskId) await finishWait(api, wait, context);
    }
    await sessions.removePrefix(`captcha-${api.taskId}-`);
  };

  const park = (wait: PendingWait, attempt: number): ToolPark<DownloadCheckpoint> => ({
    kind: "sleep",
    signals: [Captcha.key(wait.signalKey)],
    until: wait.expiresAt,
    checkpoint: { waitId: wait.waitId, attempt },
  });

  const openWait = async (
    api: Api,
    cnr: string,
    courtType: CourtType,
    attempt: number,
    challenge: CaptchaChallenge,
    context: Context,
  ) => {
    const waitId = waitIdFor("captcha", api.taskId, attempt);
    const stored = await sessions.save(waitId, challenge.session, challenge.image);
    const now = api.now();
    const wait = await api.commit(
      (tx) =>
        createWait(tx, {
          waitId,
          type: "captcha",
          cnr,
          taskId: api.taskId,
          token: "watcher.captcha",
          signalKey: waitId,
          metadata: {
            imagePath: stored.imagePath,
            prompt: challenge.prompt === null ? null : redact(challenge.prompt).slice(0, 500),
            sessionRef: stored.sessionRef,
            attempt,
          },
          createdAt: now,
          expiresAt: now + captchaWaitMs(courtType),
          resolved: false,
        }),
      context,
    );
    return park(wait, attempt);
  };

  const claim = (api: Api, cnr: string, key: string, context: Context) =>
    api.commit((tx) => claimEffect(tx, cnr, "downloadedOrders", key, api.taskId, api.now()), context);

  const release = (api: Api, cnr: string, key: string, context: Context) =>
    api.commit((tx) => releaseClaim(tx, cnr, "downloadedOrders", key, api.taskId), context);

  const finish = (api: Api, cnr: string, key: string, next: "done" | "uncertain", context: Context) =>
    api.commit((tx) => finishEffect(tx, cnr, "downloadedOrders", key, api.taskId, next, api.now()), context);

  const savePdf = async (cnr: string, key: string, bytes: Uint8Array) => {
    if (bytes.byteLength > MAX_PDF_BYTES || !isPdf(bytes)) {
      throw new Error(bytes.byteLength > MAX_PDF_BYTES ? "Order PDF exceeds 50 MB" : "Portal did not return a PDF");
    }
    const dest = orderPdfPath(dataDir, cnr, key);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    const temp = `${dest}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
      await rename(temp, dest);
    } finally {
      await rm(temp, { force: true });
    }
    return dest;
  };

  const run = async (args: { cnr: string; orderId: string; orderDate: string }, api: Api, context: Context): Promise<Outcome> => {
    const parsed = parseCnr(args.cnr, api.now());
    if (!parsed.ok) return result({ outcome: "error", summary: parsed.reason }, true);
    const { cnr, courtType } = parsed;
    const state = await api.snapshot(CaseDoc, cnr, context);
    const order = state?.orders.find((item) => item.orderId === args.orderId && item.orderDate === args.orderDate);
    if (state === undefined || order === undefined) return result({ outcome: "error", summary: "Unknown order" }, true);

    const key = downloadKey(cnr, order.orderId, order.orderDate);
    const path = orderPdfPath(dataDir, cnr, key);
    const approval = await api.readSignal(Approval, waitIdFor("download_approval", api.taskId, 1), context);
    if (approval?.kind !== "value" || approval.value.allow !== true) {
      return result({ outcome: "error", summary: "Download was not approved" }, true);
    }

    const adapter: PortalAdapter | undefined = adapters[courtType];
    if (adapter === undefined || adapter.courtType !== courtType) {
      return result({ outcome: "error", summary: `No portal adapter for ${courtType}` }, true);
    }

    let sent = false;
    try {
      let attempt = 0;
      let answer: CaptchaAnswer | null = null;
      let used: PendingWait | null = null;

      if (api.checkpoint === undefined) {
        const claimed = await claim(api, cnr, key, context);
        if (claimed.kind === "missing") return result({ outcome: "error", summary: "Case is not being watched" }, true);
        if (claimed.kind === "existing") return existing(claimed.record, key, path);
      } else {
        const wait = await getWait(api, api.checkpoint.waitId, context);
        if (wait === null || wait.type !== "captcha") return result({ outcome: "error", summary: "CAPTCHA wait is missing" }, true);
        attempt = api.checkpoint.attempt;
        const next = await getWait(api, waitIdFor("captcha", api.taskId, attempt + 1), context);
        if (next !== null) {
          await finishWait(api, wait, context);
          return park(next, attempt + 1);
        }

        const memo = `captcha-used:${wait.waitId}`;
        const alreadyUsed = (await api.memo<string>(memo, context)) !== undefined;
        const signal = await api.readSignal(Captcha, wait.signalKey, context);
        if (!alreadyUsed) {
          if (signal?.kind !== "value") {
            await finishWait(api, wait, context);
            return result({ outcome: "captcha_expired", summary: "CAPTCHA was not answered in time" }, true);
          }
          const session = await sessions.load(wait.metadata.sessionRef);
          const token = randomUUID();
          if (session !== null && (await api.memo<string>(memo, token, context)) === token) {
            answer = { session, answer: signal.value.answer.trim() };
          }
        }
        used = wait;
        if (answer === null && attempt >= MAX_CAPTCHA_ATTEMPTS) {
          await finishWait(api, wait, context);
          return result({ outcome: "captcha_expired", summary: `CAPTCHA failed after ${MAX_CAPTCHA_ATTEMPTS} attempts` }, true);
        }
        if (answer !== null) {
          const claimed = await claim(api, cnr, key, context);
          if (claimed.kind === "existing") {
            await finishWait(api, wait, context);
            return existing(claimed.record, key, path);
          }
        }
      }

      let fetched: PortalResult<Uint8Array>;
      try {
        sent = true;
        fetched = await adapter.fetchOrderPdf(cnr, order as Order, answer, context);
      } finally {
        if (used !== null && !context.abortSignal?.aborted) await finishWait(api, used, context);
      }

      if (fetched.kind === "captcha") {
        await release(api, cnr, key, context);
        if (attempt >= MAX_CAPTCHA_ATTEMPTS) {
          return result({ outcome: "captcha_expired", summary: `CAPTCHA failed after ${MAX_CAPTCHA_ATTEMPTS} attempts` }, true);
        }
        return await openWait(api, cnr, courtType, attempt + 1, fetched.challenge, context);
      }
      if (fetched.kind !== "ok") {
        await finish(api, cnr, key, "uncertain", context);
        const summary = fetched.kind === "not_found" ? "Order PDF was not found" : fetched.message;
        return result({ outcome: "uncertain", key, summary: redact(summary).slice(0, 300) }, true);
      }

      await savePdf(cnr, key, fetched.value);
      // The record stays claimed until the event is delivered, so a crash here leaves it uncertain.
      const failure = await postDownloadEvent(cnr, order as Order, key, fetched.value.byteLength, api.now(), context);
      if (failure !== null) {
        await finish(api, cnr, key, "uncertain", context);
        return result({ outcome: "uncertain", key, path, summary: `PDF saved. ${failure}`.slice(0, 300) }, true);
      }
      await finish(api, cnr, key, "done", context);
      await cleanup(api, context);
      return result({ outcome: "done", key, path });
    } catch (error) {
      if (context.abortSignal?.aborted) throw error;
      if (error instanceof BudgetExhaustedError || error instanceof BackoffActiveError) {
        await release(api, cnr, key, context);
        return result({ outcome: "error", summary: redact(errorMessage(error)) }, true);
      }
      if (sent) await finish(api, cnr, key, "uncertain", context);
      return result({ outcome: sent ? "uncertain" : "error", summary: redact(errorMessage(error)).slice(0, 300) }, true);
    }
  };

  return defineTool<ReturnType<typeof parameters>, JsonValue, DownloadCheckpoint>({
    name: "download_order_pdf",
    description: "Download one approved order PDF from the official court portal.",
    parameters: parameters(),
    replay: "unsafe",
    async execute(args, api, context) {
      try {
        return await run(args, api, context);
      } catch (error) {
        if (context.abortSignal?.aborted) throw redactError(error);
        return result({ outcome: "error", summary: redact(errorMessage(error)).slice(0, 300) }, true);
      }
    },
    async cancel(_args, api, context) {
      try {
        await cleanup(api, context);
      } catch (error) {
        throw redactError(error);
      }
    },
  });
}

function parameters() {
  return obj({
    cnr: str({ minLength: 1, maxLength: 32, description: "16-character CNR of the case" }),
    orderId: str({ minLength: 1, maxLength: 100, description: "Order id from the stored case" }),
    orderDate: str({ minLength: 10, maxLength: 10, description: "Order date as YYYY-MM-DD" }),
  });
}

/** Used by hooks to name the approval wait of a tool task. */
export function approvalWaitId(taskId: TaskId): string {
  return waitIdFor("download_approval", taskId, 1);
}
