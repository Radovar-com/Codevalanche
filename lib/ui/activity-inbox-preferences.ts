

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export const CODEVALANCHE_ACTIVITY_INBOX_STORAGE_KEY = "codevalanche.studio.activity-inbox.v2"


export const CODEVALANCHE_ACTIVITY_INBOX_LEGACY_STORAGE_KEY = "codevalanche.studio.activity-settings.v1"


export const CODEVALANCHE_ACTIVITY_INBOX_PREFERENCES_CHANGED_EVENT =
  "codevalanche-activity-inbox-preferences-changed"

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------


type CodevalancheActivityInboxOccupancyPolicy = "content_required"

export type CodevalancheActivityInboxModuleGroup = "workspace" | "conversation" | "codevalanche"

export type CodevalancheActivityInboxModuleDefinition = {
  readonly id: string

  readonly legacyPreferenceKey: string
  readonly defaultVisible: boolean
  readonly occupancy: CodevalancheActivityInboxOccupancyPolicy
  readonly group: CodevalancheActivityInboxModuleGroup
}


export const CODEVALANCHE_ACTIVITY_INBOX_MODULES = [
  { id: "repository", legacyPreferenceKey: "showEnvironmentRepository", defaultVisible: true, occupancy: "content_required", group: "workspace" },
  { id: "pull_request", legacyPreferenceKey: "showEnvironmentPullRequest", defaultVisible: true, occupancy: "content_required", group: "workspace" },
  { id: "pinned_messages", legacyPreferenceKey: "showEnvironmentPinned", defaultVisible: true, occupancy: "content_required", group: "conversation" },
  { id: "codevalanche_outputs", legacyPreferenceKey: "showCodevalancheOutputs", defaultVisible: true, occupancy: "content_required", group: "codevalanche" },
  { id: "computer_use", legacyPreferenceKey: "showCodevalancheComputerUse", defaultVisible: true, occupancy: "content_required", group: "codevalanche" },
  { id: "browser", legacyPreferenceKey: "showCodevalancheBrowser", defaultVisible: true, occupancy: "content_required", group: "codevalanche" },
  { id: "background_processes", legacyPreferenceKey: "showCodevalancheBackground", defaultVisible: true, occupancy: "content_required", group: "codevalanche" },
  // 18 Dec 2026: this PC's processor, memory and disks, measured only while shown.
  { id: "machine_load", legacyPreferenceKey: "showCodevalancheMachineLoad", defaultVisible: true, occupancy: "content_required", group: "codevalanche" },
] as const satisfies readonly CodevalancheActivityInboxModuleDefinition[]

export type CodevalancheActivityInboxModuleId =
  (typeof CODEVALANCHE_ACTIVITY_INBOX_MODULES)[number]["id"]

export const CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS: readonly CodevalancheActivityInboxModuleId[] =
  CODEVALANCHE_ACTIVITY_INBOX_MODULES.map((module) => module.id)

