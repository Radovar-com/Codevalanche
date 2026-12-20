/**
 * Per-section "Restore defaults", decided as data.
 *
 * WHAT THIS IS. Every top-level Settings section declares, here and only here,
 * the preference keys it owns: how to read one, how to resolve its default, how
 * to write it back, and what to CALL it on screen. A section that owns no
 * preference declares that too, with the reason, so the control can render dead
 * with an honest sentence instead of being silently absent.
 *
 * THE DEFECT THIS PREVENTS. "Restore defaults" is the single most dangerous
 * button a settings screen can carry, because the blast radius is invisible
 * until it has already gone off. A reset written per-section as an inline
 * `onClick` is a reset whose scope can only be discovered by reading five
 * components and trusting that none of them spreads an object one level too
 * high — `{ ...settings, ...defaults }` in the Providers section would take the
 * user's API key refs with it, and nothing in the type system says otherwise.
 *
 * So scope is not a convention here, it is a CHECKED property. Each key names
 * the exact paths it may touch (`ownsPath`), applying a plan diffs the store
 * before and after, and any changed path that no key in the plan claims makes
 * the apply REFUSE rather than return. The forbidden vocabulary — provider
 * secret refs, activation, account profiles, onboarding, workspaces,
 * conversations, downloads — is therefore not protected by a deny-list that
 * somebody has to remember to extend. It is protected by the fact that no key
 * claims it, and `tests/codevalanche-desktop-settings-restore-defaults.test.mts`
 * runs the whole registry against a fully-populated settings file to prove it.
 *
 * DEFAULTS ARE RESOLVED, NOT ASSUMED. A default that depends on this machine —
 * which local model is fit to drive an agent loop — is read from the admission
 * evidence in `codevalancheDesktopLocalAiCatalog.ts`, which is itself gated on a
 * version-controlled qualification record for those exact model bytes. When no
 * such record exists the key resolves to `unresolved` and is EXCLUDED from the
 * plan, with the reason shown. It is never quietly restored to a model id
 * somebody typed into a constant: telling a user "restored to defaults" while
 * pointing their coder agent at an unqualified model is worse than doing
 * nothing, because it also tells them the question has been settled.
 */
import { CODEVALANCHE_MODEL_FAVORITES_RESTORE_KEY } from "./settings/index.ts"
import { translateCodevalancheSettings as settingsT } from "../localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "../localization/codevalancheSettingsLocaleKeys.ts"
import {
  CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_STORE_LABELS,
  areCodevalancheDesktopSettingsPreferenceValuesEqual,
  listCodevalancheDesktopSettingsChangedPaths,
  type CodevalancheDesktopSettingsRestoreSection,
  type CodevalancheDesktopSettingsRestoreStoreId,
  type CodevalancheDesktopSettingsRestoreScope,
  type CodevalancheDesktopSettingsDefaultsEvidence,
  type CodevalancheDesktopSettingsDefaultResolution,
  type CodevalancheDesktopSettingsPreferenceKey,
  type CodevalancheDesktopSettingsSectionOwnership,
} from "./codevalancheDesktopSettingsRestoreModel.ts"
import {
  formatText,
  GENERAL_KEYS,
  POWER_KEYS,
  COMPUTER_USE_KEYS,
  COMPANION_KEYS,
  BROWSER_KEYS,
  ARCHIVE_KEYS,
  ABOUT_KEYS,
} from "./codevalancheDesktopSettingsRestoreGeneralKeys.ts"
import {
  formatList,
  LOCAL_AI_KEYS,
  TERMINAL_KEYS,
  SOURCE_CONTROL_KEYS,
  VOICE_KEYS,
  IMPORT_KEYS,
  APPEARANCE_KEYS,
  ACTIVITY_INBOX_KEYS,
  SHORTCUTS_KEYS,
} from "./codevalancheDesktopSettingsRestoreWorkspaceKeys.ts"
export {
  CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_SECTIONS,
  CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_STORE_LABELS,
  readCodevalancheDesktopSettingsDefaultsEvidence,
  EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE,
  areCodevalancheDesktopSettingsPreferenceValuesEqual,
  listCodevalancheDesktopSettingsChangedPaths,
} from "./codevalancheDesktopSettingsRestoreModel.ts"
export type {
  CodevalancheDesktopSettingsRestoreSection,
  CodevalancheDesktopSettingsRestoreStoreId,
  CodevalancheDesktopSettingsRestoreScope,
  CodevalancheDesktopSettingsDefaultsEvidence,
  CodevalancheDesktopSettingsDefaultResolution,
  CodevalancheDesktopSettingsPreferenceKey,
  CodevalancheDesktopSettingsSectionOwnership,
} from "./codevalancheDesktopSettingsRestoreModel.ts"

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The stores a preference can live in
// ---------------------------------------------------------------------------
// Voice used to be a fifth store — the dictation route in this window's local
// storage. Since 2026-09-23 every voice preference lives in the settings file
// (`desktopSettings.voice`), so its keys below restore through that store.
// ---------------------------------------------------------------------------
// Capability evidence
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Preference keys
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// General - notifications
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Performance & Power
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Browser - the preferences, never the browsing data or the remembered sites
// ---------------------------------------------------------------------------
// The Browser card is rendered (it was not before 2026-09-23), so its values are
// shown in the words the Browser page uses, never the stored codes.
// No master-switch key: the switch was retired (owner decision 2026-09-23).
// The agent may use the built-in browser; "Opening websites" decides per site.
// ---------------------------------------------------------------------------
// App Archive - the automation, never the archived conversations
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Automations - one visibility preference, and nothing that runs
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// About - updates download in the background and install at quit (owner, 10 Oct 2026)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Providers - never credentials
// ---------------------------------------------------------------------------

