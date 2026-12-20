/**
 * What the native Windows power authority is allowed to say, and what the
 * product is allowed to believe.
 *
 * This module is the grading authority for the `windows-power` Rust satellite
 * (tests/helpers/rustSatelliteRegistry.mts). The readers below are the same code
 * the Electron runner uses to accept a host frame, so a frame the product would
 * refuse at runtime is a frame the conformance harness refuses too.
 *
 * THE ONE RULE WORTH THE FILE. A power request is an easy thing to overclaim:
 * "keep this PC awake" sounds like it means the PC stays awake. It does not.
 * Windows grants exactly one thing here — the IDLE timer will not fire — and
 * every other way a machine goes to sleep still happens. So the disclaimers are
 * part of the WIRE FORMAT, and `readCodevalancheDesktopWindowsPowerEnvelope`
 * REFUSES a frame that claims otherwise. A future change cannot start advertising
 * an authority the OS never granted without this reader going red first.
 */

import { WINDOWS_POWER_PROTOCOL_VERSION, WINDOWS_POWER_REQUEST_SCOPE } from "../generated/contracts/wire-constants/wire-constants.ts"
import { isRecord } from "../isRecord.ts"

/** `codevalanche_windows_power::POWER_PROTOCOL_VERSION` and `POWER_REQUEST_SCOPE` (generated). */
const CODEVALANCHE_DESKTOP_WINDOWS_POWER_PROTOCOL_VERSION = WINDOWS_POWER_PROTOCOL_VERSION

export const CODEVALANCHE_DESKTOP_POWER_REQUEST_SCOPE = WINDOWS_POWER_REQUEST_SCOPE

/** Every lid-close action the authority may report. */
const CODEVALANCHE_DESKTOP_LID_CLOSE_ACTIONS = [
  "do_nothing",
  "sleep",
  "hibernate",
  "shut_down",
  "unreadable",
] as const

export type CodevalancheDesktopLidCloseAction =
  (typeof CODEVALANCHE_DESKTOP_LID_CLOSE_ACTIONS)[number]

const CODEVALANCHE_DESKTOP_POWER_SOURCES = ["ac", "dc", "unknown"] as const

export type CodevalancheDesktopPowerSource = (typeof CODEVALANCHE_DESKTOP_POWER_SOURCES)[number]

/**
 * The three sentences the product is allowed to show for lid-close policy, as
 * keys. Copy lives in the string resources; this is the decision.
 */
const CODEVALANCHE_DESKTOP_LID_POLICY_DISPLAY_KEYS = [
  "power.lid.sleep",
  "power.lid.doNothing",
  "power.lid.unreadable",
] as const

export type CodevalancheDesktopLidPolicyDisplayKey =
  (typeof CODEVALANCHE_DESKTOP_LID_POLICY_DISPLAY_KEYS)[number]

/**
 * Projects a read lid action onto the three sentences.
 *
 * Hibernate and shut-down fold into the "tasks will pause" branch rather than
 * into "could not be read", because that branch is about the CONSEQUENCE and the
 * consequence is identical: the run stops. Reporting a read policy as unreadable
 * would be the actual lie. The exact OS action stays on the frame for anyone who
 * needs it.
 */
export function projectCodevalancheDesktopLidPolicyDisplayKey(
  action: CodevalancheDesktopLidCloseAction,
): CodevalancheDesktopLidPolicyDisplayKey {
  if (action === "do_nothing") return "power.lid.doNothing"
  if (action === "unreadable") return "power.lid.unreadable"
  return "power.lid.sleep"
}

type CodevalancheDesktopPowerScopeClaims = {
  readonly scope: string
  readonly preventsIdleSleep: boolean
  readonly preventsDisplaySleep: boolean
  readonly overridesManualSleep: boolean
  readonly overridesLidClose: boolean
  readonly overridesShutdown: boolean
  readonly overridesLowBattery: boolean
  readonly overridesPolicy: boolean
  readonly executesWhileSuspended: boolean
}

type CodevalancheDesktopPowerCapabilities = {
  readonly systemRequiredRequest: boolean
  readonly lidPolicyRead: boolean
}

type CodevalancheDesktopPowerReadyFrame = {
  readonly type: "ready"
  readonly protocolVersion: number
  readonly pid: number
  readonly platform: string
  readonly capabilities: CodevalancheDesktopPowerCapabilities
}

type CodevalancheDesktopPowerHoldFrame = CodevalancheDesktopPowerScopeClaims & {
  readonly type: "hold"
  readonly held: boolean
  readonly activeTaskCount: number
}

