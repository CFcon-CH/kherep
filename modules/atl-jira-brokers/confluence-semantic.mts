// The semantic half of the neighbour search: one seam, two backends (issue
// #1020). `twg` asks Rovo search (confluence-semantic-twg.mts); `model` ranks a
// pool built on the host with the small model of the calling runtime
// (confluence-semantic-model.mts). Everything either returns is a PROPOSAL,
// filtered afterwards against the space index in confluence-related.mts.
//
// A failed search and a search with no hits are different facts and must not
// collapse into the same empty array (golden rule 12). The reason travels with
// the result, so a caller can say "nothing matched" only when nothing matched.
// No backend ever calls the other: a failure is reported, never papered over.
import type { ConfluenceSession } from "./confluence-contract.mts";
import { runtimeOf, type Runtime } from "./confluence-runtime-label.mts";
import { codexHome } from "./confluence-model-gates.mts";
import { siteOrigin } from "./confluence-session.mts";
import { modelProposals, type ModelDeps } from "./confluence-semantic-model.mts";
import { twgProposals, type TwgDeps } from "./confluence-semantic-twg.mts";
import type { SpaceIndex } from "./confluence-space-index.mts";

export { itemsFrom, resolveTwg, titlesFrom, twgProposals, type TwgDeps, type TwgLookup } from "./confluence-semantic-twg.mts";
// The name every caller and test used before #1020. It stays the twg backend.
export { twgProposals as semanticProposals } from "./confluence-semantic-twg.mts";

// One search hit as the search returned it. The id is the Confluence page id
// when the hit carried a readable one, else empty and the title decides; the
// snippet is the content excerpt the search returned (issue #736).
export interface ProposalItem {
  id: string;
  title: string;
  snippet: string;
}

export interface Proposals {
  titles: string[];
  // The same hits with id and snippet, in the same order. Optional so that an
  // injected search returning titles only still type-checks.
  items?: ProposalItem[];
  // Set when the search could not run. Absent means the search ran; an empty
  // titles list is then a measured result rather than a missing one.
  error?: string;
  // Which backend answered: "twg", "model:claude-code" or "model:codex". Set by
  // the dispatcher only.
  backend?: string;
}

export type ExecLike = (
  file: string,
  args: string[],
  options: { timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

// What the model backend needs from the caller: the inventory the caller has
// already loaded, the session for the one CQL request, and the space key.
export interface SemanticPool {
  session: ConfluenceSession;
  spaceKey: string;
  spaceId: string;
  pages: SpaceIndex;
}

// What a caller passes: the space key twg narrows to, and the pool the model
// backend ranks. A caller that holds the inventory passes both.
export interface SemanticOptions {
  spaceKey?: string;
  pool?: SemanticPool;
}

export type SemanticBackend = "model" | "twg";

// Codex has a protected app session on Windows. Other hosts use Rovo.
export function selectSemanticBackend(runtime: Runtime | undefined, platform: string, override?: string,
  defaults?: Readonly<Record<Runtime, SemanticBackend>>): SemanticBackend | undefined {
  const chosen = override?.trim();
  if (chosen) return chosen === "model" || chosen === "twg" ? chosen : undefined;
  if (runtime && defaults) return defaults[runtime];
  return runtime === "claude-code" || (runtime === "codex" && platform === "win32") ? "model" : "twg";
}

export interface SemanticDeps extends TwgDeps, ModelDeps {
  defaults?: Readonly<Record<Runtime, SemanticBackend>>;
}

export type SemanticSearch = (query: string, limit?: number, deps?: SemanticDeps) => Promise<Proposals>;

// Precedence: an injected search (tests) never reaches here; then
// KHEREP_SEMANTIC_BACKEND; then the default of the bound runtime. A call without
// a bound runtime keeps the pre-#1020 behaviour, the twg backend.
export async function semanticSearch(query: string, limit = 25, deps: SemanticDeps = {}): Promise<Proposals> {
  const env = deps.env ?? process.env;
  const chosen = env.KHEREP_SEMANTIC_BACKEND?.trim();
  const backend = selectSemanticBackend(deps.runtime, deps.platform ?? process.platform, chosen, deps.defaults);
  if (!backend) {
    return { titles: [], items: [], error: `semantic search did not run: KHEREP_SEMANTIC_BACKEND "${chosen}" is not one of model, twg` };
  }
  if (backend === "twg") return { ...(await twgProposals(query, limit, { ...deps, env })), backend: "twg" };
  const answer = await modelProposals(query, limit, { ...deps, env });
  return { ...answer, backend: deps.runtime ? `model:${deps.runtime}` : "model" };
}

// The broker entry file is the runtime (design section 3): each entry binds
// its own credential variable here once. No environment sniffing.
// Test I/O is supplied at construction, never through a CLI flag or MCP argument.
export type SemanticIO = Pick<SemanticDeps, "platform" | "luna" | "trace" | "cli" | "exec" | "read" | "remove">;

export function semanticFor(credEnv: string, env?: NodeJS.ProcessEnv, options: {
  home?: string;
  io?: SemanticIO;
} = {}): SemanticSearch {
  const runtime = runtimeOf(credEnv);
  if (runtime === "claude-code") {
    return (query, limit, deps = {}) => semanticSearch(query, limit, { env, ...deps, ...options.io, runtime });
  }
  const boundEnv = { ...env ?? process.env };
  const siteBinding = { KHEREP_ATL_SITE: boundEnv.KHEREP_ATL_SITE };
  const codexScope = { home: options.home ?? codexHome(boundEnv), origin: () => siteOrigin(siteBinding) };
  return (query, limit, deps = {}) =>
    semanticSearch(query, limit, { ...deps, ...options.io, env: boundEnv, runtime, codexScope });
}
