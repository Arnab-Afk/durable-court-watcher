import type { Context } from "@earendil-works/chord/context";
import { withWatcher } from "../runtime/harness.js";
import { runUntilIdle, type RunSummary } from "../runtime/runner.js";

export function runWatcher(context: Context): Promise<RunSummary> {
  return withWatcher(context, {}, (watcher) => runUntilIdle(watcher, context));
}
