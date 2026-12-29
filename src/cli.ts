import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { addCase } from "./commands/add.js";
import { approveDownload } from "./commands/approve.js";
import type { DeliveryResult } from "./commands/deliver.js";
import { listPending } from "./commands/pending.js";
import { runWatcher } from "./commands/run.js";
import { signalCaptcha } from "./commands/signal.js";
import { loadEnvFile } from "./config.js";
import { LockBusyError, LOCK_BUSY_EXIT_CODE } from "./runtime/lock.js";
import { errorMessage } from "./util/secrets.js";

export const USAGE = [
  "Usage:",
  "  watcher add <cnr>",
  "  watcher run",
  "  watcher pending",
  "  watcher signal <waitId> <answer>",
  "  watcher approve <waitId> [--deny]",
].join("\n");

class UsageError extends Error {}

const deliveryCode = (result: DeliveryResult) => (result === "delivered" ? 0 : 1);

export async function main(argv: readonly string[]): Promise<number> {
  loadEnvFile();
  const [command, ...rest] = argv;
  switch (command) {
    case "add": {
      const [cnr] = rest;
      if (cnr === undefined || rest.length !== 1) throw new UsageError("add takes one CNR");
      await addCase(cnr, context);
      return 0;
    }
    case "run":
      if (rest.length !== 0) throw new UsageError("run takes no arguments");
      await runWatcher(context);
      return 0;
    case "pending":
      if (rest.length !== 0) throw new UsageError("pending takes no arguments");
      await listPending(context);
      return 0;
    case "signal": {
      const [waitId, answer] = rest;
      if (waitId === undefined || answer === undefined || rest.length !== 2) {
        throw new UsageError("signal takes a waitId and an answer");
      }
      return deliveryCode(await signalCaptcha(waitId, answer, context));
    }
    case "approve": {
      const deny = rest.includes("--deny");
      const ids = rest.filter((arg) => arg !== "--deny");
      const [waitId] = ids;
      if (waitId === undefined || ids.length !== 1 || waitId.startsWith("--")) {
        throw new UsageError("approve takes a waitId and an optional --deny");
      }
      return deliveryCode(await approveDownload(waitId, deny, context));
    }
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(`${USAGE}\n`);
      return 0;
    default:
      throw new UsageError(command === undefined ? "missing command" : `unknown command ${JSON.stringify(command)}`);
  }
}

export function exitCodeFor(error: unknown): number {
  if (error instanceof LockBusyError) return LOCK_BUSY_EXIT_CODE;
  if (error instanceof UsageError) return 2;
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${errorMessage(error)}\n`);
      if (error instanceof UsageError) process.stderr.write(`${USAGE}\n`);
      process.exitCode = exitCodeFor(error);
    },
  );
}
