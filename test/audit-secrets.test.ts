import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { auditSecrets } from "../src/audit-secrets.js";
import { createSessionStore } from "../src/portals/sessions.js";
import { tempDir, withEnv } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/audit-secrets.js", import.meta.url));
const SECRETS = {
  RESPAN_API_KEY: "audit-respan-key-1234",
  WEBHOOK_URL: "https://hooks.example.test/in/audit-webhook-token-5678",
  EXA_API_KEY: "audit-exa-key-9012",
};
const COOKIE = "audit-cookie-value-3456";

describe("secret audit", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let restore: () => void;
  let paths: { dbPath: string; requestLog: string; webhookLog: string; sessionsDir: string };

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    restore = withEnv({ ...SECRETS, SEARCH_API_KEY: undefined });
    await mkdir(join(dir, "data"));
    await mkdir(join(dir, "logs"));
    const sessions = createSessionStore(join(dir, "data"));
    await sessions.save("captcha-1-1", JSON.stringify({ cookies: [{ name: "custom", value: COOKIE, path: "/" }] }), null);
    paths = {
      dbPath: join(dir, "data", "watcher.sqlite"),
      requestLog: join(dir, "logs", "requests.jsonl"),
      webhookLog: join(dir, "logs", "webhook-events.jsonl"),
      sessionsDir: sessions.dir,
    };
    for (const path of [paths.dbPath, paths.requestLog, paths.webhookLog]) await writeFile(path, "clean");
  });

  afterEach(async () => {
    restore();
    await cleanup();
  });

  const cli = () =>
    spawnSync(process.execPath, [CLI], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, WATCHER_DATA_DIR: join(dir, "data"), WATCHER_LOG_DIR: join(dir, "logs") },
    });

  it("passes clean output", async () => {
    const result = await auditSecrets(paths);
    assert.deepEqual(result.leaked, []);
    assert.deepEqual(result.unset, []);
    assert.equal(result.files.length, 3);
    assert.equal(cli().status, 0);
  });

  it("finds each secret in each file", async () => {
    const cases: [string, string][] = [...Object.entries(SECRETS), ["portal session cookie", COOKIE]];
    for (const path of [paths.dbPath, paths.requestLog, paths.webhookLog]) {
      for (const [name, value] of cases) {
        await writeFile(path, `x ${value} y`);
        assert.deepEqual((await auditSecrets(paths)).leaked, [name]);
      }
      await writeFile(path, "clean");
    }
  });

  it("finds known cookie names after session files are gone", async () => {
    await writeFile(paths.requestLog, "HCSERVICES_SESSID=[redacted]");
    assert.deepEqual((await auditSecrets(paths)).leaked, []);
    await writeFile(paths.requestLog, "HCSERVICES_SESSID=abcdefghijklmnop");
    assert.deepEqual((await auditSecrets(paths)).leaked, ["portal session cookie"]);
  });

  it("scans saved artifacts alongside or without the live database", async () => {
    const artifactsDir = join(dir, "artifacts");
    await mkdir(artifactsDir);
    await writeFile(join(artifactsDir, "watcher.sqlite"), "clean");
    await writeFile(join(artifactsDir, "requests.jsonl"), "clean");
    assert.equal((await auditSecrets({ ...paths, artifactsDir })).files.length, 5);

    await writeFile(join(artifactsDir, "requests.jsonl"), SECRETS.RESPAN_API_KEY);
    const run = cli();
    assert.equal(run.status, 1);
    assert.match(run.stdout, /data\/watcher\.sqlite.*artifacts\/requests\.jsonl/);

    await rm(join(dir, "data"), { recursive: true });
    const only = await auditSecrets({ ...paths, artifactsDir });
    assert.deepEqual(only.leaked, ["RESPAN_API_KEY"]);
    assert.equal(only.files.length, 4);
  });

  it("exits non-zero without printing the leaked value", async () => {
    await writeFile(paths.webhookLog, SECRETS.EXA_API_KEY);
    const run = cli();
    assert.equal(run.status, 1);
    assert.match(run.stderr, /EXA_API_KEY/);
    assert.ok(!(run.stdout + run.stderr).includes(SECRETS.EXA_API_KEY));
  });
});
