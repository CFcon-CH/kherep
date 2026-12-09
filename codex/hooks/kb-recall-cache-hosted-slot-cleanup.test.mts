import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("synthetic slot cleanup fails the parent test and attempts every removal", () => {
  const module = new URL("./kb-recall-cache-hosted-slot.fixture.mts", import.meta.url).href;
  const code = `
    import test from "node:test";
    import { diagnoseWindowsSlotComparison } from ${JSON.stringify(module)};
    test("synthetic comparison", async t => {
      let provisions = 0;
      await diagnoseWindowsSlotComparison(t, register => {
        const variant = ++provisions;
        register(() => {
          t.diagnostic("synthetic removal attempted " + variant);
          if (variant === 1) throw new Error("hidden-cleanup-detail");
        });
        throw new Error("hidden-provision-detail");
      });
      t.diagnostic("ordinary verdict reached");
    });
  `;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--input-type=module", "--test-reporter=tap", "--eval", code],
    { env, encoding: "utf8", timeout: 10_000, windowsHide: true });
  assert.ifError(result.error);
  assert.match(result.stdout, /Windows ACL slot comparison: legacy redacted=unavailable/);
  assert.match(result.stdout, /Windows ACL slot comparison: exact redacted=unavailable/);
  assert.match(result.stdout, /Windows ACL slot comparison: redacted=probe-stage-unconfirmed/);
  assert.match(result.stdout, /ordinary verdict reached/);
  assert.equal(result.status, 1, "cleanup failure must fail the parent test");
  assert.match(result.stdout, /failureType: 'hookFailed'/);
  assert.match(result.stdout, /Windows ACL slot comparison fixture cleanup failed/);
  assert.equal((result.stdout.match(/synthetic removal attempted [12]/g) ?? []).length, 2);
  assert.match(result.stdout, /synthetic removal attempted 2/);
  assert.doesNotMatch(result.stdout + result.stderr, /hidden-(?:cleanup|provision)-detail/);
});
