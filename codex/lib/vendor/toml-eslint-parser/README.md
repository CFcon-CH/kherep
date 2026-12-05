# TOML parser provenance

This is the source closure of `src/toml-parser/index.ts` in
[toml-eslint-parser v0.12.0](https://github.com/ota-meshi/toml-eslint-parser/tree/5cf1c615790ae55e637cc934a872f76e43a51b1a).
The annotated tag peels to commit `5cf1c615790ae55e637cc934a872f76e43a51b1a`, also
the npm release's `gitHead`. The upstream [MIT license](LICENSE) applies.

The npm archive has integrity
`sha512-4qHgkGXl0LyFp/3aNoi6dKWuPuxFsCiDtBl5IbJljeYR57+5l3pJHJEW9xPSOu2U1drGlG82tpGqkJz/uJZ2Fw==`.
The source archive from GitHub for that commit has SHA-256
`88b06b9967139d591e077c83d9e0e59f2717eb0548a97aea8a103bfce3e9b741`.

The installer uses only the parser core. The ESLint adapter, visitor keys,
AST traversal and AST-to-value helpers are outside its import closure. The sources were adapted for Node
type stripping by renaming files and relative imports to explicit `.mts`,
marking AST barrel exports as type-only, and replacing the upstream
`CodePoint` and `ValueKind` const enums with literal objects with the same
values. The tokenizer's `before` accumulator has an explicit `number` type.
The installer handles strict UTF-8 and physical newlines at its input
boundary. It validates the document without reserializing it.
