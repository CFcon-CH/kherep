import assert from "node:assert/strict";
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
