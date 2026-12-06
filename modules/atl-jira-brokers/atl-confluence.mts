#!/usr/bin/env node
// Codex Confluence broker. Credential values are read only through
// KHEREP_ATL_CRED_FILE_CODEX; the Claude broker beside it reads its own
// variable and neither can reach the other's. Paths, credentials and access
// tokens are never printed.
//
// The placement of these files in a directory named after Jira is deliberate
// and explained at the top of confluence-session.mts.
import { realpathSync } from "node:fs";
import { readFile as nodeReadFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { CliArgsError, EN, helpText, isHelp, parseVerbArgs, type VerbTable } from "./atlassian-cli-args.mts";
import { ConfluenceError } from "./confluence-contract.mts";
import { createPage, findSpace, getPage, representationFor } from "./confluence-content.mts";
import {
  cmdChildren,
  cmdContext,
  cmdMove,
  cmdOrphans,
  cmdRelated,
  cmdSearch,
  cmdSpace,
  cmdStitch,
  type NeighbourCliContext,
} from "./confluence-neighbour-cli.mts";
import { cmdLabels, ensureRuntimeLabel } from "./confluence-label-cli.mts";
import { cmdList } from "./confluence-list-cli.mts";
import { requireResolvableAnchors } from "./confluence-related.mts";
import { semanticFor, type SemanticIO } from "./confluence-semantic.mts";
import { createSession } from "./confluence-session.mts";
import { bodyOf, cmdDelete, cmdGet, cmdPurge, cmdSelftest, cmdUpdate, printPage, UNKNOWN } from "./confluence-page-cli.mts";

import { cmdDrainage } from './confluence-drainage-cli.mts';
import { cmdEvidence } from './confluence-evidence-cli.mts';
import { cmdValidate } from './confluence-observation-validate.mts';

const CRED_ENV = "KHEREP_ATL_CRED_FILE_CODEX";

// The neighbour verbs define the widest context, so the CLI adopts theirs
// rather than keeping a second copy that can drift away from it.
export type CliContext = NeighbourCliContext;

// credEnv is omitted on purpose: which credential variable this CLI reads is
// not injectable, or a caller could point the Codex broker at the Claude file.
export type Injected = Partial<Omit<CliContext, "credEnv">> & { semanticIO?: SemanticIO };

export type Args = Record<string, string | undefined>;

// Abort throws instead of ending the process, so every failure path stays
// testable. The exit code is set only at the CLI boundary below.
class CliFailure extends Error {
  cliMessage: string;

  constructor(message: string) {
    super(message);
    this.cliMessage = message;
  }
}

function fail(message: string): never {
  throw new CliFailure(message);
}

// What each verb reads, and nothing else. The parser and the help text are
// both generated from this table, so neither can drift from the other.
const BODY = { body: "<text>", "body-file": "<path>" };
export const FLAGS = {
  create: {
    required: { space: "<key>", title: "<title>", format: "<storage|wiki|adf>" },
    oneOf: [BODY],
    optional: { parent: "<id>", labels: "<a,b>" },
  },
  update: { required: { id: "<id>", format: "<storage|wiki|adf>" }, oneOf: [BODY], optional: { title: "<title>", message: "<text>", "expected-version": "<n>" } },
  get: { required: { id: "<id>" }, optional: { format: "<storage|adf>" }, valueless: ["body-only"] },
  delete: { required: { id: "<id>" } },
  purge: { required: { id: "<id>" } },
  labels: { required: { id: "<id>" }, optional: { labels: "<a,b>", remove: "<a,b>", "keep-runtime": "<runtime-label>" } },
  move: { required: { id: "<id>", parent: "<id>" } },
  space: { required: { space: "<key>" } },
  children: { required: { id: "<id>" } },
  related: { required: { space: "<key>", title: "<title>" }, optional: { topic: "<text>", id: "<id>", limit: "<n>" } },
  search: { required: { space: "<key>", query: "<terms>" }, optional: { limit: "<n>", format: "recall|recall-cache-v1" } },
  list: { required: { space: "<key>" }, optional: { "title-contains": "<text>", label: "<name>", limit: "<n>" } },
  context: { required: { space: "<key>", id: "<id>" } },
  orphans: { required: { space: "<key>" } },
  stitch: { required: { space: "<key>" }, optional: { id: "<id>", topic: "<text>", out: "<receipt>", candidates: "<receipt>", decisions: "<file>", limit: "<n>", "per-orphan": "<n>" } },
  drainage: { required: { space: "<key>" }, optional: { ids: "<id,id>", "exclude-ids": "<id,id>", "repo-root": "<path>", ref: "<ref>" }, valueless: ["metadata-approved"] },
  evidence: { required: { mode: "<prepare|decide|verify|report|record>" }, optional: { id: "<id>", space: "<key>", out: "<path>", record: "<path>", measurement: "<path>", "out-body": "<path>", "body-file": "<path>",
    records: "<path,path>", "repo-root": "<path>", "superseded-by": "<id>", kind: "<code|tracker|live|doc>", excluded: "<private|unavailable>", reason: "<slug>", "max-age-days": "<n>" }, valueless: ["body-approved"] },
  validate: { required: { format: "<storage>", "body-file": "<path>", labels: "<a,b>" } },
  selftest: {},
} satisfies VerbTable;

type Verb = keyof typeof FLAGS;

async function cmdCreate(ctx: CliContext, args: Args): Promise<number> {
  // Before anything reaches the network: an unsupported representation is a
  // caller error, not a site error.
  const representation = representationFor(args.format);
  const title = (args.title ?? "").trim();
  if (!title) fail("--title is missing.");
  const value = await bodyOf(ctx, args, fail);
  const session = createSession(ctx);
  const space = await findSpace(session, args.space ?? "");
  if (!space) fail("No space with that key is visible to the service account.");
  // Before the write, not after.
  await requireResolvableAnchors(session, value, space.id);
  const page = await createPage(session, {
    spaceId: space.id, title, representation, value, parentId: args.parent,
  });
  if (!page.id) fail("create returned no page id, so nothing about it can be verified.");
  printPage(ctx, page);
  // Every page gets a runtime label, with or without --labels (issue #318).
  const labelled = await ensureRuntimeLabel(session, page.id, (args.labels ?? "").split(","), CRED_ENV, ctx.env)
    .catch((error: unknown) => {
      ctx.logError(`Page ${page.id} exists, but its runtime label could not be written.`);
      throw error;
    });
  for (const line of labelled.lines) ctx.log(line);
  // Golden rule 13: the broker's own report is not evidence. The authorship
  // this broker exists to fix is proven by READING THE PAGE BACK.
  const readback = await getPage(session, page.id);
  ctx.log(`readback authorId: ${readback.authorId || UNKNOWN}`);
  if (readback.authorId) return 0;
  ctx.logError("The page was created, but its author could not be read back. Authorship is UNVERIFIED.");
  return 1;
}

const COMMANDS: Record<Verb, (ctx: CliContext, args: Args) => Promise<number>> = {
  create: cmdCreate,
  update: (ctx, args) => cmdUpdate(ctx, args, fail),
  get: cmdGet,
  delete: cmdDelete,
  purge: cmdPurge,
  labels: cmdLabels,
  move: cmdMove,
  space: cmdSpace,
  children: cmdChildren,
  related: cmdRelated,
  search: cmdSearch,
  list: cmdList,
  context: cmdContext,
  orphans: cmdOrphans,
  stitch: cmdStitch,
  drainage: cmdDrainage,
  evidence: cmdEvidence,
  validate: (ctx, args) => cmdValidate(ctx, args, fail),
  selftest: cmdSelftest,
};

async function readRecallQuery(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > 4096) throw new ConfluenceError("Recall query exceeds its byte limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function runCli(argv: string[], injected: Injected = {}): Promise<number> {
  const ctx: CliContext = {
    readBodyBytes: injected.readBodyBytes,
    readRecallQuery: injected.readRecallQuery ?? readRecallQuery,
    env: injected.env ?? process.env,
    credEnv: CRED_ENV,
    readFile: injected.readFile ?? nodeReadFile,
    fetch: injected.fetch ?? globalThis.fetch,
    log: injected.log ?? ((line) => console.log(line)),
    logError: injected.logError ?? ((line) => console.error(line)),
    now: injected.now ?? (() => Date.now()),
    semantic: injected.semantic ?? semanticFor(CRED_ENV, injected.env, { io: injected.semanticIO }),
    writeOut: injected.writeOut ?? ((chunk) => { process.stdout.write(chunk); }),
    // Fresh per run. That binding is what makes the token cache safe.
    session: {},
  };
  const [command, ...rest] = argv;
  if (isHelp(command)) {
    for (const line of helpText(FLAGS, EN)) ctx.log(line);
    return 0;
  }
  try {
    // One line on purpose: the contract test reads this source and requires the
    // verbs of this usage string to be exactly the keys of FLAGS.
    if (!Object.hasOwn(FLAGS, command)) fail("Usage: create | update | get | delete | purge | labels | move | space | children | related | search | list | context | orphans | stitch | drainage | evidence | validate | selftest. Run help for the flags of each verb.");
    const verb = command as Verb;
    return await COMMANDS[verb](ctx, parseVerbArgs(verb, FLAGS[verb], rest, EN));
  } catch (error) {
    let message = "Internal error.";
    if (error instanceof CliFailure || error instanceof ConfluenceError) message = error.cliMessage;
    else if (error instanceof CliArgsError) message = error.message;
    if (command === "search" && error instanceof CliArgsError && rest.includes("--format")) {
      ctx.log('{"status":"unavailable"}');
      return 2;
    }
    ctx.logError(message);
    // search keeps its research contract: exit 1 is a measured "no match", so a
    // call that never searched is unavailable (2), not a zero.
    if (command === "search" && error instanceof CliArgsError) {
      ctx.log("status: unavailable");
      return 2;
    }
    return 1;
  }
}

// Node loads the main module from its real path, so a script started through a
// symlinked directory (macOS /var -> /private/var) matches only after realpath;
// under --preserve-symlinks-main it keeps the path as given, so both count.
// It needs no main flag on import.meta, which Node 23 and 24.0-24.1 lack.
function isMainModule(): boolean {
  const entry = process.argv[1] || "";
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
      || import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

// Only on a direct call. Without this guard every import - and therefore every
// test - would execute the command.
if (isMainModule()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
