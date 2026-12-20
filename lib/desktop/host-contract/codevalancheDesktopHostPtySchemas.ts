import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"


/**
 * Codevalanche DesktopHost — concrete schemas for the 9 interactive-PTY methods.
 *
 * Owner, 12 Oct 2026: the process tree, the saved-transcript list, read and
 * export, and the private (no-history) shell went with the terminal's bottom
 * panel, their only caller; the contract no longer carries them.
 *
 * Every shape here was READ off the running surface, never inferred:
 *
 *   - request payloads: the retired Electron `codevalanche-desktop-host-api.cjs`
 *     (`pty.*`) plus the renderer bridge contract in
 *     `lib/desktop/codevalancheDesktopPtyClient.ts`;
 *   - handler answers: the retired Electron `pty-ipc.cjs`;
 *   - the objects those answers embed: the retired Electron `pty-authority.cjs`
 *     (the spawn plan), the retired Electron `pty-runtime.cjs` (start receipt,
 *     session directory, replay, stream frames),
 *     `lib/desktop/codevalancheDesktopPtyOwner.cjs` (the owner stamp) and
 *     the retired Node PTY environment allow-list (the environment receipt on
 *     a start).
 *
 * Renderer-safe: types, constants and pure predicates. No Node builtins.
 *
 * The Tauri adapter enforces the concrete cutover contract at the boundary.
 */

import { CODEVALANCHE_DESKTOP_SHELLS, CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER, type CodevalancheDesktopShellKind } from "../platform/terminal.ts"

type CodevalancheDesktopHostPtyShell = CodevalancheDesktopShellKind

type CodevalancheDesktopHostPtyRisk = "allow" | "approval_required" | "blocked"

export type CodevalancheDesktopHostPtyOwner =
  | {
      readonly kind: "user"
      readonly seam: "user_terminal_ui"
      readonly agentId: null
      readonly agentLabel: null
      readonly agentRunId: null
    }
  | {
      readonly kind: "agent"
      readonly seam: "agent_run"
      readonly agentId: string
      readonly agentLabel: string
      readonly agentRunId: string
    }

type CodevalancheDesktopHostPtyInvocation = {
  readonly executable: (typeof PTY_EXECUTABLE_NAMES)[number]
  readonly args: readonly string[]
}

export type CodevalancheDesktopHostPtySpawnPlan = {
  readonly workspaceRoot: string
  readonly cwd: string
  readonly shell: CodevalancheDesktopHostPtyShell
  readonly invocation: CodevalancheDesktopHostPtyInvocation
  readonly risk: CodevalancheDesktopHostPtyRisk
  readonly reason: string | null
  readonly cols: number
  readonly rows: number
  readonly owner: CodevalancheDesktopHostPtyOwner
}

export type CodevalancheDesktopHostPtyPlanRequest = {
  readonly workspaceRoot: string
  /** The project the shell is opened in (ui-1141); a tag, it authorizes nothing. */
  readonly workspaceId?: string
  readonly cwd?: string
  readonly shell?: CodevalancheDesktopHostPtyShell
  readonly cols?: number
  readonly rows?: number
}

/**
 * What the Studio really sends (Q82): a start is `{ sessionId, cols, rows }`.
 * The host-built plan is the authorization (since 7 Oct 2026 with no native
 * prompt at all, by owner decision), and a deny is `{ sessionId, approved:
 * false }`, which the contract keeps although the Studio no longer sends it.
 * `approved` is optional and, when present, a boolean: `false` denies, `true`
 * grants nothing. The viewport is whole or
 * absent. The Tauri adapter's `pty.start` validator (desktop/src-tauri/src/commands)
 * enforces the same rule, and the shell crate's shared fixture
 * `pty-client-requests.json` pins what the client sends to both.
 */
export type CodevalancheDesktopHostPtyStartRequest = {
  readonly sessionId: string
  readonly approved?: boolean
  readonly cols?: number
  readonly rows?: number
}

export type CodevalancheDesktopHostPtySessionRequest = {
  readonly sessionId: string
}

export type CodevalancheDesktopHostPtyWriteRequest = {
  readonly sessionId: string
  readonly data: string
}

export type CodevalancheDesktopHostPtyResizeRequest = {
  readonly sessionId: string
  readonly cols: number
  readonly rows: number
}

