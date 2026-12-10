// The semantic half of the neighbour search: one seam, three backends (issues
// #1020, #1028). `twg` asks Rovo search (confluence-semantic-twg.mts); `model`
// ranks a pool built on the host with the small model of the calling runtime
// (confluence-semantic-model.mts); `local` ranks the same pool with the pinned
// cross-encoder on this host (confluence-semantic-local.mts). Everything any of
// them returns is a PROPOSAL, filtered afterwards against the space index in
// confluence-related.mts.
//
// A failed search and a search with no hits are different facts and must not
// collapse into the same empty array (golden rule 12). The reason travels with
// the result, so a caller can say "nothing matched" only when nothing matched.
// No backend ever calls the other: a failure is reported, never papered over.
import type { ConfluenceSession } from "./confluence-contract.mts";
import { runtimeOf } from "./confluence-runtime-label.mts";
import { codexHome } from "./confluence-model-gates.mts";
import { siteOrigin } from "./confluence-session.mts";
import { localProposals, type LocalDeps } from "./confluence-semantic-local.mts";
import { modelProposals, type ModelDeps } from "./confluence-semantic-model.mts";
import { twgProposals, type TwgDeps } from "./confluence-semantic-twg.mts";
import type { SpaceIndex } from "./confluence-space-index.mts";

export { itemsFrom, resolveTwg, titlesFrom, twgProposals, type TwgDeps, type TwgLookup } from "./confluence-semantic-twg.mts";
export { semanticSearch as semanticProposals };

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
  // Which backend answered: "twg", "local", "model:claude-code" or "model:codex". Set by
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
  recallCache?: import("./confluence-semantic-pool.mts").RecallRankingCache;
  spaceKey?: string;
  pool?: SemanticPool;
}

export type SemanticBackend = "model" | "local" | "twg";

export function selectSemanticBackend(override?: string): SemanticBackend | undefined {
  const chosen = override?.trim() || "model";
  return chosen === "model" || chosen === "local" || chosen === "twg" ? chosen : undefined;
}

export type SemanticDeps = TwgDeps & ModelDeps & LocalDeps;

export type SemanticSearch = (query: string, limit?: number, deps?: SemanticDeps) => Promise<Proposals>;

// An explicit backend overrides the model default. The model route checks
// runtime binding and platform support separately from backend selection.
export async function semanticSearch(query: string, limit = 25, deps: SemanticDeps = {}): Promise<Proposals> {
  const env = deps.env ?? process.env;
  const chosen = env.KHEREP_SEMANTIC_BACKEND?.trim();
  const backend = selectSemanticBackend(chosen);
  if (!backend) {
    return { titles: [], items: [], error: `semantic search did not run: KHEREP_SEMANTIC_BACKEND "${chosen}" is not one of model, local, twg` };
  }
  // The local branch needs no runtime binding: it is the same in both entries.
  if (backend === "local") return { ...(await localProposals(query, limit, { ...deps, env })), backend: "local" };
  if (backend === "twg") return { ...(await twgProposals(query, limit, { ...deps, env })), backend: "twg" };
  const answer = await modelProposals(query, limit, { ...deps, env });
  return { ...answer, backend: deps.runtime ? `model:${deps.runtime}` : "model" };
}

// The broker entry file is the runtime (design section 3): each entry binds
// its own credential variable here once. No environment sniffing.
// Test I/O is supplied at construction, never through a CLI flag or MCP argument.
export type SemanticIO = Pick<SemanticDeps, "platform" | "codexTransport" | "localRanker" | "trace" | "cli" | "exec" | "read" | "remove">;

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
