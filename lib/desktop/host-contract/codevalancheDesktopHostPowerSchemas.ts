import { CODEVALANCHE_DESKTOP_POWER_REQUEST_SCOPE } from "../codevalancheDesktopWindowsPowerContract.ts"
import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "../../core/readExactSerializableRecord.ts"

export type CodevalancheDesktopHostPowerOpenWindowsSettingsRequest = undefined

export type CodevalancheDesktopHostPowerOpenWindowsSettingsError =
  | "unauthorized_sender"
  | "unsupported_platform"
  | "unavailable"
  | "open_failed"

export type CodevalancheDesktopHostPowerOpenWindowsSettingsResult =
  | {
      readonly ok: true
      readonly uri: "ms-settings:powersleep"
      readonly mutatedPowerPlan: false
    }
  | {
      readonly ok: false
      readonly error: CodevalancheDesktopHostPowerOpenWindowsSettingsError
    }

const CODEVALANCHE_DESKTOP_HOST_POWER_OPEN_SETTINGS_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "unsupported_platform",
  "unavailable",
  "open_failed",
])

const CODEVALANCHE_DESKTOP_HOST_POWER_U32_MAX = 4_294_967_295

function isBoundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= minimum
    && value <= maximum
}

export function isCodevalancheDesktopHostPowerOpenWindowsSettingsRequest(
  value: unknown,
): value is CodevalancheDesktopHostPowerOpenWindowsSettingsRequest {
  return value === undefined
}

export function isCodevalancheDesktopHostPowerOpenWindowsSettingsResult(
  value: unknown,
): value is CodevalancheDesktopHostPowerOpenWindowsSettingsResult {
  const success = readExactSerializableRecord(value, ["ok", "uri", "mutatedPowerPlan"])
  if (
    success?.ok === true
    && success.uri === "ms-settings:powersleep"
    && success.mutatedPowerPlan === false
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_OPEN_SETTINGS_ERRORS.has(failure.error)
}

// ---------------------------------------------------------------------------
// Cutover completion — `power.getStatus` and `power.publishActivity`.
//
// Observed in the retired Electron `windows-power.cjs` (`installCodevalancheDesktopPowerIpc`
// plus `readPowerFrame`) and `main.cjs` (`readStatus` /
// `publishActivity`, which build the two envelopes), and
// `lib/desktop/codevalancheDesktopPowerActivity.cjs` (the claim registry and the
// hold decision). The readiness table above is unchanged: it states what the
// Electron producer did, and the adapter is what closes it. Both Electron files
// were deleted with the shell; the Tauri shell's commands/authorities/power.rs
// ports them.
// ---------------------------------------------------------------------------

type CodevalancheDesktopHostPowerQualifyingKind =
  | "agent_run"
  | "automation_run"

type CodevalancheDesktopHostPowerClaim = {
  readonly kind: CodevalancheDesktopHostPowerQualifyingKind
  readonly workId: string
}

export type CodevalancheDesktopHostPowerPublishActivityRequest = {
  readonly claims: readonly CodevalancheDesktopHostPowerClaim[]
}

/** `MAX_CLAIMS_PER_OWNER` in codevalancheDesktopPowerActivity.cjs. */
const CODEVALANCHE_DESKTOP_HOST_POWER_MAX_CLAIMS = 256
const CODEVALANCHE_DESKTOP_HOST_POWER_MAX_WORK_ID_LENGTH = 256

const CODEVALANCHE_DESKTOP_HOST_POWER_QUALIFYING_KINDS: ReadonlySet<string> = new Set([
  "agent_run",
  "automation_run",
])

const CODEVALANCHE_DESKTOP_HOST_POWER_HOLD_REASONS: ReadonlySet<string> = new Set([
  "holding",
  "setting_off",
  "no_qualifying_work",
  "authority_unavailable",
])

const CODEVALANCHE_DESKTOP_HOST_POWER_ACTIVITY_STATES: ReadonlySet<string> = new Set([
  "active",
  "idle",
  "locked",
  "low_power",
])

/** Every code `createCodevalancheDesktopWindowsPowerAuthority` can settle with. */
const CODEVALANCHE_DESKTOP_HOST_POWER_AUTHORITY_ERRORS: ReadonlySet<string> = new Set([
  "authority_stopped",
  "host_unavailable",
  "host_spawn_failed",
  "host_exited",
  "host_timeout",
  "host_write_failed",
  "host_frame_refused",
])

const CODEVALANCHE_DESKTOP_HOST_POWER_LID_CLOSE_ACTIONS: ReadonlySet<string> = new Set([
  "do_nothing",
  "sleep",
  "hibernate",
  "shut_down",
  "unreadable",
])

const CODEVALANCHE_DESKTOP_HOST_POWER_SOURCES: ReadonlySet<string> = new Set([
  "ac",
  "dc",
  "unknown",
])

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

function isCodevalancheDesktopHostPowerClaim(
  value: unknown,
): value is CodevalancheDesktopHostPowerClaim {
  const record = readExactSerializableRecord(value, ["kind", "workId"])
  return typeof record?.kind === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_QUALIFYING_KINDS.has(record.kind)
    && typeof record.workId === "string"
    && record.workId.length > 0
    && record.workId.length <= CODEVALANCHE_DESKTOP_HOST_POWER_MAX_WORK_ID_LENGTH
    // The registry trims before it dedupes. A claim that only becomes a claim
    // after the host edits it is not a claim the renderer actually made.
    && record.workId.trim() === record.workId
}

export function isCodevalancheDesktopHostPowerPublishActivityRequest(
  value: unknown,
): value is CodevalancheDesktopHostPowerPublishActivityRequest {
  const record = readExactSerializableRecord(value, ["claims"])
  if (!record) return false
  const claims = readExactSerializableArray(record.claims, CODEVALANCHE_DESKTOP_HOST_POWER_MAX_CLAIMS)
  if (!claims || !claims.every(isCodevalancheDesktopHostPowerClaim)) return false
  // The registry drops duplicate work ids silently; the contract refuses them,
  // so an owner cannot publish a claim set the host would quietly shrink.
  const workIds = claims.map((claim) => (claim as CodevalancheDesktopHostPowerClaim).workId)
  return new Set(workIds).size === workIds.length
}

/**
 * The scope disclaimers, checked as VALUES. Windows grants exactly one thing —
 * the idle timer will not fire — so a frame claiming any other authority is
 * refused rather than displayed.
 */
function hasHonestPowerScopeClaims(record: Readonly<Record<string, unknown>>): boolean {
  return record.scope === CODEVALANCHE_DESKTOP_POWER_REQUEST_SCOPE
    && record.preventsIdleSleep === true
    && record.preventsDisplaySleep === false
    && record.overridesManualSleep === false
    && record.overridesLidClose === false
    && record.overridesShutdown === false
    && record.overridesLowBattery === false
    && record.overridesPolicy === false
    && record.executesWhileSuspended === false
}

function isPowerCapabilities(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["systemRequiredRequest", "lidPolicyRead"])
  return typeof record?.systemRequiredRequest === "boolean"
    && typeof record.lidPolicyRead === "boolean"
}

