import { CODEVALANCHE_DESKTOP_LOCAL_AI_AGENT_CATALOG } from "./codevalancheDesktopLocalAiCatalog.ts"
import type { CodevalancheDesktopSettings } from "./codevalancheDesktopSettings.ts"
import type { CodevalancheThemeState } from "../ui/theme-state.ts"
import { translateCodevalancheSettings as settingsT } from "../localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheActivityInboxPreferences } from "../ui/activity-inbox-preferences.ts"
import type { CodevalancheKeyboardKeymap } from "../ui/keyboard-keymap.ts"

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/**
 * Duplicated from `codevalancheDesktopSettingsPanelModel.ts` on purpose, and
 * the duplication is CHECKED rather than trusted.
 *
 * `lib/` may not import from `app/`: this module is loaded by the settings API
 * route as well as by the panel, and a lib->app edge would drag React into the
 * server bundle. So the vocabulary is restated, and the test asserts the two
 * lists are identical — which makes adding a section without deciding what
 * "Restore defaults" means for it a RED test rather than a section whose button
 * quietly does nothing.
 */
export const CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_SECTIONS = [
  "general",
  "connections",
  "setupGuide",
  "providers",
  "localAi",
  "voice",
  "import",
  "power",
  "computerUse",
  "appearance",
  "companion",
  "sourceControl",
  "activityInbox",
  "profile",
  "shortcuts",
  "about",
  "feedback",
  "archive",
  "browser",
  "plugins",
  "limits",
  "projects",
  "recipes",
] as const

export type CodevalancheDesktopSettingsRestoreSection =
  (typeof CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_SECTIONS)[number]

// ---------------------------------------------------------------------------
// The stores a preference can live in
// ---------------------------------------------------------------------------

/**
 * Named, because a restore has to say WHERE it writes.
 *
 * A user reading "8 preferences will change" deserves to know that six land in
 * this machine's settings file and two in this window's local storage, because
 * the two answers have different blast radii and different recoveries.
 */
export type CodevalancheDesktopSettingsRestoreStoreId =
  | "desktopSettings"
  | "appearance"
  | "shortcuts"
  | "import"
  | "activityInbox"

// Voice used to be a fifth store — the dictation route in this window's local
// storage. Since 2026-09-23 every voice preference lives in the settings file
// (`desktopSettings.voice`), so its keys below restore through that store.
// Read when shown, so each label is in the language the person chose.
export const CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_STORE_LABELS:
  Readonly<Record<CodevalancheDesktopSettingsRestoreStoreId, string>> = Object.freeze({
    get desktopSettings() { return settingsT("settings.restore.store.desktopSettings") },
    get appearance() { return settingsT("settings.restore.store.appearance") },
    get shortcuts() { return settingsT("settings.restore.store.shortcuts") },
    get import() { return settingsT("settings.restore.store.import") },
    get activityInbox() { return settingsT("settings.restore.store.activityInbox") },
  })

/**
 * Everything a restore is allowed to see and rewrite.
 *
 * Each store is a plain value the caller supplies and receives back; nothing in
 * this module reads a file, a browser, or a network. That is what makes the
 * scope property provable by `node --test` rather than only observable by
 * clicking the button and inspecting a settings file afterwards.
 *
 * `import.autosyncEnabled` is nullable because it is owned by a service that
 * may not have answered yet. Null means UNREAD, and an unread preference
 * resolves to `unresolved` rather than to `false` — restoring a toggle to a
 * value nobody has compared against is a write, not a restore.
 */
export type CodevalancheDesktopSettingsRestoreScope = {
  readonly desktopSettings: CodevalancheDesktopSettings
  readonly appearance: CodevalancheThemeState
  readonly shortcuts: CodevalancheKeyboardKeymap
  readonly import: { readonly autosyncEnabled: boolean | null }
  readonly activityInbox: CodevalancheActivityInboxPreferences
}

// ---------------------------------------------------------------------------
// Capability evidence
// ---------------------------------------------------------------------------

/**
 * The measured facts a hardware-dependent default is allowed to be resolved
 * from. Deliberately a VALUE the caller passes in, not a global this module
 * reaches for: a test can hand it an empty evidence set and observe the refusal,
 * which is the branch that actually matters.
 */
export type CodevalancheDesktopSettingsDefaultsEvidence = {
  /**
   * Local models a version-controlled qualification record admitted into agent
   * loops, in catalog order. Empty is a legitimate, expected state.
   */
  readonly admittedLocalAgentModels: readonly {
    readonly modelId: string
    readonly label: string
    /** Human-readable citation of the record. Never a bare "verified". */
    readonly provenance: string
  }[]
}

/**
 * Read the evidence Codevalanche actually ships.
 *
 * `CODEVALANCHE_DESKTOP_LOCAL_AI_AGENT_CATALOG` is not a list of models somebody
 * liked: `projectCodevalancheDesktopLocalAiCatalogCandidate` strips a model's
 * agent capabilities unless an admission record exists whose `modelArtifact.sha256`
 * matches the exact bytes in the catalog entry AND which passes the frozen
 * protocol. So an empty catalog here means "nothing is qualified on this build",
 * and that is exactly the state the localAi keys must refuse to guess past.
 */
