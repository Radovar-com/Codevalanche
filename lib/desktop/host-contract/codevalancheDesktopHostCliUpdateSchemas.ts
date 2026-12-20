import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"

/**
 * Codevalanche DesktopHost — concrete schemas for the four CLI-update methods.
 *
 * Observed, not inferred:
 *
 *   - the retired Electron `codevalanche-desktop-host-api.cjs` showed all three
 *     methods put `{ cliId }` on the wire (or subscribe to the event channel);
 *   - the retired Electron `cli-update.cjs` was the handler (ported to
 *     the Tauri shell's commands/authorities/cli_update.rs): `publish()` builds the
 *     progress frame, `execute()` returns the two success envelopes, `fail()`
 *     and the two sender guards return the refusals;
 *   - `app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx`
 *     is the renderer consumer and pins the same field names it reads back.
 *
 * Renderer-safe: types, constants and pure predicates only.
 */

export type CodevalancheDesktopHostCliId = "claude" | "codex"

export type CodevalancheDesktopHostCliUpdateRouteKind =
  | "claude_native_self_update"
  | "codevalanche_release"
  | "codex_release_update"

export type CodevalancheDesktopHostCliUpdatePhase =
  | "validating"
  | "updating"
  | "rechecking"
  | "complete"
  | "failed"

export type CodevalancheDesktopHostCliUpdateRequest = {
  readonly cliId: CodevalancheDesktopHostCliId
}

export type CodevalancheDesktopHostCliUpdateProgressEvent = {
  readonly schema: "codevalanche.desktop.cli-update-progress@2"
  readonly cliId: CodevalancheDesktopHostCliId
  readonly operationId: string
  readonly sequence: number
  readonly phase: CodevalancheDesktopHostCliUpdatePhase
  readonly routeKind: CodevalancheDesktopHostCliUpdateRouteKind | null
  readonly beforeVersion: string | null
  readonly afterVersion: string | null
  readonly pendingRestart: boolean
  readonly error: string | null
  readonly updatedAt: number
}

// No "reverted" outcome: there is no revert (owner, 11 Oct 2026).
export type CodevalancheDesktopHostCliUpdateResult =
  | {
      readonly ok: true
      readonly outcome: "updated"
      readonly cliId: "claude"
      readonly routeKind: "claude_native_self_update"
      readonly beforeVersion: string
      readonly afterVersion: string
      readonly pendingRestart: false
    }
  | {
      readonly ok: true
      readonly outcome: "updated"
      readonly cliId: "codex"
      readonly routeKind: "codex_release_update"
      readonly beforeVersion: string
      readonly afterVersion: string
      readonly pendingRestart: false
    }
  | {
      readonly ok: true
      readonly outcome: "installed"
      readonly cliId: "claude"
      // After Claude Code's official installer the route is its native self-update.
      readonly routeKind: "claude_native_self_update"
      readonly beforeVersion: null
      readonly afterVersion: string
      readonly pendingRestart: false
    }
  | {
      readonly ok: true
      readonly outcome: "pending_restart"
      readonly cliId: "codex"
      readonly routeKind: "codevalanche_release"
      readonly pendingRestart: true
      readonly stagedVersion: string
    }
  | { readonly ok: false; readonly error: string }

/** `beginOperation()` in cli-update.cjs. */
const OPERATION_ID_PATTERN = /^[0-9A-Za-z._/-]{1,128}$/u
/** `safeError()` in cli-update.cjs, including its case-insensitive flag. */
const ERROR_PATTERN = /^[a-z0-9_.:-]{1,160}$/iu
/** `isVersionToken()` in cli-update.cjs. */
const VERSION_PATTERN = /^\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const MAX_VERSION_LENGTH = 128

const CLI_IDS: ReadonlySet<string> = new Set(["claude", "codex"])
const ROUTE_KINDS: ReadonlySet<string> = new Set([
  "claude_native_self_update",
  "codevalanche_release",
  "codex_release_update",
])
/** `PROGRESS_PHASES` in cli-update.cjs. */
const PHASES: ReadonlySet<string> = new Set([
  "validating",
  "updating",
  "rechecking",
  "complete",
  "failed",
])

function isVersionToken(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= MAX_VERSION_LENGTH
    && VERSION_PATTERN.test(value)
}
export const isCodevalancheDesktopHostCliVersionToken = isVersionToken

function isErrorCode(value: unknown): value is string {
  return typeof value === "string" && ERROR_PATTERN.test(value)
}

export function isCodevalancheDesktopHostCliUpdateRequest(
  value: unknown,
): value is CodevalancheDesktopHostCliUpdateRequest {
  const record = readExactSerializableRecord(value, ["cliId"])
  return typeof record?.cliId === "string" && CLI_IDS.has(record.cliId)
}

export function isCodevalancheDesktopHostCliUpdateProgressEvent(
  value: unknown,
): value is CodevalancheDesktopHostCliUpdateProgressEvent {
  const record = readExactSerializableRecord(value, [
    "schema",
    "cliId",
    "operationId",
    "sequence",
    "phase",
    "routeKind",
    "beforeVersion",
    "afterVersion",
    "pendingRestart",
    "error",
    "updatedAt",
  ])
  return record?.schema === "codevalanche.desktop.cli-update-progress@2"
    && typeof record.cliId === "string"
    && CLI_IDS.has(record.cliId)
    && typeof record.operationId === "string"
    && OPERATION_ID_PATTERN.test(record.operationId)
    && typeof record.sequence === "number"
    && Number.isInteger(record.sequence)
    && record.sequence >= 1
    && record.sequence <= Number.MAX_SAFE_INTEGER
    && typeof record.phase === "string"
    && PHASES.has(record.phase)
    && (record.routeKind === null
      || (typeof record.routeKind === "string" && ROUTE_KINDS.has(record.routeKind)))
    && (record.beforeVersion === null || isVersionToken(record.beforeVersion))
    && (record.afterVersion === null || isVersionToken(record.afterVersion))
    && typeof record.pendingRestart === "boolean"
    && (record.error === null || isErrorCode(record.error))
    && typeof record.updatedAt === "number"
    && Number.isFinite(record.updatedAt)
    && record.updatedAt >= 0
    && record.updatedAt <= Number.MAX_SAFE_INTEGER
}

