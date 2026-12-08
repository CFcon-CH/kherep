import type { ClaudeSlotResult, ClaudeSlotSelection } from "../../protocol.mts";
import type { MessageEffects } from "./message-store.mts";

type Phase = "prepare" | "finish";
export type SlotContextDenialReason = "connection_ineligible" | "platform_unsupported" | "slot_platform_mismatch" | "claude_cli_missing";
type PhaseDenialReason = SlotContextDenialReason | "invalid_request" | "context_changed" | "receipt_mismatch" | "expired" | "observed_in_future";
type SnapshotDenialReason = "snapshot_population_invalid" | "snapshot_duplicate" | "snapshot_header_invalid" | "snapshot_proof_invalid"
  | "snapshot_node_invalid" | "snapshot_generation_rollback" | "snapshot_generation_conflict" | "snapshot_unavailable";

type DenialReason = `${Phase}_${PhaseDenialReason}` | SnapshotDenialReason | "snapshot_missing_identity" | "registration_not_accepted"
  | "finish_generation_mismatch" | "finish_actor_missing" | "finish_actor_runtime_ineligible" | "finish_unconfirmed";

type ObservedState = "closed" | "archived" | "deleted" | "unknown" | "other";
type ObservedKind = "background" | "codex" | "other";
type ObservationAge = "60-120s" | "120-600s" | "gt600s";

type SlotDenial = { reason: DenialReason }
  | { reason: "finish_actor_state_ineligible"; observedState: ObservedState }
  | { reason: "finish_actor_kind_ineligible"; observedKind: ObservedKind }
  | { reason: "finish_observation_stale"; observationAge: ObservationAge };

export type ClaudeSlotDecision = ClaudeSlotResult & (
  | { outcome: "denied"; revision: null; denial: SlotDenial; effects?: never }
  | { outcome: "assigned" | "conflict"; revision: number; denial?: never; effects?: MessageEffects }
);

export function deniedClaudeSlot(request: ClaudeSlotSelection, denial: SlotDenial): ClaudeSlotDecision {
  return { kind: "slot-selection", requestId: request.requestId, slot: request.slot, outcome: "denied", revision: null, denial };
}

export function rejectedSlotActorState(state: string): ObservedState {
  switch (state) {
    case "archived": case "closed": case "deleted": case "unknown": return state;
    default: return "other";
  }
}

export function rejectedSlotActorKind(kind: string): ObservedKind {
  switch (kind) {
    case "background": case "codex": return kind;
    default: return "other";
  }
}

export function staleSlotObservationAge(ageMs: number): ObservationAge {
  if (ageMs <= 120_000) return "60-120s";
  if (ageMs <= 600_000) return "120-600s";
  return "gt600s";
}

// Match only the original rejection predicates. Storage and RPC failures
// without a known validation stage stay coarse.
export function rejectedSlotSnapshotReason(error: unknown): Exclude<SnapshotDenialReason, "snapshot_unavailable"> | undefined {
  if (!(error instanceof Error)) return;
  switch (error.message) {
    case "identity-population-invalid": return "snapshot_population_invalid";
    case "identity-duplicate": return "snapshot_duplicate";
    case "identity-snapshot-invalid": return "snapshot_header_invalid";
    case "identity-proof-invalid": return "snapshot_proof_invalid";
    case "identity-node-invalid": return "snapshot_node_invalid";
    case "identity-generation-rollback": return "snapshot_generation_rollback";
    case "identity-generation-conflict": return "snapshot_generation_conflict";
  }
}

export type ReplaceSessionsResult = { ok: true } | {
  ok: false; code: "IDENTITY_SNAPSHOT_REJECTED" | "IDENTITY_SNAPSHOT_UNAVAILABLE"; denialReason?: SnapshotDenialReason;
};

// Private ordinary-snapshot diagnostic categories. The generic wire error stays unchanged.
export function ordinarySnapshotDenial(reason: SnapshotDenialReason | undefined): string {
  switch (reason) {
    case "snapshot_population_invalid": return "identity-population-invalid";
    case "snapshot_duplicate": return "identity-duplicate";
    case "snapshot_header_invalid": return "identity-snapshot-invalid";
    case "snapshot_proof_invalid": return "identity-proof-invalid";
    case "snapshot_node_invalid": return "identity-node-invalid";
    case "snapshot_generation_rollback": return "identity-generation-rollback";
    case "snapshot_generation_conflict": return "identity-generation-conflict";
    default: return "unavailable";
  }
}
