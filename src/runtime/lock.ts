import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LOCK_BUSY_EXIT_CODE = 75;

export class LockBusyError extends Error {
  readonly exitCode = LOCK_BUSY_EXIT_CODE;
  constructor(readonly path: string, readonly holderPid: number | null) {
    super(`Another watcher invocation holds ${path}${holderPid === null ? "" : ` (pid ${holderPid})`}`);
    this.name = "LockBusyError";
  }
}

export interface ProcessLock {
  readonly path: string;
  release(): void;
}

const held = new Set<string>();

function holderPid(pidPath: string): number | null {
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: number }).errcode;
  return (code !== undefined && (code & 0xff) === 5) || /database is locked/i.test(String(error));
}

/**
 * Takes an exclusive OS file lock through a dedicated SQLite database.
 * The operating system drops the lock when the process dies, including on SIGKILL,
 * so recovery needs no cleanup handler and no PID liveness check.
 */
export function acquireLock(lockPath: string): ProcessLock {
  const path = resolve(lockPath);
  const pidPath = `${path}.pid`;
  if (held.has(path)) throw new LockBusyError(path, process.pid);
  mkdirSync(dirname(path), { recursive: true });

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: 0 });
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    if (isBusy(error)) throw new LockBusyError(path, holderPid(pidPath));
    throw error;
  }

  held.add(path);
  try {
    writeFileSync(pidPath, `${process.pid}\n`);
  } catch {
    // The PID file is informational only.
  }

  let released = false;
  const connection = db;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      try {
        rmSync(pidPath, { force: true });
      } catch {
        // Informational only.
      }
      try {
        connection.exec("ROLLBACK");
      } finally {
        connection.close();
        held.delete(path);
      }
    },
  };
}
