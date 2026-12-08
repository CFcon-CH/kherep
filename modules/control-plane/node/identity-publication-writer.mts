import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { NodePaths } from "./config.mts";
import { readJson, writeJsonAtomic } from "./inbox.mts";
import { pinIdentityStateRoot, type IdentityStateFile, type IdentityStateRoot } from "./identity-state-path.mts";
import { acquirePreparedServiceOwnerFile, defaultServiceOwnerProbe, type ServiceOwnerProbe } from "./service-drain.mts";

const held = new Set<string>();
let nativeOwner: ReturnType<ServiceOwnerProbe["current"]> | undefined;
const probe: ServiceOwnerProbe = {
  current: () => (nativeOwner ??= defaultServiceOwnerProbe.current()),
  active: owner => defaultServiceOwnerProbe.active(owner),
};

// Only synchronous file operations belong under this guard. Never await discovery, transport, or a service stop.
export function withIdentityPublicationWriter<T>(paths: NodePaths, write: (root: IdentityStateRoot) => T,
  root = pinIdentityStateRoot(paths.dir)): T {
  root.assertCurrent(paths.dir);
  if (held.has(root.key)) return write(root);
  let release: () => void;
  try {
    release = acquirePreparedServiceOwnerFile(root.file("owner"), "identity-publication-writer-unavailable", probe);
  } catch (cause) { throw new Error("identity-publication-writer-unavailable", { cause }); }
  held.add(root.key);
  let complete = false;
  try {
    const result = write(root);
    complete = true;
    return result;
  } finally {
    held.delete(root.key);
    if (complete) release();
    else try { release(); } catch { /* preserve the original refusal */ }
  }
}

function readClaim(file: IdentityStateFile): string | null {
  const stat = fs.lstatSync(file.current(), { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 256) throw new Error("identity-publication-writer-unavailable");
  const result = readJson<{ claim: unknown }>(file.current());
  return typeof result?.claim === "string" ? result.claim : null;
}

export interface IdentityPublisher { readonly root: IdentityStateRoot; assertCurrent(): void; release(): void }

export function claimIdentityPublisher(paths: NodePaths): IdentityPublisher {
  const root = pinIdentityStateRoot(paths.dir);
  const file = root.file("publisher"), claim = randomUUID();
  withIdentityPublicationWriter(paths, () => writeJsonAtomic(file, { claim }), root);
  return {
    root,
    assertCurrent() {
      if (readClaim(file) !== claim) throw new Error("identity-publisher-superseded");
    },
    release() {
      withIdentityPublicationWriter(paths, () => { if (readClaim(file) === claim) fs.rmSync(file.current()); }, root);
    },
  };
}
