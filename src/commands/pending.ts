import type { Context } from "@earendil-works/chord/context";
import { formatWait, withWatcher } from "../runtime/harness.js";
import type { PendingWait } from "../state/docs.js";
import { listOpenWaits } from "../state/waits.js";

export async function listPending(context: Context): Promise<PendingWait[]> {
  const waits = await withWatcher(context, { readOnly: true }, (watcher) => listOpenWaits(watcher.harness, context));
  if (waits.length === 0) process.stdout.write("no unresolved waits\n");
  for (const wait of waits) process.stdout.write(`${formatWait(wait)}\n`);
  return waits;
}
