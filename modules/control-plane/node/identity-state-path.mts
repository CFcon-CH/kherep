import { randomUUID } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";

const names = {
  ledger: "session-liveness.json",
  projection: "sessions.json",
  labels: "session-labels.json",
  publisher: ".identity-publisher.json",
  owner: ".identity-publication.lock",
  enrollmentKey: "node-ed25519.pem",
} as const;
type Name = keyof typeof names;
const invalid = () => new Error("identity-local-state-invalid");
const samePath = (left: string, right: string) => path.relative(left, right) === "";

function identity(stat: BigIntStats): string {
  if (stat.ino <= 0n || stat.birthtimeNs <= 0n) throw invalid();
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

export interface IdentityStateFile {
  readonly requested: string;
  current(): string;
  parent(fd?: number): string;
  temporary(): IdentityStateFile;
  reclaim(): IdentityStateFile;
  bindTemporary(fd: number): void;
}

export interface IdentityStateRoot {
  readonly key: string;
  assertCurrent(dir?: string): void;
  file(role: Name, expected?: string): IdentityStateFile;
  archive(role: "ledger" | "projection", digest: string): IdentityStateFile;
}

// Select the actual configured directory once. An existing ancestor alias
// such as macOS /var is valid, but later changes to that alias are not.
export function pinIdentityStateRoot(dir: string): IdentityStateRoot {
  if (!path.isAbsolute(dir)) throw invalid();
  const original = path.resolve(dir);
  let canonical: string;
  let pinned: string;
  function directory(file: string): string {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isDirectory()) throw invalid();
    return identity(stat);
  }
  try {
    canonical = fs.realpathSync.native(original);
    pinned = directory(canonical);
    if (directory(original) !== pinned) throw invalid();
  } catch { throw invalid(); }

  function parent(fd?: number): string {
    try {
      if (!samePath(canonical, fs.realpathSync.native(original))
        || !samePath(canonical, fs.realpathSync.native(canonical))
        || directory(canonical) !== pinned || directory(original) !== pinned) throw invalid();
      if (fd !== undefined) {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isDirectory() || identity(stat) !== pinned) throw invalid();
      }
      return canonical;
    } catch { throw invalid(); }
  }

  function target(name: string, isTemp = false): IdentityStateFile {
    const file = path.resolve(canonical, name);
    const prefix = canonical.endsWith(path.sep) ? canonical : canonical + path.sep;
    if (!file.startsWith(prefix) || !samePath(path.dirname(file), canonical) || path.basename(file) !== name) throw invalid();
    let tempIdentity: string | undefined;
    function current(): string {
      parent();
      try {
        const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (tempIdentity !== undefined && (!stat || identity(stat) !== tempIdentity)) throw invalid();
        if (stat && (!stat.isFile() || (!isTemp && stat.nlink !== 1n)
          || !samePath(file, fs.realpathSync.native(file)))) throw invalid();
        return file;
      } catch { throw invalid(); }
    }
    return {
      requested: path.join(original, name), current, parent,
      temporary: () => target("." + name + "." + randomUUID() + ".tmp", true),
      reclaim: () => target(name + ".reclaim"),
      bindTemporary(fd) {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!isTemp || tempIdentity !== undefined || !stat.isFile() || stat.nlink !== 1n) throw invalid();
        tempIdentity = identity(stat);
        current();
      },
    };
  }
  return {
    key: canonical + "\0" + pinned,
    assertCurrent(dir = original) {
      if (!path.isAbsolute(dir) || !samePath(original, path.resolve(dir))) throw invalid();
      parent();
    },
    file(role, expected) {
      const file = target(names[role]);
      if (expected !== undefined && (!path.isAbsolute(expected) || !samePath(file.requested, expected))) throw invalid();
      return file;
    },
    archive(role, digest) {
      if (!/^[a-f0-9]{64}$/.test(digest)) throw invalid();
      return target(".identity-recovery-" + names[role] + "-" + digest + ".bak");
    },
  };
}
