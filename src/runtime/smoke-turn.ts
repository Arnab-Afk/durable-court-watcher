import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  Harness,
  ToolResultEntry,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWatcherRegistry, type WatcherExtensionOptions } from "../agent/extension.js";
import { createBudgetGate } from "../state/budget.js";
import { redact, secretVariants } from "../util/secrets.js";
import type { HostWriter } from "./host.js";

export interface SmokeTurnOptions {
  readonly dbPath: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly prompt: string;
  readonly extension?: WatcherExtensionOptions;
  readonly dailyLimit?: number;
}

export interface SmokeTurnResult {
  readonly status: "done" | "unanswered";
  readonly response: string;
  readonly searches: readonly { readonly isError: boolean; readonly text: string }[];
}

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

/** Runs one durable turn with the watcher extension and closes storage before returning. */
export async function runSmokeTurn(options: SmokeTurnOptions, context: Context): Promise<SmokeTurnResult> {
  let harness: Harness | undefined;
  const writer: HostWriter = {
    commit: (change, ctx) => {
      if (harness === undefined) throw new Error("Harness is not open");
      return harness.commit(change, ctx);
    },
  };
  const budget = createBudgetGate({
    writer,
    ...(options.dailyLimit === undefined ? {} : { dailyLimit: options.dailyLimit }),
  });
  const registry = createWatcherRegistry({
    ...options.extension,
    searchHttp: { budget, ...options.extension?.searchHttp },
  });

  const storage = await openNodeSqliteStorage(options.dbPath);
  harness = await Harness.open(
    storage,
    { models: options.models, registry, settings: { retry: { maxRetries: 1 } } },
    context,
  );
  try {
    const root = await harness.root(context, {
      agent: {
        model: options.model,
        maxTurns: 4,
        instructions: "You are a test agent. Follow the user's instructions exactly and answer briefly.",
      },
    });
    const submission = await root.submit({ type: "input", content: options.prompt }, context);
    const settled = await submission.wait(context);
    const { items } = await root.entries({ order: "ascending" }, 100, undefined, context);

    const searches: { isError: boolean; text: string }[] = [];
    let lastError: string | undefined;
    for (const entry of items) {
      const message = entry.model?.[0];
      if (ToolResultEntry.is(entry) && message?.role === "toolResult" && message.toolName === "web_search") {
        searches.push({ isError: message.isError, text: redact(textOf(message.content)) });
      }
      if (AssistantEntry.is(entry) && message?.role === "assistant" && message.errorMessage !== undefined) {
        lastError = message.errorMessage;
      }
    }

    if (settled.status === "done" && settled.type === "input") {
      const answer = items.find((entry) => entry.id === settled.answer)?.model?.[0];
      const response = answer?.role === "assistant" ? textOf(answer.content) : "";
      return { status: "done", response: redact(response), searches };
    }
    const reason = settled.status === "unanswered" ? settled.reason : settled.status;
    const detail = settled.status === "unanswered" && settled.detail !== undefined ? JSON.stringify(settled.detail) : "";
    return {
      status: "unanswered",
      response: redact([reason, detail, lastError].filter(Boolean).join(": ")),
      searches,
    };
  } finally {
    await harness.close(context);
  }
}

export interface StorageScan {
  readonly files: readonly string[];
  readonly bytes: number;
  readonly checked: readonly string[];
  readonly leaked: readonly string[];
}

/** Scans the raw bytes of a SQLite database and its sidecar files for configured secrets. */
export async function scanStorageForSecrets(dbPath: string): Promise<StorageScan> {
  const dir = dirname(dbPath);
  const base = basename(dbPath);
  const files = (await readdir(dir)).filter((name) => name === base || name.startsWith(`${base}-`));
  if (!files.includes(base)) throw new Error(`Storage file ${base} was not found`);

  const secrets = secretVariants();
  const leaked = new Set<string>();
  let bytes = 0;
  for (const name of files) {
    const data = await readFile(join(dir, name));
    bytes += data.byteLength;
    for (const [secret, variants] of secrets) {
      for (const variant of variants) {
        const nested = JSON.stringify(variant).slice(1, -1);
        const encodings = [
          Buffer.from(variant, "utf8"),
          Buffer.from(variant, "utf16le"),
          Buffer.from(nested, "utf8"),
        ];
        if (encodings.some((needle) => data.includes(needle))) leaked.add(secret);
      }
    }
  }
  return { files, bytes, checked: [...secrets.keys()], leaked: [...leaked] };
}
