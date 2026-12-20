/** Presentation-only readers for the official Codex CLI app-server protocol. */

import { readFileSync } from "node:fs"
import { isRecord } from "../isRecord.ts"

export class CodevalancheDesktopCodexCliAppServerContractError extends Error {
  readonly code: "account_unavailable" | "invalid_protocol"

  constructor(code: CodevalancheDesktopCodexCliAppServerContractError["code"], message: string) {
    super(message)
    this.name = "CodevalancheDesktopCodexCliAppServerContractError"
    this.code = code
  }
}

export type CodevalancheDesktopCodexCliAccountState = {
  readonly authenticated: boolean
  readonly authMode: "chatgpt" | "api_key" | null
}

export function buildCodevalancheDesktopCodexCliAppServerArgs(): readonly string[] {
  return ["app-server", "--stdio"]
}

/**
 * The pinned official Codex CLI build this contract is written against.
 *
 * ONE value, one name. The pin belongs to the BINARY
 * (`codevalancheDesktopCodexCliCliPin.ts` owns it and the per-target SHA-256 that
 * actually enforces it); this module only re-publishes it under the name the
 * app-server surface refers to it by, which `codevalancheDesktopCliVersionPolicy.ts`
 * already documents. Declaring a second literal here would let the two drift
 * and make the hash pin a lie.
 */
export { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION as CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLI_VERSION }
  from "./codevalancheDesktopCodexCliIdentity.ts"

/**
 * The exact `initialize` params Codevalanche sends the official app-server.
 *
 * This existed as a verbatim copy in three call sites — the run turn and both
 * discovery seams — with the client version hand-copied from package.json. A
 * version bump silently made Codevalanche introduce itself to the Codex CLI under a
 * stale name, and no test could see it because no site read a shared value.
 * The version is read from package.json at module load so there is one source.
 */
export const CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO = {
  name: "codevalanche",
  title: "Codevalanche",
  version: readCodevalancheClientVersion(),
} as const

/** The client capabilities Codevalanche declares. Experimental API on, attestation off. */
export const CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CAPABILITIES = {
  experimentalApi: true,
  requestAttestation: false,
} as const

/** `initialize` params, built once so the three call sites cannot drift apart. */
export function buildCodevalancheDesktopCodexCliAppServerInitializeParams(): {
  readonly clientInfo: typeof CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO
  readonly capabilities: typeof CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CAPABILITIES
} {
  return {
    clientInfo: CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO,
    capabilities: CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CAPABILITIES,
  }
}

/**
 * The Codevalanche client version handed to the Codex CLI. Read from package.json so
 * the handshake cannot go stale behind a version bump.
 */
function readCodevalancheClientVersion(): string {
  try {
    const url = new URL("../../package.json", import.meta.url)
    const raw = readFileSync(url, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // Fall through: a client version is not worth refusing a run over.
  }
  return "0.0.0-unknown"
}

export function readCodevalancheDesktopCodexCliAccountState(
  result: unknown,
): CodevalancheDesktopCodexCliAccountState {
  if (!isRecord(result)) throw invalidProtocolError()
  if (result.account === null) return { authenticated: false, authMode: null }
  if (!isRecord(result.account)) throw invalidProtocolError()
  if (result.account.type === "chatgpt") return { authenticated: true, authMode: "chatgpt" }
  if (result.account.type === "apiKey") return { authenticated: true, authMode: "api_key" }
  throw invalidProtocolError()
}

export const CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES = 10
export const CODEVALANCHE_DESKTOP_CODEX_PERMISSION_PROFILE_LIST_MAX_PAGES = 10

export type CodevalancheDesktopCodexModelListEntry = {
  readonly id: string
  readonly displayName: string | null
  readonly supportedReasoningEfforts: readonly string[]
  readonly defaultReasoningEffort: string | null
  readonly nativeFastMode?: import("../ai/codevalancheComposerFastModeCapability.ts").CodevalancheNativeFastModeCapability
}

export type CodevalancheDesktopCodexModelListPage = {
  readonly entries: readonly CodevalancheDesktopCodexModelListEntry[]
  readonly droppedEntryCount: number
  readonly nextCursor: string | null
}

export type CodevalancheDesktopCodexModelListInventory = {
  readonly entries: readonly CodevalancheDesktopCodexModelListEntry[]
  readonly droppedEntryCount: number
}

export function readCodevalancheDesktopCodexModelListPage(
  result: unknown,
): CodevalancheDesktopCodexModelListPage {
  const rawModels = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.models)
      ? result.models
      : isRecord(result) && Array.isArray(result.data)
        ? result.data
        : null
  if (rawModels === null) throw invalidProtocolError()
  const entries: CodevalancheDesktopCodexModelListEntry[] = []
  let droppedEntryCount = 0
  for (const raw of rawModels) {
    const entry = readModelListEntry(raw)
    if (entry) entries.push(entry)
    else droppedEntryCount += 1
  }
  return {
    entries,
    droppedEntryCount,
    nextCursor: Array.isArray(result) ? null : readCursor(result as Record<string, unknown>),
  }
}

