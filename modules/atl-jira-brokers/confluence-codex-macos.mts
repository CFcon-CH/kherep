import { spawnSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";

import { CODEX_CONSENT_COMMAND, type CodexGrantStore } from "./confluence-codex-auth.mts";
import { CodexTransportError } from "./confluence-codex-http.mts";
import { MACOS_CODEX_NATIVE } from "./confluence-codex-macos-native.mts";
import { macosCodexPipe, MACOS_CODEX_ENV, MACOS_CODEX_MAX } from "./confluence-codex-macos-pipe.mts";

const helperName = "kherep-terra-keychain-v1";
const privateDirectory = "semantic-terra-macos";
const consentHint = `; run ${CODEX_CONSENT_COMMAND} from the Kherep source checkout`;
const unavailable = () => new CodexTransportError("Codex authorization: protected macOS storage is unavailable" + consentHint);
const storageError = () => new CodexTransportError("Codex authorization: protected macOS storage is unavailable; check the unlocked login Keychain" + consentHint);
const browserError = () => new CodexTransportError("Codex authorization: could not open the macOS browser");
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

async function directory(create: boolean): Promise<{ dir: string; uid: number }> {
  if (process.platform !== "darwin") throw unavailable();
  try {
    const { homedir, uid } = userInfo();
    const home = await realpath(homedir);
    const root = path.join(home, ".kherep");
    const dir = path.join(root, privateDirectory);
    for (const [entry, isPrivate] of [[root, false], [dir, true]] as const) {
      if (create) await mkdir(entry, { mode: 0o700 }).catch((error) => {
        if (errno(error) !== "EEXIST") throw error;
      });
      const stat = await lstat(entry);
      if (!stat.isDirectory() || stat.uid !== uid || (isPrivate ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & 0o7022) !== 0)) {
        throw unavailable();
      }
    }
    return { dir, uid };
  } catch {
    throw unavailable();
  }
}

async function helperExists(file: string, uid: number): Promise<boolean> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || !stat.size || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
      throw unavailable();
    }
    return true;
  } catch (error) {
    if (errno(error) === "ENOENT") return false;
    throw unavailable();
  }
}

async function existingHelper(): Promise<string> {
  const { dir, uid } = await directory(false);
  const file = path.join(dir, helperName);
  if (!await helperExists(file, uid)) throw unavailable();
  return file;
}

export const MACOS_CODEX_CLANG_ARGS = [
  "-std=c17", "-D_DARWIN_C_SOURCE", "-Werror", "-Wno-deprecated-declarations", "-O2",
  "-framework", "Security", "-framework", "CoreServices", "-x", "c", "-", "-o",
];

function compileHelper(file: string): void {
  const cwd = path.dirname(file);
  const result = spawnSync("/usr/bin/clang", [...MACOS_CODEX_CLANG_ARGS, file], {
    cwd, env: { ...MACOS_CODEX_ENV, TMPDIR: cwd }, input: MACOS_CODEX_NATIVE,
    stdio: ["pipe", "ignore", "ignore"], timeout: 30_000,
  });
  if (result.status !== 0) {
    throw new CodexTransportError("Codex authorization: macOS helper build failed; install the Apple Command Line Tools and rerun consent");
  }
}

// Only the explicit consent CLI calls this. Publish by hard link to a fixed
// path without replacing an enrolled helper. The second link in the build
// directory is harmless if a process exits before it can clean up.
export async function prepareMacosCodexConsent(): Promise<void> {
  const { dir, uid } = await directory(true);
  const file = path.join(dir, helperName);
  if (await helperExists(file, uid)) return;
  const temporary = await mkdtemp(path.join(dir, ".build-"));
  try {
    const candidate = path.join(temporary, helperName);
    compileHelper(candidate);
    await chmod(candidate, 0o700);
    await link(candidate, file).catch((error) => {
      if (errno(error) !== "EEXIST") throw storageError();
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  if (!await helperExists(file, uid)) throw unavailable();
}

export function macosCodexStore(testHelper?: { file: string; args: string[] }): CodexGrantStore {
  return {
    async transaction(action, signal) {
      signal?.throwIfAborted();
      const file = testHelper?.file ?? await existingHelper();
      const pipe = macosCodexPipe(file, testHelper?.args ?? ["store-v1"], storageError);
      let complete = false;
      try {
        const ready = await pipe.ready(signal);
        if (ready.status === "B" && !ready.bytes.length) throw new CodexTransportError("Codex authorization: protected storage is busy");
        if (ready.status !== "K" || ready.bytes.length) throw storageError();
        signal?.throwIfAborted();
        const value = await action({
          async load() {
            const { status, bytes } = await pipe.exchange("L");
            try {
              if (status === "M" && !bytes.length) return undefined;
              if (status !== "O" || !bytes.length) throw storageError();
              try {
                return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
              } catch {
                throw storageError();
              }
            } finally {
              bytes.fill(0);
            }
          },
          async save(value) {
            // No AbortSignal here. A validated rotated grant must be saved.
            const bytes = Buffer.from(JSON.stringify(value));
            try {
              if (!bytes.length || bytes.length > MACOS_CODEX_MAX) throw storageError();
              const answer = await pipe.exchange("S", bytes);
              if (answer.status !== "O" || answer.bytes.length) throw storageError();
            } finally {
              bytes.fill(0);
            }
          },
        });
        complete = true;
        return value;
      } finally {
        if (!await pipe.close() && complete) throw storageError();
      }
    },
  };
}

export async function openMacosCodexBrowser(url: string): Promise<void> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw browserError();
  }
  if (target.origin !== "https://auth.openai.com" || target.pathname !== "/api/accounts/authorize" ||
    target.username || target.password || target.hash || target.searchParams.has("id_token_hint")) throw browserError();
  const pipe = macosCodexPipe(await existingHelper(), ["browser-v1"], browserError);
  try {
    const ready = await pipe.ready();
    if (ready.status !== "K" || ready.bytes.length) throw browserError();
    const bytes = Buffer.from(url);
    try {
      const answer = await pipe.exchange("U", bytes);
      if (answer.status !== "O" || answer.bytes.length) throw browserError();
    } finally {
      bytes.fill(0);
    }
  } finally {
    await pipe.close();
  }
}