const PROVIDER_PINNED_MODEL_PATH = /^providers\[\d+\]\.pinnedModel(?:Id|Preference)(?:\..+)?$/

/** The default provider and default model: no stored value; the app resolves one. */
const RESOLVED_AUTOMATICALLY = (): CodevalancheDesktopSettingsDefaultResolution => ({ state: "resolved", value: null, provenance: settingsT("settings.restore.source.automatic") })

const PROVIDERS_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  CODEVALANCHE_MODEL_FAVORITES_RESTORE_KEY,
  {
    id: "providers.connectionModelSettings",
    get label() { return settingsT("settings.aiConnections.modelsOptions") },
    store: "desktopSettings",
    ownsPath: (value) => /^providers\[\d+\]\.connectionModelSettings\[\d+\]\.(?:selection(?:\.|$)|modelOrder(?:\[|$)|hiddenModelIds(?:\[|$))/u.test(value),
    read: (scope) => scope.desktopSettings.providers.flatMap(provider => (provider.connectionModelSettings ?? []).flatMap(row =>
      row.selection || row.modelOrder?.length || row.hiddenModelIds !== undefined ? [{ connectionId: row.connectionId, selection: row.selection ?? null,
        modelOrder: row.modelOrder ?? [], hiddenModelIds: row.hiddenModelIds ?? [] }] : [])),
    write: (scope) => ({ ...scope, desktopSettings: { ...scope.desktopSettings, providers: scope.desktopSettings.providers.map(provider =>
      provider.connectionModelSettings === undefined ? provider : { ...provider, connectionModelSettings: provider.connectionModelSettings.map(row => {
        const { selection: _selection, modelOrder: _order, hiddenModelIds: _hidden, ...configuration } = row
        return configuration
      }) }) } }),
    resolveDefault: () => ({ state: "resolved", value: [], provenance: settingsT("settings.aiConnections.modelPreferencesDefault") }),
    format: (value) => Array.isArray(value) && value.length ? settingsT("settings.aiConnections.modelsOptions") : settingsT("settings.aiConnections.modelPreferencesDefault"),
  },
  {
    id: "providerOrder",
    get label() { return settingsT("settings.restore.label.providerOrder") },
    store: "desktopSettings",
    // A reordered list rewrites several indices at once, and a shortened one
    // rewrites the array itself, so both shapes have to be claimed.
    ownsPath: (path) => path === "providerOrder" || path.startsWith("providerOrder["),
    read: (scope) => scope.desktopSettings.providerOrder ?? [],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: { ...scope.desktopSettings, providerOrder: value as readonly string[] },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: [],
      provenance: settingsT("settings.restore.source.noPinnedOrder"),
    }),
    format: (value) => (Array.isArray(value) && value.length === 0 ? settingsT("settings.localModels.modelSettings.automatic") : formatList(value)),
  },
  {
    id: "defaultProviderId",
    get label() { return settingsT("settings.restore.label.defaultProvider") },
    store: "desktopSettings",
    ownsPath: (path) => path === "defaultProviderId",
    read: (scope) => scope.desktopSettings.defaultProviderId,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: { ...scope.desktopSettings, defaultProviderId: value as string | null },
    }),
    resolveDefault: RESOLVED_AUTOMATICALLY,
    format: (value) => formatText(value),
  },
  {
    id: "defaultModelId",
    get label() { return settingsT("settings.restore.label.defaultModel") },
    store: "desktopSettings",
    ownsPath: (path) => path === "defaultModelId" || path === "defaultModelPreference" || path.startsWith("defaultModelPreference."),
    read: (scope) => scope.desktopSettings.defaultModelPreference ?? scope.desktopSettings.defaultModelId,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: { ...scope.desktopSettings, defaultModelId: value as string | null, ...(scope.desktopSettings.defaultModelPreference !== undefined ? { defaultModelPreference: null } : {}) },
    }),
    resolveDefault: RESOLVED_AUTOMATICALLY,
    format: (value) => formatText(value),
  },
  {
    /**
     * Pinned models, cleared across every provider row.
     *
     * Pinning a model is a preference; the row it sits on also carries a secret
     * ref, an activation and an endpoint override, and NONE of those are. The
     * regex claims exactly `providers[i].pinnedModelId` so the apply-time diff
     * refuses the moment this write touches a sibling field.
     */
    id: "providers.pinnedModelId",
    get label() { return settingsT("settings.restore.label.pinnedModels") },
    store: "desktopSettings",
    ownsPath: (path) => PROVIDER_PINNED_MODEL_PATH.test(path),
    read: (scope) => scope.desktopSettings.providers
      .flatMap((provider) => provider.pinnedModelPreference ? [`${provider.providerId} → ${settingsT("settings.localModels.modelSettings.automatic")}`] : (provider.pinnedModelId ? [`${provider.providerId} → ${provider.pinnedModelId}`] : []))
      .sort(),
    write: (scope) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        providers: scope.desktopSettings.providers.map((provider) => {
          if (provider.pinnedModelId === undefined && provider.pinnedModelPreference === undefined) return provider
          const { pinnedModelId: _removed, ...rest } = provider
          return { ...rest, ...(provider.pinnedModelPreference !== undefined ? { pinnedModelPreference: null } : {}) }
        }),
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: [],
      provenance: settingsT("settings.restore.source.noPinnedModel"),
    }),
    format: (value) => (Array.isArray(value) && value.length === 0 ? settingsT("settings.restore.value.nonePinned") : formatList(value)),
  },
]

