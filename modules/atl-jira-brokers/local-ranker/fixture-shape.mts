#!/usr/bin/env node
// Source checkout only (issue #1028): the shape of the frozen #1020 files, so a
// judge map can be written without anyone reading their content. Prints key
// paths, value types and array lengths; never a string, number or boolean
// value, and a key only when it is a plain identifier (a key that is a query or
// a title is data, so it prints as <key> with a count). Errors print a class.
//
//   node modules/atl-jira-brokers/local-ranker/fixture-shape.mts <file.json> [...]
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const MAP_WIDTH = 16;

interface Seen { types: Set<string>; count: number; min?: number; max?: number; keys?: number }

export function shape(value: unknown): string[] {
  const seen = new Map<string, Seen>();
  const note = (path: string, type: string, extra: Partial<Seen> = {}) => {
    const entry = seen.get(path) ?? { types: new Set<string>(), count: 0 };
    entry.types.add(type);
    entry.count++;
    if (extra.min !== undefined) entry.min = Math.min(entry.min ?? Infinity, extra.min);
    if (extra.max !== undefined) entry.max = Math.max(entry.max ?? 0, extra.max);
    if (extra.keys !== undefined) entry.keys = Math.max(entry.keys ?? 0, extra.keys);
    seen.set(path, entry);
  };
  const walk = (node: unknown, path: string, depth: number): void => {
    if (depth > 8) return note(path, "deeper");
    if (Array.isArray(node)) {
      note(path, "array", { min: node.length, max: node.length });
      for (const item of node) walk(item, `${path}[]`, depth + 1);
    } else if (node && typeof node === "object") {
      const keys = Object.keys(node);
      // A key that is not an identifier, or a wide object, is a map keyed by
      // data (a query, a title, an id): all its keys print as <key>.
      const map = keys.length > MAP_WIDTH || keys.some((key) => !IDENTIFIER.test(key));
      note(path, map ? "map" : "object", { keys: keys.length });
      for (const key of keys) walk((node as Record<string, unknown>)[key], `${path}.${map ? "<key>" : key}`, depth + 1);
    } else {
      note(path, node === null ? "null" : typeof node);
    }
  };
  walk(value, "$", 0);
  return [...seen].map(([path, s]) => [path, [...s.types].sort((a, b) => a.localeCompare(b, "en")).join("|"), `seen=${s.count}`,
    ...(s.min !== undefined ? [`length=${s.min}..${s.max}`] : []), ...(s.keys !== undefined ? [`keys<=${s.keys}`] : [])].join("\t"));
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  for (const [i, file] of process.argv.slice(2).entries()) {
    try {
      console.log(`file ${i + 1}`);
      for (const line of shape(JSON.parse(readFileSync(file, "utf8")))) console.log(line);
    } catch (error) {
      // JSON.parse messages quote the input; print the class only.
      console.log(`error\t${(error as Error)?.name ?? "Error"}`);
      process.exitCode = 1;
    }
  }
}
