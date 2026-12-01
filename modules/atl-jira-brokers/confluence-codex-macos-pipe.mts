import { spawn } from "node:child_process";

import { CodexTransportError } from "./confluence-codex-http.mts";

export const MACOS_CODEX_MAX = 96 * 1024;
export const MACOS_CODEX_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
const PIPE_TIMEOUT_MS = 8_000;
const FRAME_HEADER = 5;
type Frame = { status: string; bytes: Buffer };

export function macosCodexPipe(file: string, args: string[], error: () => CodexTransportError) {
  const child = spawn(file, args, { env: MACOS_CODEX_ENV, stdio: ["pipe", "pipe", "ignore"], cwd: "/" });
  let received: Buffer = Buffer.alloc(0);
  let stop: ((error: unknown) => void) | undefined;
  let flush: (() => void) | undefined;
  let broken = false;
  const fail = () => {
    broken = true;
    stop?.(error());
  };
  const exited = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.once("close", fail);
  child.stdout.on("data", (part: Buffer) => {
    if (!flush || received.length + part.length > MACOS_CODEX_MAX + FRAME_HEADER) {
      fail();
      return;
    }
    received = Buffer.concat([received, part]);
    flush();
  });

  function receive(request?: Buffer, signal?: AbortSignal): Promise<Frame> {
    if (broken || flush) return Promise.reject(error());
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => refuse(signal?.reason);
      const timer = setTimeout(() => { broken = true; refuse(error()); }, PIPE_TIMEOUT_MS);
      const clear = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        flush = stop = undefined;
        received = Buffer.alloc(0);
      };
      function refuse(reason: unknown) {
        clear();
        reject(reason);
      }
      stop = refuse;
      flush = () => {
        if (received.length < FRAME_HEADER) return;
        const size = received.readUInt32BE(1) + FRAME_HEADER;
        if (size > MACOS_CODEX_MAX + FRAME_HEADER || received.length > size) return fail();
        if (received.length !== size) return;
        const response = { status: String.fromCharCode(received[0]), bytes: received.subarray(FRAME_HEADER) };
        clear();
        resolve(response);
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (request) child.stdin.write(request, () => request.fill(0));
    });
  }

  return {
    ready: (signal?: AbortSignal) => receive(undefined, signal),
    exchange(op: string, bytes?: Buffer): Promise<Frame> {
      const size = bytes?.length ?? 0;
      if (size > MACOS_CODEX_MAX) return Promise.reject(error());
      const request = Buffer.alloc(FRAME_HEADER + size);
      request.write(op, 0, 1, "ascii");
      request.writeUInt32BE(size, 1);
      bytes?.copy(request, FRAME_HEADER);
      return receive(request);
    },
    async close(): Promise<boolean> {
      child.stdin.end();
      // EOF releases the lock. A synchronous Keychain write already in progress
      // can finish even after timeout, cancellation, or abrupt parent death.
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          exited.then(code => code === 0),
          new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), PIPE_TIMEOUT_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
        child.stdin.destroy();
        child.stdout.destroy();
        child.unref();
      }
    },
  };
}
