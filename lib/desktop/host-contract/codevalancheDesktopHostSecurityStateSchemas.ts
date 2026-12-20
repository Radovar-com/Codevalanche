import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"
import { CODEVALANCHE_DESKTOP_HOST_CONNECTIONS_SCHEMA_IDS } from "./codevalancheDesktopHostConnectionsSchemas.ts"

export type CodevalancheDesktopHostSidecarState = {
  readonly status: "starting" | "healthy" | "restarting" | "dead" | "stopped"
  readonly restartAttempt: number
  readonly maxRestarts: number
  readonly reason:
    | "startup"
    | "ready"
    | "process_exit"
    | "provider_secret_change"
    | "restart_limit_reached"
    | "restart_failed"
    | "shutdown"
    | "runtime_failure"
  readonly proxyState: "authenticated" | "ready" | "unauthenticated" | "stopped" | "unknown"
  readonly identityMode: "local_owner" | "accounts" | "unknown"
  readonly sessionState: "present" | "absent" | "unknown"
}

const MAX_SIDECAR_RESTARTS = 100
const SIDECAR_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "healthy",
  "restarting",
  "dead",
  "stopped",
])
const SIDECAR_REASONS: ReadonlySet<string> = new Set([
  "startup",
  "ready",
  "process_exit",
  "provider_secret_change",
  "restart_limit_reached",
  "restart_failed",
  "shutdown",
  "runtime_failure",
])
const PROXY_STATES: ReadonlySet<string> = new Set([
  "authenticated",
  "ready",
  "unauthenticated",
  "stopped",
  "unknown",
])
const IDENTITY_MODES: ReadonlySet<string> = new Set(["local_owner", "accounts", "unknown"])
const SESSION_STATES: ReadonlySet<string> = new Set(["present", "absent", "unknown"])

function isSidecarState(value: unknown): value is CodevalancheDesktopHostSidecarState {
  const record = readExactSerializableRecord(value, [
    "status",
    "restartAttempt",
    "maxRestarts",
    "reason",
    "proxyState",
    "identityMode",
    "sessionState",
  ])
  return typeof record?.status === "string"
    && SIDECAR_STATUSES.has(record.status)
    && Number.isInteger(record.restartAttempt)
    && (record.restartAttempt as number) >= 0
    && Number.isInteger(record.maxRestarts)
    && (record.maxRestarts as number) >= 0
    && (record.maxRestarts as number) <= MAX_SIDECAR_RESTARTS
    && (record.restartAttempt as number) <= (record.maxRestarts as number)
    && typeof record.reason === "string"
    && SIDECAR_REASONS.has(record.reason)
    && typeof record.proxyState === "string"
    && PROXY_STATES.has(record.proxyState)
    && typeof record.identityMode === "string"
    && IDENTITY_MODES.has(record.identityMode)
    && typeof record.sessionState === "string"
    && SESSION_STATES.has(record.sessionState)
}

export function isCodevalancheDesktopHostSidecarStateEvent(
  value: unknown,
): value is CodevalancheDesktopHostSidecarState {
  return isSidecarState(value)
}

/** Schema identifiers for the host security-state cutover. */
export const CODEVALANCHE_DESKTOP_HOST_SECURITY_STATE_CUTOVER_SCHEMA_IDS = Object.freeze({
  ...CODEVALANCHE_DESKTOP_HOST_CONNECTIONS_SCHEMA_IDS,
  "safeReset.apply": Object.freeze([
    "CodevalancheDesktopHostSafeResetApplyRequest",
    "CodevalancheDesktopHostSafeResetApplyResult",
  ]),
  "safeReset.preview": Object.freeze([
    "CodevalancheDesktopHostSafeResetPreviewRequest",
    "CodevalancheDesktopHostSafeResetPreviewResult",
  ]),
  "secrets.delete": Object.freeze([
    "CodevalancheDesktopHostSecretDeleteRequest",
    "CodevalancheDesktopHostSecretDeleteResult",
  ]),
  "secrets.list": Object.freeze([
    "CodevalancheDesktopHostSecretListRequest",
    "CodevalancheDesktopHostSecretListResult",
  ]),
  "secrets.set": Object.freeze([
    "CodevalancheDesktopHostSecretSetRequest",
    "CodevalancheDesktopHostSecretSetResult",
  ]),
  "sidecar.getState": Object.freeze([
    "CodevalancheDesktopHostSidecarGetStateRequest",
    "CodevalancheDesktopHostSidecarGetStateResult",
  ]),
  "sidecar.onEvent": Object.freeze([
    "CodevalancheDesktopHostSidecarOnEventRequest",
    "CodevalancheDesktopHostSidecarStateEvent",
  ]),
})
