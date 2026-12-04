import path from "node:path";

import { advisorCapacityFragments } from "./agent-capacity-config.mts";
import { hasExactExternalDeliverHooks, pointControlPlaneHooksAt } from "./control-plane-hook-path.mts";
import type { McpCompatibilityOptions, McpProjection, McpServerSpec, PluginMcpServer } from "./contracts.mts";
import * as managedConfig from "./managed-config.mts";
import { repairManagedMcp } from "./mcp-config-repair.mts";
import { recoverManagedMcpProjection } from "./mcp-operator-binding.mts";
import * as parityConfig from "./parity-config.mts";
import { preserveExternalPostToolPositions } from "./post-tool-trust-position.mts";
import { recognizeHistoricalManagedConfig } from "./historical-managed-artifacts.mts";
import { configureMemoryNotify } from "./memory-provider.mts";
import { reanchorSplitManagedBlock, UnknownManagedFragmentError, type Reanchored } from "./managed-block-split.mts";
import { managedNodePaths, withManagedNodePaths } from "./node-path.mts";
import { OBSERVATION_SERVER } from "./observation-projection.mts";
import { managedOutboxRoots, projectOutboxWritableRoot } from "./outbox-writable-root.mts";
import { managedFragmentFamily, retiredCentralBrainFragments, retireUnmanagedCentralBrainTable } from "./retired-central-brain.mts";
import type { RetiredCentralBrainRender } from "./retired-central-brain.mts";
import { enableHooks, setMarkedBlock, setTopLevelSetting, topLevelSetting } from "./text-merge.mts";
import { restoreToolApprovals } from "./tool-approval-tables.mts";
import { hasTomlStringReference, rewriteExactTomlStringArgs } from "./toml-args.mts";
import { scanDocument } from "./toml-block-structure.mts";

