import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const SESSION_REF = /^[A-Za-z0-9_-]{1,100}\.json$/;
const IMAGE_NAME = /^[A-Za-z0-9_-]{1,100}\.(png|jpg|gif|webp|img)$/;

export interface StoredChallenge {
  readonly sessionRef: string;
  readonly imagePath: string | null;
}

export interface SessionStore {
  readonly dir: string;
  /** Saves a portal session and its CAPTCHA image under a name derived from `key`. */
  save(key: string, session: string, image: Uint8Array | null): Promise<StoredChallenge>;
  load(sessionRef: string): Promise<string | null>;
  remove(sessionRef: string, imagePath?: string | null): Promise<void>;
  /** Removes every file whose key starts with `prefix`. */
  removePrefix(prefix: string): Promise<void>;
  /** Removes files older than `maxAgeMs` that are not in `keep`. */
  sweep(keep: ReadonlySet<string>, maxAgeMs: number, now?: number): Promise<number>;
}

function imageExtension(image: Uint8Array): string {
  const head = Buffer.from(image.subarray(0, 12));
  if (head.subarray(0, 4).toString("hex") === "89504e47") return "png";
  if (head.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg";
  if (head.subarray(0, 3).toString("latin1") === "GIF") return "gif";
  if (head.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return "img";
}

export function sessionRefFor(key: string): string {
  const ref = `${key}.json`;
  if (!SESSION_REF.test(ref)) throw new Error("Invalid session key");
  return ref;
}

export function createSessionStore(dataDir: string): SessionStore {
  const dir = resolve(dataDir, "sessions");

  const sessionPath = (ref: string) => {
    if (!SESSION_REF.test(ref)) throw new Error("Invalid session reference");
    return join(dir, ref);
  };

  const write = async (path: string, data: string | Uint8Array) => {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, data, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  };

  const list = async () => {
    try {
      return await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };

  const keyOf = (name: string) => name.slice(0, name.indexOf("."));

  const removeKey = async (key: string) => {
    for (const name of await list()) {
      if (keyOf(name) === key) await rm(join(dir, name), { force: true });
    }
  };

  return {
    dir,
    async save(key, session, image) {
      const sessionRef = sessionRefFor(key);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await removeKey(key);
      await write(sessionPath(sessionRef), JSON.stringify({ session }));
      let imagePath: string | null = null;
      if (image !== null && image.byteLength > 0) {
        imagePath = join(dir, `${key}.${imageExtension(image)}`);
        await write(imagePath, image);
      }
      return { sessionRef, imagePath };
    },
    async load(sessionRef) {
      try {
        const parsed = JSON.parse(await readFile(sessionPath(sessionRef), "utf8")) as { session?: unknown };
        return typeof parsed.session === "string" ? parsed.session : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        if (error instanceof SyntaxError) return null;
        throw error;
      }
    },
    async remove(sessionRef, imagePath) {
      sessionPath(sessionRef);
      await removeKey(keyOf(sessionRef));
      if (imagePath) {
        const name = basename(imagePath);
        if (IMAGE_NAME.test(name)) await rm(join(dir, name), { force: true });
      }
    },
    async removePrefix(prefix) {
      for (const name of await list()) {
        if (name.startsWith(prefix)) await rm(join(dir, name), { force: true });
      }
    },
    async sweep(keep, maxAgeMs, now = Date.now()) {
      const kept = new Set([...keep].map(keyOf));
      let removed = 0;
      for (const name of await list()) {
        if (kept.has(keyOf(name))) continue;
        const path = join(dir, name);
        const info = await stat(path).catch(() => null);
        if (info !== null && info.isFile() && now - info.mtimeMs > maxAgeMs) {
          await rm(path, { force: true });
          removed++;
        }
      }
      return removed;
    },
  };
}
