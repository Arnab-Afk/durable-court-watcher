import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { parseCnr } from "../../policy/cnr.js";
import { CaseDoc, CheckDoc, type EffectRecord } from "../../state/docs.js";
import { claimEffect, finishEffect, notifyKey, releaseClaim } from "../../state/effects.js";
import { errorMessage, getSecret, redact, redactError } from "../../util/secrets.js";

const TIMEOUT_MS = 15_000;

function result(value: Record<string, unknown>, isError = false): ToolExecutionResult {
  return {
    output: [{ type: "text", text: redact(JSON.stringify(value)) }],
    ...(isError ? { isError: true } : {}),
  };
}

function existing(record: EffectRecord, key: string): ToolExecutionResult {
  return result({ outcome: record.state, key }, record.state !== "done");
}

export function createNotifyTool() {
  return defineTool({
    name: "notify",
    description: "Send one notification for the change recorded by the current check.",
    parameters: obj({
      cnr: str({ minLength: 1, maxLength: 32, description: "16-character CNR of the case" }),
      changeHash: str({ minLength: 64, maxLength: 64, description: "changeHash from the current check" }),
      message: str({ minLength: 1, maxLength: 2_000, description: "Notification text" }),
    }),
    replay: "unsafe",
    async execute(args, api, context) {
      let sent = false;
      let key = "";
      let cnr = "";
      try {
        const parsed = parseCnr(args.cnr, api.now());
        if (!parsed.ok) return result({ outcome: "error", summary: parsed.reason }, true);
        cnr = parsed.cnr;
        if (!/^[0-9a-f]{64}$/.test(args.changeHash)) {
          return result({ outcome: "error", summary: "changeHash is not valid" }, true);
        }
        const check = await api.snapshot(CheckDoc, api.conversationId, context);
        if (check?.changeHash !== args.changeHash) {
          return result({ outcome: "error", summary: "changeHash does not match the current check" }, true);
        }
        const state = await api.snapshot(CaseDoc, cnr, context);
        if (state === undefined) return result({ outcome: "error", summary: "Case is not being watched" }, true);

        key = notifyKey(cnr, args.changeHash);
        const claimed = await api.commit(
          (tx) => claimEffect(tx, cnr, "sentNotifications", key, api.taskId, api.now()),
          context,
        );
        if (claimed.kind === "missing") return result({ outcome: "error", summary: "Case is not being watched" }, true);
        if (claimed.kind === "existing") return existing(claimed.record, key);

        const url = getSecret("WEBHOOK_URL");
        if (url === undefined) {
          await api.commit((tx) => releaseClaim(tx, cnr, "sentNotifications", key, api.taskId), context);
          return result({ outcome: "error", summary: "WEBHOOK_URL is not set" }, true);
        }

        const body = JSON.stringify({
          type: "notify",
          cnr,
          changeHash: args.changeHash,
          message: redact(args.message).slice(0, 2_000),
          timestamp: new Date(api.now()).toISOString(),
        });
        sent = true;
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": key },
          body,
          signal: AbortSignal.any([context.abortSignal ?? new AbortController().signal, AbortSignal.timeout(TIMEOUT_MS)]),
          redirect: "manual",
        });
        await response.body?.cancel();
        if (response.status >= 200 && response.status < 300) {
          await api.commit(async (tx) => {
            await finishEffect(tx, cnr, "sentNotifications", key, api.taskId, "done", api.now());
            const state = await tx.doc(CaseDoc, cnr, { cnr, courtType: null, now: api.now() });
            if (state.pendingNotify?.changeHash === args.changeHash) state.pendingNotify = null;
          }, context);
          return result({ outcome: "done", key });
        }
        await api.commit((tx) => finishEffect(tx, cnr, "sentNotifications", key, api.taskId, "uncertain", api.now()), context);
        return result({ outcome: "uncertain", key, summary: `Webhook returned HTTP ${response.status}` }, true);
      } catch (error) {
        if (context.abortSignal?.aborted) throw redactError(error);
        if (sent && key !== "" && cnr !== "") {
          await api
            .commit((tx) => finishEffect(tx, cnr, "sentNotifications", key, api.taskId, "uncertain", api.now()), context)
            .catch(() => undefined);
          return result({ outcome: "uncertain", key, summary: redact(errorMessage(error)).slice(0, 300) }, true);
        }
        return result({ outcome: "error", summary: redact(errorMessage(error)).slice(0, 300) }, true);
      }
    },
  });
}
