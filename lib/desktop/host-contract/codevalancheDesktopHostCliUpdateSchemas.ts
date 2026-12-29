import { CLI_DISPLAY_KEYS, CLI_DISPLAY_PHASES, CLI_DISPLAY_ROUTES, CLI_DISPLAY_SCHEMA, CLI_DISPLAY_REFUSAL, type CliDisplayFrame, type CliDisplayState } from "../../generated/contracts/cli-display.ts"
import type { CliInstalled, CliPendingRestart, CliRefused, CliUpdated } from "../../generated/contracts/cli-command-replies.ts"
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

export type CodevalancheDesktopHostCliUpdateRequest = {
  readonly cliId: CodevalancheDesktopHostCliId
}

// Only the two CLIs already tracked by this panel enter its view.
export type CodevalancheDesktopHostCliUpdateProgressEvent = CliDisplayFrame & {
  readonly cliId: CodevalancheDesktopHostCliId
}

/** A receipt the shell writes, with the values this renderer admits. */
type ShellReceipt<Receipt, Values extends Partial<Receipt>> = Omit<Receipt, keyof Values> & Readonly<Values>

// No "reverted" outcome: there is no revert (owner, 11 Oct 2026).
export type CodevalancheDesktopHostCliUpdateResult =
  | ShellReceipt<CliUpdated, { ok: true; outcome: "updated"; cliId: "claude"; routeKind: "claude_native_self_update"; pendingRestart: false }>
  | ShellReceipt<CliUpdated, { ok: true; outcome: "updated"; cliId: "codex"; routeKind: "codex_release_update"; pendingRestart: false }>
  // After Claude Code's official installer the route is its native self-update.
  | ShellReceipt<CliInstalled, { ok: true; outcome: "installed"; cliId: "claude"; routeKind: "claude_native_self_update"; pendingRestart: false }>
  | ShellReceipt<CliPendingRestart, { ok: true; outcome: "pending_restart"; cliId: "codex"; routeKind: "codevalanche_release"; pendingRestart: true; stagedVersion: string }>
  | ShellReceipt<CliRefused, { ok: false }>

const finishedKeys = [
  "ok", "outcome", "cliId", "routeKind", "beforeVersion", "afterVersion", "pendingRestart",
] as const satisfies readonly (keyof CliUpdated & keyof CliInstalled)[]
const pendingKeys = [
  "ok", "outcome", "cliId", "routeKind", "pendingRestart", "stagedVersion",
] as const satisfies readonly (keyof CliPendingRestart)[]

/** `beginOperation()` in cli-update.cjs. */
const OPERATION_ID_PATTERN = /^[0-9A-Za-z._/-]{1,128}$/u
/** `safeError()` in cli-update.cjs, including its case-insensitive flag. */
const ERROR_PATTERN = /^[a-z0-9_.:-]{1,160}$/iu
/** `isVersionToken()` in cli-update.cjs. */
const CLI_RELEASE_PATTERN = /^\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const MAX_VERSION_LENGTH = 128

const CLI_IDS: ReadonlySet<string> = new Set(["claude", "codex"])
const ROUTE_KINDS: ReadonlySet<string> = new Set(CLI_DISPLAY_ROUTES)
const PHASES: ReadonlySet<string> = new Set(CLI_DISPLAY_PHASES)

function isVersionToken(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= MAX_VERSION_LENGTH
    && CLI_RELEASE_PATTERN.test(value)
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
  const record = readExactSerializableRecord(value, CLI_DISPLAY_KEYS)
  return record?.schema === CLI_DISPLAY_SCHEMA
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

export function readCodevalancheDesktopCliUpdateState(value: unknown) {
  if (value === undefined) return { kind: "unavailable" } as const
  if (value === null || isCodevalancheDesktopHostCliUpdateProgressEvent(value)) {
    return { kind: "read", value: value satisfies CliDisplayState<CodevalancheDesktopHostCliUpdateProgressEvent> } as const
  }
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false && failure.error === CLI_DISPLAY_REFUSAL
    ? { kind: "refused" } as const
    : { kind: "invalid" } as const
}

export function isCodevalancheDesktopHostCliUpdateStateResult(value: unknown): boolean {
  const state = readCodevalancheDesktopCliUpdateState(value)
  return state.kind === "read" || state.kind === "refused"
}

export function isCodevalancheDesktopHostCliUpdateResult(
  value: unknown,
): value is CodevalancheDesktopHostCliUpdateResult {
  const updated = readExactSerializableRecord(value, finishedKeys)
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

  const installed = readExactSerializableRecord(value, finishedKeys)
  if (
    installed?.ok === true
    && installed.outcome === "installed"
    && installed.beforeVersion === null
    && installed.pendingRestart === false
    && isVersionToken(installed.afterVersion)
    && installed.cliId === "claude"
    && installed.routeKind === "claude_native_self_update"
  ) return true

  const pending = readExactSerializableRecord(value, pendingKeys)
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
