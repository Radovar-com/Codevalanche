import { CODEVALANCHE_UI_LOCALE_TAGS } from "./codevalancheLocaleCatalog.ts"
import { CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS } from "./codevalancheSettingsLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_LOCALE_KEY_DEFINITIONS } from "./codevalancheStudioLocaleKeys.ts"
/**
 * The inventory: every resource key the localized surfaces are allowed to use.
 *
 * THE INVENTORY IS THE CONTRACT, NOT THE ENGLISH FILE. If `en.ts` were the
 * inventory, deleting an English string would silently delete the key, every
 * other bundle would become "extra", and the missing-key test would go green on
 * a regression. So the list lives here, `en.ts` is checked against it like any
 * other language, and adding a key means adding it in one place and then being
 * told, by a red test, which bundles still owe a translation.
 *
 * `maxChars` is a LAYOUT budget, not a style preference. It is declared only for
 * strings that sit in a fixed-width control — a select option, a section title,
 * a button. German and Romanian routinely run 30-40% longer than English, and a
 * pseudolocale run expands further still; the budget is what turns "it will
 * probably fit" into a test.
 */
export type CodevalancheLocaleKeyDefinition = {
  readonly key: string
  /** What the string is for. Read by translators; never rendered. */
  readonly description: string
  /** Placeholders the message MUST carry, exactly. */
  readonly placeholders?: readonly string[]
  /** True when the message must be authored with CLDR plural categories. */
  readonly plural?: true
  /** Layout budget in characters, for strings inside a fixed-width control. */
  readonly maxChars?: number
}

const LANGUAGE_NAME_KEYS: readonly CodevalancheLocaleKeyDefinition[] = CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => ({
  key: `language.name.${tag}`,
  description: `The name of the ${tag} language, written in the CURRENT interface language.`,
  // The selector sorts on these, so they share the option-row budget.
  maxChars: 40,
}))

