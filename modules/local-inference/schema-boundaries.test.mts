import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadResponseFormat, matchesSchema, type SchemaNode } from "./lib/json-schema.mts";

function strictObject(properties: Record<string, SchemaNode>): SchemaNode {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

test("schema loading refuses invalid strict-subset keyword values at any level", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "strict-schema-boundaries-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const schemaFile = path.join(workspace, "schema.json");
  const cases: [string, unknown][] = [
    ["non-object root", []],
    ["required omitted", { ...strictObject({}), required: undefined }],
    ["required duplicated", { ...strictObject({ text: { type: "string" } }), required: ["text", "text"] }],
    ["missing required property", { ...strictObject({ text: { type: "string" } }), required: [] }],
    ["undeclared required property", { ...strictObject({}), required: ["ghost"] }],
  ];
  const invalidChildren: [string, SchemaNode][] = [
    ["properties on a string", { type: "string", properties: {} }],
    ["no value constraint", { title: "Unconstrained" }],
    ["unsupported type", { type: ["boolean", "date"] }],
    ["empty enum", { enum: [] }],
    ["multipleOf at zero", { type: "number", multipleOf: 0 }],
    ["string maximum for a number", { type: "number", maximum: "3" } as unknown as SchemaNode],
    ["non-boolean readOnly", { type: "string", readOnly: "yes" }],
    ["non-boolean writeOnly", { type: "string", writeOnly: 1 }],
    ["non-string title", { type: "string", title: false }],
    ["non-array examples", { type: "string", examples: "example" }],
    ["non-boolean uniqueItems", { type: "array", items: { type: "string" }, uniqueItems: 1 } as unknown as SchemaNode],
    ["missing array items", { type: "array" }],
    ["array constraints on a number", { type: "number", maxItems: 2 }],
    ["string constraints on a boolean", { type: "boolean", maxLength: 3 }],
    ["numeric constraints on a string", { type: "string", exclusiveMaximum: 2 }],
  ];
  for (const [name, item] of invalidChildren) cases.push([name, strictObject({ item })]);
  for (const [name, schema] of cases) {
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
    assert.throws(() => loadResponseFormat(schemaFile, workspace), { message: "Invalid strict JSON schema" }, name);
  }
});

test("matching distinguishes Unicode length, exact numeric edges and alternative JSON types", () => {
  const cases: { schema: SchemaNode; accepts: unknown[]; rejects: unknown[] }[] = [
    { schema: { type: "string", minLength: 2, maxLength: 2 }, accepts: ["🙂a", "🙂🙂"], rejects: ["🙂", "🙂aa"] },
    { schema: { type: "number", minimum: 0, maximum: 1 }, accepts: [0, 1, 0.5], rejects: [-0.01, 1.01, Infinity] },
    { schema: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.1 },
      accepts: [0.3, 0.9], rejects: [0, 1, 0.31] },
    { schema: { type: ["null", "boolean"] }, accepts: [null, false], rejects: [0, "false", {}] },
    { schema: { type: "integer", enum: [1, 2] }, accepts: [1, 2], rejects: [3, 2.5] },
    { schema: { const: { type: ["item"] } }, accepts: [{ type: ["item"] }], rejects: [{ type: ["other"] }] },
    { schema: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 2 },
      accepts: [[1], [1, 2]], rejects: [[], [1, 2, 3], [1.5]] },
    { schema: { ...strictObject({ item: { type: "boolean" } }), minProperties: 1, maxProperties: 1 },
      accepts: [{ item: true }], rejects: [{}, { item: true, extra: 0 }] },
  ];
  for (const { schema, accepts, rejects } of cases) {
    for (const value of accepts) assert.equal(matchesSchema(value, schema), true, JSON.stringify({ schema, value }));
    for (const value of rejects) assert.equal(matchesSchema(value, schema), false, JSON.stringify({ schema, value }));
  }
});
