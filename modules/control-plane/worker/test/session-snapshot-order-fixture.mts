import type { Registry } from "../src/registry.mts";

export type SnapshotPause = "prepare" | "replace" | "activity";
type Observation = { generation: number | null; accepted: boolean };
type ActivityReply = { requestId: string; accepted: boolean };
type RaceProbe = {
  phase: SnapshotPause;
  entered: boolean;
  released: boolean;
  observations: Observation[];
  activities: string[];
  activityReplies: ActivityReply[];
  prepareCalls: number;
  release?: () => void;
};
const probes = new WeakMap<Registry, RaceProbe>();
const patched = new WeakSet<object>();

async function pause(instance: Registry, phase: SnapshotPause): Promise<void> {
  const probe = probes.get(instance);
  if (!probe || probe.phase !== phase || probe.entered || probe.released) return;
  probe.entered = true;
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 10_000);
    probe.release = () => { clearTimeout(timer); resolve(); };
  });
  delete probe.release;
}

export function armSnapshotProbe(instance: Registry, phase: SnapshotPause): void {
  const prototype = Object.getPrototypeOf(instance) as Registry;
  if (!patched.has(prototype)) {
    const prepare = prototype.prepareClaudeSelection;
    prototype.prepareClaudeSelection = async function (...args) {
      const probe = probes.get(this);
      if (probe) probe.prepareCalls++;
      const prepared = await prepare.apply(this, args);
      if (prepared.prepared) await pause(this, "prepare");
      return prepared;
    };
    const replace = prototype.replaceSessions;
    // Workerd exposes prototype methods over RPC. Only an armed synthetic
    // instance delays a response after the original Registry commit.
    prototype.replaceSessions = function (this: Registry, ...args: Parameters<Registry["replaceSessions"]>) {
      const result = replace.apply(this, args);
      const generation = args[2]?.generation ?? null;
      probes.get(this)?.observations.push({ generation, accepted: result.ok });
      if (generation === 41 && result.ok && probes.get(this)?.phase === "replace") {
        return pause(this, "replace").then(() => result) as unknown as typeof result;
      }
      return result;
    };
    const register = prototype.registerCodexActivity;
    prototype.registerCodexActivity = async function (...args) {
      const probe = probes.get(this);
      const requestId = args[1].intent.requestId;
      probe?.activities.push(requestId);
      const reply = await register.apply(this, args);
      await pause(this, "activity");
      probe?.activityReplies.push({ requestId, accepted: reply.ok });
      return reply;
    };
    patched.add(prototype);
  }
  probes.set(instance, { phase, entered: false, released: false, observations: [], activities: [], activityReplies: [], prepareCalls: 0 });
}

export function readSnapshotProbe(instance: Registry): { entered: boolean; waiting: boolean; observations: Observation[]; activities: string[]; activityReplies: ActivityReply[]; prepareCalls: number } {
  const probe = probes.get(instance);
  return { entered: probe?.entered === true, waiting: probe?.release !== undefined && !probe.released, observations: [...probe?.observations ?? []], activities: [...probe?.activities ?? []], activityReplies: [...probe?.activityReplies ?? []], prepareCalls: probe?.prepareCalls ?? 0 };
}

export function releaseSnapshotProbe(instance: Registry): void {
  const probe = probes.get(instance);
  if (!probe) return;
  probe.released = true;
  probe.release?.();
}