export type CodevalancheDesktopHostPtyReplayRequest = {
  readonly sessionId: string
  readonly fromOffset: number
  readonly maxBytes?: number
}

export type CodevalancheDesktopHostPtyEmptyRequest = undefined

type CodevalancheDesktopHostPtyDropAccounting = {
  readonly droppedBytes: number
  readonly droppedChunks: number
}

/**
 * The refusal vocabulary of this surface, exactly as `pty-ipc.cjs` emits it:
 * `unauthorized()` is a two-key record, every other refusal goes through
 * `failure(code)` and therefore always carries `message: null`.
 */
const CODEVALANCHE_DESKTOP_HOST_PTY_UNAUTHORIZED_ERROR =
  "codevalanche_pty_unauthorized_sender" as const

const CODEVALANCHE_DESKTOP_HOST_PTY_FAILURE_CODES = Object.freeze([
  // pty-ipc.cjs, directly
  "codevalanche_pty_invalid_session_id",
  "codevalanche_pty_no_authorized_plan",
  "codevalanche_pty_invalid_input",
  "codevalanche_pty_input_too_large",
  "codevalanche_pty_start_failed",
  // thrown by pty-runtime.cjs / the owner leaf and re-emitted by the start channel
  "codevalanche_pty_session_id_required",
  "codevalanche_pty_plan_blocked",
  "codevalanche_pty_approval_required",
  "codevalanche_pty_session_exists",
  "codevalanche_pty_native_unavailable",
  "codevalanche_pty_owner_required",
  "codevalanche_pty_owner_invalid",
] as const)

/** Bounds. Every one of these is either enforced upstream or pinned here. */
/** `normalizeSessionId` in pty-ipc.cjs and `safeSessionId` in the store. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u
/** `MAXIMUM_PTY_INPUT_LENGTH` in pty-ipc.cjs. */
const MAX_WRITE_LENGTH = 64 * 1024
/** `CODEVALANCHE_DESKTOP_PTY_MAX_COLS` / `..._MAX_ROWS`. */
const MAX_VIEWPORT_AXIS = 1_000
const MAX_PATH_LENGTH = 32_767
const MAX_REASON_LENGTH = 1_024
const MAX_INVOCATION_ARGS = 8
const MAX_INVOCATION_ARG_LENGTH = 256
const MAX_OWNER_LABEL_LENGTH = 48
const MAX_OWNER_RUN_ID_LENGTH = 64
const MAX_ENV_NAMES = 512
const MAX_ENV_NAME_LENGTH = 256
/** No cap exists on live sessions upstream; this is the contract's cap. */
const MAX_LIVE_SESSIONS = 128
/** `DEFAULT_MAX_ENDED_SESSION_RECORDS` is 32; the contract allows headroom. */
const MAX_ENDED_SESSIONS = 128
/** Enforced in pty-runtime.cjs when the arrays are appended to. */
const MAX_NATIVE_OPERATION_RESULTS = 16
const MAX_REDACTION_FINGERPRINTS = 64
/** `DEFAULT_MAX_SCROLLBACK_BYTES` is 1 MiB; replay never exceeds the ring. */
const MAX_REPLAY_DATA_LENGTH = 1024 * 1024
/** `DEFAULT_MAX_PENDING_BYTES` is 256 KiB per published frame. */
const MAX_FRAME_DATA_LENGTH = 1024 * 1024
const MAX_UNSIGNED_32 = 4_294_967_295
const MAX_FINGERPRINT_LENGTH = 128

const PTY_SHELLS: ReadonlySet<string> = new Set(CODEVALANCHE_DESKTOP_SHELLS)
const PTY_RISKS: ReadonlySet<string> = new Set(["allow", "approval_required", "blocked"])
const PTY_EXECUTABLE_NAMES = [
  "powershell.exe",
  CODEVALANCHE_WINDOWS_COMMAND_INTERPRETER,
  "bash.exe",
  "/bin/zsh",
  "/bin/bash",
] as const
const PTY_EXECUTABLES: ReadonlySet<string> = new Set(PTY_EXECUTABLE_NAMES)
const PTY_FAILURE_CODES: ReadonlySet<string> = new Set(CODEVALANCHE_DESKTOP_HOST_PTY_FAILURE_CODES)
const PTY_REPLAY_STATUSES: ReadonlySet<string> = new Set([
  "exact",
  "gap",
  "ahead_of_production",
  "unaligned_cursor",
  "unknown_session",
])
const PTY_NATIVE_OPERATIONS: ReadonlySet<string> = new Set(["resize", "interrupt"])
const PTY_REDACTION_SHAPES: ReadonlySet<string> = new Set([
  "known_value",
  "openai_style_key",
  "github_pat_fine",
  "github_pat",
  "github_oauth",
  "github_user",
  "github_server",
  "github_refresh",
  "google_api_key",
  "bearer_token",
])