export function readCodevalancheDesktopSettingsDefaultsEvidence(): CodevalancheDesktopSettingsDefaultsEvidence {
  return {
    admittedLocalAgentModels: CODEVALANCHE_DESKTOP_LOCAL_AI_AGENT_CATALOG.flatMap((model) => {
      const record = model.agentQualification?.record
      if (!record) return []
      return [{
        modelId: model.modelId,
        label: model.label,
        provenance: settingsT("settings.restore.source.qualificationRecord", {
          protocol: record.protocol.id,
          harness: record.harness.id,
          version: record.harness.version,
          date: record.measuredAt,
        }),
      }]
    }),
  }
}

export const EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE:
  CodevalancheDesktopSettingsDefaultsEvidence = Object.freeze({ admittedLocalAgentModels: [] })

// ---------------------------------------------------------------------------
// Preference keys
// ---------------------------------------------------------------------------

/**
 * A resolved default carries its provenance; an unresolved one carries its
 * reason. There is no third arm, and in particular there is no "default with a
 * fallback value" — that arm is how a guess gets laundered into a fact.
 */
export type CodevalancheDesktopSettingsDefaultResolution =
  | { readonly state: "resolved"; readonly value: unknown; readonly provenance: string }
  | { readonly state: "unresolved"; readonly reason: string }

export type CodevalancheDesktopSettingsPreferenceKey = {
  /** Stable id. Shown to nobody; used by tests and by the apply-time diff. */
  readonly id: string
  readonly label: string
  readonly store: CodevalancheDesktopSettingsRestoreStoreId
  /**
   * Whether a changed path inside this key's store belongs to this key.
   *
   * This is the whole safety property. `applyCodevalancheDesktopSettingsRestorePlan`
   * diffs each store before and after and refuses when a changed path is
   * claimed by no key in the plan, so a `write` that reaches one level too high
   * fails loudly instead of shipping.
   */
  readonly ownsPath: (path: string) => boolean
  readonly read: (scope: CodevalancheDesktopSettingsRestoreScope) => unknown
  readonly write: (
    scope: CodevalancheDesktopSettingsRestoreScope,
    value: unknown,
  ) => CodevalancheDesktopSettingsRestoreScope
  readonly resolveDefault: (
    evidence: CodevalancheDesktopSettingsDefaultsEvidence,
  ) => CodevalancheDesktopSettingsDefaultResolution
  /**
   * Why this key's CURRENT value cannot be trusted yet, or null when it can.
   *
   * Separate from `resolveDefault` because they fail for opposite reasons: a
   * default can be unresolvable while the current value is perfectly readable,
   * and a preference owned by a service that has not answered yet has a fine
   * default and no current value to compare it against. Restoring in the second
   * case is a WRITE dressed as a restore — the plan would claim "Off → Off is
   * changing" and the user would be told a lie in both directions.
   */
  readonly describeUnreadable?: (scope: CodevalancheDesktopSettingsRestoreScope) => string | null
  /** What to SHOW for a value. Never a raw JSON dump in front of a user. */
  readonly format: (value: unknown) => string
}

/**
 * What a section owns. `none` is a first-class answer with a mandatory reason:
 * a Restore control with no explanation next to it reads as broken, and the
 * user's next move is to click it harder.
 */
export type CodevalancheDesktopSettingsSectionOwnership =
  | { readonly kind: "keys"; readonly keys: readonly CodevalancheDesktopSettingsPreferenceKey[] }
  | { readonly kind: "none"; readonly reason: string }

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

export function areCodevalancheDesktopSettingsPreferenceValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || left === undefined || right === undefined) {
    // undefined and null are DIFFERENT here: an absent key and a key explicitly
    // set to null are different bytes in settings.json, and a restore that
    // rewrote one into the other would report "changed" forever.
    return false
  }
  if (typeof left !== "object" || typeof right !== "object") return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length
      && left.every((entry, index) => areCodevalancheDesktopSettingsPreferenceValuesEqual(entry, right[index]))
  }
  const leftKeys = Object.keys(left as Record<string, unknown>).sort()
  const rightKeys = Object.keys(right as Record<string, unknown>).sort()
  if (leftKeys.length !== rightKeys.length) return false
  if (!leftKeys.every((key, index) => key === rightKeys[index])) return false
  return leftKeys.every((key) => areCodevalancheDesktopSettingsPreferenceValuesEqual(
    (left as Record<string, unknown>)[key],
    (right as Record<string, unknown>)[key],
  ))
}

/**
 * Every leaf path at which two values differ, in `a.b[0].c` form.
 *
 * Leaf-level rather than object-level on purpose: reporting `providers` as the
 * changed path when only `providers[3].pinnedModelId` moved would make the
 * ownership check useless, because a key claiming `providers` would then also
 * be claiming every secret ref under it.
 */
export function listCodevalancheDesktopSettingsChangedPaths(
  before: unknown,
  after: unknown,
  prefix = "",
): readonly string[] {
  if (areCodevalancheDesktopSettingsPreferenceValuesEqual(before, after)) return []
  const bothPlainObjects =
    before !== null && after !== null
    && typeof before === "object" && typeof after === "object"
    && !Array.isArray(before) && !Array.isArray(after)
  if (bothPlainObjects) {
    const keys = new Set([
      ...Object.keys(before as Record<string, unknown>),
      ...Object.keys(after as Record<string, unknown>),
    ])
    return [...keys].flatMap((key) => listCodevalancheDesktopSettingsChangedPaths(
      (before as Record<string, unknown>)[key],
      (after as Record<string, unknown>)[key],
      prefix ? `${prefix}.${key}` : key,
    ))
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((entry, index) => listCodevalancheDesktopSettingsChangedPaths(
      entry,
      after[index],
      `${prefix}[${index}]`,
    ))
  }
  return [prefix || "(root)"]
}
