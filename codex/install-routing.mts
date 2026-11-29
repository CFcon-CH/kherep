import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkAdvisorCapacity } from "./lib/agent-capacity.mts";
import { updateRouting, rollbackRouting } from "./lib/routing-update.mts";

export function main(args = process.argv.slice(2)): void {
  const [mode, ...rest] = args;
  const capacityIndex = rest.indexOf("--check-advisor-capacity");
  const checkCapacity = capacityIndex >= 0;
  if (checkCapacity) {
    if (mode !== "check") throw new Error("invalid routing command");
    rest.splice(capacityIndex, 1);
  }
  if (!["check", "apply", "rollback"].includes(mode ?? "") || rest.length % 2) throw new Error("invalid routing command");
  const allowed = mode === "rollback" ? ["--codex-home", "--backup-id"] : ["--codex-home", "--config-root", "--example-target"];
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    if (!allowed.includes(rest[i]) || values.has(rest[i]) || !rest[i + 1] || rest[i + 1].startsWith("--")) throw new Error("invalid routing arguments");
    values.set(rest[i], rest[i + 1]);
  }
  if (values.size !== allowed.length) throw new Error("missing routing arguments");
  const codexHome = values.get("--codex-home")!;
  const result = mode === "rollback" ? rollbackRouting({ codexHome, backupId: values.get("--backup-id")! })
    : updateRouting({ codexHome, mode: mode as "check" | "apply", configRoot: values.get("--config-root")!, exampleTarget: values.get("--example-target")! });
  if (!checkCapacity) {
    console.log(JSON.stringify(result));
    return;
  }
  const advisorCapacity = checkAdvisorCapacity(codexHome);
  console.log(JSON.stringify({ ...result, advisorCapacity }));
  if (advisorCapacity.status === "drift") process.exitCode = 1;
}
function isMainModule(): boolean {
  const entry = process.argv[1] || "";
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
      || import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try { main(); } catch { console.error("Routing update refused; target, render binding or backup evidence did not pass validation."); process.exitCode = 1; }
}
