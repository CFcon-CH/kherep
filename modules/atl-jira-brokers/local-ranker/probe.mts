// Source checkout only (issue #1028): `verify`. Two checks against the reference
// committed in probe.json, both computed once outside this code (Rust
// tokenizers for the ids, PyTorch FP32 on BAAI's weights for the logits):
//   tokens   the JS tokenizer plus our pair assembly gives the Rust ids exactly
//   devices  each device scores within PROBE_TOLERANCE and in the same order
// A failing device is disabled on this host with its reason; a missing
// reference verifies nothing and says so (lead decision 3).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { DevicesRecord, DeviceVerdict } from "../confluence-local-cache.mts";
import { pairIds, rankOrder } from "../confluence-local-encode.mts";
import { PROBE_TOLERANCE, type Device } from "../confluence-local-manifest.mts";
import { createScorerWith, ScorerError, type Runtime } from "../confluence-local-scorer.mts";

type Text = string | { repeat: string; times: number };
export interface ProbeFile {
  pairs: { query: Text; passage: Text }[];
  reference: { pairs: { ids_sha256: string; logit: number }[] } | null;
}

const text = (value: Text) => (typeof value === "string" ? value : value.repeat.repeat(value.times));

export function loadProbe(file = path.join(import.meta.dirname, "probe.json")): { pairs: { query: string; passage: string }[]; reference: ProbeFile["reference"] } {
  const probe = JSON.parse(readFileSync(file, "utf8")) as ProbeFile;
  const pairs = probe.pairs.map((pair) => ({ query: text(pair.query), passage: text(pair.passage) }));
  const reference = probe.reference;
  if (reference && reference.pairs.length !== pairs.length) throw new Error("probe.json reference does not cover every pair");
  return { pairs, reference };
}

// The digest the Rust side writes: sha256 of the id array as compact JSON.
export const idsDigest = (ids: readonly number[]) => createHash("sha256").update(JSON.stringify(ids)).digest("hex");

export function tokenParity(rt: Runtime, models: string, probe: ReturnType<typeof loadProbe>): "ok" | "fail" | "missing" {
  if (!probe.reference) return "missing";
  const tokenizer = new rt.tokenizers.Tokenizer(JSON.parse(readFileSync(path.join(models, "tokenizer.json"), "utf8")),
    JSON.parse(readFileSync(path.join(models, "tokenizer_config.json"), "utf8")));
  const ids = (value: string) => tokenizer.encode(value, { add_special_tokens: false }).ids;
  return probe.pairs.every((pair, i) => idsDigest(pairIds(ids(pair.query), ids(pair.passage))) === probe.reference!.pairs[i]!.ids_sha256) ? "ok" : "fail";
}

export async function deviceVerdict(rt: Runtime, models: string, device: Device, probe: ReturnType<typeof loadProbe>): Promise<DeviceVerdict> {
  if (device !== "cpu" && rt.ort.listSupportedBackends && !rt.ort.listSupportedBackends().some((b) => b.name === device)) return { ok: false, reason: "no-ep" };
  let scorer;
  try {
    scorer = await createScorerWith(rt, models, device);
  } catch (error) {
    return { ok: false, reason: error instanceof ScorerError && error.kind === "oom" ? "oom" : "ep-init" };
  }
  try {
    const logits: number[] = [];
    for (const pair of probe.pairs) logits.push(await scorer.score(pair.query, pair.passage));
    const expected = probe.reference!.pairs.map((pair) => pair.logit);
    const maxDelta = Math.max(...logits.map((logit, i) => Math.abs(logit - expected[i]!)));
    const ids = probe.pairs.map((_, i) => ({ id: String(i) }));
    const sameOrder = rankOrder(ids, logits).join() === rankOrder(ids, expected).join();
    return maxDelta <= PROBE_TOLERANCE && sameOrder ? { ok: true, maxDelta } : { ok: false, reason: "probe", maxDelta };
  } catch (error) {
    return { ok: false, reason: error instanceof ScorerError && error.kind === "oom" ? "oom" : "probe" };
  } finally {
    await scorer.release();
  }
}

export async function verifyHost(rt: Runtime, models: string, devices: readonly Device[], manifest: string,
  probe = loadProbe()): Promise<DevicesRecord> {
  if (!probe.reference) return { schema: 1, manifest, reference: "missing", tokens: "missing", devices: {} };
  const record: DevicesRecord = { schema: 1, manifest, reference: "ok", tokens: tokenParity(rt, models, probe), devices: {} };
  // Sequential: never two sessions of the 2.3 GB model at once.
  for (const device of devices) record.devices[device] = await deviceVerdict(rt, models, device, probe);
  return record;
}
