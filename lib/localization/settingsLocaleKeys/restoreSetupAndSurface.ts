export const SETTINGS_RESTORE_SETUP_AND_SURFACE_LOCALE_KEYS = [
  {
    key: "settings.restore.1PreferenceWillChange",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx: 1 preference will change",
  },
  // Lot C — C4: the reset preview says how many files the deletion covers
  {
    key: "settings.restore.fileCount",
    description: "About ▸ Reset preview: how many files a folder that will be deleted holds, e.g. '12,345 files'.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.restore.fileCountNone",
    description: "About ▸ Reset preview: a folder that will be deleted holds no files.",
  },
  {
    key: "settings.restore.fileCountMoreThan",
    description: "About ▸ Reset preview: the folder holds more files than the preview counts; {count} is the limit it counts to (100,000).",
    placeholders: ["count"],
  },
  {
    key: "settings.restore.applyReviewedResetAndQuit",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Apply reviewed reset and quit",
  },
  {
    key: "settings.restore.clearCodevalancheSettingsConnectionsCacheConversationsAndRegistered",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Clear Codevalanche settings, connections, cache, conversations, and registered-project metadata. Nothing is removed until you review and confirm the exact native plan.",
  },
  {
    key: "settings.restore.codevalancheCouldNotRestoreTheseDefaults",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsSection.tsx: Codevalanche could not restore these defaults.",
  },
  {
    key: "settings.restore.codevalancheIsStillReadingThisDeviceSSettings",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsSection.tsx: Codevalanche is still reading this device's settings.",
  },
  {
    key: "settings.restore.downloadedLocalModelFilesArePreservedAndAre",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Downloaded local model files are preserved and are not part of the reset targets.",
  },
  {
    key: "settings.restore.exactResetPreview",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Exact reset preview",
  },
  {
    key: "settings.restore.iReviewedThisExactPlanAndUnderstandThat",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: I reviewed this exact plan and understand that every item under “Will remove” is permanently deleted. A changed plan requires a new confirmation.",
  },
  {
    key: "settings.restore.leftAloneBecauseCodevalancheCannotResolveADefault",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx: Left alone, because Codevalanche cannot resolve a default for them here",
  },
  {
    key: "settings.restore.noLocalModelPassedAgentTest",
    description: "Settings UI copy used in lib/desktop/codevalancheDesktopSettingsRestoreDefaults.ts (a local model role with no default): No local model has passed Codevalanche's agent test on this computer yet, so this role has no default.",
  },
  {
    key: "settings.restore.nothingElseIsWrittenAccountsProviderSignIns",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx: Nothing else is written. Accounts, provider sign-ins and API keys, conversations, projects, workspaces, connected devices and downloaded files are untouched.",
  },
  {
    key: "settings.restore.preparingExactPreview",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Preparing exact preview…",
  },
  {
    key: "settings.restore.previewReset",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Preview reset",
  },
  {
    key: "settings.restore.refreshExactPreview",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Refresh exact preview",
  },
  {
    key: "settings.restore.refusedLeftUntouched",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Refused — left untouched",
  },
  {
    key: "settings.restore.resetCodevalancheData",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Reset Codevalanche data",
  },
  {
    key: "settings.restore.resetCompleted",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Reset completed",
  },
  {
    key: "settings.restore.resetStoppedBeforeCompletion",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Reset stopped before completion",
  },
  {
    key: "settings.restore.resettingCodevalanche",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Resetting Codevalanche…",
  },
  {
    key: "settings.restore.restore1Preference",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx: Restore 1 preference",
  },
  {
    key: "settings.restore.safeResetIsAvailableInTheCodevalancheDesktop",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Safe reset is available in the Codevalanche desktop app.",
  },
  {
    key: "settings.restore.willPreserve",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Will preserve",
  },
  {
    key: "settings.restore.willRemove",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Will remove",
  },
  {
    key: "settings.setup.checkAgain",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Check again",
  },
  {
    key: "settings.setup.step.privacy.title",
    description: "Setup Guide Settings copy: Privacy",
  },
  {
    key: "settings.setup.step.providers.title",
    description: "Setup Guide Settings copy: Claude and ChatGPT sign-in",
  },
  {
    key: "settings.setup.step.localAi.title",
    description: "Setup Guide Settings copy: Local model",
  },
  {
    key: "settings.setup.step.project.title",
    description: "Setup Guide Settings copy: Project",
  },
  {
    key: "settings.setup.step.firstTask.title",
    description: "Setup Guide Settings copy: First task",
  },
  {
    key: "settings.setup.step.companion.title",
    description: "Setup Guide Settings copy: Phone pairing",
  },
  {
    key: "settings.setup.state.satisfied",
    description: "Setup Guide Settings copy: Done",
  },
  {
    key: "settings.setup.state.attention",
    description: "Setup Guide Settings copy: Needs attention",
  },
  {
    key: "settings.setup.state.checking",
    description: "Setup Guide Settings copy: Checking",
  },
  {
    key: "settings.setup.state.skipped",
    description: "Setup Guide Settings copy: Skipped",
  },
  {
    key: "settings.setup.state.unavailable",
    description: "Setup Guide Settings copy: Unavailable here",
  },
  {
    key: "settings.setup.state.error",
    description: "Setup Guide Settings copy: Could not check",
  },
  {
    key: "settings.setup.check.privacy.read",
    description: "Setup Guide Settings copy: You have read what stays on this computer",
  },
  {
    key: "settings.setup.check.providers.signedInWhenLastChecked",
    description: "Setup Guide Settings copy: Signed in when last checked",
  },
  {
    key: "settings.setup.check.firstTask.ran",
    description: "Setup Guide Settings copy: You have run a task",
  },
  {
    key: "settings.setup.check.firstTask.ranDetail",
    description: "Setup Guide Settings copy: Codevalanche found tasks that ran in your projects.",
  },
  {
    key: "settings.setup.check.firstTask.ranEvidence",
    description: "Setup Guide Settings copy: Conversations with a run: {count}",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.clearsTheRecordOfWhichStepsYouWalked",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Clears the record of which steps you walked, then reopens the setup from the beginning. Your providers, models and projects are untouched.",
  },
  {
    key: "settings.setup.reopensTheGuidedSetupWhereYouStoppedNothing",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Reopens the guided setup where you stopped. Nothing is cleared.",
  },
  {
    key: "settings.setup.rerunSetup",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Rerun setup",
  },
  {
    key: "settings.setup.resetAndStartOver",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Reset and start over",
  },
  {
    key: "settings.setup.resetting",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Resetting…",
  },
  {
    key: "settings.shortcuts.alsoUsesTheseKeys",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Also uses these keys:",
  },
  {
    key: "settings.shortcuts.changed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Changed",
  },
  {
    key: "settings.shortcuts.desktopApp",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Desktop app",
  },
  {
    key: "settings.shortcuts.fixed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Fixed",
  },
  {
    key: "settings.shortcuts.notAssigned",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Not assigned",
  },
  {
    key: "settings.shortcuts.removeRow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Remove the shortcut for {row}",
    // Declared, not stripped from the message. The panel passes { row } for
    // both the aria-label and the title, so a message without it would leave
    // a remove button announcing "Remove the shortcut for" and naming nothing.
    placeholders: ["row"],
  },
  {
    key: "settings.shortcuts.noShortcutMatchesThatSearch",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: No shortcut matches that search.",
  },
  {
    key: "settings.shortcuts.pressAKey",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutRecorder.tsx: Press a key...",
  },
  {
    key: "settings.shortcuts.savingKeepsBothAndCodevalancheRunsWhicheverIt",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Saving keeps both, and Codevalanche runs whichever it reaches first.",
  },
  {
    key: "settings.shortcuts.searchKeyboardShortcuts",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Search keyboard shortcuts",
  },
  {
    key: "settings.shortcuts.searchShortcuts",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Search shortcuts...",
  },
  {
    key: "settings.shortcuts.sharesThisChordWith",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Shares this chord with",
  },
  {
    key: "settings.shortcuts.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Keyboard shortcuts",
  },
  {
    key: "settings.surface.agentFinished",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Agent finished",
  },
  {
    key: "settings.surface.always",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Always",
  },
  {
    key: "settings.surface.approvalsPermissionRequestsDestructiveActionsAuthenticationCredentialsPurchases",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Approvals, permission requests, destructive actions, authentication, credentials, purchases and external communication are never continued automatically.",
  },
  {
    key: "settings.surface.avatar",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Avatar",
  },
  {
    key: "settings.surface.createAccount",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Create account",
  },
  {
    key: "settings.surface.custom081ae3",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Custom",
  },
  {
    key: "settings.surface.customWaitInMinutes",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Custom wait in minutes",
  },
  {
    key: "settings.surface.defaultFollowUpBehavior",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Default follow-up behavior",
  },
  {
    key: "settings.surface.desktopSettingsAreNotLoadedYet",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsAtoms.tsx: Desktop settings are not loaded yet.",
  },
  {
    key: "settings.surface.email",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Email",
  },
  {
    key: "settings.surface.enableNotifications",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Enable notifications",
  },
  {
    key: "settings.surface.fullName",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Full name",
  },
  {
    key: "settings.surface.guestMode",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Guest mode",
  },
  {
    key: "settings.surface.hideSensitiveDetails",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Hide sensitive details",
  },
  {
    key: "settings.surface.installerDownloadProgress",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Installer download progress",
  },
  {
    key: "settings.surface.loadingDesktopSettings",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsAtoms.tsx: Loading desktop settings...",
  },
  {
    key: "settings.surface.localWorkspaceAccessWithoutACodevalancheAccount",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Local workspace access without a Codevalanche account.",
  },
  {
    key: "settings.surface.minutes",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: minutes",
  },
  {
    key: "settings.surface.minutes11440",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Minutes (1–1440)",
  },
  {
    key: "settings.surface.needsMyApproval",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Needs my approval",
  },
  {
    key: "settings.surface.never",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Never",
  },
  {
    key: "settings.surface.noSelectedHarnessExposesAVerifiedSafeResume",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: No selected harness exposes a verified safe resume adapter yet, so nothing can be continued for you and no countdown is scheduled. Codevalanche will not answer a question on your behalf.",
  },
  {
    key: "settings.surface.onlyWhenUnfocused",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Only when unfocused",
  },
  {
    key: "settings.surface.phoneNotifications",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Phone notifications",
  },
  {
    key: "settings.surface.followUpBehaviorQueueOption",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Queue — hold it until the task finishes",
  },
  {
    key: "settings.surface.followUpBehaviorSteerOption",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Steer — hand it to the running agent",
  },
  // UPF 1.5, review E1-BUDGET F3: the per-run limits, seen and changed by the person (Off included).
  {
    key: "settings.surface.signOut",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Sign Out",
  },
  {
    key: "settings.surface.notifyWhen",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Notify me",
  },
  {
    key: "settings.surface.notifyNeeded",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Only when I'm needed",
  },
  {
    key: "settings.surface.notifyFinal",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Also at the end",
  },
  {
    key: "settings.surface.notifyNoSystem",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: No system notifications",
  },
  {
    key: "settings.surface.notifyCustom",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: My own choice below",
  },
  {
    key: "settings.surface.somethingFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Something failed",
  },
  {
    key: "settings.surface.sound",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Sound",
  },
  {
    key: "settings.surface.systemNotifications",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: System notifications",
  },
  {
    key: "settings.surface.updateDownload",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Update download",
  },
  {
    key: "settings.surface.whatHappensToAMessageYouSendWhile",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: What happens to a message you send while a task is still running.",
  },
  {
    key: "settings.voice.checkingTheDownloadedBytesAgainstThePublishedChecksum",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Checking the downloaded bytes against the published checksum.",
  },
  {
    key: "settings.voice.checkingTheSpeechEngineOnThisMachine",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Checking the speech engine on this machine…",
  },
  {
    key: "settings.voice.downloading",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Downloading",
  },
  {
    key: "settings.voice.inUse20716e",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: In use",
  },
  {
    key: "settings.voice.removeThisSpeechEngine",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Remove this speech engine?",
  },
  {
    key: "settings.voice.thisListIsBasedOnCodevalancheSVerified",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: This list is based on Codevalanche's verified transcription capability evidence. Local speech engines run on this machine; a remote provider is marked available only when Codevalanche has evidence of a transcription endpoint it can call with your own key. Unknown capability is shown as not checked, never guessed as supported.",
  },
  {
    key: "settings.voice.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Voice",
  },
  {
    key: "settings.voice.useThisEngine",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Use this engine",
  },
  {
    key: "settings.about.auditSequence",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: · Audit #{sequence}",
    placeholders: ["sequence"],
  },
  {
    key: "settings.about.updateAuditRetainedFrom",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Older entries were removed by retention; the verified trail starts at audit #{sequence}.",
    placeholders: ["sequence"],
  },
  {
    key: "settings.about.updateAuditOlderEntriesNotShown",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Showing the latest {shown}; {omitted} older entries are not shown.",
    placeholders: ["shown", "omitted"],
  },
  {
    key: "settings.appearance.chooseRowColor",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Choose {row} color",
    placeholders: ["row"],
  },
  {
    key: "settings.appearance.rowHexValue",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: {row} hex value",
    placeholders: ["row"],
  },
  {
    key: "settings.cli.codevalancheUpdateIsStagedRestartCodevalancheToReplace",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Codevalanche {update} is staged. Restart Codevalanche to replace the bundled Codex CLI.",
    placeholders: ["update"],
  },
  {
    key: "settings.cli.reChecking",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Re-checking…",
  },
  {
    key: "settings.cli.updating",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Updating…",
  },
  {
    key: "settings.cli.validating",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Validating…",
  },
  {
    key: "settings.common.couldNotRenderTheImage",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProfileShareDialog.tsx: Could not render the image.",
  },
  {
    key: "settings.common.pasteAKeyBeforeSaving",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: Paste a key before saving.",
  },
  {
    key: "settings.common.resetArialabel",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Reset {ariaLabel}",
    placeholders: ["ariaLabel"],
  },
  {
    key: "settings.common.resetRow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx, app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Reset {row}",
    placeholders: ["row"],
  },
  {
    key: "settings.common.resetRowColor",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Reset {row} color",
    placeholders: ["row"],
  },
  {
    key: "settings.common.settingsStorageIsNotWritableYet",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Settings storage is not writable yet.",
  },
  {
    key: "settings.dialog.authrequesterrorCodexExecutionWasDisabledInCodevalancheSettings",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: {authRequestError} Codex execution was disabled in Codevalanche Settings.",
    placeholders: ["authRequestError"],
  },
  {
    key: "settings.dialog.codexIsConnected",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Codex is connected.",
  },
  {
    key: "settings.dialog.codexIsEnabledInCodevalanche",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Codex is enabled in Codevalanche.",
  },
  {
    key: "settings.dialog.codexSignedOutAndDisabledInCodevalancheSettings",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Codex signed out and disabled in Codevalanche Settings.",
  },
  {
    key: "settings.dialog.codexDeviceInstructions",
    description: "Temporary Codex sign-in instructions with the official device address and one-time code.",
    placeholders: ["url", "code"],
  },
  {
    key: "settings.dialog.codexSignInIsStillPendingTheProvider",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Codex sign-in is still pending. The provider remains unchanged.",
  },
  {
    key: "settings.dialog.codexSignOutCompletedButCodevalancheCouldNot",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Codex sign-out completed, but Codevalanche could not confirm that the provider was disabled.",
  },
  {
    key: "settings.dialog.codexStatusRefreshedYourProviderSettingWasNot",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Codex status refreshed. Your provider setting was not changed.",
  },
  {
    key: "settings.import.codevalancheCouldNotReadTheImportStatus",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Codevalanche could not read the import status.",
  },
  {
    key: "settings.import.codevalancheCouldNotReadWhichAppsCanBe",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Codevalanche could not read which apps can be imported.",
  },
  {
    key: "settings.import.codevalancheCouldNotUpdateBackgroundSync",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Codevalanche could not update background sync.",
  },
  {
    key: "settings.import.noConversationsFound",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts: No conversations found",
  },
  {
    key: "settings.import.noDetectedAppsHadAnythingToImport",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: No detected apps had anything to import.",
  },
  {
    key: "settings.localModels.anotherProgramIsUsingLocalAiSPort",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts: Another program is using Local AI's port on this PC. Close other Codevalanche windows or development servers, then try again.",
  },
  {
    key: "settings.localModels.baseAboutMissingbytesGbMoreNeeded",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts: {base} About {missingBytes} GB more needed.",
    placeholders: ["base","missingBytes"],
  },
  {
    key: "settings.localModels.notEnoughDiskSpacePartialKept",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts: Not enough disk space. What downloaded so far is kept — free some space and the download resumes from where it stopped.",
  },
  {
    key: "settings.localModels.desktopSettingsCouldnTBeReadSoNothing",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts: Desktop settings couldn't be read, so nothing was changed. Restart Codevalanche and try again.",
  },
  {
    key: "settings.localModels.downloadInterruptedNoConnectionItResumesWhenYou",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts: Download interrupted — no connection. It resumes when you retry.",
  },
  {
    key: "settings.localModels.localAiCouldnTStartOnThisPc",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts: Local AI couldn't start on this PC. Restart Codevalanche; if this keeps happening, reinstall it. Your models and downloads are untouched.",
  },
  {
    key: "settings.localModels.moreOptionsForModel",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiModelRow.tsx: More options for {model}",
    placeholders: ["model"],
  },
  {
    key: "settings.localModels.reclaimedSizebytesOfDiskSpace",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Reclaimed {sizeBytes} of disk space.",
    placeholders: ["sizeBytes"],
  },
  {
    key: "settings.navigation.activesectionlabelSettings",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: {activeSectionLabel} settings",
    placeholders: ["activeSectionLabel"],
  },
  {
    key: "settings.navigation.needsPermission",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts: Needs permission",
  },
  {
    key: "settings.navigation.notInstalled",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts: Not installed",
  },
  {
    key: "settings.navigation.ready",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts: Ready",
  },
  {
    key: "settings.navigation.sessionStale",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts: Session stale",
  },
  {
    key: "settings.navigation.unknown",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts: Unknown",
  },
  {
    key: "settings.power.windowsPowerSettingsCouldNotBeOpenedOpenerror",
    description: "Power settings failed to open: manual recovery step and stable support code; native errors are never interpolated.",
  },
  {
    key: "settings.profile.stillCountingTolowercase",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx: Still counting {toLowerCase}",
    placeholders: ["toLowerCase"],
  },
  {
    key: "settings.profile.useCodevalancheAvatarColor",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx: Use {codevalanche} avatar color",
    placeholders: ["codevalanche"],
  },
  {
    key: "settings.profileShare.codevalancheActivityCardForDisplayname",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProfileShareDialog.tsx: Codevalanche activity card for {displayName}",
    placeholders: ["displayName"],
  },
  {
    key: "settings.providers.approachingLimit",
    description: "Settings UI copy used in app/studio/settings/_components/anthropicUsageCardModel.ts: Approaching limit",
  },
  {
    key: "settings.providers.claudeSignInIsStillPendingTheProvider",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx: Claude sign-in is still pending. The provider remains disabled until authentication is verified.",
  },
  {
    key: "settings.providers.claudeSignOutStatusCouldNotBeVerified",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx: Claude sign-out status could not be verified.",
  },
  {
    key: "settings.providers.couldNotOpenTheOfficialProviderSiteError",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProviderOfficialAction.tsx: Could not open the official provider site ({error}).",
    placeholders: ["error"],
  },
  {
    key: "settings.providers.couldNotSaveTheKeyTryAgain",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: Could not save the key. Try again.",
  },
  {
    key: "settings.providers.dragToReorderFamily",
    description: "Settings UI copy used in app/studio/settings/_components/AiProviderFamiliesSection.tsx: Drag to reorder {family}",
    placeholders: ["family"],
  },
  {
    key: "settings.providers.keySaveWasBlockedTheRequestDidNot",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: Key save was blocked: the request did not come from the Codevalanche window.",
  },
  {
    key: "settings.providers.rateLimited",
    description: "Settings UI copy used in app/studio/settings/_components/anthropicUsageCardModel.ts: Rate limited",
  },
  {
    key: "settings.providers.reasonClaudeExecutionIsDisabledInCodevalancheSettings",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx: {reason} Claude execution is disabled in Codevalanche Settings.",
    placeholders: ["reason"],
  },
  {
    key: "settings.providers.removeTheEncryptedProviderKeyFromThisDevice",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: Remove the encrypted {provider} key from this device?",
    placeholders: ["provider"],
  },
  {
    key: "settings.providers.reorderFamily",
    description: "Settings UI copy used in app/studio/settings/_components/AiProviderFamiliesSection.tsx: Reorder {family}",
    placeholders: ["family"],
  },
  {
    key: "settings.providers.theEncryptedProviderKeyWillBeRemovedAnd",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: The encrypted {provider} key will be removed and Codevalanche will reload its AI runtime. A separate key supplied by the launch environment or env file is not removed here.",
    placeholders: ["provider"],
  },
  {
    key: "settings.providers.theKeyWasEncryptedAndSavedButCodevalanche",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: The key was encrypted and saved, but Codevalanche could not reload its AI runtime. Restart Codevalanche before using this provider.",
  },
  {
    key: "settings.providers.thisProviderDoesNotAcceptPastedKeys",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx: This provider does not accept pasted keys.",
  },
  {
    key: "settings.providers.withinLimit",
    description: "Settings UI copy used in app/studio/settings/_components/anthropicUsageCardModel.ts: Within limit",
  },
  {
    key: "settings.restore.codevalancheCouldNotApplyTheReviewedResetPlan",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Codevalanche could not apply the reviewed reset plan.",
  },
  {
    key: "settings.restore.codevalancheCouldNotRequestAResetPreviewFrom",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: Codevalanche could not request a reset preview from the native reset host.",
  },
  {
    key: "settings.restore.codevalancheRefusedThisRestoreBecauseItWouldHave",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsSection.tsx: Codevalanche refused this restore because it would have changed something this section does not own: {join}.",
    placeholders: ["join"],
  },
  {
    key: "settings.restore.theNativeSafeResetBridgeIsUnavailable",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx: The native safe reset bridge is unavailable.",
  },
  {
    key: "settings.shortcuts.alreadyUsedByJoin",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Already used by {join}.",
    placeholders: ["join"],
  },
  {
    key: "settings.shortcuts.conditionForRow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Condition for {row}",
    placeholders: ["row"],
  },
  {
    key: "settings.shortcuts.editRow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: Edit {row}",
    placeholders: ["row"],
  },
  {
    key: "settings.shortcuts.newShortcutForRow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx: New shortcut for {row}",
    placeholders: ["row"],
  },
  {
    key: "settings.surface.chooseAnImageUnder750Kb",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Choose an image under 750 KB.",
  },
  {
    key: "settings.surface.chooseAPngJpgWebpOrGifImage",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Choose a PNG, JPG, WebP, or GIF image.",
  },
  {
    key: "settings.surface.codevalancheAccountServiceIsUnavailableRightNowGuest",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Codevalanche account service is unavailable right now. Guest mode remains active.",
  },
  {
    key: "settings.surface.couldNotReadThatImage",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Could not read that image.",
  },
  {
    key: "settings.terminal.integratedshellNotInstalled",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection.tsx: {integratedShell} (not installed)",
    placeholders: ["integratedShell"],
  },
  {
    key: "settings.voice.codevalancheSSpeechEngineServiceAnsweredStatus",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Codevalanche's speech-engine service answered {status}.",
    placeholders: ["status"],
  },
  {
    key: "settings.voice.codevalancheSSpeechEngineServiceIsNotAvailable",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Codevalanche's speech-engine service is not available in this build, so engines cannot be installed from here.",
  },
  {
    key: "settings.voice.couldNotReachCodevalancheSSpeechEngineService",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Could not reach Codevalanche's speech-engine service on this machine.",
  },
  {
    key: "settings.voice.downloadingTheSpeechEngineKeepCodevalancheOpenUntil",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Downloading the speech engine. Keep Codevalanche open until it finishes.",
  },
  {
    key: "settings.voice.removeRow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Remove {row}",
    placeholders: ["row"],
  },
  {
    key: "settings.voice.removeVariant",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Remove {variant}",
    placeholders: ["variant"],
  },
] as const
