import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineTool,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { parseCnr } from "../../policy/cnr.js";
import { BackoffActiveError, BudgetExhaustedError } from "../../portals/client.js";
import type { PortalAdapters } from "../../portals/index.js";
import type { SessionStore } from "../../portals/sessions.js";
import { orderListHash, parsePortalDate, snapshotHash, sortOrders } from "../../portals/snapshot.js";
import type { CaptchaAnswer, CaptchaChallenge, CaseSnapshot, PortalAdapter, PortalResult } from "../../portals/types.js";
import {
  CaseDoc,
  CheckDoc,
  WatchIndexDoc,
  type CaseState,
  type CheckOutcome,
  type CheckState,
  type CourtType,
  type PendingNotify,
  type PendingWait,
} from "../../state/docs.js";
import { notifyKey } from "../../state/effects.js";
import { CAPTCHA_WAIT_MS, createWait, getWait, listOpenWaits, resolveWait, waitIdFor } from "../../state/waits.js";
import { errorMessage, REDACTED, redact, redactError } from "../../util/secrets.js";
import { nextIstMidnight } from "../../util/time.js";
import { Captcha } from "../signals.js";

export const MAX_CAPTCHA_ATTEMPTS = 3;

export type FetchCaseCheckpoint = { waitId: string; attempt: number };

export interface FetchCaseDeps {
  readonly adapters: PortalAdapters;
  readonly sessions: SessionStore;
}

type Api = ToolExecutionApi<JsonValue, FetchCaseCheckpoint>;
type Outcome = ToolExecutionResult | ToolPark<FetchCaseCheckpoint>;

function result(value: Record<string, unknown>, isError = false): ToolExecutionResult {
  return {
    output: [{ type: "text", text: redact(JSON.stringify(value)) }],
    ...(isError ? { isError: true } : {}),
  };
}

function checkResult(
  check: CheckState,
  orders: readonly { orderId: string; orderDate: string }[] = [],
): ToolExecutionResult {
  return result(
    {
      cnr: check.cnr,
      outcome: check.outcome,
      changeHash: check.changeHash,
      summary: check.summary,
      newOrderIds: [...check.newOrderIds],
      orders: orders.map((order) => ({ orderId: order.orderId, orderDate: order.orderDate })),
      retryAfter: check.retryAfter,
    },
    check.outcome === "error",
  );
}

async function storedOrders(api: Api, cnr: string, context: Context) {
  const state = await api.snapshot(CaseDoc, cnr, context);
  return (state?.orders ?? []).map((order) => ({ orderId: order.orderId, orderDate: order.orderDate }));
}

function clean(text: string, max = 500): string {
  return redact(text).slice(0, max);
}

/** Removes values from a portal session string before text is persisted. */
function scrubSession(text: string, session: string | null): string {
  if (session === null || session === "") return text;
  const values = new Set<string>([session]);
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      if (value.length >= 8) values.add(value);
    } else if (Array.isArray(value)) value.forEach(collect);
    else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        if (!["cnr", "courtType", "name", "path", "_wp_http_referer"].includes(key)) collect(item);
      }
    }
  };
  try {
    collect(JSON.parse(session));
  } catch {
    for (const part of session.split(/[;,\s]+/)) collect(part.slice(part.indexOf("=") + 1));
  }
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) out = out.split(value).join(REDACTED);
  return out;
}

function normalize(snapshot: CaseSnapshot): CaseSnapshot {
  return {
    status: snapshot.status === "disposed" ? "disposed" : "active",
    lastHearingDate: parsePortalDate(snapshot.lastHearingDate),
    nextHearingDate: parsePortalDate(snapshot.nextHearingDate),
    orders: sortOrders(
      snapshot.orders.map((o) => ({
        orderId: clean(o.orderId, 100),
        orderDate: parsePortalDate(o.orderDate) ?? "",
        title: clean(o.title, 200),
        url: o.url === null ? null : clean(o.url, 2_000),
      })),
    ),
  };
}

/** The stored change, unless a notification for it was already claimed, finished, or left uncertain. */
function unsentChange(state: CaseState): PendingNotify | null {
  const pending = state.pendingNotify ?? null;
  if (pending === null) return null;
  return Object.hasOwn(state.sentNotifications, notifyKey(state.cnr, pending.changeHash)) ? null : pending;
}

