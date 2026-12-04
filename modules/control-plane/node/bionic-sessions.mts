// ADAPTER-001 shim (issue #1156): the Bionic adapter is the generic agent
// adapter with the runtime label "bionic"; its records live in bionic-sessions/.
// This module re-exports that adapter's Bionic view until issue #1156 step 3
// removes the alias; new code imports agent-sessions.mts directly.
export {
  BIONIC_ACTIVE_MS, BIONIC_RETENTION_MS, BIONIC_RUNTIME, BIONIC_SESSION_ENV,
  bionicSessionStatuses, deregisterBionicSession, heartbeatBionicSession,
  isBionicSessionFresh, isBionicSessionId, listBionicSessions, readBionicSession,
  registerBionicSession,
} from "./agent-sessions.mts";
export type { AgentSessionRecord as BionicSessionRecord } from "./agent-sessions.mts";
