import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { OPERATOR_NODE_ID } from "../protocol-messages.mts";
import { readConfig, type NodePaths } from "./config.mts";
import { isControlPlaneNotice } from "./control-notice.mts";
import type { InboxRecord } from "./inbox.mts";

interface PackageOwner {
  owner: string;
  refs: readonly string[];
  paths: NodePaths;
  cwd: unknown;
  maxBytes: number;
  env?: NodeJS.ProcessEnv;
}

const FIELDS = ["PACKAGE", "OWNER", "GOAL", "ACCEPT", "DEADLINE", "AUTHORITY", "CONTEXT"];

function packageQuery(record: InboxRecord, scope: PackageOwner, nodes: string[]): { id: string; prompt: string } | undefined {
  if (record.state !== "offered" || record.codexOffer?.owner !== scope.owner || record.from.nodeId === OPERATOR_NODE_ID
    || record.proxyOf || isControlPlaneNotice(record.from)) return;
  const lines = record.text.replaceAll("\r\n", "\n").split("\n");
  if (lines.length !== FIELDS.length || lines.some(line => /[\p{Cc}\p{Cf}]/u.test(line))) return;
  const values = lines.map((line, i) => line.startsWith(FIELDS[i] + ": ") ? line.slice(FIELDS[i].length + 2).trim() : "");
  if (!values.every(Boolean)) return;
  const [header, address, goal, , deadline, authority] = values;
  const label = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s+(\S.*)$/.exec(header);
  if (!label || !nodes.some(node => scope.refs.some(ref => address === node + "/" + ref))
    || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Za-z0-9_+:/-]+$/.test(deadline)
    || !/^may: .+ \| must ask operator: .+$/.test(authority)) return;
  return { id: label[1], prompt: label[2] + " " + goal };
}

// Exact offers already passed owner and generation verification and their record
// locks have been released. Enrichment is optional and never changes the offer
// receipt or any byte within the original peer framing.
export async function appendPackageRecall(context: string, offers: readonly InboxRecord[], scope: PackageOwner): Promise<string> {
  const env = scope.env ?? process.env;
  const room = scope.maxBytes - Buffer.byteLength(context);
  if (!offers.length || room < 128 || env.KHEREP_RECALL === "off" || typeof scope.cwd !== "string") return context;
  try {
    const node = readConfig(scope.paths.config);
    if (!node) return context;
    const packages = offers.flatMap(record => {
      const query = packageQuery(record, scope, [node.nodeId, node.name]);
      return query ? [{ record, ...query }] : [];
    });
    if (!packages.length) return context;
    const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), ".codex");
    if (!path.isAbsolute(home)) return context;
    const file = path.join(home, "hooks", "kherep-maestro", "kb-recall.mts");
    const core: typeof import("../../../codex/hooks/kb-recall.mts") = await import(pathToFileURL(file).href);
    const installed = core.installedRecallEnvironment(env);
    if (!installed) return context;
    const blocks = await Promise.all(packages.map(async ({ record, id, prompt }) => {
      const result = await core.recall({ cwd: scope.cwd, prompt, privacyInput: record.text }, { env: installed });
      return result ? "\n\nCentral Brain recall for PACKAGE " + id + ".\n" + core.recallContext(result) : "";
    }));
    let remaining = room;
    return context + blocks.filter(block => {
      const size = Buffer.byteLength(block);
      if (size > remaining) return false;
      remaining -= size;
      return true;
    }).join("");
  } catch { return context; }
}