export const CODEVALANCHE_LOCALE_KEY_DEFINITIONS: readonly CodevalancheLocaleKeyDefinition[] = [
  { key: "browserRemote.configError", description: "Browser remote: configError" },
  { key: "browserRemote.configReading", description: "Browser remote: configReading" },
  { key: "browserRemote.configRequired", description: "Browser remote: configRequired" },
  { key: "browserRemote.openingStudio", description: "Browser remote: openingStudio" },
  { key: "browserRemote.openingSettings", description: "Browser remote: openingSettings" },
  { key: "browserRemote.pairThisBrowser", description: "Browser remote: pairThisBrowser" },
  { key: "browserRemote.pairingData", description: "Browser remote: pairingData" },
  { key: "browserRemote.pairingApprove", description: "Browser remote: pairingApprove" },
  { key: "browserRemote.pairingFailed", description: "Browser remote: pairingFailed" },
  { key: "browserRemote.pairBrowser", description: "Browser remote: pairBrowser" },
  { key: "browserRemote.deviceLabel", description: "Browser remote: deviceLabel" },
  { key: "browserRemote.connection", description: "Browser remote: connection" },
  { key: "browserRemote.connected", description: "Browser remote: connected" },
  { key: "browserRemote.reconnecting", description: "Browser remote: reconnecting" },
  { key: "browserRemote.connecting", description: "Browser remote: connecting" },
  { key: "browserRemote.revoked", description: "Browser remote: revoked" },
  { key: "browserRemote.unavailable", description: "Browser remote: unavailable" },
  { key: "browserRemote.disconnected", description: "Browser remote: disconnected" },
  { key: "browserRemote.pcIdentityUnavailable", description: "Browser remote: pcIdentityUnavailable" },
  { key: "browserRemote.revokedHelp", description: "Browser remote: revokedHelp" },
  { key: "browserRemote.pairingIncomplete", description: "Browser remote: pairingIncomplete" },
  { key: "browserRemote.noSavedPairing", description: "Browser remote: noSavedPairing" },
  { key: "browserRemote.connectFailed", description: "Browser remote: connectFailed" },
  { key: "browserRemote.revokeFailed", description: "Browser remote: revokeFailed" },
  { key: "browserRemote.disconnect", description: "Browser remote: disconnect" },
  { key: "browserRemote.connect", description: "Browser remote: connect" },
  { key: "browserRemote.revokeThisBrowser", description: "Browser remote: revokeThisBrowser" },
  { key: "browserRemote.revokeHelp", description: "Browser remote: revokeHelp" },
  { key: "browserRemote.revokeAccess", description: "Browser remote: revokeAccess" },
  { key: "browserRemote.browserConnection", description: "Browser remote: browserConnection" },
  { key: "browserRemote.connectedToPc", description: "Browser remote: connectedToPc" },
  { key: "browserRemote.readingStudio", description: "Browser remote: readingStudio" },
  { key: "browserRemote.accessRevoked", description: "Browser remote: accessRevoked" },
  { key: "browserRemote.pcUnavailable", description: "Browser remote: pcUnavailable" },
  { key: "browserRemote.closeConnection", description: "Browser remote: closeConnection" },
  { key: "browserRemote.retryPcRead", description: "Browser remote: retryPcRead" },
  { key: "browserRemote.forgetPc", description: "Browser remote: forgetPc" },
  { key: "browserRemote.forgetPcFailed", description: "Browser remote: forgetPcFailed" },
  { key: "browserRemote.forgetPcConfirm", description: "Browser remote: forgetPcConfirm" },
  { key: "browserRemote.forgetPcHelp", description: "Browser remote: forgetPcHelp" },
  { key: "browserRemote.thisBrowser", description: "Browser remote: thisBrowser" },
  { key: "browserRemote.pcName", description: "Browser remote: pcName", placeholders: ["pcName"] },
  { key: "browserRemote.composerUnavailable", description: "Browser remote: composerUnavailable" },
  { key: "browserRemote.viewerPreferencesReadFailed", description: "Browser preference read failure with site-data permission guidance and stable support code." },
  { key: "browserRemote.viewerPreferencesSaveFailed", description: "Browser preference save failure with permission and storage guidance and stable support code." },
  { key: "browserRemote.modelUnavailable", description: "Browser remote: modelUnavailable" },
  { key: "browserRemote.pcSettingUnavailable", description: "Error shown when a PC setting cannot be changed from the browser; no PC change is saved." },

  ...(CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS as readonly CodevalancheLocaleKeyDefinition[]),
  ...(CODEVALANCHE_STUDIO_LOCALE_KEY_DEFINITIONS as readonly CodevalancheLocaleKeyDefinition[]),
  // -------------------------------------------------------------------------
  // Shared chrome
  // -------------------------------------------------------------------------
  {
    key: "common.reset",
    description: "Button that returns a single preference to its shipped default.",
    maxChars: 16,
  },
  {
    key: "common.tryAgain",
    description: "Button that retries a load which failed, shown next to the failure message.",
    maxChars: 20,
  },

  // -------------------------------------------------------------------------
  // Language & time settings section
  // -------------------------------------------------------------------------
  {
    key: "settings.languageAndTime.title",
    description: "Heading of the Language and time settings section.",
    maxChars: 34,
  },
  {
    key: "settings.languageAndTime.unavailable",
    description: "Shown instead of the controls when the settings file cannot be written.",
  },
  {
    key: "settings.language.label",
    description: "Label of the interface-language selector.",
    maxChars: 28,
  },
  {
    key: "settings.language.option.system",
    description: "First option in the selector: follow the operating system.",
    maxChars: 28,
  },
  {
    key: "settings.language.resolved.systemExact",
    description: "System language is offered and translated.",
    placeholders: ["language"],
  },
  {
    key: "settings.language.resolved.systemRegional",
    description:
      "System language matched a regional or family variant Codevalanche ships, e.g. zh-TW resolving to Traditional Chinese.",
    placeholders: ["language", "resolved"],
  },
  {
    key: "settings.language.resolved.systemUnsupported",
    description:
      "System language is not offered at all. Must NAME the system language and the language actually being shown.",
    placeholders: ["language", "resolved"],
  },
  {
    key: "settings.language.resolved.explicit",
    description: "The user picked a language and it is fully translated.",
    placeholders: ["language"],
  },
  {
    key: "settings.language.resolved.explicitFallback",
    description:
      "The user picked a language Codevalanche offers but has not translated yet. Must say which language is actually on screen.",
    placeholders: ["language", "fallback"],
  },

  // -------------------------------------------------------------------------
  // Time format
  // -------------------------------------------------------------------------
  { key: "settings.timeFormat.label", description: "Label of the time-format selector.", maxChars: 28 },
  { key: "settings.timeFormat.option.system", description: "Follow the language's own convention.", maxChars: 24 },
  { key: "settings.timeFormat.option.12h", description: "Force a 12-hour clock.", maxChars: 24 },
  { key: "settings.timeFormat.option.24h", description: "Force a 24-hour clock.", maxChars: 24 },
  {
    key: "settings.timeFormat.preview",
    description: "Live example of the current choice.",
    placeholders: ["example"],
  },

  // -------------------------------------------------------------------------
  // Time vocabulary
  // -------------------------------------------------------------------------
  { key: "time.relative.now", description: "A moment less than a minute old.", maxChars: 16 },
  {
    key: "time.relative.minutesAgo",
    description: "Relative past time in minutes.",
    placeholders: ["count"],
    plural: true,
    maxChars: 28,
  },
  {
    key: "time.relative.hoursAgo",
    description: "Relative past time in hours.",
    placeholders: ["count"],
    plural: true,
    maxChars: 28,
  },
  {
    key: "time.relative.daysAgo",
    description: "Relative past time in days.",
    placeholders: ["count"],
    plural: true,
    maxChars: 28,
  },

  // -------------------------------------------------------------------------
  // App Archive - the auto-archive automation
  // -------------------------------------------------------------------------
  {
    key: "settings.archive.autoArchive.label",
    description: "Label of the toggle that turns automatic archiving on.",
    maxChars: 52,
  },
  {
    key: "settings.archive.autoArchive.description",
    description:
      "Explains what counts as activity: a persisted message, run or result. Must NOT promise that opening a conversation counts, because it does not.",
  },
  { key: "settings.archive.after.label", description: "Label of the inactivity-threshold control.", maxChars: 28 },
  {
    key: "settings.archive.after.option.days",
    description: "A quick-pick threshold option, e.g. 7 days.",
    placeholders: ["count"],
    plural: true,
    maxChars: 24,
  },
  { key: "settings.archive.after.option.custom", description: "The Custom threshold option.", maxChars: 18 },
  { key: "settings.archive.custom.label", description: "Label of the Custom day-count field.", maxChars: 28 },
  { key: "settings.archive.autoArchive.saveFailed", description: "Shown when saving the auto-archive setting fails." },
  {
    key: "settings.archive.custom.error.empty",
    description: "Custom field refusal: nothing was typed.",
  },
  {
    key: "settings.archive.custom.error.notWholeDays",
    description: "Custom field refusal: the value is not a whole number of days.",
  },
  {
    key: "settings.archive.custom.error.outOfRange",
    description: "Custom field refusal: the value is outside the supported range.",
    placeholders: ["min", "max"],
  },

  // -------------------------------------------------------------------------
  // First enable, and every later sweep
  // -------------------------------------------------------------------------
  { key: "archive.confirm.title", description: "Heading of the first-enable confirmation.", maxChars: 44 },
  {
    key: "archive.confirm.count",
    description:
      "The EXACT number of conversations the first sweep would archive. Never an estimate.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "archive.confirm.threshold",
    description: "Restates the threshold the count was computed against.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "archive.confirm.projects",
    description: "How many projects the eligible conversations span.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "archive.confirm.nothingEligible",
    description: "Shown when nothing is eligible yet, so the user knows the setting took effect.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "archive.confirm.reversible",
    description: "Says the sweep can be undone and that no file is deleted or moved.",
  },
  { key: "archive.confirm.confirm", description: "Confirm button for the first sweep.", maxChars: 28 },
  { key: "archive.confirm.cancel", description: "Cancel button for the first sweep.", maxChars: 20 },
  {
    key: "archive.sweep.summary",
    description: "Concise summary after a later sweep.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "archive.sweep.failures",
    description: "How many rows the sweep could not archive, shown next to the summary.",
    placeholders: ["count"],
    plural: true,
  },
  { key: "archive.sweep.undo", description: "Puts the sweep back. Unarchives exactly what it archived.", maxChars: 24 },

  // -------------------------------------------------------------------------
  // Why a row is in the archive
  // -------------------------------------------------------------------------
  {
    key: "archive.reason.autoInactive",
    description:
      "The reason line on an automatically archived row: archived after N inactive days.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "archive.reason.autoInactiveUnknownDays",
    description:
      "An automatic archive whose threshold was not recorded. Must still say it was automatic, never that the user did it.",
  },
  { key: "archive.reason.manual", description: "The row was archived by hand." },
  {
    key: "archive.reason.unrecorded",
    description:
      "Archived before Codevalanche recorded reasons. Must say the reason is unknown rather than guess one.",
  },

  // -------------------------------------------------------------------------
  // The App Archive list
  // -------------------------------------------------------------------------
  { key: "archive.list.search.label", description: "Label of the search box.", maxChars: 44 },
  { key: "archive.list.search.placeholder", description: "Placeholder of the search box.", maxChars: 44 },
  { key: "archive.list.filter.label", description: "Label of the project filter.", maxChars: 24 },
  { key: "archive.list.filter.all", description: "The filter option showing every project.", maxChars: 24 },
  { key: "archive.list.sort.label", description: "Label of the sort control.", maxChars: 20 },
  { key: "archive.list.sort.newest", description: "Newest archived first.", maxChars: 20 },
  { key: "archive.list.sort.oldest", description: "Oldest archived first.", maxChars: 20 },
  { key: "archive.list.sort.title", description: "Sort by conversation title.", maxChars: 20 },
  {
    key: "archive.list.group.projectless",
    description: "Heading of the group holding tasks that never belonged to a project.",
    maxChars: 32,
  },
  {
    key: "archive.list.group.count",
    description: "How many archived conversations a group holds.",
    placeholders: ["count"],
    plural: true,
    maxChars: 40,
  },
  {
    key: "archive.list.group.collapse",
    description: "Accessible name of the control that collapses or expands a group.",
    placeholders: ["group"],
  },
  {
    key: "archive.list.row.projectUnavailable",
    description: "Compact indication that the original project is unavailable.",
  },
  { key: "archive.list.row.createdAt", description: "When a conversation sharing its title was created.", placeholders: ["time"] },
  {
    key: "archive.list.row.archivedAt",
    description: "Absolute time a row was archived.",
    placeholders: ["time"],
  },
  {
    key: "archive.list.row.lastChangedAt",
    description: "Shown instead of an archive time when none was recorded.",
    placeholders: ["time"],
  },
  { key: "archive.list.empty", description: "Nothing is archived at all." },
  { key: "archive.list.emptySearch", description: "Nothing matches the current search or filter." },
  {
    key: "archive.list.selected",
    description: "How many rows are selected.",
    placeholders: ["count"],
    plural: true,
    maxChars: 28,
  },
  { key: "archive.list.unarchiveSelected", description: "The only bulk action.", maxChars: 30 },
  {
    key: "archive.list.unarchive",
    description: "Button that restores one archived conversation to its recorded project.",
    maxChars: 20,
  },
  { key: "archive.list.unarchiving", description: "In-flight label while restoring.", maxChars: 20 },
  {
    key: "archive.list.refused",
    description: "How many selected rows could not be restored because their project is gone.",
    placeholders: ["count"],
    plural: true,
  },
  { key: "archive.list.loadFailed", description: "The archive could not be read at all." },
  {
    key: "archive.list.partialLoad",
    description: "Some projects could not be read; the rest of the archive is still shown.",
    placeholders: ["count"],
    plural: true,
  },
  { key: "archive.list.loading", description: "Shown while the archive is being read." },

  // -------------------------------------------------------------------------
  // About - automatic application updates (owner, 10 Oct 2026: on by default, install at quit)
  // -------------------------------------------------------------------------
  {
    key: "settings.updates.automaticDownload.label",
    description: "Label of the toggle for automatic application updates (background download, install at quit).",
  },
  {
    key: "settings.updates.automaticDownload.descriptionOneClick",
    description: "Replaces the description when the ready update cannot install at quit (it needs elevation, or its one silent attempt did not take): it installs from the update notice.",
  },
  {
    key: "settings.updates.delivery.unavailable",
    description: "Honest state shown when this build has no authorized automatic update delivery.",
  },
  {
    key: "settings.updates.delivery.checking",
    description: "Status shown while the authorized update-delivery capability is being measured.",
  },
  {
    key: "settings.updates.delivery.failed",
    description: "Failure shown when Codevalanche cannot measure automatic update delivery.",
  },

  { key: "archive.list.selectAll", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.clearSelection", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.deleteSelected", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.deleteProject", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.delete.title", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.delete.selectedDescription", description: "Wave 2 archive copy.", placeholders: ["count", "project"] },
  { key: "archive.list.delete.projectDescription", description: "Wave 2 archive copy.", placeholders: ["count", "project"] },
  { key: "archive.list.delete.confirm", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.delete.cancel", description: "Wave 2 appearance, updates or archive copy." },
  { key: "archive.list.delete.failed", description: "Wave 2 archive copy.", placeholders: ["count"] },
  { key: "archive.removedProjects.title", description: "Delete project (#94): removed projects in the App Archive." },
  { key: "archive.removedProjects.removedAt", description: "Delete project (#94): removed projects in the App Archive.", placeholders: ["time"] },
  { key: "archive.removedProjects.cleanupIncomplete", description: "CVX-038: a removed project whose deletion was interrupted; Delete finishes it." },
  { key: "archive.removedProjects.codeFolder", description: "Delete project (#94): removed projects in the App Archive.", placeholders: ["folder"] },
  { key: "archive.removedProjects.delete", description: "Delete project (#94): removed projects in the App Archive." },
  { key: "archive.removedProjects.deleteAll", description: "Delete project (#94): removed projects in the App Archive." },
  { key: "archive.removedProjects.confirm.title", description: "Delete project (#94): removed projects in the App Archive." },
  { key: "archive.removedProjects.confirm.description", description: "Delete project (#94): removed projects in the App Archive.", placeholders: ["count"] },
  { key: "archive.removedProjects.deleting", description: "Delete project (#94): removed projects in the App Archive." },
  { key: "archive.removedProjects.deleted", description: "Delete project (#94): removed projects in the App Archive.", placeholders: ["count"] },
  { key: "archive.removedProjects.failed", description: "Delete project (#94): removed projects in the App Archive.", placeholders: ["count"] },
  { key: "archive.unlistedProjects.title", description: "#153 (c): projects the sidebar skips, in the App Archive." },
  { key: "archive.unlistedProjects.folderMissing", description: "#153 (c): projects the sidebar skips, in the App Archive." },
  { key: "archive.unlistedProjects.unreadable", description: "#153 (c): projects the sidebar skips, in the App Archive." },
  { key: "archive.unlistedProjects.since", description: "#153 (c): projects the sidebar skips, in the App Archive.", placeholders: ["time"] },
  { key: "archive.list.unarchiveFailed", description: "App Archive: one or more selected conversations could not be unarchived; they stay in the archive." },
  ...LANGUAGE_NAME_KEYS,
]

export const CODEVALANCHE_LOCALE_KEYS: readonly string[] = CODEVALANCHE_LOCALE_KEY_DEFINITIONS.map(
  (definition) => definition.key,
)

const BY_KEY = new Map(CODEVALANCHE_LOCALE_KEY_DEFINITIONS.map((definition) => [definition.key, definition]))

export function getCodevalancheLocaleKeyDefinition(key: string): CodevalancheLocaleKeyDefinition | null {
  return BY_KEY.get(key) ?? null
}
