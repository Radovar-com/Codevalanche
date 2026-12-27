import type { DesktopHostArgs } from "../../generated/contracts/desktop-host/index.ts"
import { isBoundedArray } from "../../core/readExactSerializableArray.ts"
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

export type CodevalancheDesktopHostPtyPlanRequest = DesktopHostArgs<"pty_plan">["request"]
export type CodevalancheDesktopHostPtyApprovedStart = DesktopHostArgs<"pty_start">["request"]

/** Bounds. Every one of these is either enforced upstream or pinned here. */
/** `normalizeSessionId` in pty-ipc.cjs and `safeSessionId` in the store. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u
/** `CODEVALANCHE_DESKTOP_PTY_MAX_COLS` / `..._MAX_ROWS`. */
const MAX_VIEWPORT_AXIS = 1_000
const MAX_PATH_LENGTH = 32_767
const MAX_REASON_LENGTH = 1_024
const MAX_INVOCATION_ARGS = 8
const MAX_INVOCATION_ARG_LENGTH = 256
const MAX_OWNER_LABEL_LENGTH = 48
const MAX_OWNER_RUN_ID_LENGTH = 64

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

/** A project id as a shell carries it (ui-1141): its tag, or null for one opened without. */
const MAX_WORKSPACE_ID_LENGTH = 128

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
): value is CodevalancheDesktopHostPtyApprovedStart {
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
    "CodevalancheDesktopHostPtyApprovedStart",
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
