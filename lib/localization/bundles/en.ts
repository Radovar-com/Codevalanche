import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "./enSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "./enStudio.ts"
/**
 * English. The source language and the final fallback.
 *
 * Every other bundle is authored against these strings, and every key the
 * inventory declares must exist here — a missing English string is not a
 * translation gap, it is a missing product decision.
 */
export const CODEVALANCHE_LOCALE_BUNDLE_EN: CodevalancheLocaleBundle = {
  locale: "en",
  version: "2.0.3",
  provenance:
    "Authored with the Codevalanche UI; Settings surface resources completed for the English source bundle.",
  messages: {
    "browserRemote.pcSettingUnavailable": "Open Settings on the PC. This setting is only available on the PC. [CV-BROWSER-001]",
    "browserRemote.configError": "Reload this page. Browser connection settings could not be loaded. [CV-BROWSER-002]",
    "browserRemote.configReading": "Reading browser configuration…",
    "browserRemote.configRequired": "Ask this page’s administrator to finish setup. Browser access is not set up. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Opening Codevalanche…",
    "browserRemote.openingSettings": "Opening Settings…",
    "browserRemote.pairThisBrowser": "Pair this browser",
    "browserRemote.pairingData": "Pairing data from the PC",
    "browserRemote.pairingApprove": "Approve this browser using the PC’s existing pairing flow.",
    "browserRemote.pairingFailed": "Get new pairing data from the PC and try again. Pairing failed. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "Pair browser",
    "browserRemote.deviceLabel": "Chrome browser",
    "browserRemote.connection": "Connection",
    "browserRemote.connected": "Connected",
    "browserRemote.reconnecting": "Reconnecting",
    "browserRemote.connecting": "Connecting",
    "browserRemote.revoked": "Revoked",
    "browserRemote.unavailable": "Connection unavailable",
    "browserRemote.disconnected": "Disconnected",
    "browserRemote.pcIdentityUnavailable": "PC identity unavailable",
    "browserRemote.revokedHelp": "Pair this browser again on the PC. This browser’s access was removed. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "Choose Pair this browser to start again. Pairing was not completed. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "Pair this browser with the PC. It has no saved pairing. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "Check that Codevalanche is open on the PC and both devices are online, then try again. Could not connect to the PC. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "Check the PC connection and try again. Could not remove this browser’s access. [CV-BROWSER-009]",
    "browserRemote.disconnect": "Disconnect",
    "browserRemote.connect": "Connect",
    "browserRemote.revokeThisBrowser": "Revoke this browser",
    "browserRemote.revokeHelp": "This browser will need a new pairing approved on the PC.",
    "browserRemote.revokeAccess": "Revoke access",
    "browserRemote.browserConnection": "Browser connection",
    "browserRemote.connectedToPc": "Connected to the PC.",
    "browserRemote.readingStudio": "Reading Codevalanche from the PC…",
    "browserRemote.accessRevoked": "Pair this browser again on the PC. This browser’s access was removed. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "Open Codevalanche on the PC, check both devices are online, and connect again. The PC connection is unavailable. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "Close connection",
    "browserRemote.retryPcRead": "Retry PC read",
    "browserRemote.forgetPc": "Forget this PC",
    "browserRemote.forgetPcFailed": "Check which PC is connected and try again. Could not forget this PC. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "Forget this PC?",
    "browserRemote.forgetPcHelp": "Remove this browser’s pairing and local drafts. The PC stays signed in.",
    "browserRemote.thisBrowser": "This browser",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "Check the PC connection, then reopen Settings. PC message preferences are unavailable. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "Check this site’s data permissions and free space in browser settings, then try again. Browser preferences could not be saved. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "Check this site’s data permissions in browser settings, then reload the page. Browser preferences could not be read. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "PC model preferences unavailable",

    "common.close": "Close",
    "common.clearSearch": "Clear search",
    ...CODEVALANCHE_SETTINGS_MESSAGES_EN,
    ...CODEVALANCHE_STUDIO_MESSAGES_EN,
    "common.reset": "Reset",
    "common.tryAgain": "Try again",

    "settings.languageAndTime.title": "Language and time",
    "settings.languageAndTime.unavailable":
      "Codevalanche could not open secure settings storage, so these choices cannot be saved yet.",

    "settings.language.label": "Interface language",
    "settings.language.option.system": "System language",

    "settings.language.resolved.systemExact": "System language: {language}.",
    "settings.language.resolved.systemRegional":
      "System language: {language} — using {resolved}.",
    "settings.language.resolved.systemUnsupported":
      "System language: {language} — using {resolved}.",
    "settings.language.resolved.explicit": "{language} is fully translated.",
    "settings.language.resolved.explicitFallback":
      "{language} is not translated yet, so Codevalanche is showing {fallback}.",

    "settings.timeFormat.label": "Time format",
    "settings.timeFormat.option.system": "System default",
    "settings.timeFormat.option.12h": "12-hour",
    "settings.timeFormat.option.24h": "24-hour",
    "settings.timeFormat.preview": "For example: {example}",

    "time.relative.now": "Just now",
    "time.relative.minutesAgo": {
      one: "{count} minute ago",
      other: "{count} minutes ago",
    },
    "time.relative.hoursAgo": {
      one: "{count} hour ago",
      other: "{count} hours ago",
    },
    "time.relative.daysAgo": {
      one: "{count} day ago",
      other: "{count} days ago",
    },

    "settings.archive.autoArchive.label": "Auto-archive",
    "settings.archive.autoArchive.description":
      "Archive after the chosen number of days without a saved message, run or result. Reading a conversation does not reset the timer.",
    "settings.archive.after.label": "Archive after",
    "settings.archive.after.option.days": {
      one: "{count} day",
      other: "{count} days",
    },
    "settings.archive.after.option.custom": "Custom",
    "settings.archive.custom.label": "Days of inactivity",
    "settings.archive.custom.error.empty": "Enter a number of days.",
    "settings.archive.custom.error.notWholeDays": "Enter a whole number of days, with no decimals.",
    "settings.archive.custom.error.outOfRange": "Choose between {min} and {max} days.",
    "settings.archive.autoArchive.saveFailed": "Codevalanche could not save the auto-archive setting.",

    "archive.confirm.title": "Start archiving now?",
    "archive.confirm.count": {
      one: "{count} conversation is eligible right now.",
      other: "{count} conversations are eligible right now.",
    },
    "archive.confirm.threshold": {
      one: "Each has had no saved activity for at least {count} day.",
      other: "Each has had no saved activity for at least {count} days.",
    },
    "archive.confirm.projects": {
      one: "They are in {count} project.",
      other: "They are spread across {count} projects.",
    },
    "archive.confirm.nothingEligible": {
      one: "Nothing has been inactive for {count} day yet, so nothing will be archived now.",
      other: "Nothing has been inactive for {count} days yet, so nothing will be archived now.",
    },
    "archive.confirm.reversible":
      "You can unarchive any of them from Archived chats. Nothing is deleted and no file is moved.",
    "archive.confirm.confirm": "Archive them",
    "archive.confirm.cancel": "Not now",
    "archive.sweep.summary": {
      one: "Archived {count} inactive conversation.",
      other: "Archived {count} inactive conversations.",
    },
    "archive.sweep.failures": {
      one: "{count} conversation changed while this ran and was left alone.",
      other: "{count} conversations changed while this ran and were left alone.",
    },
    "archive.sweep.undo": "Undo",

    "archive.reason.autoInactive": {
      one: "Automatically archived after {count} inactive day",
      other: "Automatically archived after {count} inactive days",
    },
    "archive.reason.autoInactiveUnknownDays":
      "Automatically archived for inactivity. The threshold at the time was not recorded.",
    "archive.reason.manual": "Archived by you",
    "archive.reason.unrecorded": "Archived before Codevalanche recorded reasons, so this one is unknown.",

    "archive.list.search.label": "Search archived conversations",
    "archive.list.search.placeholder": "Title, project, text or file",
    "archive.list.filter.label": "Project",
    "archive.list.filter.all": "All projects",
    "archive.list.sort.label": "Sort",
    "archive.list.sort.newest": "Newest",
    "archive.list.sort.oldest": "Oldest",
    "archive.list.sort.title": "Title",
    "archive.list.group.projectless": "Projectless tasks",
    "archive.list.group.count": {
      one: "{count} conversation",
      other: "{count} conversations",
    },
    "archive.list.group.collapse": "Collapse or expand {group}",
    "archive.list.row.projectUnavailable": "Project unavailable",
    "archive.list.row.createdAt": "Created {time}",
    "archive.list.row.archivedAt": "Archived {time}",
    "archive.list.row.lastChangedAt": "Last changed {time}",
    "archive.list.empty": "Nothing is archived.",
    "archive.list.emptySearch": "No archived conversations match your search.",
    "archive.list.selected": {
      one: "{count} selected",
      other: "{count} selected",
    },
    "archive.list.unarchiveSelected": "Unarchive selected",
    "archive.list.unarchive": "Unarchive",
    "archive.list.unarchiving": "Restoring…",
    "archive.list.refused": {
      one: "{count} could not be restored because its project is missing.",
      other: "{count} could not be restored because their projects are missing.",
    },
    "archive.list.loadFailed": "Codevalanche could not read the archive.",
    "archive.list.partialLoad": {
      one: "{count} project could not be read. Everything else is listed below.",
      other: "{count} projects could not be read. Everything else is listed below.",
    },
    "archive.list.loading": "Reading the archive…",

    "settings.updates.automaticDownload.label": "Update automatically",
    "settings.updates.automaticDownload.descriptionOneClick":
      "Downloads verified Codevalanche updates in the background. The ready update installs only when you restart Codevalanche from the update notice.",
    "settings.updates.delivery.unavailable": "Automatic update delivery is unavailable in this build.",
    "settings.updates.delivery.checking": "Checking automatic update delivery…",
    "settings.updates.delivery.failed": "Codevalanche could not check automatic update delivery.",

    "language.name.ar": "Arabic (Modern Standard)",
    "language.name.de": "German",
    "language.name.en": "English",
    "language.name.es": "Spanish",
    "language.name.fr": "French",
    "language.name.hi": "Hindi",
    "language.name.id": "Indonesian",
    "language.name.it": "Italian",
    "language.name.ja": "Japanese",
    "language.name.ko": "Korean",
    "language.name.pt-BR": "Portuguese (Brazil)",
    "language.name.ro": "Romanian",
    "language.name.ru": "Russian",
    "language.name.ta": "Tamil",
    "language.name.tr": "Turkish",
    "language.name.vi": "Vietnamese",
    "language.name.zh-Hans": "Chinese (Simplified)",
    "language.name.zh-Hant": "Chinese (Traditional)",
  },
}
