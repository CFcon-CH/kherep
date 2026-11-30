// The channel between broker processes and the one resident local ranker of
// this host and user (issue #1028). Local only, never TCP.
//
// Each worker start picks an unpredictable channel name (a Unix socket in the
// 0700 run directory, or a named pipe) and a random secret, and writes both to
// <home>/run/worker.json (0600; on Windows the run directory is restricted to
// the current user's SID). Clients read the name from that file and never
// compute it. Before any query or passage crosses, both sides prove the secret
// without sending it: the client sends a nonce, the worker answers with its
// nonce and HMAC(secret, "worker", nonces), the client checks it and only then
// sends HMAC(secret, "client", nonces) with the request. A squatter that does
// not know the secret receives a nonce and nothing else.
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

export const MAX_LINE = 4 * 1024 * 1024;
export const UNTRUSTED = "the local ranker channel did not prove the worker's secret; nothing was sent";

export const runDir = (home: string) => path.join(home, "run");
export const workerFile = (home: string) => path.join(runDir(home), "worker.json");

export interface WorkerRecord { pid: number; channel: string; secret: string; startedAt: number; beat: number }

export function newChannel(home: string, platform: string = process.platform): string {
  const name = randomBytes(16).toString("hex");
  return platform === "win32" ? `\\\\.\\pipe\\kherep-local-ranker-${name}` : path.join(runDir(home), `w-${name}.sock`);
}
export const newSecret = () => randomBytes(32).toString("hex");

let restricted: string | undefined;
// Windows: no inherited entries, full control for the current user's SID only.
function restrictToUser(dir: string): void {
  const system32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const csv = execFileSync(path.join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/.exec(csv)?.[1];
  if (!sid) throw new Error("the current user's SID is unknown");
  execFileSync(path.join(system32, "icacls.exe"), [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], { stdio: "ignore", windowsHide: true });
  restricted = dir;
}

export async function prepareRunDir(home: string): Promise<void> {
  await mkdir(runDir(home), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(runDir(home), 0o700);
  else if (restricted !== runDir(home)) restrictToUser(runDir(home));
}

export async function readRecord(home: string): Promise<WorkerRecord | null> {
  try {
    const value = JSON.parse(await readFile(workerFile(home), "utf8")) as Partial<WorkerRecord>;
    return typeof value.pid === "number" && typeof value.channel === "string" && typeof value.secret === "string" && /^[0-9a-f]{64}$/.test(value.secret)
      ? value as WorkerRecord : null;
  } catch {
    return null;
  }
}

export const writeRecord = (home: string, record: WorkerRecord) => writeFile(workerFile(home), JSON.stringify(record), { mode: 0o600 });

export const proof = (secret: string, role: "worker" | "client", clientNonce: string, workerNonce: string) =>
  createHmac("sha256", Buffer.from(secret, "hex")).update(`${role}\n${clientNonce}\n${workerNonce}`).digest("hex");

export function proofMatches(given: unknown, expected: string): boolean {
  return typeof given === "string" && given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// Buffered newline-delimited reader: several lines per connection.
export class Lines {
  private data = "";
  private waiting: ((line: string | null) => void) | undefined;
  private ended = false;
  constructor(socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.data += chunk.toString("utf8");
      if (this.data.length > MAX_LINE) socket.destroy();
      this.flush();
    });
    const end = () => { this.ended = true; this.flush(); };
    socket.once("close", end);
    socket.once("error", end);
  }
  private flush(): void {
    if (!this.waiting) return;
    const at = this.data.indexOf("\n");
    if (at < 0 && !this.ended) return;
    const resolve = this.waiting;
    this.waiting = undefined;
    if (at < 0) return resolve(null);
    const line = this.data.slice(0, at);
    this.data = this.data.slice(at + 1);
    resolve(line);
  }
  next(): Promise<string | null> {
    return new Promise((resolve) => { this.waiting = resolve; this.flush(); });
  }
}

export const parse = (line: string | null): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(line ?? "") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

export type Request = { op: "ping" | "stop" } | { op: "rank"; query: string; passages: string[]; device: string; deadlineAt: number };

// One authenticated request, one answer, within timeoutMs. `null` is a worker
// that is absent, silent or unreadable; "untrusted" is a peer that could not
// prove the secret, which received nothing but a nonce.
export function call(record: WorkerRecord, request: Request, timeoutMs: number): Promise<Record<string, unknown> | null | "untrusted"> {
  return new Promise((resolve) => {
    const socket = net.connect(record.channel);
    const lines = new Lines(socket);
    const finish = (value: Record<string, unknown> | null | "untrusted") => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
    socket.once("error", () => finish(null));
    socket.once("connect", async () => {
      const clientNonce = randomBytes(32).toString("hex");
      socket.write(JSON.stringify({ hello: clientNonce }) + "\n");
      const hello = parse(await lines.next());
      if (!hello) return finish(null);
      const workerNonce = typeof hello.nonce === "string" ? hello.nonce : "";
      if (!/^[0-9a-f]{64}$/.test(workerNonce) || !proofMatches(hello.proof, proof(record.secret, "worker", clientNonce, workerNonce))) return finish("untrusted");
      socket.write(JSON.stringify({ proof: proof(record.secret, "client", clientNonce, workerNonce), request }) + "\n");
      finish(parse(await lines.next()));
    });
  });
}
