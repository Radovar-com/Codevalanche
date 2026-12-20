import { IMPORT_DISCOVERY_LOCALE_KEYS } from "./importDiscovery.ts"

export const SETTINGS_GENERAL_CONNECTIONS_AND_IMPORT_LOCALE_KEYS = [
  { key: "settings.voice.engineError.E03", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E04", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E05", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E06", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E07", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E08", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E09", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E10", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E11", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E12", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E13", description: "Speech engine structured refusal: explicit cause, remedy and stable support code." },
  { key: "settings.voice.engineError.E01", description: "Speech engine failure: owned remedy and stable support code." },
  { key: "settings.voice.engineError.E02", description: "Speech engine failure: owned remedy and stable support code." },
  { key: "settings.voice.engineError.E99", description: "Speech engine failure: owned remedy and stable support code." },
  { key: "settings.shortcuts.commands.open-shortcuts.label", description: "Open keyboard shortcuts." },
  { key: "settings.shortcuts.commands.open-shortcuts.description", description: "Search, customize and restore keyboard shortcuts." },
  { key: "settings.appearance.comfort.textScale.label", description: "Visual comfort: textScale.label" },
  { key: "settings.appearance.comfort.textScale.description", description: "Visual comfort: textScale.description" },
  { key: "settings.appearance.comfort.reduceMotion.label", description: "Visual comfort: reduceMotion.label" },
  { key: "settings.appearance.comfort.reduceMotion.description", description: "Visual comfort: reduceMotion.description" },
  { key: "settings.appearance.newBar.label", description: "Switch for the new one-row top bar" },
  { key: "settings.appearance.newBar.description", description: "What the new top bar is and how to go back" },
  { key: "settings.appearance.screenReader.label", description: "Row title: how much the screen reader is told about the open conversation" },
  { key: "settings.appearance.screenReader.description", description: "Explains the screen reader row; approvals, questions and errors are always read" },
  { key: "settings.appearance.screenReader.status", description: "Short option: only the conversation's status is read" },
  { key: "settings.appearance.screenReader.messages", description: "Short option: status and the agent's finished answers are read" },
  { key: "settings.appearance.screenReader.everything", description: "Short option: status, answers and each step are read" },
  { key: "settings.appearance.uiGallery.label", description: "Row that opens Vitrina, the gallery of shared UI pieces" },
  { key: "settings.appearance.uiGallery.description", description: "Explains that Vitrina shows every shared interface piece with its motion, for review before use" },
  { key: "settings.appearance.uiGallery.open", description: "Short button label that opens the Vitrina gallery page" },

  { key: "settings.navigation.group.app", description: "Settings sidebar group heading: core app preferences (General, Appearance, Shortcuts, Usage)." },
  { key: "settings.navigation.group.aiTools", description: "Settings sidebar group heading: AI providers, voice, and agent tools/plugins." },
  { key: "settings.navigation.group.workspaceSystem", description: "Settings sidebar group heading: Workspace, Data & Storage, Help & About." },
  { key: "settings.navigation.shortcutsShort", description: "Short Settings sidebar label for Keyboard shortcuts." },
  { key: "settings.navigation.usageAndStats", description: "Settings sidebar label for local activity heatmap, streaks, and AI usage stats (formerly Profile)." },
  { key: "settings.navigation.toolsAndPlugins", description: "Settings sidebar label combining Plugins & MCP, Browser, and Computer use." },
  { key: "settings.navigation.workspaceHub", description: "Settings sidebar label combining Projects, Git & Terminal, and Recipes." },
  { key: "settings.navigation.dataAndStorage", description: "Settings sidebar label combining Archived chats, Storage & Cleanup, and Import." },
  { key: "settings.navigation.helpAndAbout", description: "Settings sidebar label combining About & Updates, Setup guide, and Help & Diagnostics." },
  { key: "settings.navigation.tab.systemAndActivity", description: "Segmented tab label inside General for Activity panel defaults and desktop Power settings." },
  { key: "settings.navigation.tab.themeAndLayout", description: "Segmented tab label inside Appearance for Theme, fonts, and layout settings." },
  { key: "settings.navigation.tab.pluginsAndMcp", description: "Segmented tab label inside Tools & Plugins for Plugins, MCP servers, and connected services." },
  { key: "settings.navigation.tab.gitAndTerminal", description: "Segmented tab label inside Workspace for Diffs, Git defaults, and integrated terminal shell." },
  { key: "settings.navigation.tab.archivedAndStorage", description: "Segmented tab label inside Data & Storage for Archived chats, Storage, and Disk cleanup." },
  { key: "settings.navigation.tab.aboutAndUpdates", description: "Segmented tab label inside Help & About for Version, Updates, Legal, and Safe Reset." },
  { key: "settings.navigation.tab.helpAndDiagnostics", description: "Segmented tab label inside Help & About for Export diagnostic logs and Provide feedback." },
  { key: "settings.prediction.label", description: "Next message suggestion preference." },
  { key: "settings.prediction.description", description: "Explains local-only predictions and rule fallback." },
  { key: "settings.terminal.title", description: "Optional terminal command: title." },
  { key: "settings.terminal.add", description: "Optional terminal command: add." },
  { key: "settings.terminal.remove", description: "Optional terminal command: remove." },
  { key: "settings.terminal.hint", description: "Optional terminal command: hint." },
  { key: "settings.terminal.installed", description: "Optional terminal command: installed." },
  { key: "settings.terminal.busy", description: "Optional terminal command: busy." },
  { key: "settings.terminal.failed", description: "Optional terminal command: failed." },
  { key: "settings.transcriptDensity.title", description: "Transcript density preference (§5b.3): switch label to always expand activity." },
  { key: "settings.transcriptDensity.description", description: "Transcript density preference: what Compact (off) and always expanded (on) do." },

  { key: "settings.conversations.naming", description: "How conversations are named" },
  { key: "settings.conversations.namingHint", description: "Guides new AI-generated titles in Claude Code. Existing names stay as they are." },
  { key: "settings.conversations.namingExample", description: "Placeholder example for the short instruction controlling newly generated conversation titles. Translate the example language to the reader’s language." },
  { key: "errors.localModels.diskFull", description: "Local model download: free disk space before retrying; verified partial is preserved." },
  { key: "errors.localModels.failed", description: "Application error: localModels.failed" },
  { key: "errors.localModels.invalid", description: "Application error: localModels.invalid" },
  { key: "errors.localModels.busy", description: "Application error: localModels.busy" },
  { key: "errors.localModels.downloadInProgress", description: "Application error when a model is removed while its download runs (model_download_in_progress, lib/desktop/codevalancheDesktopLocalAiErrors.ts): A download is running for this model. Pause or cancel it first, then remove the model." },
  { key: "errors.localModels.unavailable", description: "Application error: localModels.unavailable" },
  { key: "errors.localModels.corrupt", description: "Application error: localModels.corrupt" },
  { key: "errors.limits.exceeded", description: "Application error: limits.exceeded" },
  { key: "errors.limits.failed", description: "Application error: limits.failed" },
  { key: "errors.updates.failed", description: "Application error: updates.failed" },
  { key: "errors.updates.unavailable", description: "Application error: updates.unavailable" },
  { key: "errors.updates.invalid", description: "Application error: updates.invalid" },
  { key: "errors.updates.busy", description: "Application error: updates.busy" },
  { key: "errors.updates.trust", description: "Application error: updates.trust" },
  // Translations (sol/traduceri-17-limbi)
  { key: "settings.localModels.modelSettings.temperature", description: "Local model creativity control for the existing numeric temperature parameter." },
  { key: "settings.localModels.modelSettings.topK", description: "Local model limit on the number of candidate next words, using the existing top_k parameter." },
  { key: "settings.localModels.modelSettings.topP", description: "Local model cumulative probability coverage for the existing top_p parameter." },
  { key: "settings.localModels.modelSettings.minP", description: "Local model minimum relative probability for the existing min_p parameter." },
  { key: "settings.localModels.modelSettings.repeatPenalty", description: "Local model repetition avoidance label for the existing repeat_penalty parameter." },
  { key: "settings.import.syncInterrupted", description: "Import sync: enabled background watcher has failed and needs recovery." },
  { key: "settings.import.retrySync", description: "Import sync: explicitly retry failed watchers without dropping import history." },
  { key: "settings.cli.harness.check", description: "Installed CLIs header action: detects the installed CLIs again and checks for their updates in one click." },
  { key: "settings.cli.autoUpdate.label", description: "CLI section: the automatic CLI update preference (Codex, Gemini CLI, Kimi)." },
  { key: "settings.cli.autoUpdate.description", description: "CLI section: one short, calm line naming only the CLIs the app itself updates in the background while idle (today only Codex)." },
  { key: "settings.cli.autoUpdate.updatedTo", description: "CLI row: quiet note that this session's automatic update installed the running version.", placeholders: ["version"] },
  { key: "settings.cli.harness.inUse", description: "CLI harness recommendations: inUse.", placeholders: ["label"] },
  { key: "settings.cli.harness.manifestUnavailable", description: "CLI harness recommendations: manifestUnavailable." },
  { key: "settings.favorites.title", description: "Title of favorite models inside AI Providers." },
  { key: "settings.favorites.count", description: "Used favorite slots.", placeholders: ["count", "max"] },
  { key: "settings.favorites.loading", description: "Favorite preference is still loading." },
  { key: "settings.favorites.choose", description: "Accessible name of the direct favorite picker." },
  { key: "settings.favorites.search", description: "Search favorite model candidates." },
  { key: "settings.favorites.noModels", description: "Favorite model search has no matches." },
  { key: "settings.favorites.add", description: "Single add slot for a favorite model." },
  { key: "settings.favorites.first", description: "Empty favorite inventory add slot." },
  { key: "settings.favorites.replace", description: "Replace the favorite model in a stable slot.", placeholders: ["model"] },
  { key: "settings.favorites.remove", description: "Remove a favorite model.", placeholders: ["model"] },
  { key: "settings.favorites.reorder", description: "Favorite model reorder handle.", placeholders: ["model"] },
  { key: "settings.favorites.reorderHint", description: "Accessible drag and keyboard reorder instructions." },
  { key: "settings.favorites.removed", description: "Confirmed favorite removal." },
  { key: "settings.favorites.undo", description: "Undo the current favorite field operation." },
  { key: "settings.favorites.reordered", description: "Confirmed favorite reorder." },
  { key: "settings.favorites.unavailable", description: "Saved target is unavailable in native authority." },
  { key: "settings.favorites.saveFailed", description: "Favorite save refused; displayed saved preference remains unchanged." },
  { key: "settings.favorites.undoUnavailable", description: "Undo refused because newer favorite edits leave no room or already contain the target." },
  { key: "common.close", description: "Accessible name of the shared dialog close action." },
  { key: "common.clearSearch", description: "Accessible name of the shared search clear action." },
  { key: "settings.feedback.sendFeedback", description: "Settings feedback submission and analytics UI: Send feedback" },
  { key: "settings.feedback.sendToCodevalanche", description: "Settings feedback submission and analytics UI: Send feedback to Codevalanche" },
  { key: "settings.feedback.sendPrivacy", description: "Settings feedback submission and analytics UI: Sends the description above, feedback category and this app surface. Technical reports stay local. This submission is anonymous; desktop credentials are not shared." },
  { key: "settings.feedback.sendUnavailable", description: "Settings feedback submission and analytics UI: Feedback sending is not configured in this build. You can prepare, copy or save a local report." },
  { key: "settings.feedback.contextRetryable", description: "Temporary account-context read failure; retry preserves the reviewed feedback draft." },
  { key: "settings.feedback.contextSignInRequired", description: "Authentication refusal while preparing account feedback; local reports remain available." },
  { key: "settings.feedback.sendConsent", description: "Settings feedback submission and analytics UI: I reviewed the description, including any prefilled diagnostics, and want to send this text." },
  { key: "settings.feedback.sending", description: "Settings feedback submission and analytics UI: Sending\u2026" },
  { key: "settings.feedback.submit", description: "Settings feedback submission and analytics UI: Submit feedback" },
  { key: "settings.feedback.received", description: "Settings feedback submission and analytics UI: Feedback received. Reference: {id}", placeholders: ["id"] },
  { key: "settings.feedback.usageAnalytics", description: "Settings feedback: accessible name of the section that holds the single opt-in switch: Usage statistics and error reports" },
  { key: "settings.feedback.shareAnalytics", description: "Settings feedback: the single opt-in switch for usage statistics and error reports (Maintainer, 8 Nov 2026): Help improve the app" },
  { key: "settings.feedback.analyticsSaveFailed", description: "Settings feedback submission and analytics UI: Could not save your analytics preference. Analytics remains off." },
  { key: "settings.feedback.analyticsPrivacy", description: "Settings feedback: what the single switch sends and never sends (usage statistics + anonymous error reports with fixed fields)." },
  { key: "settings.feedback.lastReport", description: "Settings feedback, under the single switch: shows the exact last error report sent from this computer: See the last report sent" },
  { key: "settings.feedback.lastReportNone", description: "Settings feedback: shown when no error report was sent yet: No report has been sent yet." },
  { key: "settings.feedback.clearReports", description: "Settings feedback: deletes the error reports still waiting on this computer: Delete reports not sent yet" },
  { key: "settings.feedback.reportsCleared", description: "Settings feedback: confirmation after deleting waiting error reports: The reports waiting to be sent were deleted." },

  {
    key: "common.back",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Back",
  },
  {
    key: "common.cancel",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx, app/studio/settings/_components/CodevalancheDesktopLocalAiModelRow.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx, app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx, app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx, app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Cancel",
  },
  {
    key: "common.checking",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts, app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx, app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Checking…",
  },
  {
    key: "common.copy",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Copy",
  },
  {
    key: "common.disconnect",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx, app/studio/settings/_components/CodexConnectionRow.tsx: Disconnect",
  },
  {
    key: "common.edit",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx, app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx: Edit",
  },
  {
    key: "common.import",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx, app/studio/settings/_components/CodevalancheDesktopImportSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Import",
  },
  {
    key: "common.loading",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Loading",
  },
  {
    key: "common.recommended",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Recommended",
  },
  {
    key: "common.refresh",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx, app/studio/settings/_components/CodexConnectionRow.tsx: Refresh",
  },
  {
    key: "common.remove",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx, app/studio/settings/_components/ApiKeysSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx, app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx, app/studio/settings/_components/CodexConnectionRow.tsx, app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts, app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx: Remove",
  },
  {
    key: "common.retry",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiModelRow.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx: Retry",
  },
  {
    key: "common.save",
    description: "Settings UI copy used in app/studio/settings/_components/ApiKeysSection.tsx, app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx, app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx: Save",
  },
  {
    key: "common.share",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx: Share",
  },
  {
    key: "common.signIn",
    description: "Settings UI copy used in app/studio/settings/_components/AnthropicUnifiedCard.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx, app/studio/settings/_components/CodexConnectionRow.tsx: Sign in",
  },
  {
    key: "settings.about.backToAbout",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Back to About",
  },
  {
    key: "settings.about.current",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: · Current",
  },
  {
    key: "settings.about.gotIt",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Got it",
  },
  {
    key: "settings.about.installerLaunchFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Installer launch failed",
  },
  {
    key: "settings.about.installerLaunchRefused",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Installer launch refused",
  },
  {
    key: "settings.about.loadingReleaseHistory",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Loading release history…",
  },
  {
    key: "settings.about.noDetailedNotesWereAuthoredForThisRelease",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: No detailed notes were authored for this release.",
  },
  {
    key: "settings.about.noInstallerLaunchHasBeenAuditedYet",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: No installer launch has been audited yet.",
  },
  {
    key: "settings.about.noReleaseNotesAreAvailableYet",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: No release notes are available yet.",
  },
  {
    key: "settings.about.noUpdateLaunchAuditIsAvailableForThis",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: No update launch audit is available for this profile.",
  },
  {
    key: "settings.about.revisitTheSameNotesCodevalancheShowsAfterAn",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Revisit the same notes Codevalanche shows after an update.",
  },
  {
    key: "settings.about.theUpdateAuditChainFailedVerificationCodevalancheWill",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: The update history could not be checked, so Codevalanche is not showing it.",
  },
  {
    key: "settings.about.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: About",
  },
  {
    key: "settings.about.updateActivity",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Update activity",
  },
  {
    key: "settings.about.updateCount",
    description: "Settings › About › release history row: how many changes a release's notes list, e.g. '3 updates'.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.about.verifiedInstallerLaunchAuthorized",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Verified installer launch authorized",
  },
  {
    key: "settings.about.version",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Version",
  },
  {
    key: "settings.appearance.active",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Active",
  },
  {
    key: "settings.appearance.app",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: App",
  },
  {
    key: "settings.appearance.codevalancheCouldNotChangeTheIconSoIt",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Codevalanche could not confirm the icon change. Check the icon and try again.",
  },
  {
    key: "settings.appearance.darkTheme",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Dark theme",
  },
  {
    key: "settings.appearance.defaultCodeFont",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Default (code font)",
  },
  {
    key: "settings.appearance.lightTheme",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Light theme",
  },
  {
    key: "settings.appearance.modified",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Modified",
  },
  {
    key: "settings.appearance.systemDefault",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: System default",
  },
  {
    key: "settings.appearance.theme",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Theme",
  },
  {
    key: "settings.appearance.themePacks",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Theme packs",
  },
  {
    key: "settings.appearance.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Appearance",
  },
  {
    key: "settings.appearance.typographyAndSpacing",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx: Typography and spacing",
  },
  {
    key: "settings.cli.checkingInstalledCommandLineTools",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Checking installed command-line tools…",
  },
  {
    key: "settings.cli.installAction",
    description: "Settings CLI install button: Install {label}",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.updateAction",
    description: "Settings CLI update button: Update {label}",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.installedClis",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Installed CLIs",
  },
  {
    key: "settings.cli.maintenanceProgress",
    description: "Settings accessibility label: {label} maintenance progress",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.openedTheOfficialZcodeConnectionStepsSignIn",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Opened the official ZCode connection steps. Sign in to Z.ai Coding Plan inside ZCode, then re-check this inventory.",
  },
  {
    key: "settings.cli.openedTheOfficialZcodeInstallGuideAfterInstallation",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Opened the official ZCode install guide. After installation and sign-in, re-check this inventory.",
  },
  {
    key: "settings.cli.openZcodeInstallGuide",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Open ZCode install guide",
  },
  {
    key: "settings.cli.openZcodeSignInSteps",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Open ZCode sign-in steps",
  },
  {
    key: "settings.cli.updateAvailable",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Update available",
  },
  { key: "settings.cli.updateOrigin.appRelease", description: "Update source for the Codex executable bundled with the Codevalanche app." },
  { key: "settings.cli.updateOrigin.codexFeed", description: "Update source when an eligible Codex runtime upgrade comes from the signed feed." },
  { key: "settings.cli.updateOrigin.codexRelease", description: "Update source for an independently installed official Codex release." },
  { key: "settings.cli.updateOrigin.claudeNative", description: "Update source for Claude Code when its own native updater owns the installation." },
  {
    key: "settings.cli.updateDidNotComplete",
    description: "Settings CLI maintenance notice after a CLI update failed: {label} update did not complete. {reason} — {reason} is one full settings.cli.failure.* sentence. The raw error code is never shown here.",
    placeholders: ["label", "reason"],
  },
  {
    key: "settings.cli.updateStagedRestartCodevalancheToUseTheBundled",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx: Update staged. Restart Codevalanche to use the bundled CLI update.",
  },
  {
    key: "settings.common.automaticallyContinueNonCriticalQuestions",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Automatically continue non-critical questions",
  },
  {
    key: "settings.common.backToStudio",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Back to studio",
  },
  {
    key: "settings.common.composer",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Composer",
  },
  {
    key: "settings.common.general",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: General",
  },
  {
    key: "settings.common.importing",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Importing…",
  },
  {
    key: "settings.common.installed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiModelRow.tsx, app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Installed",
  },
  {
    key: "settings.common.keepImportsInSync",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Keep imports in sync",
  },
  {
    key: "settings.common.loadingProfileActivity",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx: Loading Profile activity",
  },
  {
    key: "settings.common.notifications",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Notifications",
  },
  {
    key: "settings.common.pause",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiModelRow.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx: Pause",
  },
  {
    key: "settings.common.queued",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx, app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Queued",
  },
  {
    key: "settings.common.releaseHistory",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Release history",
  },
  {
    key: "settings.common.removeAvatarPhoto",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Remove avatar photo",
  },
  {
    key: "settings.common.restoreDefaults",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx: Restore defaults",
  },
  {
    key: "settings.common.resume",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiModelRow.tsx: Resume",
  },
  {
    key: "settings.common.resumeDownload",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts: Resume download",
  },
  {
    key: "settings.common.searchSettings",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Search settings",
  },
  {
    key: "settings.common.setupGuide",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx, app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx: Setup Guide",
  },
  {
    key: "settings.common.signedInDisabled",
    description: "Settings UI copy used in app/studio/_components/codevalancheDesktopSettingsPanelModel.ts, app/studio/settings/_components/aiProviderConnectionPresentation.ts: Signed in · disabled",
  },
  {
    key: "settings.common.sourceControl",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts: Git (the page formerly called Source Control; the same word in every language)",
  },
  {
    key: "settings.common.terminal",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Terminal",
  },
  {
    key: "settings.common.uploadAvatarPhoto",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx: Upload avatar photo",
  },
  {
    key: "settings.common.viewReleaseHistory",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: View release history",
  },
  {
    key: "settings.common.waitBeforeContinuing",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx: Wait before continuing",
  },
  {
    key: "settings.common.whatSNewInCodevalanche",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx, app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx: What's new in Codevalanche",
  },
  {
    key: "settings.whatsNew.newVersion",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopWhatsNewCard.tsx: the small label over the after-update card, New · v1.0.1",
    placeholders: ["version"],
  },
  {
    key: "settings.whatsNew.findOut",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopWhatsNewCard.tsx: the card's link that opens the full What's new window",
  },
  {
    key: "settings.whatsNew.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopWhatsNewCard.tsx: title of the What's new window shown after an update",
  },
  {
    key: "settings.connections.addADevice",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Add a device",
  },
  {
    key: "settings.connections.addDevice",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Add device",
  },
  {
    key: "settings.connections.authorizedDeviceAccess",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Authorized device access",
  },
  {
    key: "settings.connections.copied",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Copied",
  },
  {
    key: "settings.connections.copyPairingLink",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Copy pairing link",
  },
  {
    key: "settings.connections.devicesThatCanControlThisPc",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Devices that can control this PC",
  },
  {
    key: "settings.connections.ifCodevalancheMobileIsNotInstalledTheConfigured",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: If Codevalanche Mobile is not installed, the configured universal-link website can provide an install fallback.",
  },
  {
    key: "settings.connections.lastSeen",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Last seen",
  },
  {
    key: "settings.connections.mobileBridgeUnavailable",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Phone connection unavailable",
  },
  {
    key: "settings.connections.pairedDevices",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Paired devices",
  },
  {
    key: "settings.connections.qrPreviewUnavailableUseThePairingLinkInstead",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: QR preview unavailable. Use the pairing link instead.",
  },
  {
    key: "settings.connections.revokeAccess",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Revoke access",
  },
  {
    key: "settings.connections.scanThisOneTimeQrCodeWithCodevalanche",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Scan this one-time QR code with Codevalanche on your phone",
  },
  {
    key: "settings.connections.scanToAddThisDeviceToCodevalanche",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Scan to add this device to Codevalanche",
  },
  {
    key: "settings.connections.thisLinkOpensTheInstalledCodevalancheMobileApp",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: This link opens the Codevalanche Mobile app if it is installed on your phone.",
  },
  {
    key: "settings.connections.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Connections",
  },
  {
    key: "settings.connections.validFor5MinutesAndOneUse",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Valid for 5 minutes and one use.",
  },
  {
    key: "settings.connections.working",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Working…",
  },
  {
    key: "settings.connections.bridgeStarting",
    description: "Connections Settings status while the mobile bridge is still coming up: The phone connection is starting…",
  },
  {
    key: "settings.connections.bridgeNotRunning",
    description: "Connections Settings status when the mobile bridge is stopped rather than broken: The phone connection is off, so no phone can connect.",
  },
  {
    key: "settings.connections.connectPhone",
    description: "Connections Settings primary button that turns phone access on for the first time: Connect your phone.",
  },
  {
    key: "settings.connections.turnOffAccess",
    description: "Connections Settings button that turns phone access back off while it is on: Turn off access.",
  },
  {
    key: "settings.connections.accessOffTitle",
    description: "Connections Settings heading shown while phone access has not been enabled: Phone access is off.",
  },
  {
    key: "settings.connections.accessOffBody",
    description: "Connections Settings explanation of what turning phone access on will do, shown before the user enables it.",
  },
  {
    key: "settings.connections.accessLocalNetworkOnly",
    description: "Connections Settings note that the phone connection works only on the same local network and never over the internet.",
  },
  {
    key: "settings.connections.accessThroughRelay",
    description: "Connections Settings note shown while the encrypted companion relay is connected: the phone can reach this computer from any network, and the relay cannot read the traffic.",
  },
  {
    key: "settings.connections.accessPreparing",
    description: "Connections Settings status while the secure connection is being prepared after the user enabled phone access.",
  },
  {
    key: "settings.connections.accessWaitingForPhone",
    description: "Connections Settings status once the connection is ready and no phone has paired yet.",
  },
  {
    key: "settings.connections.accessBlocked",
    description: "Connections Settings status when phone access is enabled but the connection could not start, for example a busy port or a refused permission.",
  },
  {
    key: "settings.connections.accessChangeFailed",
    description: "Connections Settings error shown when turning phone access on or off did not take effect.",
  },
  {
    key: "settings.connections.delegationUnavailable",
    description: "Connections Settings warning that the signed-in account has no delegated phone access, so protected actions from a phone will be refused.",
  },
  {
    key: "settings.connections.reachableAt",
    description: "Connections Settings secondary line listing the https addresses a phone uses to reach this computer.",
    placeholders: ["addresses"],
  },
  {
    key: "settings.connections.boundToThisComputerOnly",
    description: "Connections Settings caution when the bridge bound to loopback, which no phone on the network can reach.",
  },
  {
    key: "settings.connections.codeExpiresIn",
    description: "Live countdown beside an open pairing code, showing the minutes and seconds left before it expires.",
    placeholders: ["time"],
  },
  {
    key: "settings.connections.temporaryAccessEndsIn",
    description:
      "Connections Settings note while remote access is a trial the authority will end by itself: it says how long is left before it turns off unless a phone pairs.",
    placeholders: ["time"],
  },
  {
    key: "settings.connections.pairingCodeExpired",
    description: "Connections Settings note after an unused pairing code ran out and the card was dismissed.",
  },
  {
    key: "settings.connections.mobileBridgeNotInThisBuild",
    description: "Connections Settings empty state on a desktop build that carries no mobile bridge capability at all.",
  },
  {
    key: "settings.dialog.couldNotLoadDesktopSettings",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Could not load desktop settings.",
  },
  {
    key: "settings.dialog.couldNotRefreshDesktopSettings",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Could not refresh desktop settings.",
  },
  {
    key: "settings.dialog.couldNotUpdateCodexSignIn",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Could not update Codex sign-in.",
  },
  {
    key: "settings.dialog.settings",
    description: "Settings UI copy used in app/studio/_components/CodevalancheStudioSettingsDialog.tsx: Settings",
  },
  {
    key: "settings.feedback.feedbackType",
    description: "Settings UI copy used in app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx: Feedback Type",
  },
  {
    key: "settings.feedback.shortDescription",
    description: "Settings UI copy used in app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx: Short description",
  },
  {
    key: "settings.feedback.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx, app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx: Provide Feedback",
  },
  {
    key: "settings.general.account.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx, app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: User Account",
  },
  {
    key: "settings.import.autoSync",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts: Auto-sync",
  },
  {
    key: "settings.import.chatgptExportFilePath",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: ChatGPT export file path",
  },
  {
    key: "settings.import.chatgptExportFilePathPlaceholder",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Path to conversations.json",
  },
  {
    key: "settings.import.keepInSyncDescription",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: While Codevalanche is running, it syncs new conversations from Claude Code, Codex and Cursor, including changes made while it was closed.",
  },
  {
    key: "settings.import.manualLimit",
    description: "Manual history import in Settings. Manual import includes the last 100 text messages per conversation.",
  },
  {
    key: "settings.import.localData",
    description: "Import settings. Local data found",
  },
  ...IMPORT_DISCOVERY_LOCALE_KEYS,
  {
    key: "settings.import.checkHistory",
    description: "Import settings. Check history",
  },
  {
    key: "settings.import.checkingHistory",
    description: "Import settings. Checking…",
  },
  {
    key: "settings.import.detectedApps",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Detected apps",
  },
  {
    key: "settings.import.detectedAppsCouldNotBeListed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Detected apps could not be listed.",
  },
  {
    key: "settings.import.enterThePathToConversationsJsonOrThe",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts: Enter the path to conversations.json or the export .zip from ChatGPT.",
  },
  {
    key: "settings.import.exportYourDataFromChatgptSettingsThenPoint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Export your data from ChatGPT settings, then point Codevalanche at conversations.json or the export .zip.",
  },
  {
    key: "settings.import.importAll",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Import all",
  },
  {
    key: "settings.import.imported",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiImportedModelRow.tsx: Imported",
  },
  {
    key: "settings.import.importHistory",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: Import history",
  },
  {
    key: "settings.import.manual",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts: Manual",
  },
  {
    key: "settings.import.lastSynced",
    description: "Settings > Import source card: when this app's conversations were last synced. {relative} is an already localized relative time such as \"3 hours ago\" (may start with a capital letter).",
    placeholders: ["relative"],
  },
  {
    key: "settings.import.notDetectedOnThisPc",
    description: "Settings > Import source card state: the app is not installed or was not found on this computer.",
  },
  {
    key: "settings.import.unknownTime",
    description: "Settings > Import history row: the run's start time is missing or unreadable.",
  },
  {
    key: "settings.import.neverSynced",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts: Never synced",
  },
  {
    key: "settings.import.noImportableAppsWereFoundOnThisPc",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: No importable apps were found on this PC.",
  },
  {
    key: "settings.import.noImportsYet",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: No imports yet.",
  },
  {
    key: "settings.import.nothingNewToImport",
    description: "Settings UI copy used in app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts: Nothing new to import.",
  },
  {
    key: "settings.import.theChatgptExportCouldNotBeImported",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: The ChatGPT export could not be imported.",
  },
  {
    key: "settings.import.theImportDidNotRun",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopImportSection.tsx: The import did not run.",
  },
  {
    key: "settings.import.sourceUnavailable",
    description: "An app's archived conversations could not be read for import: reopen Import settings to retry, with a stable support code and no raw service reason.",
  },
] as const
