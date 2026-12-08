import fs from "node:fs";
import { createHash } from "node:crypto";
import { isIdentityPublicationGeneration } from "../protocol.mts";
import type { NodePaths } from "./config.mts";
import { pinIdentityStateRoot, type IdentityStateFile, type IdentityStateRoot } from "./identity-state-path.mts";
import { writeDurableFile } from "./inbox.mts";
import { readLabelState } from "./session-labels.mts";
import { readLivenessSnapshot } from "./session-lifecycle.mts";

const MAX_STATE_BYTES = 512 * 1024;
export const IDENTITY_PUBLICATION_ERRORS = [
  "identity-watermark-unavailable", "identity-watermark-invalid", "identity-generation-exhausted",
  "identity-local-state-invalid", "identity-durability-unconfirmed", "identity-recovery-awaiting-observation",
  "identity-publication-writer-unavailable", "identity-publisher-superseded",
] as const;

// Only used before the recovery writer has made any changes.
export class IdentityPublicationWait extends Error {
  constructor(code: "identity-watermark-unavailable" | "identity-recovery-awaiting-observation") {
    super(code);
  }
}

function presentBytes(file: IdentityStateFile): Buffer | null {
  try {
    const stat = fs.lstatSync(file.current());
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) throw new Error("identity-local-state-invalid");
    return fs.readFileSync(file.current());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("identity-local-state-invalid", { cause: error });
  }
}

export function blankIdentityState(bytes: Buffer): boolean {
  return bytes.every(byte => byte === 0) || bytes.toString("utf8").trim() === "";
}

function projectionGeneration(bytes: Buffer | null): number {
  if (!bytes || blankIdentityState(bytes)) return 0;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const { sessions, generation, labelBindingEpoch } = value as Record<string, unknown>;
    // A witness-only marker is an earlier valid intermediate representation.
    if (!Array.isArray(sessions) && !(sessions === undefined && typeof labelBindingEpoch === "string")) throw new Error();
    if (Array.isArray(sessions) && !sessions.every(row => row && typeof row === "object" && typeof row.sessionId === "string")) throw new Error();
    if (generation === undefined) return 0;
    if (generation === null || !isIdentityPublicationGeneration(generation)) throw new Error();
    return generation;
  } catch (cause) { throw new Error("identity-local-state-invalid", { cause }); }
}

function archiveBlank(root: IdentityStateRoot, role: "ledger" | "projection", file: IdentityStateFile, bytes: Buffer): void {
  const digest = createHash("sha256").update(bytes).digest("hex");
  const archive = root.archive(role, digest);
  const previous = presentBytes(archive);
  if (previous === null) writeDurableFile(archive, bytes);
  if (!presentBytes(archive)?.equals(bytes) || !presentBytes(file)?.equals(bytes)) throw new Error("identity-local-state-invalid");
}

export interface IdentityPublicationState {
  generation: number;
  blankLedger?: Buffer;
  blankProjection?: Buffer;
  historyUnavailable: boolean;
  recoveryWatermark?: "empty" | "present";
}

export function prepareIdentityPublication(paths: NodePaths, watermark: number | null | undefined, fresh: boolean,
  root = pinIdentityStateRoot(paths.dir)): IdentityPublicationState {
  if (watermark !== undefined && !isIdentityPublicationGeneration(watermark)) throw new Error("identity-watermark-invalid");
  root.assertCurrent(paths.dir);
  const ledgerFile = root.file("ledger"), projectionFile = root.file("projection", paths.sessions);
  root.file("labels").current();
  const bytes = presentBytes(ledgerFile), projection = presentBytes(projectionFile);
  const ledger = readLivenessSnapshot(paths), labels = readLabelState(paths);
  const blankLedger = bytes && blankIdentityState(bytes) ? bytes : undefined;
  const blankProjection = projection && blankIdentityState(projection) ? projection : undefined;
  if (bytes && !ledger && !blankLedger)
    throw new Error(watermark === undefined ? "identity-watermark-unavailable" : "identity-local-state-invalid");
  let projected: number;
  try { projected = projectionGeneration(projection); }
  catch (cause) {
    if (watermark === undefined) throw new Error("identity-watermark-unavailable", { cause });
    throw cause;
  }
  const missing = !ledger || !projection || !!blankProjection;
  const freshEnrollment = !bytes && !!projection && !blankProjection && projected === 0 && labels?.localGeneration === 0
    && labels.identityGeneration === 0 && labels.version === 1 && labels.bindings.length === 0 && labels.identityVetoes.length === 0;
  if (watermark === undefined && missing && !freshEnrollment) throw new Error("identity-watermark-unavailable");
  const local = Math.max(ledger?.generation ?? 0, projected, labels?.localGeneration ?? 0, labels?.identityGeneration ?? 0);
  const floor = Math.max(watermark ?? 0, local);
  if (!Number.isSafeInteger(floor + 1)) throw new Error("identity-generation-exhausted");
  if (watermark !== undefined && (missing || floor > (ledger?.generation ?? 0)) && !fresh) throw new IdentityPublicationWait("identity-recovery-awaiting-observation");
  if (blankLedger) archiveBlank(root, "ledger", ledgerFile, blankLedger);
  if (blankProjection) archiveBlank(root, "projection", projectionFile, blankProjection);
  const recoveryWatermark = missing && !freshEnrollment && watermark !== undefined ? watermark === null ? "empty" : "present" : undefined;
  return { generation: floor + 1, blankLedger, blankProjection, historyUnavailable: !labels, recoveryWatermark };
}
