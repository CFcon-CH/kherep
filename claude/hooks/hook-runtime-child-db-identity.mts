import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export function initializedDatabaseIdentity(file: unknown): { dev: bigint; ino: bigint } {
  if (typeof file !== "string" || !isAbsolute(file)) throw new Error("initializer connection has no file-backed main database");
  const primary = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!primary?.isFile()) throw new Error("initializer connection main database is not a file");
  return primary;
}
