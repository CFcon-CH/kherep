import { TomlStructureError } from "./toml-block-structure.mts";
import { TOMLParser } from "./vendor/toml-eslint-parser/toml-parser/index.mts";

// A leading UTF-8 BOM is permitted and removed by the decoder without changing the file.
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function validateWrittenToml(bytes: Uint8Array): void {
  try {
    const text = utf8.decode(bytes);
    // Physical TOML newlines are LF or CRLF. Keep the original input for the parser.
    if (!/\r(?!\n)/u.test(text)) {
      new TOMLParser(text, { tomlVersion: "1.1.0" }).parse();
      return;
    }
  } catch {
    // Parser or decoding diagnostics may contain operator configuration.
  }
  throw new TomlStructureError("Cannot read the TOML structure safely");
}
