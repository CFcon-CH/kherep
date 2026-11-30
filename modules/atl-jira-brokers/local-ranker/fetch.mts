// Source checkout only (issue #1028): the pinned download and the runtime
// install that `approve` runs after the operator typed the consent. Nothing in
// the installed tools tree imports this file, so an installed broker cannot
// download anything.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { sha256File } from "../confluence-local-cache.mts";
import type { PinnedFile } from "../confluence-local-manifest.mts";

export const urlOf = (file: PinnedFile) => `https://huggingface.co/${file.repo}/resolve/${file.revision}/${file.path}`;

export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> | null }>;

// Streams to a temporary name, hashing on the way; renames only on an exact
// size and sha256 match. A mismatch deletes the temporary file.
export async function downloadPinned(file: PinnedFile, dir: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<"present" | "fetched"> {
  const target = path.join(dir, file.name);
  if (existsSync(target) && await sha256File(target) === file.sha256) return "present";
  await mkdir(dir, { recursive: true });
  const temporary = `${target}.part-${randomUUID()}`;
  try {
    const response = await fetchImpl(urlOf(file));
    if (!response.ok || !response.body) throw new Error(`download of ${file.name} failed with HTTP ${response.status}`);
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({ transform(chunk: Buffer, _encoding, done) { hash.update(chunk); size += chunk.length; done(null, chunk); } });
    await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>), meter, createWriteStream(temporary, { flags: "wx" }));
    const digest = hash.digest("hex");
    if (size !== file.size || digest !== file.sha256) throw new Error(`${file.name} does not match its pin (size ${size}, sha256 ${digest.slice(0, 12)})`);
    await rename(temporary, target);
    return "fetched";
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export type RunNpm = (args: string[], cwd: string) => Promise<number>;

// npm without a shell: the npm-cli.js beside the running Node binary. Version
// managers that place npm elsewhere fail closed with the manual command.
export function npmCli(execPath: string = process.execPath): string | null {
  const dir = path.dirname(execPath);
  for (const candidate of [path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export const runNpm: RunNpm = (args, cwd) => new Promise((resolve) => {
  const cli = npmCli();
  if (!cli) return resolve(-1);
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: "inherit", windowsHide: true });
  child.on("error", () => resolve(-1));
  child.on("close", (code) => resolve(code ?? -1));
});

export const NPM_CI = ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"];

// The committed lockfile, copied into the cache and installed exactly; the
// install scripts never run (onnxruntime-node's would fetch more binaries).
export async function installRuntime(source: string, target: string, npm: RunNpm = runNpm): Promise<void> {
  await mkdir(target, { recursive: true });
  for (const name of ["package.json", "package-lock.json"]) await copyFile(path.join(source, name), path.join(target, name));
  const code = await npm(NPM_CI, target);
  if (code !== 0) {
    throw new Error(code === -1 ? `npm was not found beside node; run npm ${NPM_CI.join(" ")} in ${target} yourself, then approve again`
      : `npm ci exited with code ${code}`);
  }
}