/**
 * The optional-key form. Used only where the observed caller genuinely omits
 * keys (`pty.plan`, and `pty.start` since the host asks natively); every other
 * record on this surface is exact.
 */
function readOptionalSerializableRecord(
  value: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== "object") return null
  try {
    if (Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== "string" || !allowedKeys.includes(key))) return null
    if (requiredKeys.some((key) => !keys.includes(key))) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const record: Record<string, unknown> = {}
    for (const key of keys as string[]) {
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      record[key] = descriptor.value
    }
    return record
  } catch {
    return null
  }
}

function readExactSerializableArray(
  value: unknown,
  maximumLength: number,
): readonly unknown[] | null {
  try {
    if (!Array.isArray(value) || value.length > maximumLength) return null
    if (Object.getPrototypeOf(value) !== Array.prototype) return null
    const keys = Reflect.ownKeys(value)
    if (
      keys.length !== value.length + 1
      || keys[value.length] !== "length"
      || keys.slice(0, -1).some((key, index) => key !== String(index))
    ) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const entries: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      entries.push(descriptor.value)
    }
    return entries
  } catch {
    return null
  }
}

function isBoundedArray(
  value: unknown,
  maximumLength: number,
  guard: (entry: unknown) => boolean,
): boolean {
  const entries = readExactSerializableArray(value, maximumLength)
  return entries !== null && entries.every(guard)
}

/** A project id as a shell carries it (ui-1141): its tag, or null for one opened without. */
const MAX_WORKSPACE_ID_LENGTH = 128
function isShellWorkspaceId(value: unknown): boolean {
  return value === null || isBoundedString(value, MAX_WORKSPACE_ID_LENGTH)
}

function isBoundedString(value: unknown, maximumLength: number, allowEmpty = false): value is string {
  return typeof value === "string"
    && !value.includes("\0")
    && value.length <= maximumLength
    && (allowEmpty || value.length > 0)
}

function isBoundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= minimum
    && value <= maximum
}

function isSafeOffset(value: unknown): value is number {
  return isBoundedInteger(value, 0, Number.MAX_SAFE_INTEGER)
}

/**
 * A viewport axis as it CROSSES THE BRIDGE, before the host clamp.
 *
 * Zero is admitted deliberately: the renderer bridge documents that a window
 * mid-layout legitimately reports 0, and the host clamps it up. Refusing 0 here
 * would turn a real, harmless call into a transport rejection.
 */
function isViewportAxisRequest(value: unknown): value is number {
  return isBoundedInteger(value, 0, MAX_VIEWPORT_AXIS)
}

function isExactUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 40) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

export function isCodevalancheDesktopHostPtyOwner(
  value: unknown,
): value is CodevalancheDesktopHostPtyOwner {
  const record = readExactSerializableRecord(
    value,
    ["kind", "seam", "agentId", "agentLabel", "agentRunId"],
  )
  if (!record) return false
  if (record.kind === "user") {
    return record.seam === "user_terminal_ui"
      && record.agentId === null
      && record.agentLabel === null
      && record.agentRunId === null
  }
  return record.kind === "agent"
    && record.seam === "agent_run"
    && isBoundedString(record.agentId, MAX_OWNER_LABEL_LENGTH)
    && isBoundedString(record.agentLabel, MAX_OWNER_LABEL_LENGTH)
    && isBoundedString(record.agentRunId, MAX_OWNER_RUN_ID_LENGTH)
}

