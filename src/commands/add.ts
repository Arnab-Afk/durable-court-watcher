import type { Context } from "@earendil-works/chord/context";
import { configure, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CASE_MAX_TURNS, CaseWatch, caseInstructions } from "../agent/tasks/case-watch.js";
import { isStorableCnrKey, parseCnr } from "../policy/cnr.js";
import { withWatcher, type OpenWatcher, type OpenWatcherOptions } from "../runtime/harness.js";
import { CaseDoc, WatchIndexDoc } from "../state/docs.js";
import { redact } from "../util/secrets.js";

export type AddResult = { cnr: string } & (
  | { kind: "added"; courtType: string }
  | { kind: "invalid"; reason: string }
  | { kind: "exists" }
);

export function checkCnrInput(input: string): void {
  if (!isStorableCnrKey(input.trim())) throw new Error("CNR must be a non-empty string without NUL characters");
}

/** Records a case in one commit. Does not start any task. */
export async function recordCase(watcher: OpenWatcher, input: string, context: Context): Promise<AddResult> {
  checkCnrInput(input);
  const now = watcher.now();
  const parsed = parseCnr(input, now);
  const { cnr } = parsed;
  return watcher.harness.commit(async (tx): Promise<AddResult> => {
    const index = await tx.doc(WatchIndexDoc);
    if (Object.hasOwn(index.cases, cnr)) return { cnr, kind: "exists" };
    await tx.doc(CaseDoc, cnr, { cnr, courtType: parsed.courtType, now });
    const entry = { conversationId: null, taskId: null, lastChangeAt: null, disposedAt: null, notFoundCount: 0 };
    if (!parsed.ok) {
      index.cases[cnr] = entry;
      return { cnr, kind: "invalid", reason: parsed.reason };
    }
    const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, conversation.id, {
      model: watcher.model,
      maxTurns: CASE_MAX_TURNS,
      instructions: caseInstructions(cnr),
    });
    const taskId = await tx.createTask(
      CaseWatch,
      { cnr },
      { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true },
    );
    index.cases[cnr] = { ...entry, conversationId: conversation.id, taskId };
    return { cnr, kind: "added", courtType: parsed.courtType };
  }, context);
}

export async function addCase(input: string, context: Context, options: OpenWatcherOptions = {}): Promise<AddResult> {
  checkCnrInput(input);
  const result = await withWatcher(context, options, (watcher) => recordCase(watcher, input, context));
  const line =
    result.kind === "added"
      ? `watching ${result.cnr} (${result.courtType}); the first check happens on the next run`
      : result.kind === "invalid"
        ? `stored invalid CNR ${JSON.stringify(result.cnr)}: ${result.reason}`
        : `already watching ${JSON.stringify(result.cnr)}`;
  process.stdout.write(`${redact(line)}\n`);
  return result;
}