export function isCodevalancheActivityInboxModuleId(
  value: unknown,
): value is CodevalancheActivityInboxModuleId {
  return typeof value === "string"
    && (CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

export type CodevalancheActivityInboxPreferences = {

  readonly panelDefaultOpen: boolean
  readonly modules: Readonly<Record<CodevalancheActivityInboxModuleId, boolean>>
}

export const CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES: CodevalancheActivityInboxPreferences =
  Object.freeze({
    panelDefaultOpen: false,
    modules: Object.freeze(Object.fromEntries(
      CODEVALANCHE_ACTIVITY_INBOX_MODULES.map((module) => [module.id, module.defaultVisible] as const),
    ) as Record<CodevalancheActivityInboxModuleId, boolean>),
  })

function readBoolean(source: Record<string, unknown>, key: string): boolean | null {
  const value = source[key]
  return typeof value === "boolean" ? value : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}


export function parseCodevalancheActivityInboxPreferences(
  value: unknown,
): CodevalancheActivityInboxPreferences {
  const record = asRecord(value)
  if (!record) return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  const modules = asRecord(record.modules) ?? {}
  return Object.freeze({
    panelDefaultOpen: readBoolean(record, "panelDefaultOpen")
      ?? CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES.panelDefaultOpen,
    modules: Object.freeze(Object.fromEntries(CODEVALANCHE_ACTIVITY_INBOX_MODULES.map((module) => [
      module.id,
      readBoolean(modules, module.id) ?? module.defaultVisible,
    ] as const)) as Record<CodevalancheActivityInboxModuleId, boolean>),
  })
}


export function migrateCodevalancheActivityInboxPreferencesFromLegacy(
  value: unknown,
): CodevalancheActivityInboxPreferences {
  const legacy = asRecord(value)
  if (!legacy) return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  return Object.freeze({
    panelDefaultOpen: readBoolean(legacy, "environmentPanelDefaultOpen")
      ?? CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES.panelDefaultOpen,
    modules: Object.freeze(Object.fromEntries(CODEVALANCHE_ACTIVITY_INBOX_MODULES.map((module) => [
      module.id,
      readBoolean(legacy, module.legacyPreferenceKey) ?? module.defaultVisible,
    ] as const)) as Record<CodevalancheActivityInboxModuleId, boolean>),
  })
}

export type CodevalancheActivityInboxPreferenceStorage = Pick<Storage, "getItem">

/**
 * The document version this build writes.
 *
 * SCHEMA 3 (Q40, QA night 25 Sep 2026). Up to schema 2, every click on the
 * Activity icon wrote `panelDefaultOpen` as a side effect — open wrote true,
 * the icon's close wrote false, and an Escape or a click elsewhere wrote
 * nothing. The stored value therefore recorded the last click on the icon, not
 * a choice, and the overlay kept opening by itself on the next project load.
 * From schema 3 only the Settings switch writes it, so a schema-2 document is
 * read with that one field back at its default. The module switches, which
 * only Settings ever wrote, are kept.
 */
export const CODEVALANCHE_ACTIVITY_INBOX_SCHEMA_VERSION = 3


export function readCodevalancheActivityInboxPreferences(
  storage: CodevalancheActivityInboxPreferenceStorage | null | undefined,
): CodevalancheActivityInboxPreferences {
  if (!storage) return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  try {
    const current = storage.getItem(CODEVALANCHE_ACTIVITY_INBOX_STORAGE_KEY)
    if (typeof current === "string" && current.trim() !== "") {
      const document = JSON.parse(current) as unknown
      const parsed = parseCodevalancheActivityInboxPreferences(document)
      const version = asRecord(document)?.schemaVersion
      return version === CODEVALANCHE_ACTIVITY_INBOX_SCHEMA_VERSION
        ? parsed
        : setCodevalancheActivityInboxPanelDefaultOpen(
          parsed,
          CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES.panelDefaultOpen,
        )
    }
    const legacy = storage.getItem(CODEVALANCHE_ACTIVITY_INBOX_LEGACY_STORAGE_KEY)
    if (typeof legacy === "string" && legacy.trim() !== "") {
      // The legacy document predates schema 3 too, so its open flag is read
      // back at the default for the same reason.
      return setCodevalancheActivityInboxPanelDefaultOpen(
        migrateCodevalancheActivityInboxPreferencesFromLegacy(JSON.parse(legacy)),
        CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES.panelDefaultOpen,
      )
    }
    return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  } catch {
    return CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES
  }
}

export function serializeCodevalancheActivityInboxPreferences(
  preferences: CodevalancheActivityInboxPreferences,
): string {
  return JSON.stringify({
    schemaVersion: CODEVALANCHE_ACTIVITY_INBOX_SCHEMA_VERSION,
    panelDefaultOpen: preferences.panelDefaultOpen,
    modules: preferences.modules,
  })
}

export function setCodevalancheActivityInboxModuleVisible(
  preferences: CodevalancheActivityInboxPreferences,
  moduleId: CodevalancheActivityInboxModuleId,
  visible: boolean,
): CodevalancheActivityInboxPreferences {
  return Object.freeze({
    ...preferences,
    modules: Object.freeze({ ...preferences.modules, [moduleId]: visible }),
  })
}

export function setCodevalancheActivityInboxPanelDefaultOpen(
  preferences: CodevalancheActivityInboxPreferences,
  panelDefaultOpen: boolean,
): CodevalancheActivityInboxPreferences {
  return Object.freeze({ ...preferences, panelDefaultOpen })
}

export function isCodevalancheActivityInboxModuleVisible(
  preferences: CodevalancheActivityInboxPreferences,
  moduleId: CodevalancheActivityInboxModuleId,
): boolean {
  return preferences.modules[moduleId] === true
}