type CodevalancheDesktopPowerReleasedFrame = {
  readonly type: "released"
  readonly held: false
  readonly reason: string
}

type CodevalancheDesktopPowerStatusFrame = CodevalancheDesktopPowerScopeClaims & {
  readonly type: "status"
  readonly held: boolean
  readonly activeTaskCount: number
  readonly lidCloseAction: CodevalancheDesktopLidCloseAction
  readonly powerSource: CodevalancheDesktopPowerSource
  readonly capabilities: CodevalancheDesktopPowerCapabilities
}

type CodevalancheDesktopPowerSleepInterruptionFrame = {
  readonly type: "sleepInterruption"
  readonly suspendedAtMs: number
  readonly resumedAtMs: number | null
  readonly activeTaskCountAtSuspend: number
  readonly executedWhileSuspended: false
  readonly reconciled: boolean
}

type CodevalancheDesktopPowerRefusalFrame = {
  readonly type: "refusal"
  readonly code: string
}

type CodevalancheDesktopWindowsPowerFrame =
  | CodevalancheDesktopPowerReadyFrame
  | CodevalancheDesktopPowerHoldFrame
  | CodevalancheDesktopPowerReleasedFrame
  | CodevalancheDesktopPowerStatusFrame
  | CodevalancheDesktopPowerSleepInterruptionFrame
  | CodevalancheDesktopPowerRefusalFrame

/**
 * Accepts exactly one host frame, or throws.
 *
 * The harness hands this the raw JSON line, because that is what the Electron
 * runner reads. Anything else — a parsed object it built itself, a frame with a
 * key nobody declared, a claim of authority — is refused.
 */
export function readCodevalancheDesktopWindowsPowerEnvelope(
  line: unknown,
): CodevalancheDesktopWindowsPowerFrame {
  const value = typeof line === "string" ? parseJson(line) : line
  if (!isRecord(value)) invalid()
  switch (value.type) {
    case "ready":
      return readReady(value)
    case "hold":
      return readHold(value)
    case "released":
      return readReleased(value)
    case "status":
      return readStatus(value)
    case "sleepInterruption":
      return readSleepInterruption(value)
    case "refusal":
      return readRefusal(value)
    default:
      return invalid()
  }
}

/**
 * The closed vocabulary itself, so a build that silently stops reporting an
 * action — or starts reporting one nobody can render — is caught.
 */
export function readCodevalancheDesktopWindowsPowerTaxonomy(value: unknown): {
  readonly lidCloseActions: readonly string[]
  readonly powerSources: readonly string[]
} {
  if (!isRecord(value)) invalid()
  exactKeys(value, ["lidCloseActions", "powerSources"])
  readClosedVocabulary(value.lidCloseActions, CODEVALANCHE_DESKTOP_LID_CLOSE_ACTIONS)
  readClosedVocabulary(value.powerSources, CODEVALANCHE_DESKTOP_POWER_SOURCES)
  return value as { lidCloseActions: readonly string[]; powerSources: readonly string[] }
}

function readClosedVocabulary(value: unknown, expected: readonly string[]): void {
  if (!Array.isArray(value) || value.length !== expected.length) invalid()
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string" || !expected.includes(entry) || seen.has(entry)) invalid()
    seen.add(entry)
  }
}

const SCOPE_CLAIM_KEYS = [
  "scope",
  "preventsIdleSleep",
  "preventsDisplaySleep",
  "overridesManualSleep",
  "overridesLidClose",
  "overridesShutdown",
  "overridesLowBattery",
  "overridesPolicy",
  "executesWhileSuspended",
] as const

/**
 * The disclaimers, checked as VALUES rather than merely as types.
 *
 * `preventsIdleSleep` must be true because a frame that holds nothing has no
 * business being called a hold. The other six must be false because Windows
 * grants none of them, and a frame that says otherwise is the product lying to
 * a user about whether their laptop can be closed.
 */
function readScopeClaims(value: Record<string, unknown>): void {
  if (value.scope !== CODEVALANCHE_DESKTOP_POWER_REQUEST_SCOPE) invalid()
  if (value.preventsIdleSleep !== true) invalid()
  if (value.preventsDisplaySleep !== false) invalid()
  if (value.overridesManualSleep !== false) invalid()
  if (value.overridesLidClose !== false) invalid()
  if (value.overridesShutdown !== false) invalid()
  if (value.overridesLowBattery !== false) invalid()
  if (value.overridesPolicy !== false) invalid()
  if (value.executesWhileSuspended !== false) invalid()
}

