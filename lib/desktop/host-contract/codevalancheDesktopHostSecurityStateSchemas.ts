import { CODEVALANCHE_DESKTOP_HOST_CONNECTIONS_SCHEMA_IDS } from "./codevalancheDesktopHostConnectionsSchemas.ts"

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