function readModelListEntry(value: unknown): CodevalancheDesktopCodexModelListEntry | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === "string"
    ? value.id
    : typeof value.model === "string"
      ? value.model
      : null
  if (!id || id.trim() !== id) return null
  const displayName = typeof value.displayName === "string" && value.displayName.trim()
    ? value.displayName
    : typeof value.display_name === "string" && value.display_name.trim()
      ? value.display_name
      : null
  const rawEfforts = Array.isArray(value.supportedReasoningEfforts)
    ? value.supportedReasoningEfforts
    : Array.isArray(value.supported_reasoning_efforts)
      ? value.supported_reasoning_efforts
      : []
  const supportedReasoningEfforts = rawEfforts.flatMap((entry) => {
    if (typeof entry === "string" && entry.trim()) return [entry.trim()]
    if (isRecord(entry) && typeof entry.reasoningEffort === "string" && entry.reasoningEffort.trim()) {
      return [entry.reasoningEffort.trim()]
    }
    return []
  })
  const rawDefault = value.defaultReasoningEffort ?? value.default_reasoning_effort
  const defaultReasoningEffort = typeof rawDefault === "string" && rawDefault.trim()
    ? rawDefault.trim()
    : null
  const nativeFastMode = readNativeFastModeCapability(value.nativeFastMode ?? value.native_fast_mode)
    ?? readNativeServiceTierFastModeCapability(value)
  return {
    id,
    displayName,
    supportedReasoningEfforts,
    defaultReasoningEffort,
    ...(nativeFastMode ? { nativeFastMode } : {}),
  }
}

function readNativeFastModeCapability(
  value: unknown,
): CodevalancheDesktopCodexModelListEntry["nativeFastMode"] {
  if (!isRecord(value)) return undefined
  const parameterName = value.parameterName ?? value.parameter_name
  const parameterValue = value.parameterValue ?? value.parameter_value
  if (
    typeof parameterName !== "string"
    || parameterName.trim().length === 0
    || parameterName.length > 128
    || typeof parameterValue !== "string"
    || parameterValue.trim().length === 0
    || parameterValue.length > 256
  ) return undefined
  const rawEfforts = value.supportedEffortsWhenEnabled ?? value.supported_efforts_when_enabled
  const supportedEffortsWhenEnabled = Array.isArray(rawEfforts)
    ? rawEfforts.filter((effort): effort is string => (
        typeof effort === "string" && effort.trim().length > 0 && effort === effort.trim()
      ))
    : undefined
  const rawDefault = value.defaultEffortWhenEnabled ?? value.default_effort_when_enabled
  const defaultEffortWhenEnabled = typeof rawDefault === "string"
    && rawDefault.trim().length > 0
    && rawDefault === rawDefault.trim()
    ? rawDefault
    : undefined
  const description = typeof value.description === "string"
    && value.description.trim().length > 0
    && value.description.length <= 2_048
    ? value.description
    : undefined
  return {
    parameterName,
    parameterValue,
    ...(supportedEffortsWhenEnabled ? { supportedEffortsWhenEnabled } : {}),
    ...(defaultEffortWhenEnabled ? { defaultEffortWhenEnabled } : {}),
    ...(description ? { description } : {}),
  }
}

export type CodevalancheDesktopCodexPermissionProfile = {
  readonly id: string
  readonly description: string | null
  readonly allowed: boolean
}

export type CodevalancheDesktopCodexPermissionProfileListPage = {
  readonly entries: readonly CodevalancheDesktopCodexPermissionProfile[]
  readonly droppedEntryCount: number
  readonly nextCursor: string | null
}

