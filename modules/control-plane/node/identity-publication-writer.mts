import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { NodePaths } from "./config.mts";
import { readJson, writeJsonAtomic } from "./inbox.mts";
import { acquirePreparedServiceOwnerFile, defaultServiceOwnerProbe, type ServiceOwnerProbe } from "./service-drain.mts";

const held = new Set<string>();
let nativeOwner: ReturnType<ServiceOwnerProbe["current"]> | undefined;
const probe: ServiceOwnerProbe = {
  current: () => (nativeOwner ??= defaultServiceOwnerProbe.current()),
  active: owner => defaultServiceOwnerProbe.active(owner),
};

// Only synchronous file operations belong under this guard. Never await discovery, transport, or a service stop.
export function withIdentityPublicationWriter<T>(paths: NodePaths, write: () => T): T {
  const root = path.resolve(paths.dir);
  if (held.has(root)) return write();
  let release: () => void;
  try {
    release = acquirePreparedServiceOwnerFile(path.join(root, ".identity-publication.lock"), "identity-publication-writer-unavailable", probe);
  } catch (cause) { throw new Error("identity-publication-writer-unavailable", { cause }); }
  held.add(root);
  try { return write(); }
  finally { held.delete(root); release(); }
}

function readClaim(file: string): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 256) throw new Error("identity-publication-writer-unavailable");
  const result = readJson<{ claim: unknown }>(file);
  return typeof result?.claim === "string" ? result.claim : null;
}

export interface IdentityPublisher { assertCurrent(): void; release(): void }

export function claimIdentityPublisher(paths: NodePaths): IdentityPublisher {
  const file = path.join(paths.dir, ".identity-publisher.json"), claim = randomUUID();
  withIdentityPublicationWriter(paths, () => writeJsonAtomic(file, { claim }));
  return {
    assertCurrent() {
      if (readClaim(file) !== claim) throw new Error("identity-publisher-superseded");
    },
    release() {
      withIdentityPublicationWriter(paths, () => { if (readClaim(file) === claim) fs.rmSync(file); });
    },
  };
}