function isPowerStatusFrame(value: unknown): boolean {
  const record = readExactSerializableRecord(value, [
    "type",
    "held",
    "activeTaskCount",
    "lidCloseAction",
    "powerSource",
    "capabilities",
    "scope",
    "preventsIdleSleep",
    "preventsDisplaySleep",
    "overridesManualSleep",
    "overridesLidClose",
    "overridesShutdown",
    "overridesLowBattery",
    "overridesPolicy",
    "executesWhileSuspended",
  ])
  return record?.type === "status"
    && typeof record.held === "boolean"
    && isBoundedInteger(record.activeTaskCount, 0, CODEVALANCHE_DESKTOP_HOST_POWER_U32_MAX)
    && typeof record.lidCloseAction === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_LID_CLOSE_ACTIONS.has(record.lidCloseAction)
    && typeof record.powerSource === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_SOURCES.has(record.powerSource)
    // A hold that outlived the work it was issued for is the exact defect the
    // whole surface exists to prevent.
    && !(record.held === true && (record.activeTaskCount as number) < 1)
    && isPowerCapabilities(record.capabilities)
    && hasHonestPowerScopeClaims(record)
}

export function isCodevalancheDesktopHostPowerGetStatusResult(value: unknown): boolean {
  const success = readExactSerializableRecord(
    value,
    ["ok", "status", "authorityAvailable", "activeTaskCount", "holdReason", "activityState"],
  )
  if (
    success?.ok === true
    && isPowerStatusFrame(success.status)
    && typeof success.authorityAvailable === "boolean"
    && isBoundedInteger(success.activeTaskCount, 0, CODEVALANCHE_DESKTOP_HOST_POWER_U32_MAX)
    && typeof success.holdReason === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_HOLD_REASONS.has(success.holdReason)
    && typeof success.activityState === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_ACTIVITY_STATES.has(success.activityState)
  ) return true

  const authorityFailure = readExactSerializableRecord(
    value,
    ["ok", "error", "authorityAvailable", "activeTaskCount"],
  )
  if (
    authorityFailure?.ok === false
    && typeof authorityFailure.error === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_AUTHORITY_ERRORS.has(authorityFailure.error)
    && typeof authorityFailure.authorityAvailable === "boolean"
    && isBoundedInteger(authorityFailure.activeTaskCount, 0, CODEVALANCHE_DESKTOP_HOST_POWER_U32_MAX)
  ) return true

  const unauthorized = readExactSerializableRecord(value, ["ok", "error"])
  return unauthorized?.ok === false && unauthorized.error === "unauthorized_sender"
}

export function isCodevalancheDesktopHostPowerPublishActivityResult(value: unknown): boolean {
  const success = readExactSerializableRecord(
    value,
    ["ok", "activeTaskCount", "held", "holdReason"],
  )
  if (
    success?.ok === true
    && isBoundedInteger(success.activeTaskCount, 0, CODEVALANCHE_DESKTOP_HOST_POWER_U32_MAX)
    && typeof success.held === "boolean"
    && typeof success.holdReason === "string"
    && CODEVALANCHE_DESKTOP_HOST_POWER_HOLD_REASONS.has(success.holdReason)
  ) return true

  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && (failure.error === "unauthorized_sender" || failure.error === "unknown_owner")
}

export const CODEVALANCHE_DESKTOP_HOST_POWER_CUTOVER_SCHEMA_IDS = Object.freeze({
  "power.getStatus": Object.freeze([
    "CodevalancheDesktopHostPowerGetStatusRequest",
    "CodevalancheDesktopHostPowerGetStatusResult",
  ]),
  "power.onEvent": Object.freeze([
    "CodevalancheDesktopHostPowerOnEventRequest",
    "CodevalancheDesktopHostPowerSleepInterruptionEvent",
  ]),
  "power.openWindowsPowerSettings": Object.freeze([
    "CodevalancheDesktopHostPowerOpenWindowsSettingsRequest",
    "CodevalancheDesktopHostPowerOpenWindowsSettingsResult",
  ]),
  "power.publishActivity": Object.freeze([
    "CodevalancheDesktopHostPowerPublishActivityRequest",
    "CodevalancheDesktopHostPowerPublishActivityResult",
  ]),
})