function previousSnapshot(state: CaseState): CaseSnapshot | null {
  if (state.orderListHash === null) return null;
  return {
    status: state.status === "disposed" ? "disposed" : "active",
    lastHearingDate: state.lastHearingDate,
    nextHearingDate: state.nextHearingDate,
    orders: state.orders.map((o) => ({ ...o })),
  };
}

function describe(snapshot: CaseSnapshot): string {
  return [
    `Status ${snapshot.status}`,
    `last hearing ${snapshot.lastHearingDate ?? "none"}`,
    `next hearing ${snapshot.nextHearingDate ?? "none"}`,
    `${snapshot.orders.length} order(s)`,
  ].join(", ");
}

function diff(before: CaseSnapshot, after: CaseSnapshot, newOrderIds: readonly string[]): string {
  const changes: string[] = [];
  if (before.status !== after.status) changes.push(`Status changed from ${before.status} to ${after.status}`);
  if (before.lastHearingDate !== after.lastHearingDate) {
    changes.push(`Last hearing changed from ${before.lastHearingDate ?? "none"} to ${after.lastHearingDate ?? "none"}`);
  }
  if (before.nextHearingDate !== after.nextHearingDate) {
    changes.push(`Next hearing changed from ${before.nextHearingDate ?? "none"} to ${after.nextHearingDate ?? "none"}`);
  }
  if (newOrderIds.length > 0) changes.push(`${newOrderIds.length} new order(s)`);
  else if (orderListHash(before.orders) !== orderListHash(after.orders)) changes.push("Order list changed");
  return changes.join("; ");
}

function copyCheck(check: CheckState): CheckState {
  return JSON.parse(JSON.stringify(check)) as CheckState;
}

