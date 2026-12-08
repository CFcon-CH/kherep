import fs from "node:fs";

import { isNodeId, type NodeFacts, type RuntimeInfo } from "../protocol.mts";
import { ensureDir, normalizeControlUrl, readConfig, writeConfig, type NodeConfig, type NodePaths } from "./config.mts";
import { detectFacts, discoverRuntimes } from "./discovery.mts";
import { generateIdentity, readPrivateKey } from "./identity.mts";
import { writeDurableNewFile } from "./inbox.mts";
import { DEFAULT_POLICY } from "./policy.mts";
import { prepareEnrollmentLabels } from "./session-labels.mts";
import { acquireServiceLock } from "./service-records.mts";
import { withIdentityPublicationWriter } from "./identity-publication-writer.mts";
import { pinIdentityStateRoot } from "./identity-state-path.mts";

export interface OnboardOptions {
  controlUrl: string;
  code: string;
  name?: string;
  paths: NodePaths;
  fetch?: typeof fetch;
  facts?: NodeFacts;
  runtimes?: RuntimeInfo[];
}

function defaultName(hostname: string): string {
  const name = hostname.split(".")[0].replace(/[^\w.-]/g, "-").slice(0, 64);
  return name || "node";
}

// `kherep node onboard`: generate the key pair, exchange the one-time code at
// /node/enroll and write the non-secret config plus the default policy.
export async function onboard(options: OnboardOptions): Promise<NodeConfig> {
  const { paths } = options;
  if (readConfig(paths.config)) throw new Error(`already enrolled (${paths.config}); run "kherep node unenroll" first`);
  const controlUrl = normalizeControlUrl(options.controlUrl);
  const facts = options.facts ?? detectFacts();
  const runtimes = options.runtimes ?? await discoverRuntimes();
  const name = options.name ?? defaultName(facts.hostname);
  if (!/^[\w.-]{1,64}$/.test(name)) throw new Error("node name may use letters, digits, '.', '_' and '-' (max 64)");

  ensureDir(paths.dir);
  const root = pinIdentityStateRoot(paths.dir);
  const key = root.file("enrollmentKey", paths.privateKey);
  const identity = generateIdentity();
  // Reserve this exact key before the server can redeem the one-time code.
  // An exclusive prepared file prevents a competing enrollment from replacing it.
  try { writeDurableNewFile(key, identity.privateKey.export({ type: "pkcs8", format: "pem" })); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw new Error("identity-enrollment-key-present", { cause });
    throw cause;
  }
  let definitiveRefusal = false;
  let nodeId: string;
  try {
    const response = await (options.fetch ?? fetch)(new URL("/node/enroll", controlUrl), {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: options.code, publicKey: identity.publicKey, name, facts, runtimes }),
    });
    const originMatches = response.url ? new URL(response.url).origin === controlUrl : !!options.fetch;
    if (!originMatches) throw new Error("invalid enrollment response origin");
    definitiveRefusal = response.status >= 400 && response.status < 500;
    const body = await response.json().catch(() => ({})) as { nodeId?: unknown; error?: unknown };
    if (response.status !== 201 || !isNodeId(body.nodeId)) {
      throw new Error("enrollment refused (" + response.status + (typeof body.error === "string" ? ": " + body.error : "") + ")");
    }
    nodeId = body.nodeId;
  } catch (error) {
    // A lost or ambiguous reply can follow a successful redemption. Preserve its key.
    if (!definitiveRefusal) throw new Error("identity-enrollment-unconfirmed", { cause: error });
    try { if (readPrivateKey(key.current()).publicKey === identity.publicKey) fs.rmSync(key.current()); }
    catch { /* preserve the definitive enrollment refusal */ }
    throw error;
  }

  const config: NodeConfig = {
    version: 1, controlUrl, nodeId, name, publicKey: identity.publicKey,
    privateKeyFile: paths.privateKey, policyFile: paths.policy, enrolledAt: new Date().toISOString(),
  };
  // Publish the accepted enrollment under the existing local service transaction guard.
  // No daemon can read the final config before the key and the new empty label context.
  root.assertCurrent(paths.dir);
  const release = acquireServiceLock(paths);
  try {
    if (readConfig(paths.config)) throw new Error("already enrolled");
    if (readPrivateKey(key.current()).publicKey !== identity.publicKey)
      throw new Error("identity-local-state-invalid");
    if (!fs.existsSync(paths.policy)) fs.writeFileSync(paths.policy, JSON.stringify(DEFAULT_POLICY, null, 2) + "\n", { mode: 0o600 });
    withIdentityPublicationWriter(paths, () => {
      prepareEnrollmentLabels(paths, config, root);
      ensureDir(paths.outbox);
      writeConfig(paths.config, config);
    }, root);
  } finally { release(); }
  return config;
}

export interface NodeStatusReport {
  enrolled: boolean;
  config?: NodeConfig;
  privateKeyPresent?: boolean;
}

export function nodeStatus(paths: NodePaths): NodeStatusReport {
  const config = readConfig(paths.config);
  if (!config) return { enrolled: false };
  return { enrolled: true, config, privateKeyPresent: fs.existsSync(config.privateKeyFile) };
}

// `kherep node unenroll`: destroys the local identity. Phase 1 has no
// node-initiated revocation call, so the server-side binding is removed by the
// operator (DELETE /api/nodes/{id}); the returned nodeId is what to revoke.
export function unenroll(paths: NodePaths): { nodeId: string | null } {
  const config = readConfig(paths.config);
  fs.rmSync(config?.privateKeyFile ?? paths.privateKey, { force: true });
  fs.rmSync(paths.config, { force: true });
  return { nodeId: config?.nodeId ?? null };
}
