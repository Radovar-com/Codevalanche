/**
 * Frozen reader: the product reads this output in Rust. Change it only with the wire itself.
 *
 * A power request is easy to overclaim. Windows grants one thing here, that the
 * IDLE timer will not fire, and every other way a machine goes to sleep still
 * happens. The disclaimers are part of the wire, and this reader refuses a frame
 * that claims otherwise.
 */
import { WINDOWS_POWER_PROTOCOL_VERSION, WINDOWS_POWER_REQUEST_SCOPE } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { isRecord } from "../../../lib/isRecord.ts"

/** `codevalanche_windows_power::POWER_PROTOCOL_VERSION` and `POWER_REQUEST_SCOPE` (generated). */
const CODEVALANCHE_DESKTOP_WINDOWS_POWER_PROTOCOL_VERSION = WINDOWS_POWER_PROTOCOL_VERSION

/** Every lid-close action the authority may report. */
const CODEVALANCHE_DESKTOP_LID_CLOSE_ACTIONS = [
  "do_nothing",
  "sleep",
  "hibernate",
  "shut_down",
  "unreadable",
] as const

const CODEVALANCHE_DESKTOP_POWER_SOURCES = ["ac", "dc", "unknown"] as const

/**
 * Accepts exactly one host frame, or throws.
 *
 * The harness hands this the raw JSON line, because that is what the Electron
 * runner reads. Anything else — a parsed object it built itself, a frame with a
 * key nobody declared, a claim of authority — is refused.
 */
export function readCodevalancheDesktopWindowsPowerEnvelope(line: unknown) {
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
export function readCodevalancheDesktopWindowsPowerTaxonomy(value: unknown) {
  if (!isRecord(value)) invalid()
  exactKeys(value, ["lidCloseActions", "powerSources"])
  readClosedVocabulary(value.lidCloseActions, CODEVALANCHE_DESKTOP_LID_CLOSE_ACTIONS)
  readClosedVocabulary(value.powerSources, CODEVALANCHE_DESKTOP_POWER_SOURCES)
  return value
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
  if (value.scope !== WINDOWS_POWER_REQUEST_SCOPE) invalid()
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

function readReady(value: Record<string, unknown>) {
  exactKeys(value, ["type", "protocolVersion", "pid", "platform", "capabilities"])
  if (value.protocolVersion !== CODEVALANCHE_DESKTOP_WINDOWS_POWER_PROTOCOL_VERSION) invalid()
  if (!Number.isInteger(value.pid) || (value.pid as number) <= 0) invalid()
  if (typeof value.platform !== "string" || !value.platform.trim()) invalid()
  readCapabilities(value.capabilities)
  return value
}

function readHold(value: Record<string, unknown>) {
  exactKeys(value, ["type", "held", "activeTaskCount", ...SCOPE_CLAIM_KEYS])
  if (value.held !== true) invalid()
  if (!isCount(value.activeTaskCount) || (value.activeTaskCount as number) < 1) invalid()
  readScopeClaims(value)
  return value
}

function readReleased(value: Record<string, unknown>) {
  exactKeys(value, ["type", "held", "reason"])
  if (value.held !== false) invalid()
  if (typeof value.reason !== "string" || !value.reason.trim()) invalid()
  return value
}

function readStatus(value: Record<string, unknown>) {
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
  return value
}

function readSleepInterruption(value: Record<string, unknown>) {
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
  return value
}

function readRefusal(value: Record<string, unknown>) {
  exactKeys(value, ["type", "code"])
  if (typeof value.code !== "string" || !value.code.trim()) invalid()
  return value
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