const MCP_TABLE_HEADER = /^[^\S\n\r\u2028\u2029]*\[\s*mcp_servers\s*\./m;
const UNMATCHED_MCP = "Refusing to retain unmatched MCP tables in the managed block";
const OBSERVATION_TABLE = `mcp_servers.${OBSERVATION_SERVER}`;
export interface ConfigUpgradeOptions {
  startMarker: string;
  endMarker: string;
  knownManagedFragments: string[];
  managedReplacement: string;
  mcpServerNames: string[];
  retiredBridge: string;
  currentBridge: string;
}

export interface ConfigUpgradeResult {
  config: string;
  managedFragment: "created" | "current" | "replaced";
  migratedMcpServers: string[];
}

export interface ManagedConfigOptions {
  includeOwnedAdvisorCapacity?: boolean;
  // Issue #737. Only with --apply-root-model-policy: the effective root role pair.
  applyRootModel?: { model: string; effort: string };
  observationPublisher?: import("./observation-projection.mts").ObservationProjection;
  memoryProvider?: "unconfigured";
  retiredCentralBrain?: RetiredCentralBrainRender;
  observationStopHook?: boolean;
  startMarker: string;
  endMarker: string;
  retiredMcpServerNames: string[];
  registryProjections: McpProjection[];
  pluginMcpServers: Record<string, PluginMcpServer>;
  // Plugin servers an install renders only on request. A block with or without
  // them is the installer's own; every older block lacks them.
  optionalPluginMcpServers?: Record<string, PluginMcpServer>;
  // Earlier renders of those optional servers (issue #376: the native OAuth
  // Atlassian table, or a service-account table for another token file). A
  // block carrying one of them is the installer's own as well.
  predecessorOptionalPluginMcpServers?: Record<string, PluginMcpServer>[];
  contextHook: string;
  contextWorkspace?: string;
  recallHooks?: boolean;
  hookDir: string;
  node: string;
  registry: string;
  registryBridge: string;
  registryRuntime: string;
  memoryNotifyHook: string;
  mcpCompatibility?: McpCompatibilityOptions;
  controlPlaneHook?: string;
  // Issue #72. The Control Plane outbox, made a writable root of the sandbox.
  controlPlaneOutbox?: string;
  messagingClient?: parityConfig.MessagingClientRenderOptions;
}

interface PluginSet {
  plugins: Record<string, PluginMcpServer>;
  predecessorPlugins: Record<string, PluginMcpServer>;
}

function wouldReassignObservationPayload(config: string, offset: number, candidate: string, replacement: string): boolean {
  if (!candidate.includes(`[${OBSERVATION_TABLE}]`)) return false;
  const end = offset + candidate.length;
  const publisher = scanDocument(config.replace(/^\uFEFF/, " ")).tables.find(({ address, span }) =>
    address === OBSERVATION_TABLE && span.start >= offset && span.start < end && span.end > end);
  if (!publisher) return false;
  // TOML leaves ordinary keys attached to the preceding table even past a marker comment.
  const carry = config.slice(end, publisher.span.end);
  return carry.split("\n").some((line) => line.trim() && !line.trimStart().startsWith("#"))
    && !scanDocument(replacement).tables.some(({ address }) => address === OBSERVATION_TABLE);
}

export function replaceExactManagedFragment(
  config: string,
  startMarker: string,
  endMarker: string,
  knownFragments: string[],
  replacement: string,
): string {
  const validated = setMarkedBlock(config, startMarker, endMarker, replacement);
  const start = config.indexOf(startMarker);
  if (start < 0) return validated;
  const bodyStart = start + startMarker.length;
  const bodyEnd = config.indexOf(endMarker, bodyStart);
  const body = config.slice(bodyStart, bodyEnd);
  const next = replacement.trim();
  const candidates = [...knownFragments].map((fragment) => fragment.trim())
    .filter(Boolean).sort((left, right) => right.length - left.length);
  // Issue #921: such a table can be a tool approval the re-anchor lifts.
  const unmatched = () => new UnknownManagedFragmentError([next, ...candidates], UNMATCHED_MCP);
  const currentOffset = body.indexOf(next);
  if (currentOffset >= 0) {
    if (body.indexOf(next, currentOffset + next.length) >= 0) {
      throw new Error("Refusing to replace an ambiguous exact known managed fragment");
    }
    const remainder = body.slice(0, currentOffset) + body.slice(currentOffset + next.length);
    if (!MCP_TABLE_HEADER.test(remainder)) return config;
    // A shorter render can be the prefix of a complete, exactly known predecessor.
  }

  for (const candidate of candidates) {
    if (currentOffset >= 0 && !candidate.startsWith(next)) continue;
    const offset = body.indexOf(candidate);
    if (offset < 0) continue;
    if (body.indexOf(candidate, offset + candidate.length) >= 0) {
      throw new Error("Refusing to replace an ambiguous exact known managed fragment");
    }
    const remainder = body.slice(0, offset) + body.slice(offset + candidate.length);
    if (MCP_TABLE_HEADER.test(remainder)) throw unmatched();
    const absolute = bodyStart + offset;
    if (wouldReassignObservationPayload(config, absolute, candidate, next)) throw unmatched();
    return config.slice(0, absolute) + next + config.slice(absolute + candidate.length);
  }
  if (currentOffset >= 0) throw unmatched();
  throw new UnknownManagedFragmentError([next, ...candidates]);
}

export function migrateExactUnmanagedMcpArg(
  config: string,
  name: string,
  oldArg: string,
  newArg: string,
  startMarker: string,
  endMarker: string,
): { config: string; migrated: boolean } {
  const source = String(config);
  const range = managedConfig.mcpTableRange(source, name);
  if (!range) return { config: source, migrated: false };
  const managedStart = source.indexOf(startMarker);
  const managedEnd = source.indexOf(endMarker);
  if (managedStart >= 0 && managedEnd > managedStart
      && range.start > managedStart && range.start < managedEnd) {
    return { config: source, migrated: false };
  }

  let rewritten;
  try {
    rewritten = rewriteExactTomlStringArgs(range.text, oldArg, newArg);
  } catch {
    throw new Error(`Retired bridge reference for mcp_servers.${name} could not be migrated safely`);
  }
  if (hasTomlStringReference(rewritten.text, oldArg)) {
    throw new Error(`Retired bridge reference for mcp_servers.${name} could not be migrated safely`);
  }
  if (!rewritten.migrated) return { config: source, migrated: false };
  return {
    config: source.slice(0, range.start) + rewritten.text + source.slice(range.end),
    migrated: true,
  };
}

function unmanagedMcpText(config: string, startMarker: string, endMarker: string): string {
  const start = config.indexOf(startMarker);
  const end = config.indexOf(endMarker);
  const unmanaged = start >= 0 && end > start
    ? config.slice(0, start) + config.slice(end + endMarker.length) : config;
  let active = false;
  return unmanaged.split(/(?<=\n)/).filter((line) => {
    if (/^\s*\[/.test(line)) active = /^\s*\[\s*mcp_servers\s*\./.test(line);
    return active;
  }).join("");
}

export function preserveConfigUpgrade(
  config: string,
  options: ConfigUpgradeOptions,
): ConfigUpgradeResult {
  const hadManagedBlock = config.includes(options.startMarker);
  const migratedMcpServers: string[] = [];
  let next = config;
  for (const name of new Set(options.mcpServerNames)) {
    const migration = migrateExactUnmanagedMcpArg(
      next, name, options.retiredBridge, options.currentBridge,
      options.startMarker, options.endMarker,
    );
    next = migration.config;
    if (migration.migrated) migratedMcpServers.push(name);
  }
  if (hasTomlStringReference(
    unmanagedMcpText(next, options.startMarker, options.endMarker),
    options.retiredBridge,
  )) {
    throw new Error("Retired bridge reference remains in an unknown unmanaged MCP table");
  }
  const upgraded = replaceExactManagedFragment(
    next, options.startMarker, options.endMarker,
    options.knownManagedFragments, options.managedReplacement,
  );
  return {
    config: upgraded,
    managedFragment: !hadManagedBlock ? "created" : upgraded === next ? "current" : "replaced",
    migratedMcpServers,
  };
}

// Issue #737 (replaces the #212 xhigh fill). The top-level model and effort are
// the operator's native root state: kept as they are, absence included, unless
// the explicit root apply writes the effective root role pair.
export interface ReasoningEffortReport {
  status: "preserved-absent" | "preserved-existing" | "applied";
  value: string | null;
}

// The receipt shows a plain TOML string unquoted and anything else as written.
function reportedValue(raw: string): string {
  const quoted = /^(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/.exec(raw);
  return quoted ? quoted[1] ?? quoted[2] : raw;
}

export function prepareManagedConfig(config: string, options: ManagedConfigOptions) {
  let baseline = config;
  let anchored: Reanchored | undefined;
  let result: ReturnType<typeof prepareAnchoredConfig>;
  try {
    result = prepareAnchoredConfig(config, options);
  } catch (error) {
    // Issue #274. A block the Codex app split around its trust tables is matched
    // again once the split is undone; any other unknown block still refuses.
    if (!(error instanceof UnknownManagedFragmentError)) throw error;
    // Issue #921: a retired server's tables, which the install removes anyway, hold no lift back.
    const candidate = managedConfig.removeMcpTables(config, options.retiredMcpServerNames, markers(options));
    const withCapacity = options.includeOwnedAdvisorCapacity
      ? advisorCapacityFragments(candidate, markers(options), error.knownFragments) : [];
    const reanchor = (fragments: string[]) => reanchorSplitManagedBlock(candidate, options.startMarker, options.endMarker, fragments);
    anchored = (withCapacity.length ? reanchor(withCapacity) : undefined) ?? reanchor(error.knownFragments);
    if (!anchored) throw error;
    baseline = anchored.config;
    result = prepareAnchoredConfig(baseline, options, config);
  }
  // Issue #921. The operator's tool approvals keep their text, unless their server is gone.
  const restored = restoreToolApprovals(result.config, options.startMarker, options.endMarker, anchored?.held ?? [], anchored?.lifted ?? []);
  // Bytes the install leaves as they were are a current block, also when it took the re-anchor.
  let managedFragment = result.managedFragment;
  if (managedFragment !== "created" && restored === config) managedFragment = "current";
  else if (managedFragment !== "created" && (anchored || restored !== result.config)) managedFragment = "replaced";
  result = { ...result, config: restored, managedFragment };
  preserveExternalPostToolPositions(baseline, result.config, options.startMarker, options.endMarker);
  return result;
}

function markers(options: ManagedConfigOptions): { start: string; end: string } {
  return { start: options.startMarker, end: options.endMarker };
}

function hasUnmanagedObservationPublisher(config: string, options: ManagedConfigOptions): boolean {
  const text = config.replace(/^\uFEFF/, "");
  const start = text.indexOf(options.startMarker), end = text.indexOf(options.endMarker, start);
  return scanDocument(text).tables.some(({ address, span }) => address === OBSERVATION_TABLE
    && (span.start < start || span.start >= end));
}

// `original` is the config as read, before a re-anchor, for the receipt.
function prepareAnchoredConfig(config: string, options: ManagedConfigOptions, original = config) {
  const retiredMcpServers = options.retiredMcpServerNames.map((name) => ({
    name,
    status: managedConfig.removeMcpTables(original, [name], markers(options)) !== original ? "removed" : "absent",
  }));
  let migrated = managedConfig.removeMcpTables(config, options.retiredMcpServerNames, markers(options));
  const recoveredMcpServers = new Set<string>();
  const registryProjections = options.registryProjections.map((projection) => {
    if (projection.transport === "http" || projection.transport === "stdio") return projection;
    const recovered = recoverManagedMcpProjection(
      projection.name, migrated,
      {
        node: options.node, runtime: options.registryRuntime,
        registry: options.registry, registryBridge: options.registryBridge,
      },
      { start: options.startMarker, end: options.endMarker },
    );
    if (recovered) recoveredMcpServers.add(projection.name);
    return recovered ?? projection;
  });
  const effectiveOptions = { ...options, registryProjections };
  const repaired = repairManagedMcp(migrated, { ...effectiveOptions, mcpServers: [] });
  migrated = repaired.config;
  const { existingManagedMcp, mcpServers, repairedMcpServers } = repaired;
  const retiredBridge = path.join(path.dirname(options.registryBridge), "registry-http-bridge.js");
  const pluginMcpServers = Object.fromEntries(Object.entries(options.pluginMcpServers)
    .filter(([name]) => !managedConfig.hasUnmanagedMcp(
      config, name, options.startMarker, options.endMarker,
    )));
  // Optional servers render first, so neither block form is a substring of the other.
  const optionalVariants = [options.optionalPluginMcpServers || {}, ...(options.predecessorOptionalPluginMcpServers || [])];
  const optionalNames = new Set(optionalVariants.flatMap((servers) => Object.keys(servers)));
  const withoutOptional = (servers: Record<string, PluginMcpServer>) =>
    Object.fromEntries(Object.entries(servers).filter(([name]) => !optionalNames.has(name)));
  const base: PluginSet = {
    plugins: withoutOptional(pluginMcpServers), predecessorPlugins: withoutOptional(options.pluginMcpServers),
  };
  const pluginSets: PluginSet[] = [base, ...optionalVariants
    .map((servers) => Object.fromEntries(Object.entries(servers)
      .filter(([name]) => !managedConfig.hasUnmanagedMcp(config, name, options.startMarker, options.endMarker))))
    .filter((optional) => Object.keys(optional).length)
    .map((optional) => ({ plugins: { ...optional, ...base.plugins },
      predecessorPlugins: { ...optional, ...base.predecessorPlugins } }))];
  const operatorEffort = topLevelSetting(migrated, "model_reasoning_effort");
  let reasoningEffort: ReasoningEffortReport;
  let next = migrated;
  if (options.applyRootModel) {
    next = setTopLevelSetting(next, "model", JSON.stringify(options.applyRootModel.model));
    next = setTopLevelSetting(next, "model_reasoning_effort", JSON.stringify(options.applyRootModel.effort));
    reasoningEffort = { status: "applied", value: options.applyRootModel.effort };
  } else {
    reasoningEffort = operatorEffort === undefined ? { status: "preserved-absent", value: null }
      : { status: "preserved-existing", value: reportedValue(operatorEffort) };
  }
  const previousNodes = managedNodePaths(config, options.startMarker, options.endMarker, options.node);
  next = configureMemoryNotify(next, options.node, options.memoryNotifyHook, previousNodes);
  next = enableHooks(next);
  const retiredTable = retireUnmanagedCentralBrainTable(next, options.retiredCentralBrain, options.startMarker, options.endMarker);
  next = retiredTable.config;
  const beforeCheckout = next;
  const entry = options.controlPlaneHook ? parityConfig.controlPlaneEntry(options.hookDir) : undefined;
  next = pointControlPlaneHooksAt(next, entry, options.startMarker, options.endMarker);
  const outbox = options.controlPlaneOutbox;
  const outboxRoot = outbox ? projectOutboxWritableRoot(next, outbox, options.startMarker, options.endMarker) : undefined;
  if (outboxRoot) next = outboxRoot.config;
  const withoutOutbox = { ...effectiveOptions, mcpServers, pluginMcpServers, outboxWritableRoot: undefined };
  const externalDeliverHooks = hasExactExternalDeliverHooks(
    next, options.node, entry, options.controlPlaneHook, options.startMarker, options.endMarker,
  );
  const currentRenderOptions = { ...withoutOutbox,
    omitDeliveryHooks: externalDeliverHooks,
    outboxWritableRoot: outboxRoot?.managedTable ? outbox : undefined };
  // A block may carry the table for this outbox or for the one an earlier
  // install named, and the current render may have dropped it since.
  const outboxVariants = [...new Set([outbox, ...managedOutboxRoots(next, options.startMarker, options.endMarker)])]
    .filter((root): root is string => Boolean(root))
    .map((root) => ({ ...withoutOutbox, outboxWritableRoot: root }));
  // Every block shape below is known with and without the optional plugin servers.
  const knownFragments = ({ plugins, predecessorPlugins }: PluginSet): string[] => {
    const currentVariants = [withoutOutbox, ...outboxVariants]
      .flatMap(value => [value, {...value, observationPublisher: undefined}])
      .flatMap((value) => value.messagingClient
        ? [value, { ...value, messagingClient: { ...value.messagingClient, enabled: !value.messagingClient.enabled } }]
        : [value])
      .flatMap((value) => value.controlPlaneHook ? [value, { ...value, omitDeliveryHooks: true }] : [value])
      .flatMap((value) => [value, { ...value, windowsHookCommands: false }])
      .map((value) => ({ ...value, pluginMcpServers: plugins, contextWorkspace: undefined }));
    const beforeRecall = currentVariants.map((value) => ({ ...value, recallHooks: false }));
    const beforeControlPlaneWindowsVariants = beforeRecall
      .map((value) => ({ ...value, controlPlaneHook: undefined }));
    // Every block written before issue #68 lacks the commandWindows forms.
    const beforeWindowsCommands = { ...withoutOutbox, recallHooks: false, contextWorkspace: undefined, pluginMcpServers: plugins, windowsHookCommands: false };
    // Every block written before the control-plane hook existed lacks it.
    const beforeControlPlane = { ...beforeWindowsCommands, controlPlaneHook: undefined };
    const currentLegacyOptions = { ...beforeControlPlane, memoryProvider: "unconfigured" as const };
    const legacyRenderOptions = { ...currentLegacyOptions, observationStopHook: false };
    const predecessorRenderOptions = {
      ...legacyRenderOptions,
      mcpServers: registryProjections.flatMap<McpServerSpec>((projection) => {
        if (projection.transport === "http") {
          return [{
            name: projection.name,
            transport: "http",
            authentication: "registry-bearer",
            sourceName: projection.authentication === "registry-bearer"
              ? projection.sourceName : options.mcpCompatibility?.sourceNames?.[projection.name] ?? projection.name,
          }];
        }
        return projection.transport === "stdio" ? [projection] : [];
      }),
      pluginMcpServers: predecessorPlugins,
      registryBridge: retiredBridge,
    };
    const historical = recognizeHistoricalManagedConfig(
      next, { ...currentRenderOptions, recallHooks: false, contextWorkspace: undefined, pluginMcpServers: plugins }, legacyRenderOptions, predecessorRenderOptions,
    );
    return [
      ...[...currentVariants, ...beforeRecall]
        .flatMap(value => [value, ...(options.contextWorkspace === undefined ? [] : [{ ...value, contextWorkspace: options.contextWorkspace }])])
        .flatMap(value => [parityConfig.render(value), parityConfig.renderPreviousHookCommands(value)]),
      ...[...beforeRecall, ...beforeControlPlaneWindowsVariants].flatMap((value) =>
        [parityConfig.renderBeforeShellDispatcher(value), parityConfig.renderBeforeAdaptedDirectGuards(value),
          parityConfig.renderBeforeAdaptedIntentHook(value), parityConfig.renderBeforeSelfAssignment(value),
          // The immediate predecessor was also installed with this exact workspace binding.
          ...(options.contextWorkspace === undefined ? [] : [parityConfig.renderBeforeSelfAssignment({
            ...value, contextWorkspace: options.contextWorkspace,
          })])]),
      ...[...beforeRecall, ...beforeControlPlaneWindowsVariants,
        beforeWindowsCommands, beforeControlPlane].flatMap((current) => {
        const previousStop = { ...current, observationStopHook: false };
        const previous = [current, previousStop, { ...current, observationStopHook: true },
          { ...current, observationStopHook: undefined }].flatMap(value => {
          const retired = options.retiredCentralBrain;
          return [value, ...(!retired ? [] : [[], [retired.server]].map(servers => ({
            ...value, memoryProvider: "central-brain" as const, nativeHooks: retired.nativeHooks,
            mcpServers: [...value.mcpServers, ...servers],
          })))].map(parityConfig.renderPreviousHookCommands);
        });
        return [...managedFragmentFamily(current, previousStop),
          ...retiredCentralBrainFragments(current, previousStop, options.retiredCentralBrain), ...previous];
      }).flatMap((fragment) => [fragment, parityConfig.withLegacySharedGuards(fragment)]),
      parityConfig.renderPreviousHookCommands(currentLegacyOptions),
      parityConfig.renderPreviousHookCommands(legacyRenderOptions),
      parityConfig.renderPreviousNudges({ ...predecessorRenderOptions, registryBridge: options.registryBridge }),
      parityConfig.renderPreviousNudgesPrefix({ ...predecessorRenderOptions, registryBridge: options.registryBridge }),
      parityConfig.renderLegacyJavaScript(predecessorRenderOptions),
      parityConfig.renderLegacyJavaScriptPrefix(predecessorRenderOptions),
    ].concat(historical);
  };
  // Keep both publisher shapes recognizable, while external ownership controls only the new render.
  const observationPublisher = options.observationPublisher && hasUnmanagedObservationPublisher(next, options)
    ? undefined : options.observationPublisher;
  const upgrade = preserveConfigUpgrade(next, {
    startMarker: options.startMarker,
    endMarker: options.endMarker,
    knownManagedFragments: withManagedNodePaths(pluginSets.flatMap(knownFragments), options.node, previousNodes),
    managedReplacement: parityConfig.render({ ...currentRenderOptions, observationPublisher }),
    mcpServerNames: registryProjections.map(({ name }) => name),
    retiredBridge,
    currentBridge: options.registryBridge,
  });
  return {
    ...upgrade,
    // A block that differed only in the checkout path was still rewritten.
    managedFragment: upgrade.managedFragment === "current" && next !== beforeCheckout ? "replaced" : upgrade.managedFragment,
    migratedMcpServers: [...new Set([...upgrade.migratedMcpServers, ...repairedMcpServers])],
    repairedMcpServers,
    recoveredMcpServers,
    existingManagedMcp,
    pluginMcpServers,
    retiredMcpServers: [...retiredMcpServers, ...retiredTable.tables],
    outboxWritableRoot: outboxRoot?.status,
    reasoningEffort,
  };
}
