import { COMPUTER_USE_PROTOCOL_VERSION } from "../generated/contracts/wire-constants/wire-constants.ts"
import { isRecord } from "../isRecord.ts"

/** `codevalanche_computer_use_protocol::PROTOCOL_VERSION` (generated). */
export const CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION = COMPUTER_USE_PROTOCOL_VERSION

/**
 * The request id the native host writes on a line nobody asked for (the host's
 * `HOST_EVENT_REQUEST_ID`). Today that is one event: the user pressed Esc and
 * the host ended the session. The client routes such a line to its event
 * listeners instead of treating it as a reply.
 */
export const CODEVALANCHE_COMPUTER_USE_HOST_EVENT_REQUEST_ID = "codevalanche-host-event" as const

const CODEVALANCHE_COMPUTER_USE_ERROR_CODES = [
  "unavailable", "permission_required", "app_approval_required", "action_confirmation_required",
  "request_invalid", "target_not_found", "target_changed", "target_denied",
  "observation_stale", "foreground_mismatch", "secure_desktop", "desktop_locked",
  "capture_failed", "input_failed", "interrupted", "session_busy", "session_not_found",
  "protocol_mismatch",
] as const

type CodevalancheComputerUseErrorCode = typeof CODEVALANCHE_COMPUTER_USE_ERROR_CODES[number]

const COMPUTER_USE_ERROR_CODE_SET: ReadonlySet<string> = new Set(CODEVALANCHE_COMPUTER_USE_ERROR_CODES)

export type CodevalancheComputerUseError = Readonly<{
  code: CodevalancheComputerUseErrorCode
  message: string
  retryable: boolean
}>

export type CodevalancheComputerUseControlTier = "full" | "view_only" | "click_only" | "denied"

type CodevalancheComputerUseTarget = Readonly<{
  id: string
  appId: string
  title: string | null
  bounds: Readonly<{ x: number; y: number; width: number; height: number }>
  scaleFactor: number
  controlTier: CodevalancheComputerUseControlTier
}>

export type CodevalancheComputerUseApplicationIdentity = Readonly<{
  canonicalId: string
  digest: string
}>

export type CodevalancheComputerUseApplication = Readonly<{
  id: string
  identity: CodevalancheComputerUseApplicationIdentity
  displayName: string
  isRunning: boolean
  windows: readonly CodevalancheComputerUseTarget[]
}>

export type CodevalancheComputerUseApplicationRule = Readonly<{
  grantId: string
  identity: CodevalancheComputerUseApplicationIdentity
  displayName: string
  controlTier: CodevalancheComputerUseControlTier
  decision: "allow" | "deny"
  scope: "once" | "session" | "always"
  sessionId: string | null
  approvedAtMs: number
  revokedAtMs: number | null
}>

export type CodevalancheComputerUseScreenshot = Readonly<{
  id: string
  mimeType: "image/png" | "image/jpeg"
  dataBase64: string
  width: number
  height: number
  originX: number
  originY: number
  scaleFactor: number
}>

export type CodevalancheComputerUseAccessibilityState = Readonly<{
  tree: string
  focusedElement: string | null
  selectedText: string | null
}>

export type CodevalancheComputerUseObservation = Readonly<{
  id: string
  targetId: string
  capturedAtMs: number
  screenshot: CodevalancheComputerUseScreenshot | null
  accessibility: CodevalancheComputerUseAccessibilityState | null
}>

export type CodevalancheComputerUseSession = Readonly<{
  id: string
  runId: string
  turnId: string
  target: CodevalancheComputerUseTarget
  startedAtMs: number
}>

export type CodevalancheComputerUseCapabilitySnapshot = Readonly<{
  platform: "windows" | "macos" | "unsupported"
  capture: boolean
  accessibility: boolean
  input: boolean
  globalEscape: boolean
  screenRecordingPermission: "granted" | "denied" | "not_required" | "unknown"
  accessibilityPermission: "granted" | "denied" | "not_required" | "unknown"
}>

export const CODEVALANCHE_COMPUTER_USE_UNAVAILABLE_CAPABILITIES: CodevalancheComputerUseCapabilitySnapshot = Object.freeze({
  platform: "unsupported",
  capture: false,
  accessibility: false,
  input: false,
  globalEscape: false,
  screenRecordingPermission: "unknown",
  accessibilityPermission: "unknown",
})

