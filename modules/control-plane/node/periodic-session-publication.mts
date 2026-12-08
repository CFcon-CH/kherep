import type { SessionDiscovery } from "./exchange-sessions.mts";
import type { AdmissionAuthority } from "./session-authority.mts";
import type { NodeClient } from "./client.mts";
import type { SessionInfo } from "../protocol.mts";
import type { NodePaths } from "./config.mts";
import { recordingSessions } from "./exchange.mts";
import type { InboxRecord } from "./inbox.mts";
import { publishSessionFrames } from "./session-publication.mts";
import type { IdentityPublisher } from "./identity-publication-writer.mts";
import { IdentityPublicationWait } from "./identity-publication-state.mts";

export function sessionPublicationWatermark(client: NodeClient): number | null | undefined {
  if (!client.canPublishSessions()) throw new IdentityPublicationWait("identity-watermark-unavailable");
  return client.identityPublicationWatermark;
}

// records: the daemon's inbox index for the refusal check (exchange-sessions.mts, issue #589).
export async function recordAndPublishSessions(client: NodeClient, paths: NodePaths, sessions: SessionInfo[],
  send: (frame: string) => boolean, log: (line: string) => void, signal: AbortSignal, records?: () => InboxRecord[], authority?: AdmissionAuthority, discovery?: SessionDiscovery, publisher?: IdentityPublisher): Promise<void> {
  if (!client.canPublishSessions()) return;
  const recorded = await recordingSessions(paths, async () => sessions, log, undefined, undefined, records, authority, discovery, undefined,
    () => sessionPublicationWatermark(client), publisher)(signal);
  publisher?.assertCurrent();
  publishSessionFrames(client, client.sessionFrames(recorded), send);
}
