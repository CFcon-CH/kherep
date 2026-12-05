# TOML 1.1 syntax fixtures

These fixtures come from
[toml-test v2.2.0](https://github.com/toml-lang/toml-test/tree/ce08da1ddb075d1c7596d663c7fcba9a2ae02c5c)
at revision `ce08da1ddb075d1c7596d663c7fcba9a2ae02c5c` and retain the upstream
[MIT licence](LICENSE) and Copyright (c) 2018 TOML authors.

The snapshot contains all 681 `.toml` files listed by upstream
`tests/files-toml-1.1.0`, in manifest order. The validator must accept 214
`valid/` inputs and reject 467 `invalid/` inputs. There are no upstream
runners or expected decoder values in this snapshot.

Each line of `toml-1.1.jsonl` is an array of the relative path, encoding, and
source bytes. Valid UTF-8 source is stored as readable JSON strings, including
any original BOM and line endings. The 11 files with malformed UTF-8 use base64
to preserve their bytes. Comments and issue references in fixture text come
from upstream.

| Artifact | SHA-256 |
| --- | --- |
| GitHub source archive at the pinned revision | `0c911f284b19e80300e8905fd4bbb332729a41120b2da79ff206bf5c47809240` |
| Upstream `LICENSE` | `01ef58ee6449fa01a284c10808e27800d66bfea271bc29281125ff8e5642b86f` |
| Upstream `tests/files-toml-1.1.0` | `34561723ac15d445797bb54bd1ea67b360880fc326162772a59a051425b5629f` |
| Decoded inputs in manifest order | `508fb932ef57cf538263cab1c84fa75d9cf87c54b0a67962e2c8dafb8d7970be` |
| `toml-1.1.jsonl` | `7f7280684ad0bed925feab8170bff6ab3eafd7e31ebb270b06e1fc4c52e6d1cd` |

The decoded digest hashes each UTF-8 path, a zero byte, the original file size
as an unsigned eight-byte big-endian integer, and the original bytes. To
reproduce the snapshot offline, save the code below as `generate.mjs` and run
`node generate.mjs <pinned-upstream-tree> <new-toml-1.1.jsonl>` against an exact
source checkout or extracted archive. The generator checks the manifest and
decoded digests before writing a new file.

```js
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [upstream, output] = process.argv.slice(2);
const manifest = readFileSync(join(upstream, "tests/files-toml-1.1.0"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
if (sha256(manifest) !== "34561723ac15d445797bb54bd1ea67b360880fc326162772a59a051425b5629f") {
  throw new Error("Wrong upstream TOML 1.1 manifest");
}
const cases = manifest.toString("utf8").split("\n").filter((name) => name.endsWith(".toml"));
const content = createHash("sha256");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const records = cases.map((name) => {
  if (!/^(valid|invalid)\/[A-Za-z0-9/_.-]+\.toml$/.test(name) || name.split("/").includes("..")) {
    throw new Error("Unexpected fixture path");
  }
  const bytes = readFileSync(join(upstream, "tests", name));
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  content.update(name).update("\0").update(length).update(bytes);
  try {
    return JSON.stringify([name, "utf8", decoder.decode(bytes)]);
  } catch {
    return JSON.stringify([name, "base64", bytes.toString("base64")]);
  }
});
if (content.digest("hex") !== "508fb932ef57cf538263cab1c84fa75d9cf87c54b0a67962e2c8dafb8d7970be") {
  throw new Error("The fixture bytes differ from the pinned source");
}
writeFileSync(output, records.join("\n") + "\n", { flag: "wx" });
```
