// The channel between broker processes and the one resident local ranker of
// this host and user (issue #1028). Local only, never TCP:
//   POSIX    <home>/run/worker.sock, the directory 0700 and the socket 0600
//   Windows  \\.\pipe\kherep-local-ranker-<hash of the cache home>
// Node cannot set a DACL on a named pipe. Every request therefore carries a
// random token that only this user can read (<home>/run/token, 0600, under the
// per-user cache whose profile ACL already excludes other users); the worker
// refuses a request without it. One JSON line per connection each way.
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

export const MAX_LINE = 4 * 1024 * 1024;

export const runDir = (home: string) => path.join(home, "run");
export const tokenFile = (home: string) => path.join(runDir(home), "token");
export const workerFile = (home: string) => path.join(runDir(home), "worker.json");

export function channelOf(home: string, platform: string = process.platform): string {
  if (platform === "win32") return `\\\\.\\pipe\\kherep-local-ranker-${createHash("sha256").update(path.resolve(home).toLowerCase()).digest("hex").slice(0, 16)}`;
  return path.join(runDir(home), "worker.sock");
}

export async function prepareRunDir(home: string): Promise<void> {
  await mkdir(runDir(home), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(runDir(home), 0o700);
}

// A fresh token per worker start, written by the starter under the host lock.
export async function newToken(home: string): Promise<string> {
  await prepareRunDir(home);
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile(home), token, { mode: 0o600 });
  return token;
}

export const readToken = (home: string): Promise<string> => readFile(tokenFile(home), "utf8").then((t) => t.trim(), () => "");

export function tokenMatches(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || given.length !== expected.length || !expected) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// Reads one newline-terminated line, bounded; resolves "" on close without one.
export function readLine(socket: net.Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    const onData = (chunk: Buffer) => {
      data += chunk.toString("utf8");
      const at = data.indexOf("\n");
      if (at >= 0) {
        socket.off("data", onData);
        resolve(data.slice(0, at));
      } else if (data.length > MAX_LINE) {
        socket.destroy();
        reject(new Error("line too long"));
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", () => resolve(""));
  });
}

export type Request = { token: string; op: "ping" | "stop" } | { token: string; op: "rank"; query: string; passages: string[]; device: string; deadlineAt: number };

// One request, one answer, within timeoutMs. A refused connection, a silent
// worker and an unreadable answer are all `null`: the caller treats the
// worker as absent or unresponsive and replaces it under the lock.
export function call(channel: string, request: Request, timeoutMs: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const socket = net.connect(channel);
    const timer = setTimeout(() => { socket.destroy(); resolve(null); }, Math.max(1, timeoutMs));
    socket.once("error", () => { clearTimeout(timer); resolve(null); });
    socket.once("connect", () => {
      socket.write(JSON.stringify(request) + "\n");
      readLine(socket).then((line) => {
        clearTimeout(timer);
        socket.end();
        try {
          const value = JSON.parse(line) as unknown;
          resolve(value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
        } catch {
          resolve(null);
        }
      }, () => { clearTimeout(timer); resolve(null); });
    });
  });
}
