import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TomlStructureError } from "./toml-block-structure.mts";
import { validateWrittenToml } from "./written-config-toml.mts";

test("validates TOML 1.1 with a leading UTF-8 BOM, CRLF and escaped carriage return without changing the bytes", () => {
  const text = '\uFEFF[fixture]\r\nvalue = {\r\n  text = "line\\rnext",\r\n}\r\n';
  const bytes = Buffer.from(text);
  assert.doesNotThrow(() => validateWrittenToml(bytes));
  assert.deepEqual(bytes, Buffer.from(text));
});

test("rejects invalid UTF-8 and physical bare CR with a fixed diagnostic", () => {
  const inputs = [
    Buffer.from([0x61, 0x3d, 0x22, 0x80, 0x22]),
    Buffer.from('value = """line\rnext"""\n'),
  ];
  for (const bytes of inputs) {
    assert.throws(() => validateWrittenToml(bytes), (error) =>
      error instanceof TomlStructureError && error.message === "Cannot read the TOML structure safely" && !("cause" in error)
    );
  }
});

const corpus = readFileSync(new URL("./fixtures/toml-test-v2.2.0/toml-1.1.jsonl", import.meta.url));
const fixtures = corpus.toString("utf8").trimEnd().split("\n").map((line) => {
  const [name, encoding, value] = JSON.parse(line) as [string, "utf8" | "base64", string];
  return { name, encoding, bytes: Buffer.from(value, encoding) };
});

test("uses the complete, byte-exact upstream TOML 1.1 input corpus", () => {
  const uniqueNames = new Set(fixtures.map(({ name }) => name));
  assert.equal(fixtures.length, 681);
  assert.equal(uniqueNames.size, fixtures.length);
  assert.equal(fixtures.filter(({ name }) => name.startsWith("valid/")).length, 214);
  assert.equal(fixtures.filter(({ name }) => name.startsWith("invalid/")).length, 467);
  assert.equal(fixtures.filter(({ encoding }) => encoding === "base64").length, 11);
  assert.equal(createHash("sha256").update(corpus).digest("hex"),
    "7f7280684ad0bed925feab8170bff6ab3eafd7e31ebb270b06e1fc4c52e6d1cd");

  const decoded = createHash("sha256");
  for (const { name, bytes } of fixtures) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    decoded.update(name).update("\0").update(length).update(bytes);
  }
  assert.equal(decoded.digest("hex"), "508fb932ef57cf538263cab1c84fa75d9cf87c54b0a67962e2c8dafb8d7970be");
});

for (const { name, bytes } of fixtures) {
  test("TOML 1.1 " + name, () => {
    if (name.startsWith("valid/")) {
      assert.doesNotThrow(() => validateWrittenToml(bytes));
    } else {
      assert.throws(() => validateWrittenToml(bytes), TomlStructureError);
    }
  });
}