type CodevalancheComputerUseResponse =
  | Readonly<{ type: "hello"; capabilities: CodevalancheComputerUseCapabilitySnapshot }>
  | Readonly<{ type: "apps"; apps: readonly CodevalancheComputerUseApplication[] }>
  | Readonly<{ type: "rules"; rules: readonly CodevalancheComputerUseApplicationRule[] }>
  | Readonly<{ type: "rule_updated"; rule: CodevalancheComputerUseApplicationRule; invalidatedSessionIds: readonly string[]; activeSessionIds: readonly string[] }>
  | Readonly<{ type: "rule_revoked"; grantId: string; invalidatedSessionIds: readonly string[]; activeSessionIds: readonly string[] }>
  | Readonly<{ type: "windows"; windows: readonly CodevalancheComputerUseTarget[] }>
  | Readonly<{ type: "app_launched"; appId: string }>
  | Readonly<{ type: "app_opened"; name: string }>
  | Readonly<{ type: "session_started"; session: CodevalancheComputerUseSession }>
  | Readonly<{ type: "observation" | "action_completed"; observation: CodevalancheComputerUseObservation }>
  | Readonly<{ type: "session_stopped"; sessionId: string; reason: string }>
  | Readonly<{ type: "shutdown" }>
  | Readonly<{ type: "error"; error: CodevalancheComputerUseError }>

export type CodevalancheComputerUseResponseEnvelope = Readonly<{
  protocolVersion: typeof CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION
  requestId: string
  response: CodevalancheComputerUseResponse
}>

export type CodevalancheComputerUseRequestEnvelope = Readonly<{
  protocolVersion: typeof CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION
  requestId: string
  runId: string
  turnId: string
  request: Readonly<Record<string, unknown> & { type: string }>
}>

export type DurableCodevalancheComputerUseObservation = Readonly<{
  id: string
  targetId: string
  capturedAtMs: number
  screenshot: Omit<CodevalancheComputerUseScreenshot, "dataBase64"> | null
  accessibilityAvailable: boolean
}>

export function parseCodevalancheComputerUseResponse(
  value: unknown,
): CodevalancheComputerUseResponseEnvelope {
  if (!isRecord(value)) throw new Error("computer_use_response_invalid")
  if (value.protocolVersion !== CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION) {
    throw new Error("computer_use_protocol_mismatch")
  }
  if (!isNonEmptyText(value.requestId) || !isComputerUseResponse(value.response)) {
    throw new Error("computer_use_response_invalid")
  }
  return value as unknown as CodevalancheComputerUseResponseEnvelope
}
export function projectDurableCodevalancheComputerUseObservation(
  observation: CodevalancheComputerUseObservation,
): DurableCodevalancheComputerUseObservation {
  const screenshot = observation.screenshot
  return {
    id: observation.id,
    targetId: observation.targetId,
    capturedAtMs: observation.capturedAtMs,
    screenshot: screenshot
      ? {
          id: screenshot.id,
          mimeType: screenshot.mimeType,
          width: screenshot.width,
          height: screenshot.height,
          originX: screenshot.originX,
          originY: screenshot.originY,
          scaleFactor: screenshot.scaleFactor,
        }
      : null,
    accessibilityAvailable: observation.accessibility !== null,
  }
}

function isComputerUseResponse(value: unknown): boolean {
  if (!isRecord(value) || !isNonEmptyText(value.type)) return false
  switch (value.type) {
    case "hello":
      return isCapabilitySnapshot(value.capabilities)
    case "apps":
      return Array.isArray(value.apps) && value.apps.every(isApplication)
    case "rules":
      return Array.isArray(value.rules) && value.rules.every(isApplicationRule)
    case "rule_updated":
      return isApplicationRule(value.rule) && isPolicySessionProjection(value)
    case "rule_revoked":
      return isNonEmptyText(value.grantId) && isPolicySessionProjection(value)
    case "windows":
      return Array.isArray(value.windows) && value.windows.every(isTarget)
    case "app_launched":
      return isNonEmptyText(value.appId)
    case "app_opened":
      return isNonEmptyText(value.name)
    case "session_started":
      return isSession(value.session)
    case "observation":
    case "action_completed":
      return isObservation(value.observation)
    case "session_stopped":
      return isNonEmptyText(value.sessionId) && isNonEmptyText(value.reason)
    case "shutdown":
      return true
    case "error":
      return isComputerUseError(value.error)
    default:
      return false
  }
}

function isCapabilitySnapshot(value: unknown): value is CodevalancheComputerUseCapabilitySnapshot {
  if (!isRecord(value)) return false
  const permission = (status: unknown) => status === "granted" || status === "denied"
    || status === "not_required" || status === "unknown"
  return (value.platform === "windows" || value.platform === "macos" || value.platform === "unsupported")
    && typeof value.capture === "boolean"
    && typeof value.accessibility === "boolean"
    && typeof value.input === "boolean"
    && typeof value.globalEscape === "boolean"
    && permission(value.screenRecordingPermission)
    && permission(value.accessibilityPermission)
}