export type CodevalancheDesktopCodexPermissionProfileListInventory = {
  readonly entries: readonly CodevalancheDesktopCodexPermissionProfile[]
  readonly droppedEntryCount: number
}

export function readCodevalancheDesktopCodexPermissionProfileListPage(
  result: unknown,
): CodevalancheDesktopCodexPermissionProfileListPage {
  if (!isRecord(result) || !Array.isArray(result.data)) throw invalidProtocolError()
  const entries: CodevalancheDesktopCodexPermissionProfile[] = []
  let droppedEntryCount = 0
  for (const value of result.data) {
    if (!isRecord(value)
      || typeof value.id !== "string"
      || value.id.length === 0
      || value.id.length > 256
      || value.id !== value.id.trim()
      || (value.description !== null && typeof value.description !== "string")
      || typeof value.allowed !== "boolean") {
      droppedEntryCount += 1
      continue
    }
    entries.push({ id: value.id, description: value.description, allowed: value.allowed })
  }
  return { entries, droppedEntryCount, nextCursor: readCursor(result) }
}

/**
 * Codex app-server v0.152.1 (re-verified on v0.153.4, v0.154.0, v0.155.1, v0.156.0 and v0.156.1) advertises
 * optional faster execution as a model's `additionalSpeedTiers` plus matching
 * `serviceTiers`, instead of the generic nativeFastMode envelope.  A tier is
 * usable only when the exact model declares both sides of that relationship; no
 * model or provider catalogue is involved.
 *
 * The v0.154.0 re-verification (2026-09-11) ran the bundled binary's
 * `app-server --stdio` in a throwaway CODEX_HOME with no account, and fed its
 * real `model/list` result to the reader below: every advertised tier still
 * arrives as `additionalSpeedTiers: ["fast"]` alongside a `serviceTiers` entry
 * named "Fast" whose `id` is the native tier value. The recorded response
 * is pinned in `tests/codevalanche-desktop-codex-app-server-contract.test.mts`.
 * The v0.155.1 (2026-09-22), v0.156.0 (2026-09-23) and v0.156.1 (2026-09-24)
 * re-verifications did the same; their recordings are pinned beside the 0.154.0 one, including a model with an UNADVERTISED second
 * tier (`ultrafast`) that this reader must keep ignoring.
 */
function readNativeServiceTierFastModeCapability(
  value: Record<string, unknown>,
): CodevalancheDesktopCodexModelListEntry["nativeFastMode"] {
  const rawSpeedTiers = value.additionalSpeedTiers ?? value.additional_speed_tiers
  const rawServiceTiers = value.serviceTiers ?? value.service_tiers
  if (!Array.isArray(rawSpeedTiers) || !Array.isArray(rawServiceTiers)) return undefined
  const advertisedSpeedTierNames = new Set(rawSpeedTiers.flatMap((tier) => (
    typeof tier === "string" && tier.trim().length > 0 && tier.length <= 128
      ? [tier.trim().toLocaleLowerCase("en-US")]
      : []
  )))
  if (advertisedSpeedTierNames.size === 0) return undefined
  for (const rawTier of rawServiceTiers) {
    if (!isRecord(rawTier)) continue
    const id = rawTier.id
    const name = rawTier.name
    if (
      typeof id !== "string"
      || id.trim().length === 0
      || id !== id.trim()
      || id.length > 256
      || typeof name !== "string"
      || name.trim().length === 0
      || name.length > 128
      || !advertisedSpeedTierNames.has(name.trim().toLocaleLowerCase("en-US"))
    ) continue
    const description = typeof rawTier.description === "string"
      && rawTier.description.trim().length > 0
      && rawTier.description.length <= 2_048
      ? rawTier.description
      : undefined
    return {
      // Pinned0.156.1 TurnStartParams uses serviceTierForTurn, not the API's
      // snake_case service_tier. A turn-only tier cannot leak into later turns.
      parameterName: "serviceTierForTurn",
      parameterValue: id,
      ...(description ? { description } : {}),
    }
  }
  return undefined
}

function readCursor(value: Record<string, unknown>): string | null {
  const raw = value.nextCursor ?? value.next_cursor
  if (raw === undefined || raw === null) return null
  if (typeof raw !== "string" || !raw) throw invalidProtocolError()
  return raw
}

function invalidProtocolError() {
  return new CodevalancheDesktopCodexCliAppServerContractError(
    "invalid_protocol",
    "Codex CLI returned an invalid app-server protocol response.",
  )
}