function isPtyInvocation(value: unknown): value is CodevalancheDesktopHostPtyInvocation {
  const record = readExactSerializableRecord(value, ["executable", "args"])
  return typeof record?.executable === "string"
    && PTY_EXECUTABLES.has(record.executable)
    && isBoundedArray(
      record.args,
      MAX_INVOCATION_ARGS,
      (entry) => isBoundedString(entry, MAX_INVOCATION_ARG_LENGTH),
    )
}

export function isCodevalancheDesktopHostPtySpawnPlan(
  value: unknown,
): value is CodevalancheDesktopHostPtySpawnPlan {
  const record = readExactSerializableRecord(value, [
    "workspaceRoot",
    "cwd",
    "shell",
    "invocation",
    "risk",
    "reason",
    "cols",
    "rows",
    "owner",
  ])
  if (!record) return false
  // A blocked plan carries empty strings for both paths and a zero viewport;
  // every other plan carries real ones. Both are the same record shape.
  const blocked = record.risk === "blocked"
  return isBoundedString(record.workspaceRoot, MAX_PATH_LENGTH, blocked)
    && isBoundedString(record.cwd, MAX_PATH_LENGTH, blocked)
    && typeof record.shell === "string"
    && PTY_SHELLS.has(record.shell)
    && isPtyInvocation(record.invocation)
    && typeof record.risk === "string"
    && PTY_RISKS.has(record.risk)
    && (record.reason === null || isBoundedString(record.reason, MAX_REASON_LENGTH))
    && isBoundedInteger(record.cols, 0, MAX_VIEWPORT_AXIS)
    && isBoundedInteger(record.rows, 0, MAX_VIEWPORT_AXIS)
    && isCodevalancheDesktopHostPtyOwner(record.owner)
}

function isUnauthorized(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error"])
  return record?.ok === false && record.error === CODEVALANCHE_DESKTOP_HOST_PTY_UNAUTHORIZED_ERROR
}

/**
 * `failure(code)` in pty-ipc.cjs. It is always called with one argument, so the
 * third key is present and always exactly `null` — an answer carrying a message
 * string has not been observed and is refused.
 */
function isTypedFailure(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error", "message"])
  return record?.ok === false
    && typeof record.error === "string"
    && PTY_FAILURE_CODES.has(record.error)
    && record.message === null
}

/** Every command on this surface can answer with either refusal. */
function isRefusal(value: unknown): boolean {
  return isUnauthorized(value) || isTypedFailure(value)
}

function isDropAccounting(value: unknown): value is CodevalancheDesktopHostPtyDropAccounting {
  const record = readExactSerializableRecord(value, ["droppedBytes", "droppedChunks"])
  return isSafeOffset(record?.droppedBytes) && isSafeOffset(record.droppedChunks)
}

function isNativeOperationResult(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["id", "operation", "ok", "code"])
  return (record?.id === null || isBoundedInteger(record?.id, 0, Number.MAX_SAFE_INTEGER))
    && typeof record.operation === "string"
    && PTY_NATIVE_OPERATIONS.has(record.operation)
    && typeof record.ok === "boolean"
    && (record.code === null || isBoundedString(record.code, 128))
}

function isRedactionFingerprint(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["shape", "characters", "fingerprint"])
  return typeof record?.shape === "string"
    && PTY_REDACTION_SHAPES.has(record.shape)
    && isBoundedInteger(record.characters, 0, Number.MAX_SAFE_INTEGER)
    && isBoundedString(record.fingerprint, MAX_FINGERPRINT_LENGTH)
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export function isCodevalancheDesktopHostPtyEmptyRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtyEmptyRequest {
  return value === undefined
}

export function isCodevalancheDesktopHostPtyPlanRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtyPlanRequest {
  const record = readOptionalSerializableRecord(
    value,
    ["workspaceRoot", "workspaceId", "cwd", "shell", "cols", "rows"],
    ["workspaceRoot"],
  )
  if (!record) return false
  if (!isBoundedString(record.workspaceRoot, MAX_PATH_LENGTH)) return false
  if ("workspaceId" in record && !isBoundedString(record.workspaceId, MAX_WORKSPACE_ID_LENGTH)) return false
  if ("cwd" in record && !isBoundedString(record.cwd, MAX_PATH_LENGTH)) return false
  if ("shell" in record && !(typeof record.shell === "string" && PTY_SHELLS.has(record.shell))) {
    return false
  }
  if ("cols" in record && !isViewportAxisRequest(record.cols)) return false
  if ("rows" in record && !isViewportAxisRequest(record.rows)) return false
  return true
}

export function isCodevalancheDesktopHostPtyStartRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtyStartRequest {
  const record = readOptionalSerializableRecord(
    value,
    ["sessionId", "approved", "cols", "rows"],
    ["sessionId"],
  )
  if (!record) return false
  if (typeof record.sessionId !== "string" || !SESSION_ID_PATTERN.test(record.sessionId)) return false
  if ("approved" in record && typeof record.approved !== "boolean") return false
  // Half a viewport is a caller bug, not a request the host should complete.
  if (("cols" in record) !== ("rows" in record)) return false
  if ("cols" in record && !(isViewportAxisRequest(record.cols) && isViewportAxisRequest(record.rows))) {
    return false
  }
  return true
}

export function isCodevalancheDesktopHostPtySessionRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtySessionRequest {
  const record = readExactSerializableRecord(value, ["sessionId"])
  return typeof record?.sessionId === "string" && SESSION_ID_PATTERN.test(record.sessionId)
}

export function isCodevalancheDesktopHostPtyWriteRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtyWriteRequest {
  const record = readExactSerializableRecord(value, ["sessionId", "data"])
  return typeof record?.sessionId === "string"
    && SESSION_ID_PATTERN.test(record.sessionId)
    && typeof record.data === "string"
    && record.data.length > 0
    && record.data.length <= MAX_WRITE_LENGTH
}

export function isCodevalancheDesktopHostPtyResizeRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtyResizeRequest {
  const record = readExactSerializableRecord(value, ["sessionId", "cols", "rows"])
  return typeof record?.sessionId === "string"
    && SESSION_ID_PATTERN.test(record.sessionId)
    && isViewportAxisRequest(record.cols)
    && isViewportAxisRequest(record.rows)
}