/**
 * `getState` answers with the current frame, `null` when there has never been
 * one for that CLI (and also when the id is not one of the two), or the sender
 * refusal. `null` is a real, load-bearing answer: the renderer's recovery path
 * skips it rather than treating it as a failure.
 */
export function isCodevalancheDesktopHostCliUpdateStateResult(value: unknown): boolean {
  if (value === null) return true
  if (isCodevalancheDesktopHostCliUpdateProgressEvent(value)) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false && failure.error === "unauthorized_sender"
}

export function isCodevalancheDesktopHostCliUpdateResult(
  value: unknown,
): value is CodevalancheDesktopHostCliUpdateResult {
  const updated = readExactSerializableRecord(value, [
    "ok",
    "outcome",
    "cliId",
    "routeKind",
    "beforeVersion",
    "afterVersion",
    "pendingRestart",
  ])
  if (
    updated?.ok === true
    && updated.outcome === "updated"
    && typeof updated.cliId === "string"
    && CLI_IDS.has(updated.cliId)
    && ((updated.cliId === "claude" && updated.routeKind === "claude_native_self_update")
      || (updated.cliId === "codex" && updated.routeKind === "codex_release_update"))
    && isVersionToken(updated.beforeVersion)
    && isVersionToken(updated.afterVersion)
    && updated.pendingRestart === false
  ) return true

  const installed = readExactSerializableRecord(value, [
    "ok", "outcome", "cliId", "routeKind", "beforeVersion", "afterVersion", "pendingRestart",
  ])
  if (
    installed?.ok === true
    && installed.outcome === "installed"
    && installed.beforeVersion === null
    && installed.pendingRestart === false
    && isVersionToken(installed.afterVersion)
    && installed.cliId === "claude"
    && installed.routeKind === "claude_native_self_update"
  ) return true

  const pending = readExactSerializableRecord(value, [
    "ok",
    "outcome",
    "cliId",
    "routeKind",
    "pendingRestart",
    "stagedVersion",
  ])
  if (
    pending?.ok === true
    && pending.outcome === "pending_restart"
    && pending.cliId === "codex"
    && pending.routeKind === "codevalanche_release"
    && pending.pendingRestart === true
    && isVersionToken(pending.stagedVersion)
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false && isErrorCode(failure.error)
}

export const CODEVALANCHE_DESKTOP_HOST_CLI_UPDATE_CHANNELS = Object.freeze({
  "cliUpdates.getState": "codevalanche-desktop:cli-update-get-state",
  "cliUpdates.install": "codevalanche-desktop:cli-install",
  "cliUpdates.onProgress": "codevalanche-desktop:cli-update-event",
  "cliUpdates.update": "codevalanche-desktop:cli-update",
})

export const CODEVALANCHE_DESKTOP_HOST_CLI_UPDATE_SUBSCRIPTION_MARKER = Object.freeze({
  path: "cliUpdates.onProgress" as const,
  channel: "codevalanche-desktop:cli-update-event" as const,
  subscribeTransport: "ipcRenderer.on" as const,
  callbackPayloadPosition: 1 as const,
  callbackPayloadSchema: "CodevalancheDesktopHostCliUpdateProgressEvent" as const,
  invalidCallbackTransport: "preload_local_noop_unsubscribe_function" as const,
  unsubscribeTransport: "ipcRenderer.removeListener" as const,
  returnTransport: "preload_local_unsubscribe_function" as const,
})

export const CODEVALANCHE_DESKTOP_HOST_CLI_UPDATE_CUTOVER_SCHEMA_IDS = Object.freeze({
  "cliUpdates.getState": Object.freeze([
    "CodevalancheDesktopHostCliUpdateRequest",
    "CodevalancheDesktopHostCliUpdateStateResult",
  ]),
  "cliUpdates.onProgress": Object.freeze([
    "CodevalancheDesktopHostCliUpdateSubscribeRequest",
    "CodevalancheDesktopHostCliUpdateProgressEvent",
  ]),
  "cliUpdates.install": Object.freeze([
    "CodevalancheDesktopHostCliUpdateRequest",
    "CodevalancheDesktopHostCliUpdateResult",
  ]),
  "cliUpdates.update": Object.freeze([
    "CodevalancheDesktopHostCliUpdateRequest",
    "CodevalancheDesktopHostCliUpdateResult",
  ]),
})

export type CodevalancheDesktopHostCliUpdateSubscribeRequest = undefined

export function isCodevalancheDesktopHostCliUpdateSubscribeRequest(
  value: unknown,
): value is CodevalancheDesktopHostCliUpdateSubscribeRequest {
  return value === undefined
}

export const CODEVALANCHE_DESKTOP_HOST_CLI_UPDATE_PRODUCER_GAPS = Object.freeze([
  Object.freeze({
    path: "cliUpdates.getState" as const,
    gap: "unknown_cli_id_answers_null_instead_of_a_typed_refusal" as const,
    enforcedBy: "tauri_command_adapter" as const,
  }),
  Object.freeze({
    path: "cliUpdates.update" as const,
    gap: "concurrent_call_returns_the_in_flight_promise_rather_than_a_busy_receipt" as const,
    enforcedBy: "tauri_command_adapter" as const,
  }),
])
