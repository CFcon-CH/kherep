import { checkAdvisorCapacity, type AdvisorCapacityCheck } from "../lib/agent-capacity.mts";

const result: AdvisorCapacityCheck = process.argv.length === 3
  ? checkAdvisorCapacity(process.argv[2])
  : { status: "drift", reason: "target-unreadable" };
process.stdout.write(JSON.stringify(result) + "\n");
if (result.status === "drift") process.exitCode = 1;