// ---------------------------------------------------------------------------
// Local Models - the hardware-dependent defaults
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Git (formerly Source Control, and Terminal folded into it on 17 Oct 2026) -
// how a diff reads, the Git preferences, and which shell the next terminal runs
// ---------------------------------------------------------------------------
// The voice-mode shortcut is not here: it is the `voice-mode` row of the
// keyboard registry, restored with every other binding under Shortcuts.
// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Activity Inbox
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/**
 * Every section, and what Restore defaults means there.
 *
 * The `none` entries are not omissions waiting to be filled in. Each names a
 * surface whose contents are the user's DATA or a live probe, and the reason
 * text is what the disabled control says on screen. Turning one of these into a
 * `keys` entry is a deliberate act with a test to update, which is the point.
 */
/** A section with nothing to restore, and the sentence its card says, in the reader's language. */
function noKeys(reasonKey: CodevalancheSettingsTranslationKey): CodevalancheDesktopSettingsSectionOwnership {
  return { kind: "none", get reason() { return settingsT(reasonKey) } }
}

export const CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY:
  Readonly<Record<CodevalancheDesktopSettingsRestoreSection, CodevalancheDesktopSettingsSectionOwnership>> =
  Object.freeze({
    general: { kind: "keys", keys: GENERAL_KEYS },
    power: { kind: "keys", keys: POWER_KEYS },
    computerUse: { kind: "keys", keys: COMPUTER_USE_KEYS },
    companion: { kind: "keys", keys: COMPANION_KEYS },
    providers: { kind: "keys", keys: PROVIDERS_KEYS },
    localAi: { kind: "keys", keys: LOCAL_AI_KEYS },
    voice: { kind: "keys", keys: VOICE_KEYS },
    import: { kind: "keys", keys: IMPORT_KEYS },
    appearance: { kind: "keys", keys: APPEARANCE_KEYS },
    activityInbox: { kind: "keys", keys: ACTIVITY_INBOX_KEYS },
    shortcuts: { kind: "keys", keys: SHORTCUTS_KEYS },
    // The Git page carries the integrated-terminal shell as its own group, so
    // one restore of that page covers the diff, Git and terminal preferences.
    sourceControl: { kind: "keys", keys: [...SOURCE_CONTROL_KEYS, ...TERMINAL_KEYS] },
    connections: noKeys("settings.restore.none.connections"),
    setupGuide: noKeys("settings.restore.none.setupGuide"),
    profile: noKeys("settings.restore.none.profile"),
    about: { kind: "keys", keys: ABOUT_KEYS },
    feedback: noKeys("settings.restore.none.feedback"),
    archive: { kind: "keys", keys: ARCHIVE_KEYS },
    browser: { kind: "keys", keys: BROWSER_KEYS },
    plugins: noKeys("settings.restore.none.plugins"),
    limits: noKeys("settings.restore.none.limits"),
    projects: noKeys("settings.restore.none.projects"),
    recipes: noKeys("settings.restore.none.recipes"),
  })

