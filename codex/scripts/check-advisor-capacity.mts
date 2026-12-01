import { checkAdvisorCapacity, type AdvisorCapacityCheck } from "../lib/agent-capacity.mts";

// The Codex home comes from CODEX_HOME, which drift-check.sh resolves; the
// script takes no argument, so no command-line value reaches a file path.
const home = process.env.CODEX_HOME;
const result: AdvisorCapacityCheck = process.argv.length === 2 && home
  ? checkAdvisorCapacity(home)
  : { status: "drift", reason: "target-unreadable" };
process.stdout.write(JSON.stringify(result) + "\n");
if (result.status === "drift") process.exitCode = 1;
