import featureFlagDefaults from "./codevalancheFeatureFlagDefaults.json" with { type: "json" }

/**
 * Local feature flags: features that ship in the build but stay dormant until
 * they are switched on on this computer.
 *
 * `phoneCompanion` (owner, 17 Oct 2026): the phone companion app is not public
 * yet, so the desktop's phone surfaces — the sidebar phone button, Settings >
 * Connections, the phone row of the Setup Guide, the phone-notifications switch
 * — and the LAN pairing bridge itself are off unless the flag is on. The public
 * build has NO switch for it (launch package APP-01, owner, 19 Oct 2026): only
 * the environment override `CODEVALANCHE_FEATURE_PHONE_COMPANION=1` turns it on
 * on the reference system. Off means
 * DORMANT, never deleted: the pairings, the remote-access decision and the
 * device registry under `<user data>/mobile-bridge/` stay exactly where they are
 * and come back when the flag is turned on again.
 *
 * THE DEFAULT LIVES IN ONE PLACE: `codevalancheFeatureFlagDefaults.json` beside
 * this file. This module reads it, and the desktop shell (Rust,
 * `desktop/src-tauri/src/feature_flags.rs`) compiles the same file in with
 * `include_str!`. Flipping the public default is a one-line change there.
 *
 * Pure data and pure functions (no node: imports): the client, the sidecar and
 * the tests read the same answer.
 */

const CODEVALANCHE_PHONE_COMPANION_FEATURE_ID = "phoneCompanion" as const

type CodevalancheLocalFeatureFlagId = typeof CODEVALANCHE_PHONE_COMPANION_FEATURE_ID

/** The public default of the phone companion: the one constant to flip at launch. */
const CODEVALANCHE_PHONE_COMPANION_DEFAULT_ENABLED: boolean =
  (featureFlagDefaults as { readonly phoneCompanion?: unknown }).phoneCompanion === true

/** The typed refusal every gated phone surface answers with while the flag is off. */
const CODEVALANCHE_FEATURE_DISABLED_ERROR = "feature_disabled" as const

type CodevalancheFeatureDisabledBody = Readonly<{
  ok: false
  error: typeof CODEVALANCHE_FEATURE_DISABLED_ERROR
  feature: CodevalancheLocalFeatureFlagId
}>

export function createCodevalancheFeatureDisabledBody(
  feature: CodevalancheLocalFeatureFlagId = CODEVALANCHE_PHONE_COMPANION_FEATURE_ID,
): CodevalancheFeatureDisabledBody {
  return Object.freeze({ ok: false, error: CODEVALANCHE_FEATURE_DISABLED_ERROR, feature })
}

/** Where the effective value came from, for Settings and for diagnostics. */
type CodevalancheFeatureFlagSource = "default" | "local" | "environment" | "remote"

export type CodevalancheFeatureFlagState = Readonly<{
  /** The value every gate reads. */
  enabled: boolean
  /** The owner's local choice on this computer, or null when never made. */
  localChoice: boolean | null
  /** The build's public default (`codevalancheFeatureFlagDefaults.json`). */
  defaultEnabled: boolean
  /** A verified signed feed switched the feature off (remote kill switch). */
  remotelyDisabled: boolean
  source: CodevalancheFeatureFlagSource
}>

export type CodevalancheFeatureFlagsSnapshot = Readonly<{
  phoneCompanion: CodevalancheFeatureFlagState
}>

/**
 * The effective flag. Order: a remote kill switch wins (it can only switch a
 * feature OFF), then an explicit environment override (the reference system,
 * development and probes), then the local choice, then the build default.
 *
 * The local choice can only switch the feature OFF, never ON over the build
 * default (APP-01): the old Settings preview switch is gone, and a "preview on"
 * someone persisted with it must not keep the phone surfaces and the LAN
 * bridge alive in the public build. The desktop shell's `feature_flags.rs`
 * applies the same rule.
 */
export function resolveCodevalancheFeatureFlag(input: {
  readonly localChoice: boolean | null
  readonly environmentOverride?: boolean | null
  readonly remotelyDisabled?: boolean
  readonly defaultEnabled?: boolean
}): CodevalancheFeatureFlagState {
  const defaultEnabled = input.defaultEnabled ?? CODEVALANCHE_PHONE_COMPANION_DEFAULT_ENABLED
  const remotelyDisabled = input.remotelyDisabled === true
  const localChoice = typeof input.localChoice === "boolean" ? input.localChoice : null
  const environmentOverride = typeof input.environmentOverride === "boolean" ? input.environmentOverride : null
  if (remotelyDisabled) {
    return Object.freeze({ enabled: false, localChoice, defaultEnabled, remotelyDisabled, source: "remote" })
  }
  if (environmentOverride !== null) {
    return Object.freeze({ enabled: environmentOverride, localChoice, defaultEnabled, remotelyDisabled, source: "environment" })
  }
  if (localChoice === false && defaultEnabled) {
    return Object.freeze({ enabled: false, localChoice, defaultEnabled, remotelyDisabled, source: "local" })
  }
  return Object.freeze({ enabled: defaultEnabled, localChoice, defaultEnabled, remotelyDisabled, source: "default" })
}

export function parseCodevalancheFeatureFlagOverride(value: unknown): boolean | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().toLowerCase()
  if (normalized === "1" || normalized === "on" || normalized === "true") return true
  if (normalized === "0" || normalized === "off" || normalized === "false") return false
  return null
}

/** Reads a snapshot body from `/api/codevalanche-desktop/feature-flags`; null when malformed. */
export function readCodevalancheFeatureFlagsSnapshot(value: unknown): CodevalancheFeatureFlagsSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const flags = (value as { flags?: unknown }).flags
  if (!flags || typeof flags !== "object" || Array.isArray(flags)) return null
  const phone = (flags as { phoneCompanion?: unknown }).phoneCompanion
  if (!phone || typeof phone !== "object" || Array.isArray(phone)) return null
  const record = phone as Record<string, unknown>
  if (typeof record.enabled !== "boolean") return null
  const source = record.source
  return Object.freeze({
    phoneCompanion: Object.freeze({
      enabled: record.enabled,
      localChoice: typeof record.localChoice === "boolean" ? record.localChoice : null,
      defaultEnabled: typeof record.defaultEnabled === "boolean" ? record.defaultEnabled : CODEVALANCHE_PHONE_COMPANION_DEFAULT_ENABLED,
      remotelyDisabled: record.remotelyDisabled === true,
      source: source === "local" || source === "environment" || source === "remote" ? source : "default",
    }),
  })
}
