// One ranker per host (lead decision 5). Recall runs once per dispatch, a turn
// often dispatches several agents, and Codex recalls on its own: parallel
// rankers would each hold the 2.3 GB model and run out of RAM or VRAM. A second
// caller waits within its own deadline, then fails closed.
//
// The recall hooks hard-kill the broker at their deadline, so a lock can
// outlive its owner. A lock whose process is gone, or which is older than any
// ranking can be, is stale and is taken over.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const LOCK_FILE = "ranker.lock";
export const LOCK_MAX_AGE_MS = 5 * 60_000;

export interface LockDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  alive?: (pid: number) => boolean;
  pid?: number;
}

export interface Held { release: () => Promise<void> }

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function stale(file: string, now: number, alive: (pid: number) => boolean): Promise<boolean> {
  try {
    const [text, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
    const owner = JSON.parse(text) as { pid?: unknown; at?: unknown };
    const at = typeof owner.at === "number" ? owner.at : info.mtimeMs;
    if (now - at > LOCK_MAX_AGE_MS) return true;
    return typeof owner.pid !== "number" || !alive(owner.pid);
  } catch (error) {
    // Gone between the failed create and this read: free, try again.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    // Unreadable or half written: stale only once it is old.
    const info = await stat(file).catch(() => null);
    return !info || now - info.mtimeMs > LOCK_MAX_AGE_MS;
  }
}

export async function acquireLock(home: string, deadlineAt: number, deps: LockDeps = {}): Promise<Held | { error: string }> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const alive = deps.alive ?? processAlive;
  const file = path.join(home, LOCK_FILE);
  const token = randomUUID();
  await mkdir(home, { recursive: true });
  for (;;) {
    try {
      await writeFile(file, JSON.stringify({ pid: deps.pid ?? process.pid, at: now(), token }), { flag: "wx", mode: 0o600 });
      return {
        release: async () => {
          // Only our own lock: after a stale takeover the file may be another's.
          const text = await readFile(file, "utf8").catch(() => "");
          if (text.includes(token)) await unlink(file).catch(() => {});
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { error: `the local ranker lock is not writable: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
    }
    const seen = await readFile(file, "utf8").catch(() => "");
    if (await stale(file, now(), alive)) {
      // Take over only the lock that was judged: another waiter may already
      // have replaced it with a fresh one. A narrow race remains between this
      // read and the unlink; it costs memory, never a wrong ranking.
      if (await readFile(file, "utf8").catch(() => "") === seen) await unlink(file).catch(() => {});
      continue;
    }
    if (now() >= deadlineAt) return { error: "the local ranker is busy" };
    await sleep(Math.min(100, Math.max(1, deadlineAt - now())));
  }
}