function getCodevalancheDesktopSettingsSectionOwnership(
  section: CodevalancheDesktopSettingsRestoreSection,
): CodevalancheDesktopSettingsSectionOwnership {
  return CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY[section]
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

type CodevalancheDesktopSettingsRestoreChange = {
  readonly keyId: string
  readonly label: string
  readonly store: CodevalancheDesktopSettingsRestoreStoreId
  readonly storeLabel: string
  readonly currentLabel: string
  readonly defaultLabel: string
  readonly provenance: string
}

type CodevalancheDesktopSettingsRestoreUnresolved = {
  readonly keyId: string
  readonly label: string
  readonly reason: string
}

export type CodevalancheDesktopSettingsRestorePlan = {
  readonly section: CodevalancheDesktopSettingsRestoreSection
  readonly ownership: "keys" | "none"
  /** Present only for `none`; the sentence the dead control shows. */
  readonly noKeysReason: string | null
  /** Exactly what will change, in registry order. Empty means nothing will. */
  readonly changes: readonly CodevalancheDesktopSettingsRestoreChange[]
  /** Keys already at their default. Shown so "nothing to do" is legible. */
  readonly alreadyDefault: readonly { readonly keyId: string; readonly label: string }[]
  /** Keys whose default this build cannot resolve. Never restored, always said. */
  readonly unresolved: readonly CodevalancheDesktopSettingsRestoreUnresolved[]
  readonly canRestore: boolean
  readonly disabledReason: string | null
  /** Stores the apply will write to, for the confirmation copy. */
  readonly affectedStores: readonly CodevalancheDesktopSettingsRestoreStoreId[]
}

export function buildCodevalancheDesktopSettingsRestorePlan(input: {
  readonly section: CodevalancheDesktopSettingsRestoreSection
  readonly scope: CodevalancheDesktopSettingsRestoreScope
  readonly evidence: CodevalancheDesktopSettingsDefaultsEvidence
}): CodevalancheDesktopSettingsRestorePlan {
  const ownership = getCodevalancheDesktopSettingsSectionOwnership(input.section)
  if (ownership.kind === "none") {
    return {
      section: input.section,
      ownership: "none",
      noKeysReason: ownership.reason,
      changes: [],
      alreadyDefault: [],
      unresolved: [],
      canRestore: false,
      disabledReason: ownership.reason,
      affectedStores: [],
    }
  }

  const changes: CodevalancheDesktopSettingsRestoreChange[] = []
  const alreadyDefault: { keyId: string; label: string }[] = []
  const unresolved: CodevalancheDesktopSettingsRestoreUnresolved[] = []

  for (const key of ownership.keys) {
    const unreadable = key.describeUnreadable?.(input.scope) ?? null
    if (unreadable !== null) {
      unresolved.push({ keyId: key.id, label: key.label, reason: unreadable })
      continue
    }
    const resolution = key.resolveDefault(input.evidence)
    if (resolution.state === "unresolved") {
      unresolved.push({ keyId: key.id, label: key.label, reason: resolution.reason })
      continue
    }
    const current = key.read(input.scope)
    if (areCodevalancheDesktopSettingsPreferenceValuesEqual(current, resolution.value)) {
      alreadyDefault.push({ keyId: key.id, label: key.label })
      continue
    }
    changes.push({
      keyId: key.id,
      label: key.label,
      store: key.store,
      storeLabel: CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_STORE_LABELS[key.store],
      currentLabel: key.format(current),
      defaultLabel: key.format(resolution.value),
      provenance: resolution.provenance,
    })
  }

  const affectedStores = [...new Set(changes.map((change) => change.store))]
  return {
    section: input.section,
    ownership: "keys",
    noKeysReason: null,
    changes,
    alreadyDefault,
    unresolved,
    canRestore: changes.length > 0,
    disabledReason: changes.length > 0
      ? null
      : unresolved.length > 0 && alreadyDefault.length === 0
        ? settingsT("settings.restore.cannotResolveAny")
        : settingsT(SECTION_ALREADY_DEFAULT_REASONS[input.section] ?? "settings.restore.alreadyDefault"),
    affectedStores,
  }
}

/**
 * "Already matches its defaults" — for the part this card actually owns.
 *
 * The sentence is otherwise a claim about the whole screen, and on Local AI the
 * screen is bigger than the reset: role defaults and coding-model opt-ins live
 * in settings.json and are restorable; idle unload, default context and the
 * load guardrails live in the local runtime's own settings file and are not in
 * this registry at all. A reader told the section already matches its defaults
 * would reasonably conclude those knobs had been checked too.
 *
 * This narrows the WORDING only. The reset's scope is unchanged — widening a
 * destructive action to match a sentence would be the wrong repair.
 */
const SECTION_ALREADY_DEFAULT_REASONS: Partial<Record<CodevalancheDesktopSettingsRestoreSection, CodevalancheSettingsTranslationKey>> = {
  localAi: "settings.restore.alreadyDefaultLocalAi",
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

const RESTORE_STORE_IDS: readonly CodevalancheDesktopSettingsRestoreStoreId[] = [
  "desktopSettings",
  "appearance",
  "shortcuts",
  "import",
  "activityInbox",
]

/**
 * Apply a plan, then PROVE the plan is what happened.
 *
 * The second half is the part that earns the button. Writing the keys is
 * ordinary; diffing every store afterwards and refusing when a changed path is
 * claimed by no key in this section is what makes "resets only that section's
 * preference keys" a property of the code rather than a promise in a comment.
 */
export function applyCodevalancheDesktopSettingsRestorePlan(input: {
  readonly scope: CodevalancheDesktopSettingsRestoreScope
  readonly plan: CodevalancheDesktopSettingsRestorePlan
  readonly evidence: CodevalancheDesktopSettingsDefaultsEvidence
}):
  | { readonly ok: true; readonly scope: CodevalancheDesktopSettingsRestoreScope }
  /**
   * A refusal, not a partial write. The caller receives the ORIGINAL scope, so
   * a key whose `write` reached outside its declared paths cannot half-apply and
   * leave the user with a settings file nobody planned.
   */
  | { readonly ok: false; readonly scope: CodevalancheDesktopSettingsRestoreScope; readonly violations: readonly string[] } {
  const ownership = getCodevalancheDesktopSettingsSectionOwnership(input.plan.section)
  if (ownership.kind === "none" || input.plan.changes.length === 0) {
    return { ok: true, scope: input.scope }
  }
  const plannedKeyIds = new Set(input.plan.changes.map((change) => change.keyId))
  const plannedKeys = ownership.keys.filter((key) => plannedKeyIds.has(key.id))

  let next = input.scope
  for (const key of plannedKeys) {
    const resolution = key.resolveDefault(input.evidence)
    if (resolution.state !== "resolved") {
      return {
        ok: false,
        scope: input.scope,
        violations: [`${key.id}: default became unresolvable between preview and apply`],
      }
    }
    next = key.write(next, resolution.value)
  }

  const violations: string[] = []
  for (const storeId of RESTORE_STORE_IDS) {
    const changedPaths = listCodevalancheDesktopSettingsChangedPaths(input.scope[storeId], next[storeId])
    for (const path of changedPaths) {
      const claimed = plannedKeys.some((key) => key.store === storeId && key.ownsPath(path))
      if (!claimed) violations.push(`${storeId}:${path}`)
    }
  }
  if (violations.length > 0) return { ok: false, scope: input.scope, violations }
  return { ok: true, scope: next }
}

/**
 * The paths a restore must never be seen writing, stated in the acceptance
 * criteria's own vocabulary.
 *
 * This list does NOT enforce the scope property. `applyCodevalancheDesktopSettingsRestorePlan`
 * does, by claimed-path, and it would refuse every one of these even if this
 * constant were deleted — no key claims them. It exists so the test can assert
 * the criterion in the words it was written in, and so a failure names the thing
 * that leaked ("provider secret ref") instead of an opaque path.
 *
 * Note what is NOT here: a bare `enabled`. `notifications.enabled` is a
 * legitimate, user-set preference in General, and a fragment match on the word
 * would have condemned it. Each entry below is anchored to the exact place the
 * dangerous field lives.
 *
 * CAPTURE GROUP 1 IS THE SUBJECT: the smallest path that identifies the THING
 * that leaked, which is not the same as the path that changed. Blanking a
 * secret ref's name and dropping its version are two changed leaves of ONE
 * credential, and `findCodevalancheDesktopSettingsRestoreForbiddenPaths` reports
 * them once, under `providers[1].secretRef`. Deduplicating on the message
 * instead would have been wrong in the other direction: two DIFFERENT providers
 * both losing a secret ref say "provider secret ref" twice, and collapsing those
 * would hide a leak behind an identical sentence.
 */
const CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_FORBIDDEN_PATHS: readonly {
  readonly store: CodevalancheDesktopSettingsRestoreStoreId
  readonly what: string
  readonly matches: RegExp
}[] = Object.freeze([
  { store: "desktopSettings", what: "provider secret ref", matches: /^(providers\[\d+\]\.secretRef)(?:\.|$)/ },
  { store: "desktopSettings", what: "provider activation", matches: /^(providers\[\d+\]\.activation)$/ },
  { store: "desktopSettings", what: "provider enabled state", matches: /^(providers\[\d+\]\.enabled)$/ },
  { store: "desktopSettings", what: "provider endpoint override", matches: /^(providers\[\d+\]\.baseUrlOverride)$/ },
  { store: "desktopSettings", what: "provider identity", matches: /^(providers\[\d+\]\.providerId)$/ },
  { store: "desktopSettings", what: "the provider list itself", matches: /^(providers(?:\[\d+\])?)$/ },
  { store: "desktopSettings", what: "account and profile identity", matches: /^(profile)(?:\.|\[|$)/ },
  { store: "desktopSettings", what: "onboarding state", matches: /^(onboarding)(?:\.|\[|$)/ },
  { store: "desktopSettings", what: "the settings schema version", matches: /^(schemaVersion)$/ },
])

/**
 * Names anything forbidden that moved between two scopes, one line per leaked
 * thing, in a sentence a human can act on.
 *
 * ONE LINE PER SUBJECT, NOT PER CHANGED PATH. A caller that printed "provider
 * secret ref" twice because one credential lost two of its fields is teaching
 * the reader to skim the list, which is the one thing this list must not do.
 *
 * FAIL-CLOSED IS PRESERVED BY CONSTRUCTION. The dedupe only ever merges paths
 * that share a store AND a subject, so it can never take the count to zero and
 * can never merge two distinct forbidden subjects. `break` after the first match
 * is safe because the entries run specific-to-general: the broad "provider list
 * itself" pattern only matches a bare `providers` or `providers[i]`, which no
 * earlier entry claims.
 */
export function findCodevalancheDesktopSettingsRestoreForbiddenPaths(
  before: CodevalancheDesktopSettingsRestoreScope,
  after: CodevalancheDesktopSettingsRestoreScope,
): readonly string[] {
  // A Map keyed by subject, so the reported order stays deterministic: store
  // order, then the order the differ walked the paths.
  const bySubject = new Map<string, string>()
  for (const storeId of RESTORE_STORE_IDS) {
    for (const path of listCodevalancheDesktopSettingsChangedPaths(before[storeId], after[storeId])) {
      for (const entry of CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_FORBIDDEN_PATHS) {
        if (entry.store !== storeId) continue
        const match = entry.matches.exec(path)
        if (!match) continue
        // An entry without a capture group would silently key on the whole
        // changed path, which is the pre-dedupe behaviour. Falling back to
        // `path` keeps that honest rather than throwing away the finding.
        const subject = `${storeId}:${match[1] ?? path}`
        if (!bySubject.has(subject)) bySubject.set(subject, `${entry.what} (${subject})`)
        break
      }
    }
  }
  return [...bySubject.values()]
}
