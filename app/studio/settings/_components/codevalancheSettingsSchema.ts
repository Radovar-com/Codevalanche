import type { CodevalancheDesktopSettings } from "../../../../lib/desktop/codevalancheDesktopSettings.ts"
import type { CodevalancheDesktopSettingsSection } from "../../_components/codevalancheDesktopSettingsPanelModel.ts"
import { normalizeCodevalancheNotificationSettings, normalizeCodevalancheDesktopComposerSettings } from "../../../../lib/desktop/settings/notificationAndComposerSettings.ts"
import { normalizeCodevalancheDesktopTerminalSettings, normalizeCodevalancheDesktopDiffSettings, normalizeCodevalancheDesktopGitSettings } from "../../../../lib/desktop/settings/terminalAndSourceControlSettings.ts"
import { normalizeCodevalancheDesktopPowerSettings, normalizeCodevalancheDesktopComputerUseSettings } from "../../../../lib/contracts/settings/codevalancheDesktopPowerAndComputerUseSettingsContract.ts"
import { normalizeCodevalancheDesktopBrowserSettings } from "../../../../lib/desktop/settings/browserSettings.ts"
import { normalizeCodevalancheDesktopProfileSettings } from "../../../../lib/desktop/settings/profileSettings.ts"
import { normalizeCodevalancheDesktopVoiceSettings } from "../../../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"
import { normalizeCodevalancheDesktopArchiveSettings } from "../../../../lib/desktop/settings/codevalancheDesktopArchiveSettings.ts"
import { normalizeCodevalancheDesktopCompanionSettings } from "../../../../lib/contracts/settings/codevalancheDesktopCompanionSettingsContract.ts"
import { normalizeCodevalancheDesktopQuickAskSettings } from "../../../../lib/desktop/codevalancheDesktopQuickAsk.ts"
import { normalizeCodevalancheDesktopUpdateSettings } from "../../../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts"
import { normalizeCodevalancheDesktopLocalizationSettings } from "../../../../lib/localization/codevalancheLocalizationSettingsContract.ts"

/** UI schema. Disk compatibility remains owned by the existing total normalizers. */
function group<T extends object>(
  section: CodevalancheDesktopSettingsSection,
  normalize: (value: unknown) => T,
  labels: Partial<Record<keyof T, string>>,
) {
  const defaults = normalize(undefined)
  const fields = Object.entries(defaults).map(([key, defaultValue]) => ({
    key, section, defaultValue,
    type: defaultValue === null ? "nullable" : Array.isArray(defaultValue) ? "array" : typeof defaultValue,
    // Unlabelled fields are migration markers or state, never invented UI rows.
    labelKey: labels[key as keyof T] ?? "settings.navigation.settings",
    visible: key in labels,
    validate: (value: unknown) => {
      const normalized = normalize({ ...defaults, [key]: value }) as Record<string, unknown>
      return JSON.stringify(normalized[key]) === JSON.stringify(value)
    },
  }))
  return { section, normalize, fields, labels }
}

