import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { acquireLock, LockBusyError } from "../src/runtime/lock.js";
import { tempDir } from "./helpers.js";

describe("process lock", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => ({ dir, cleanup } = await tempDir()));
  afterEach(() => cleanup());

  it("is exclusive and can be reacquired after release", () => {
    const path = join(dir, "watcher.lock.sqlite");
    const lock = acquireLock(path);
    assert.throws(() => acquireLock(path), LockBusyError);
    lock.release();
    lock.release();
    acquireLock(path).release();
  });

  it("recovers after the holder is killed with SIGKILL", async () => {
    const path = join(dir, "watcher.lock.sqlite");
    const moduleUrl = new URL("../src/runtime/lock.js", import.meta.url).href;
    const script = `
      import { acquireLock } from ${JSON.stringify(moduleUrl)};
      process.on("exit", () => process.stdout.write("cleanup\\n"));
      acquireLock(${JSON.stringify(path)});
      process.stdout.write("locked\\n");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    try {
      while (!output.includes("locked")) {
        if (child.exitCode !== null) throw new Error(`child exited early: ${child.exitCode}`);
        await once(child.stdout, "data");
      }

      assert.throws(
        () => acquireLock(path),
        (error: unknown) => error instanceof LockBusyError && error.holderPid === child.pid && error.exitCode === 75,
      );

      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      assert.ok(!output.includes("cleanup"), "holder must die without running cleanup");

      const lock = acquireLock(path);
      lock.release();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});