export function createFetchCaseTool({ adapters, sessions }: FetchCaseDeps) {
  const finishWait = async (api: Api, wait: PendingWait, context: Context) => {
    if (!wait.resolved) await api.commit((tx) => resolveWait(tx, wait), context);
    if (wait.type === "captcha") await sessions.remove(wait.metadata.sessionRef, wait.metadata.imagePath);
  };

  /** Resolves every wait this task opened and deletes its session files. */
  const cleanup = async (api: Api, context: Context) => {
    const ids = new Set<string>();
    for (let n = 1; n <= MAX_CAPTCHA_ATTEMPTS; n++) ids.add(waitIdFor("captcha", api.taskId, n));
    if (api.checkpoint !== undefined) ids.add(api.checkpoint.waitId);
    for (const wait of await listOpenWaits(api, context)) if (wait.taskId === api.taskId) ids.add(wait.waitId);
    for (const id of ids) {
      const wait = await getWait(api, id, context);
      if (wait !== null && wait.taskId === api.taskId) await finishWait(api, wait, context);
    }
    await sessions.removePrefix(`captcha-${api.taskId}-`);
  };

  const park = (wait: PendingWait, attempt: number): ToolPark<FetchCaseCheckpoint> => ({
    kind: "sleep",
    signals: [Captcha.key(wait.signalKey)],
    until: wait.expiresAt,
    checkpoint: { waitId: wait.waitId, attempt },
  });

  const openWait = async (api: Api, cnr: string, attempt: number, challenge: CaptchaChallenge, context: Context) => {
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
            prompt: challenge.prompt === null ? null : clean(scrubSession(challenge.prompt, challenge.session)),
            sessionRef: stored.sessionRef,
            attempt,
          },
          createdAt: now,
          expiresAt: now + CAPTCHA_WAIT_MS,
          resolved: false,
        }),
      context,
    );
    return park(wait, attempt);
  };

  const record = async (
    api: Api,
    cnr: string,
    courtType: CourtType,
    outcome: CheckOutcome,
    summary: string,
    retryAfter: number | null,
    context: Context,
  ) => {
    const now = api.now();
    const check = await api.commit(async (tx) => {
      const check = await tx.doc(CheckDoc, api.conversationId);
      if (check.fetched) return copyCheck(check);
      const state = await tx.doc(CaseDoc, cnr, { cnr, courtType, now });
      if (outcome === "not_found") {
        const entry = (await tx.doc(WatchIndexDoc)).cases[cnr];
        if (entry !== undefined) entry.notFoundCount += 1;
        state.status = "not_found";
        state.lastCheckedAt = now;
      }
      const backoff = state.backoffUntil !== null && state.backoffUntil > now ? state.backoffUntil : null;
      check.cnr = cnr;
      check.fetched = true;
      check.outcome = outcome;
      check.changeHash = null;
      check.summary = clean(summary);
      check.newOrderIds = [];
      check.retryAfter =
        outcome === "error" && backoff !== null ? Math.max(backoff, retryAfter ?? 0) : retryAfter;
      return copyCheck(check);
    }, context);
    await cleanup(api, context);
    return checkResult(check, await storedOrders(api, cnr, context));
  };

  const recordSnapshot = async (
    api: Api,
    cnr: string,
    courtType: CourtType,
    raw: CaseSnapshot,
    context: Context,
  ) => {
    const snapshot = normalize(raw);
    const now = api.now();
    const check = await api.commit(async (tx) => {
      const check = await tx.doc(CheckDoc, api.conversationId);
      if (check.fetched) return copyCheck(check);
      const state = await tx.doc(CaseDoc, cnr, { cnr, courtType, now });
      const entry = (await tx.doc(WatchIndexDoc)).cases[cnr];
      const before = previousSnapshot(state as CaseState);
      const hash = snapshotHash(snapshot);

      let changeHash: string | null = null;
      let newOrderIds: string[] = [];
      let summary: string;
      if (before === null) {
        summary = `Baseline recorded. ${describe(snapshot)}`;
      } else if (snapshotHash(before) === hash) {
        summary = `No change. ${describe(snapshot)}`;
        const pending = unsentChange(state as CaseState);
        if (pending !== null) {
          changeHash = pending.changeHash;
          newOrderIds = [...pending.newOrderIds];
          summary = `Unsent change from an earlier check. ${pending.summary}`;
        }
      } else {
        const known = new Set(before.orders.map((o) => o.orderId));
        newOrderIds = snapshot.orders.filter((o) => !known.has(o.orderId)).map((o) => o.orderId);
        changeHash = hash;
        summary = diff(before, snapshot, newOrderIds);
        state.pendingNotify = { changeHash, summary: clean(summary), newOrderIds: [...newOrderIds] };
      }

      const keepDormant = state.status === "dormant" && snapshot.status === "active" && changeHash === null;
      state.status = keepDormant ? "dormant" : snapshot.status;
      state.lastHearingDate = snapshot.lastHearingDate;
      state.nextHearingDate = snapshot.nextHearingDate;
      state.orderListHash = orderListHash(snapshot.orders);
      state.orders = snapshot.orders.map((o) => ({ ...o }));
      state.lastCheckedAt = now;
      if (entry !== undefined) {
        entry.notFoundCount = 0;
        if (changeHash !== null) entry.lastChangeAt = now;
        if (snapshot.status === "disposed") entry.disposedAt ??= now;
        else entry.disposedAt = null;
      }

      check.cnr = cnr;
      check.fetched = true;
      check.outcome = "ok";
      check.changeHash = changeHash;
      check.summary = clean(summary);
      check.newOrderIds = newOrderIds;
      check.retryAfter = null;
      return copyCheck(check);
    }, context);
    await cleanup(api, context);
    return checkResult(check, await storedOrders(api, cnr, context));
  };

  const run = async (input: string, api: Api, context: Context): Promise<Outcome> => {
    const parsed = parseCnr(input, api.now());
    if (!parsed.ok) return result({ outcome: "invalid", reason: parsed.reason }, true);
    const { cnr, courtType } = parsed;

    const check = await api.snapshot(CheckDoc, api.conversationId, context);
    if (check !== undefined && check.cnr !== "" && check.cnr !== cnr) {
      return result({ outcome: "error", summary: "This conversation checks a different case" }, true);
    }
    if (check?.fetched) {
      await cleanup(api, context);
      return checkResult(check as CheckState, await storedOrders(api, cnr, context));
    }
    const index = await api.snapshot(WatchIndexDoc, context);
    if (index === undefined || !Object.hasOwn(index.cases, cnr)) {
      return result({ outcome: "error", summary: "Case is not being watched" }, true);
    }
    const adapter: PortalAdapter | undefined = adapters[courtType];
    if (adapter === undefined || adapter.courtType !== courtType) {
      return result({ outcome: "error", summary: `No portal adapter for ${courtType}` }, true);
    }

    const fail = (outcome: CheckOutcome, summary: string, retryAfter: number | null = null) =>
      record(api, cnr, courtType, outcome, summary, retryAfter, context);

    let session: string | null = null;
    try {
      let attempt = 0;
      let answer: CaptchaAnswer | null = null;
      let used: PendingWait | null = null;

      if (api.checkpoint === undefined) {
        // A crash after writing the first wait but before parking reuses that wait.
        const existing = await getWait(api, waitIdFor("captcha", api.taskId, 1), context);
        if (existing !== null) return park(existing, 1);
      } else {
        const { waitId } = api.checkpoint;
        attempt = api.checkpoint.attempt;
        const wait = await getWait(api, waitId, context);
        if (wait === null || wait.type !== "captcha") return await fail("captcha_expired", "CAPTCHA wait is missing");

        const next = await getWait(api, waitIdFor("captcha", api.taskId, attempt + 1), context);
        if (next !== null) {
          await finishWait(api, wait, context);
          return park(next, attempt + 1);
        }

        const memo = `captcha-used:${waitId}`;
        const alreadyUsed = (await api.memo<string>(memo, context)) !== undefined;
        const signal = await api.readSignal(Captcha, wait.signalKey, context);
        if (!alreadyUsed) {
          if (signal?.kind !== "value") {
            return await fail("captcha_expired", "CAPTCHA was not answered in time");
          }
          session = await sessions.load(wait.metadata.sessionRef);
          const claim = randomUUID();
          if (session !== null && (await api.memo<string>(memo, claim, context)) === claim) {
            answer = { session, answer: signal.value.answer.trim() };
          }
        }
        used = wait;
        if (answer === null && attempt >= MAX_CAPTCHA_ATTEMPTS) {
          return await fail("captcha_expired", `CAPTCHA failed after ${MAX_CAPTCHA_ATTEMPTS} attempts`);
        }
      }

      let fetched: PortalResult<CaseSnapshot>;
      try {
        fetched = await adapter.fetchCase(cnr, answer, context);
      } finally {
        if (used !== null && !context.abortSignal?.aborted) await finishWait(api, used, context);
      }

      switch (fetched.kind) {
        case "ok":
          return await recordSnapshot(api, cnr, courtType, fetched.value, context);
        case "not_found":
          return await fail("not_found", "Case was not found on the portal");
        case "error":
          return await fail("error", scrubSession(fetched.message, session), fetched.retryAfter);
        case "captcha":
          if (attempt >= MAX_CAPTCHA_ATTEMPTS) {
            return await fail("captcha_expired", `CAPTCHA failed after ${MAX_CAPTCHA_ATTEMPTS} attempts`);
          }
          return await openWait(api, cnr, attempt + 1, fetched.challenge, context);
      }
    } catch (error) {
      if (context.abortSignal?.aborted) throw error;
      if (error instanceof BudgetExhaustedError) {
        return fail("budget", "Daily request budget exhausted", nextIstMidnight(api.now()));
      }
      if (error instanceof BackoffActiveError) return fail("error", error.message, error.until);
      return fail("error", scrubSession(errorMessage(error), session));
    }
  };

  return defineTool<ReturnType<typeof parameters>, JsonValue, FetchCaseCheckpoint>({
    name: "fetch_case",
    description: "Fetch the current status of a watched case from its official court portal.",
    parameters: parameters(),
    replay: "safe",
    async execute(args, api, context) {
      try {
        return await run(args.cnr, api, context);
      } catch (error) {
        if (context.abortSignal?.aborted) throw redactError(error);
        return result({ outcome: "error", summary: clean(errorMessage(error)) }, true);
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
  return obj({ cnr: str({ minLength: 1, maxLength: 32, description: "16-character CNR of the case" }) });
}