export const CODEVALANCHE_SETTINGS_GROUPS = {
  notifications: group("general", normalizeCodevalancheNotificationSettings, {
    enabled: "settings.surface.enableNotifications",
    approvalRequests: "settings.surface.needsMyApproval",
    agentFinished: "settings.surface.agentFinished",
    failures: "settings.surface.somethingFailed",
    systemNotifications: "settings.surface.systemNotifications",
    phoneNotifications: "settings.surface.phoneNotifications",
    sound: "settings.surface.sound",
    soundWatchedOnly: "settings.surface.soundWatchedOnly",
    soundFinished: "settings.surface.soundFinished",
    soundDecision: "settings.surface.soundDecision",
    soundBlocked: "settings.surface.soundBlocked",
    soundMission: "settings.surface.soundMission",
    soundLaunch: "settings.surface.soundLaunch",
    soundVolume: "settings.surface.soundVolume",
    hideSensitiveDetails: "settings.surface.hideSensitiveDetails",
  }),
  composer: group("general", normalizeCodevalancheDesktopComposerSettings, {
    followUpBehavior: "settings.surface.defaultFollowUpBehavior",
    autoContinueNonCriticalQuestions: "settings.common.automaticallyContinueNonCriticalQuestions",
    autoContinueWaitMinutes: "settings.common.waitBeforeContinuing",
  }),
  localization: group("general", normalizeCodevalancheDesktopLocalizationSettings, {
    uiLocale: "settings.language.label",
    timeFormat: "settings.timeFormat.label",
  }),
  power: group("power", normalizeCodevalancheDesktopPowerSettings, {
    keepAwakeDuringActiveTasks: "power.keepAwake.label",
  }),
  computerUse: group("computerUse", normalizeCodevalancheDesktopComputerUseSettings, {
    enabled: "settings.computerUse.enableTitle",
  }),
  browser: group("browser", normalizeCodevalancheDesktopBrowserSettings, {
    webLinkDestination: "settings.browser.webLinks",
    localLinkDestination: "settings.browser.localLinks",
    showFullUrl: "settings.browser.showFullUrlTitle",
    annotationScreenshots: "settings.browser.annotationTitle",
    downloadDirectory: "settings.browser.downloadLocationTitle",
    askWhereToSaveDownloads: "settings.browser.askWhereToSaveTitle",
    openWebsites: "settings.browser.openWebsitesTitle",
    downloads: "settings.browser.downloadsConsentTitle",
    siteOverrides: "settings.browser.rememberedSitesTitle",
  }),
  archive: group("archive", normalizeCodevalancheDesktopArchiveSettings, {
    autoArchiveInactiveConversations: "settings.archive.autoArchive.label",
    archiveAfterDays: "settings.archive.after.label",
  }),
  voice: group("voice", normalizeCodevalancheDesktopVoiceSettings, {
    route: "settings.voice.routeQuestion",
    cloudFallback: "settings.voice.cloudFallback",
    dictationLanguage: "settings.voice.languageYouSpeak",
    readRepliesAloud: "settings.voice.readRepliesAloud",
    voiceURI: "settings.voice.voice",
    speakingRate: "settings.voice.speakingSpeed",
    stopWhenInterrupted: "settings.voice.stopWhenInterrupted",
    turnEndSilenceMs: "settings.voice.pauseThatEndsYourTurn",
  }),
  quickAsk: group("shortcuts", normalizeCodevalancheDesktopQuickAskSettings, {
    enabled: "settings.quickAsk.enabledLabel",
    shortcut: "settings.quickAsk.title",
  }),
  companion: group("companion", normalizeCodevalancheDesktopCompanionSettings, {
    enabled: "settings.companion.enabledLabel",
    petId: "settings.companion.title",
    sounds: "settings.companion.soundsLabel",
  }),
  updates: group("about", normalizeCodevalancheDesktopUpdateSettings, {
    automaticDownload: "settings.updates.automaticDownload.label",
  }),
  terminal: group("sourceControl", normalizeCodevalancheDesktopTerminalSettings, {
    integratedShell: "settings.terminal.integratedShellLabel",
  }),
  diff: group("sourceControl", normalizeCodevalancheDesktopDiffSettings, {
    ignoreWhitespaceByDefault: "settings.sourceControl.ignoreWhitespaceLabel",
  }),
  git: group("sourceControl", normalizeCodevalancheDesktopGitSettings, {
    branchPrefix: "settings.git.branchPrefixLabel",
    pullRequestMergeMethod: "settings.git.mergeMethodLabel",
    forcePushWithLease: "settings.git.forcePushWithLeaseLabel",
    createDraftPullRequests: "settings.git.createDraftLabel",
    watchAndFixPullRequests: "settings.git.watchAndFixLabel",
    autoMergeWhenReady: "settings.git.autoMergeLabel",
    watchInstructions: "settings.git.watchInstructionsLabel",
    commitInstructions: "settings.git.commitInstructionsLabel",
    pullRequestInstructions: "settings.git.pullRequestInstructionsLabel",
  }),
  profile: group("profile", normalizeCodevalancheDesktopProfileSettings, {
    fullName: "settings.profile.displayName",
    handle: "settings.profile.handle",
    avatarImageDataUrl: "settings.profile.choosePhoto",
    avatarColorToken: "settings.profile.avatarColor",
  }),
} as const

export type CodevalancheSettingsGroup = keyof typeof CODEVALANCHE_SETTINGS_GROUPS
export type CodevalancheSettingsGroupValue<K extends CodevalancheSettingsGroup> =
  ReturnType<(typeof CODEVALANCHE_SETTINGS_GROUPS)[K]["normalize"]>

/** Changes one allowed preference block; every other block retains its identity. */
export function patchCodevalancheSettingsGroup<K extends CodevalancheSettingsGroup>(
  settings: CodevalancheDesktopSettings, key: K, value: unknown,
): CodevalancheDesktopSettings {
  return { ...settings, [key]: CODEVALANCHE_SETTINGS_GROUPS[key].normalize(value) }
}