function isApplication(value: unknown): value is CodevalancheComputerUseApplication {
  return isRecord(value)
    && isNonEmptyText(value.id)
    && isApplicationIdentity(value.identity)
    && typeof value.displayName === "string"
    && typeof value.isRunning === "boolean"
    && Array.isArray(value.windows)
    && value.windows.every(isTarget)
}

function isApplicationRule(value: unknown): value is CodevalancheComputerUseApplicationRule {
  return isRecord(value)
    && isNonEmptyText(value.grantId)
    && isApplicationIdentity(value.identity)
    && typeof value.displayName === "string"
    && isControlTier(value.controlTier)
    && (value.decision === "allow" || value.decision === "deny")
    && (value.scope === "once" || value.scope === "session" || value.scope === "always")
    && (value.sessionId === null || typeof value.sessionId === "string")
    && isSafeTimestamp(value.approvedAtMs)
    && (value.revokedAtMs === null || isSafeTimestamp(value.revokedAtMs))
}

function isApplicationIdentity(value: unknown): value is CodevalancheComputerUseApplicationIdentity {
  return isRecord(value)
    && isNonEmptyText(value.canonicalId)
    && isNonEmptyText(value.digest)
}

function isSession(value: unknown): value is CodevalancheComputerUseSession {
  return isRecord(value)
    && isNonEmptyText(value.id)
    && isNonEmptyText(value.runId)
    && isNonEmptyText(value.turnId)
    && isTarget(value.target)
    && isSafeTimestamp(value.startedAtMs)
}

function isTarget(value: unknown): value is CodevalancheComputerUseTarget {
  return isRecord(value)
    && isNonEmptyText(value.id)
    && isNonEmptyText(value.appId)
    && (value.title === null || typeof value.title === "string")
    && isRecord(value.bounds)
    && isFiniteNumber(value.bounds.x)
    && isFiniteNumber(value.bounds.y)
    && isFiniteNumber(value.bounds.width)
    && isFiniteNumber(value.bounds.height)
    && isFiniteNumber(value.scaleFactor)
    && value.scaleFactor > 0
    && isControlTier(value.controlTier)
}

function isControlTier(value: unknown): value is CodevalancheComputerUseControlTier {
  return value === "full" || value === "view_only" || value === "click_only" || value === "denied"
}

function isObservation(value: unknown): boolean {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.id)
    && isNonEmptyText(value.targetId)
    && isSafeTimestamp(value.capturedAtMs)
    && (value.screenshot === null || isScreenshot(value.screenshot))
    && (value.accessibility === null || isAccessibility(value.accessibility))
}

function isScreenshot(value: unknown): boolean {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.id)
    && (value.mimeType === "image/png" || value.mimeType === "image/jpeg")
    && typeof value.dataBase64 === "string"
    && value.dataBase64.length <= 32 * 1024 * 1024
    && isPositiveInteger(value.width)
    && isPositiveInteger(value.height)
    && isFiniteNumber(value.originX)
    && isFiniteNumber(value.originY)
    && isFiniteNumber(value.scaleFactor)
    && value.scaleFactor > 0
}

function isAccessibility(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.tree === "string"
    && value.tree.length <= 1_000_000
    && (value.focusedElement === null || typeof value.focusedElement === "string")
    && (value.selectedText === null || typeof value.selectedText === "string")
}

function isComputerUseError(value: unknown): boolean {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.code) && COMPUTER_USE_ERROR_CODE_SET.has(value.code)
    && isNonEmptyText(value.message) && typeof value.retryable === "boolean"
}

function isSafeTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isSessionIdentityList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 256 && value.every(isNonEmptyText)
    && new Set(value).size === value.length
}

function isPolicySessionProjection(value: Record<string, unknown>): boolean {
  return isSessionIdentityList(value.invalidatedSessionIds) && isSessionIdentityList(value.activeSessionIds)
    && !value.invalidatedSessionIds.some(id => (value.activeSessionIds as readonly string[]).includes(id))
}

// Normalize for decisions only. Preserve the physical keypad location on the wire.
export function canonicalActionKey(key: string): string {
  switch (key) {
    case "kp_enter": case "numpadenter": case "return": return "enter"
    case "kp_delete": case "numpaddelete": case "del": return "delete"
    default: return key
  }
}
