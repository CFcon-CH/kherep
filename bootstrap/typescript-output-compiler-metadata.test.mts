import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { FIXTURE_MODULE, outputFixture } from "./typescript-output-proof-fixture.mts";
import { verifyCompiledOutput } from "./typescript-output-proof.mts";

const cases = [
  {
    name: "a module package manifest containing a JSON array is refused before compiler launch",
    file: ["package.json"],
    value: [],
    message: "Compiled output proof: invalid module package.json",
  },
  {
    name: "a lockfile packages array is refused before compiler launch",
    file: ["package-lock.json"],
    value: { name: "compiled-example", lockfileVersion: 3, packages: [] },
    message: "Compiled output proof: invalid module lock packages",
  },
  {
    name: "an empty installed TypeScript version is refused before compiler launch",
    file: ["node_modules", "typescript", "package.json"],
    value: { name: "typescript", version: "", bin: { tsc: "bin/tsc" } },
    message: "Compiled output proof: invalid installed TypeScript version",
  },
];

for (const { name, file, value, message } of cases) {
  test(name, (t) => {
    const fixture = outputFixture(t);
    fs.writeFileSync(path.join(fixture.moduleRoot, ...file), JSON.stringify(value));
    const start = t.mock.method(childProcess, "spawnSync", () => assert.fail("compiler launch should not be attempted"));

    assert.throws(() => verifyCompiledOutput(fixture.root, FIXTURE_MODULE), { message });
    assert.equal(start.mock.callCount(), 0);
  });
}