export function isCodevalancheDesktopHostPtyReplayRequest(
  value: unknown,
): value is CodevalancheDesktopHostPtyReplayRequest {
  const record = readExactSerializableRecord(value, ["sessionId", "fromOffset"])
    ?? readExactSerializableRecord(value, ["sessionId", "fromOffset", "maxBytes"])
  return typeof record?.sessionId === "string"
    && SESSION_ID_PATTERN.test(record.sessionId)
    && isSafeOffset(record.fromOffset)
    && (!Object.hasOwn(record, "maxBytes") || isBoundedInteger(record.maxBytes, 1, 64 * 1024))
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export function isCodevalancheDesktopHostPtyPlanResult(value: unknown): boolean {
  const success = readExactSerializableRecord(value, ["ok", "sessionId", "plan"])
  if (
    success?.ok === true
    && typeof success.sessionId === "string"
    && SESSION_ID_PATTERN.test(success.sessionId)
    && isCodevalancheDesktopHostPtySpawnPlan(success.plan)
  ) return true
  return isRefusal(value)
}

function isEnvironmentReceipt(value: unknown): boolean {
  const record = readExactSerializableRecord(
    value,
    ["allowedNames", "withheldCount", "refusedNames"],
  )
  if (!record) return false
  const isName = (entry: unknown) => isBoundedString(entry, MAX_ENV_NAME_LENGTH)
  return isBoundedArray(record.allowedNames, MAX_ENV_NAMES, isName)
    && isBoundedInteger(record.withheldCount, 0, MAX_ENV_NAMES)
    && isBoundedArray(record.refusedNames, MAX_ENV_NAMES, isName)
}

export function isCodevalancheDesktopHostPtyStartResult(value: unknown): boolean {
  const success = readExactSerializableRecord(
    value,
    ["ok", "sessionId", "pid", "startedAt", "owner", "environment"],
  )
  if (
    success?.ok === true
    && typeof success.sessionId === "string"
    && SESSION_ID_PATTERN.test(success.sessionId)
    // ConPTY publishes the pid asynchronously, so 0 is a real observed answer.
    && isBoundedInteger(success.pid, 0, MAX_UNSIGNED_32)
    && isExactUtcTimestamp(success.startedAt)
    && isCodevalancheDesktopHostPtyOwner(success.owner)
    && isEnvironmentReceipt(success.environment)
  ) return true
  return isRefusal(value)
}

export function isCodevalancheDesktopHostPtyWriteResult(value: unknown): boolean {
  const success = readExactSerializableRecord(value, ["ok"])
  if (typeof success?.ok === "boolean") return true
  return isRefusal(value)
}

export function isCodevalancheDesktopHostPtyInterruptResult(value: unknown): boolean {
  return isCodevalancheDesktopHostPtyWriteResult(value)
}

export function isCodevalancheDesktopHostPtyResizeResult(value: unknown): boolean {
  const success = readExactSerializableRecord(value, ["ok", "cols", "rows"])
  if (
    typeof success?.ok === "boolean"
    // Post-clamp: the answer is inside the canonical viewport bounds.
    && isBoundedInteger(success.cols, 2, MAX_VIEWPORT_AXIS)
    && isBoundedInteger(success.rows, 1, MAX_VIEWPORT_AXIS)
  ) return true
  return isRefusal(value)
}

export function isCodevalancheDesktopHostPtyCloseResult(value: unknown): boolean {
  const closed = readExactSerializableRecord(
    value,
    ["ok", "cancelledBeforeSpawn", "sessionId", "closed", "pid"],
  )
  if (
    closed?.ok === true
    && typeof closed.cancelledBeforeSpawn === "boolean"
    && typeof closed.sessionId === "string"
    && SESSION_ID_PATTERN.test(closed.sessionId)
    && closed.closed === true
    && isBoundedInteger(closed.pid, 0, MAX_UNSIGNED_32)
  ) return true

  const unknown = readExactSerializableRecord(
    value,
    ["ok", "cancelledBeforeSpawn", "sessionId", "closed", "reason"],
  )
  if (
    unknown?.ok === true
    && typeof unknown.cancelledBeforeSpawn === "boolean"
    && typeof unknown.sessionId === "string"
    && SESSION_ID_PATTERN.test(unknown.sessionId)
    && unknown.closed === false
    && unknown.reason === "unknown_session"
  ) return true

  return isRefusal(value)
}

function isLiveSessionRecord(value: unknown): boolean {
  const record = readExactSerializableRecord(value, [
    "sessionId",
    "pid",
    "cwd",
    "workspaceRoot",
    "workspaceId",
    "shell",
    "owner",
    "startedAt",
    "scrollbackBytes",
    "producedBytes",
    "retainedFromOffset",
    "totalDrops",
    "redactedSpans",
    "nativeOperationResults",
    "redactionFingerprints",
    "redactionFailedBytes",
  ])
  return typeof record?.sessionId === "string"
    && SESSION_ID_PATTERN.test(record.sessionId)
    && isBoundedInteger(record.pid, 0, MAX_UNSIGNED_32)
    && isBoundedString(record.cwd, MAX_PATH_LENGTH)
    && isBoundedString(record.workspaceRoot, MAX_PATH_LENGTH)
    && isShellWorkspaceId(record.workspaceId)
    && typeof record.shell === "string"
    && PTY_SHELLS.has(record.shell)
    && isCodevalancheDesktopHostPtyOwner(record.owner)
    && isExactUtcTimestamp(record.startedAt)
    && isSafeOffset(record.scrollbackBytes)
    && isSafeOffset(record.producedBytes)
    && isSafeOffset(record.retainedFromOffset)
    && isDropAccounting(record.totalDrops)
    && isSafeOffset(record.redactedSpans)
    && isBoundedArray(
      record.nativeOperationResults,
      MAX_NATIVE_OPERATION_RESULTS,
      isNativeOperationResult,
    )
    && isBoundedArray(record.redactionFingerprints, MAX_REDACTION_FINGERPRINTS, isRedactionFingerprint)
    && isSafeOffset(record.redactionFailedBytes)
}

function isEndedSessionRecord(value: unknown): boolean {
  const record = readExactSerializableRecord(value, [
    "sessionId",
    "state",
    "owner",
    "shell",
    "cwd",
    "workspaceRoot",
    "workspaceId",
    "pid",
    "startedAt",
    "endedAt",
    "exitCode",
    "signal",
    "closedByUser",
    "producedBytes",
    "totalDrops",
    "redactedSpans",
    "nativeOperationResults",
  ])
  return typeof record?.sessionId === "string"
    && SESSION_ID_PATTERN.test(record.sessionId)
    && record.state === "ended"
    && isCodevalancheDesktopHostPtyOwner(record.owner)
    && typeof record.shell === "string"
    && PTY_SHELLS.has(record.shell)
    && isBoundedString(record.cwd, MAX_PATH_LENGTH)
    && isBoundedString(record.workspaceRoot, MAX_PATH_LENGTH)
    && isShellWorkspaceId(record.workspaceId)
    && isBoundedInteger(record.pid, 0, MAX_UNSIGNED_32)
    && isExactUtcTimestamp(record.startedAt)
    && isExactUtcTimestamp(record.endedAt)
    && (record.exitCode === null || isBoundedInteger(record.exitCode, -2_147_483_648, MAX_UNSIGNED_32))
    && (record.signal === null || isBoundedInteger(record.signal, 0, 64))
    && typeof record.closedByUser === "boolean"
    && isSafeOffset(record.producedBytes)
    && isDropAccounting(record.totalDrops)
    && isSafeOffset(record.redactedSpans)
    && isBoundedArray(
      record.nativeOperationResults,
      MAX_NATIVE_OPERATION_RESULTS,
      isNativeOperationResult,
    )
}

export function isCodevalancheDesktopHostPtyDirectoryResult(value: unknown): boolean {
  const success = readExactSerializableRecord(value, ["ok", "sessions", "ended"])
    ?? readExactSerializableRecord(value, ["ok", "sessions", "ended", "supportsBoundedReplay"])
  if (
    success?.ok === true
    && (!Object.hasOwn(success, "supportsBoundedReplay") || success.supportsBoundedReplay === true)
    && isBoundedArray(success.sessions, MAX_LIVE_SESSIONS, isLiveSessionRecord)
    && isBoundedArray(success.ended, MAX_ENDED_SESSIONS, isEndedSessionRecord)
  ) return true
  return isRefusal(value)
}

function isReplayEnvelope(value: unknown): boolean {
  const record = readExactSerializableRecord(value, [
    "status",
    "requestedFromOffset",
    "fromOffset",
    "toOffset",
    "data",
    "missingBytes",
    "producedBytes",
    "retainedFromOffset",
  ])
  if (!record) return false
  if (typeof record.status !== "string" || !PTY_REPLAY_STATUSES.has(record.status)) return false
  if (!isSafeOffset(record.requestedFromOffset)) return false
  const served = record.toOffset !== null
  // A refusal carries no bytes at all. That is the whole point of the typed
  // answer: a bare buffer cannot say that its head was evicted.
  if (!served) {
    return record.fromOffset === null
      && record.data === ""
      && isSafeOffset(record.missingBytes)
      && isSafeOffset(record.producedBytes)
      && isSafeOffset(record.retainedFromOffset)
  }
  return isSafeOffset(record.fromOffset)
    && isSafeOffset(record.toOffset)
    && isBoundedString(record.data, MAX_REPLAY_DATA_LENGTH, true)
    && isSafeOffset(record.missingBytes)
    && isSafeOffset(record.producedBytes)
    && isSafeOffset(record.retainedFromOffset)
    && (record.fromOffset as number) <= (record.toOffset as number)
}

export function isCodevalancheDesktopHostPtyReplayResult(value: unknown): boolean {
  const success = readExactSerializableRecord(value, ["ok", "replay"])
  if (success?.ok === true && isReplayEnvelope(success.replay)) return true
  return isRefusal(value)
}

export function isCodevalancheDesktopHostPtyStreamEvent(value: unknown): boolean {
  const data = readExactSerializableRecord(
    value,
    ["type", "sessionId", "data", "fromOffset", "toOffset", "drops"],
  )
  if (
    data?.type === "data"
    && typeof data.sessionId === "string"
    && SESSION_ID_PATTERN.test(data.sessionId)
    && isBoundedString(data.data, MAX_FRAME_DATA_LENGTH, true)
    && isSafeOffset(data.fromOffset)
    && isSafeOffset(data.toOffset)
    && (data.fromOffset as number) <= (data.toOffset as number)
    && (data.drops === null || isDropAccounting(data.drops))
  ) return true

  const exit = readExactSerializableRecord(value, [
    "type",
    "sessionId",
    "exitCode",
    "signal",
    "endedAt",
    "closedByUser",
    "totalDrops",
    "redactedSpans",
    "nativeOperationResults",
    "redactionFailedBytes",
  ])
  return exit?.type === "exit"
    && typeof exit.sessionId === "string"
    && SESSION_ID_PATTERN.test(exit.sessionId)
    && (exit.exitCode === null || isBoundedInteger(exit.exitCode, -2_147_483_648, MAX_UNSIGNED_32))
    && (exit.signal === null || isBoundedInteger(exit.signal, 0, 64))
    && isExactUtcTimestamp(exit.endedAt)
    && typeof exit.closedByUser === "boolean"
    && isDropAccounting(exit.totalDrops)
    && isSafeOffset(exit.redactedSpans)
    && isBoundedArray(
      exit.nativeOperationResults,
      MAX_NATIVE_OPERATION_RESULTS,
      isNativeOperationResult,
    )
    && isSafeOffset(exit.redactionFailedBytes)
}

// ---------------------------------------------------------------------------
// Contract wiring
// ---------------------------------------------------------------------------

export const CODEVALANCHE_DESKTOP_HOST_PTY_CHANNELS = Object.freeze({
  "pty.close": "codevalanche-desktop:pty-close",
  "pty.interrupt": "codevalanche-desktop:pty-interrupt",
  "pty.list": "codevalanche-desktop:pty-list",
  "pty.plan": "codevalanche-desktop:pty-plan",
  "pty.replay": "codevalanche-desktop:pty-scrollback",
  "pty.resize": "codevalanche-desktop:pty-resize",
  "pty.start": "codevalanche-desktop:pty-start",
  "pty.subscribe": "codevalanche-desktop:pty-event",
  "pty.write": "codevalanche-desktop:pty-write",
})

export const CODEVALANCHE_DESKTOP_HOST_PTY_SUBSCRIPTION_MARKER = Object.freeze({
  path: "pty.subscribe" as const,
  channel: "codevalanche-desktop:pty-event" as const,
  subscribeTransport: "ipcRenderer.on" as const,
  callbackPayloadPosition: 1 as const,
  callbackPayloadSchema: "CodevalancheDesktopHostPtyStreamEvent" as const,
  invalidCallbackTransport: "preload_local_noop_unsubscribe_function" as const,
  unsubscribeTransport: "ipcRenderer.removeListener" as const,
  returnTransport: "preload_local_unsubscribe_function" as const,
})

export const CODEVALANCHE_DESKTOP_HOST_PTY_CUTOVER_SCHEMA_IDS = Object.freeze({
  "pty.close": Object.freeze([
    "CodevalancheDesktopHostPtySessionRequest",
    "CodevalancheDesktopHostPtyCloseResult",
  ]),
  "pty.interrupt": Object.freeze([
    "CodevalancheDesktopHostPtySessionRequest",
    "CodevalancheDesktopHostPtyInterruptResult",
  ]),
  "pty.list": Object.freeze([
    "CodevalancheDesktopHostPtyEmptyRequest",
    "CodevalancheDesktopHostPtyDirectoryResult",
  ]),
  "pty.plan": Object.freeze([
    "CodevalancheDesktopHostPtyPlanRequest",
    "CodevalancheDesktopHostPtyPlanResult",
  ]),
  "pty.replay": Object.freeze([
    "CodevalancheDesktopHostPtyReplayRequest",
    "CodevalancheDesktopHostPtyReplayResult",
  ]),
  "pty.resize": Object.freeze([
    "CodevalancheDesktopHostPtyResizeRequest",
    "CodevalancheDesktopHostPtyResizeResult",
  ]),
  "pty.start": Object.freeze([
    "CodevalancheDesktopHostPtyStartRequest",
    "CodevalancheDesktopHostPtyStartResult",
  ]),
  "pty.subscribe": Object.freeze([
    "CodevalancheDesktopHostPtyEmptyRequest",
    "CodevalancheDesktopHostPtyStreamEvent",
  ]),
  "pty.write": Object.freeze([
    "CodevalancheDesktopHostPtyWriteRequest",
    "CodevalancheDesktopHostPtyWriteResult",
  ]),
})