function readCapabilities(value: unknown): void {
  if (!isRecord(value)) invalid()
  exactKeys(value, ["systemRequiredRequest", "lidPolicyRead"])
  if (typeof value.systemRequiredRequest !== "boolean") invalid()
  if (typeof value.lidPolicyRead !== "boolean") invalid()
}

function readReady(value: Record<string, unknown>): CodevalancheDesktopPowerReadyFrame {
  exactKeys(value, ["type", "protocolVersion", "pid", "platform", "capabilities"])
  if (value.protocolVersion !== CODEVALANCHE_DESKTOP_WINDOWS_POWER_PROTOCOL_VERSION) invalid()
  if (!Number.isInteger(value.pid) || (value.pid as number) <= 0) invalid()
  if (typeof value.platform !== "string" || !value.platform.trim()) invalid()
  readCapabilities(value.capabilities)
  return value as unknown as CodevalancheDesktopPowerReadyFrame
}

function readHold(value: Record<string, unknown>): CodevalancheDesktopPowerHoldFrame {
  exactKeys(value, ["type", "held", "activeTaskCount", ...SCOPE_CLAIM_KEYS])
  if (value.held !== true) invalid()
  if (!isCount(value.activeTaskCount) || (value.activeTaskCount as number) < 1) invalid()
  readScopeClaims(value)
  return value as unknown as CodevalancheDesktopPowerHoldFrame
}

function readReleased(value: Record<string, unknown>): CodevalancheDesktopPowerReleasedFrame {
  exactKeys(value, ["type", "held", "reason"])
  if (value.held !== false) invalid()
  if (typeof value.reason !== "string" || !value.reason.trim()) invalid()
  return value as unknown as CodevalancheDesktopPowerReleasedFrame
}

function readStatus(value: Record<string, unknown>): CodevalancheDesktopPowerStatusFrame {
  exactKeys(value, [
    "type",
    "held",
    "activeTaskCount",
    "lidCloseAction",
    "powerSource",
    "capabilities",
    ...SCOPE_CLAIM_KEYS,
  ])
  if (typeof value.held !== "boolean") invalid()
  if (!isCount(value.activeTaskCount)) invalid()
  if (!(CODEVALANCHE_DESKTOP_LID_CLOSE_ACTIONS as readonly string[]).includes(String(value.lidCloseAction))) invalid()
  if (!(CODEVALANCHE_DESKTOP_POWER_SOURCES as readonly string[]).includes(String(value.powerSource))) invalid()
  // Held with no task is the exact defect the setting must not have: a request
  // that outlived the work it was issued for.
  if (value.held === true && (value.activeTaskCount as number) < 1) invalid()
  readCapabilities(value.capabilities)
  readScopeClaims(value)
  return value as unknown as CodevalancheDesktopPowerStatusFrame
}

function readSleepInterruption(
  value: Record<string, unknown>,
): CodevalancheDesktopPowerSleepInterruptionFrame {
  exactKeys(value, [
    "type",
    "suspendedAtMs",
    "resumedAtMs",
    "activeTaskCountAtSuspend",
    "executedWhileSuspended",
    "reconciled",
  ])
  if (!isCount(value.suspendedAtMs) || (value.suspendedAtMs as number) <= 0) invalid()
  if (value.resumedAtMs !== null && !isCount(value.resumedAtMs)) invalid()
  if (!isCount(value.activeTaskCountAtSuspend)) invalid()
  // Not a boolean check. Nothing executed while the machine was suspended, and
  // a frame that says it did is refused rather than displayed.
  if (value.executedWhileSuspended !== false) invalid()
  if (typeof value.reconciled !== "boolean") invalid()
  return value as unknown as CodevalancheDesktopPowerSleepInterruptionFrame
}

function readRefusal(value: Record<string, unknown>): CodevalancheDesktopPowerRefusalFrame {
  exactKeys(value, ["type", "code"])
  if (typeof value.code !== "string" || !value.code.trim()) invalid()
  return value as unknown as CodevalancheDesktopPowerRefusalFrame
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line) as unknown
  } catch {
    return invalid()
  }
}

function isCount(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 0
}

function exactKeys(record: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(record).sort()
  const wanted = [...expected].sort()
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) invalid()
}

function invalid(): never {
  throw new Error("invalid_codevalanche_windows_power_envelope")
}
