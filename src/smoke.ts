import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { loadConfig, loadEnvFile } from "./config.js";
import { createRespanModels } from "./model/respan.js";
import { runSmokeTurn, scanStorageForSecrets } from "./runtime/smoke-turn.js";
import { errorMessage, requireSecret } from "./util/secrets.js";

const PROMPT =
  'Call the web_search tool exactly once with the query "Supreme Court of India official website" and limit 2. ' +
  "Then reply in one sentence with the title of the first result.";

async function main(): Promise<number> {
  loadEnvFile();
  const config = loadConfig();
  requireSecret("RESPAN_API_KEY");
  if (config.searchProvider === "exa") requireSecret("EXA_API_KEY");

  const { models, model } = createRespanModels(config.modelId);
  await mkdir(config.dataDir, { recursive: true });
  const dir = await mkdtemp(join(config.dataDir, "smoke-"));
  const dbPath = join(dir, "smoke.sqlite");
  console.log(`Model: ${model.modelId} via ${model.provider}`);
  console.log(`Search provider: ${config.searchProvider}`);

  try {
    const turn = await runSmokeTurn(
      {
        dbPath,
        models,
        model,
        prompt: PROMPT,
        dailyLimit: config.dailyRequestLimit,
        extension: {
          searchHttp: { userAgent: config.userAgent, logPath: join(config.logDir, "requests.jsonl") },
        },
      },
      context,
    );

    for (const search of turn.searches) {
      console.log(`\nweb_search ${search.isError ? "error" : "result"}:\n${search.text}`);
    }
    console.log(`\nModel response (${turn.status}):\n${turn.response}`);

    const scan = await scanStorageForSecrets(dbPath);
    if (scan.leaked.length > 0) {
      console.error(`\nFAIL: found ${scan.leaked.join(", ")} in SQLite storage`);
      return 1;
    }
    console.log(`\nStorage scan: none of ${scan.checked.join(", ")} found in ${scan.bytes} bytes (${scan.files.join(", ")})`);

    if (turn.status !== "done") {
      console.error("FAIL: the turn did not complete");
      return 1;
    }
    if (turn.searches.length === 0) {
      console.error("FAIL: the model did not call web_search");
      return 1;
    }
    if (turn.searches.some((search) => search.isError)) {
      console.error("FAIL: web_search returned an error");
      return 1;
    }
    console.log("PASS");
    return 0;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`Smoke test failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  },
);
