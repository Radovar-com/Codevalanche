export const SETTINGS_IMPORT_RESULTS_AND_APPEARANCE_LOCALE_KEYS = [
  { key: "settings.import.outcome.conversations", description: "Conversation count in an import result.", placeholders: ["count"], plural: true },
  { key: "settings.import.outcome.updated", description: "Updated-conversation count in an import result.", placeholders: ["count"], plural: true },
  { key: "settings.import.outcome.messages", description: "Message count in an import result.", placeholders: ["count"], plural: true },
  { key: "settings.import.outcome.withSkipped", description: "Import result followed by how many conversations in the file were skipped because they were empty or unreadable.", placeholders: ["message", "count"] },
  { key: "settings.import.outcome.complete", description: "Import result with imported conversations and messages.", placeholders: ["conversations", "messages"] },
  { key: "settings.import.outcome.completeWithUpdates", description: "Import result with imported and updated conversations plus messages.", placeholders: ["conversations", "updated", "messages"] },
  {
    key: "settings.providers.reorderAnnouncement",
    description: "Settings copy: {provider} moved to position {position} of {total}.",
    placeholders: ["provider","position","total"],
  },
  {
    key: "settings.providers.claudeActionFailed",
    description: "Settings copy: Claude {action} failed.",
    placeholders: ["action"],
  },
  {
    key: "settings.providers.pasteProviderApiKey",
    description: "Settings copy: Paste your {provider} API key",
    placeholders: ["provider"],
  },
  {
    key: "settings.about.importantReleaseNote",
    description: "Settings copy: Important release note: {note}",
    placeholders: ["note"],
  },
  {
    key: "settings.cli.openZCodeInstallFailed",
    description: "Settings CLI notice: the ZCode install guide could not be opened in the browser; {url} is the guide's address. The raw code is under Details.",
    placeholders: ["url"],
  },
  {
    key: "settings.cli.openZCodeConnectionFailed",
    description: "Settings CLI notice: the ZCode connection steps could not be opened in the browser; {url} is their address. The raw code is under Details.",
    placeholders: ["url"],
  },
  {
    key: "settings.cli.inventoryRefreshAfterUpdateFailed",
    description: "Settings CLI notice: an update of {label} succeeded, but the list of installed AI apps could not be read again, so it may still show the old version. Plain sentence; the raw code is under the notice's Details disclosure (lot C, C3).",
    placeholders: ["label"],
  },
  // Lot C — C3: CLI sign-in in the in-app terminal (Q21) and the copy that sent people to a terminal (R3 F8).
  {
    key: "settings.cli.remediation.sessionRejectedHere",
    description: "Settings › Installed CLIs row: {label}'s saved sign-in was refused, and the row has an in-app sign-in button whose label is {signIn} (common.signIn).",
    placeholders: ["label", "signIn"],
  },
  {
    key: "settings.cli.signInOpenedOutside",
    description: "Settings › Installed CLIs notice: the {label} sign-in could not use the in-app terminal and opened in a separate console window; the list checks the sign-in again when the person returns to Codevalanche.",
    placeholders: ["label"],
  },

  {
    key: "settings.cli.installSucceeded",
    description: "Settings copy: {label} installed at v{version}.",
    placeholders: ["label", "version"],
  },
  {
    key: "settings.cli.installFailed",
    description: "Settings CLI maintenance notice after a CLI install failed: {label} installation did not complete. {reason} — {reason} is one full settings.cli.failure.* sentence. The raw error code is never shown here.",
    placeholders: ["label", "reason"],
  },
  {
    key: "settings.cli.updateSucceeded",
    description: "Settings copy: {label} updated from v{before} to v{after}.",
    placeholders: ["label", "before", "after"],
  },
  {
    key: "settings.localModels.removed",
    description: "Settings copy: {model} was removed.",
    placeholders: ["model"],
  },
  {
    key: "settings.localModels.installingNotice",
    description: "Settings copy: Installing {model}. Large local models can take a while; keep Codevalanche open.",
    placeholders: ["model"],
  },
  {
    key: "settings.localModels.updatingNotice",
    description: "Settings copy: Updating {model}. Keep Codevalanche open while the download finishes.",
    placeholders: ["model"],
  },
  {
    key: "settings.localModels.resumingNotice",
    description: "Settings copy: Resuming {model}. Keep Codevalanche open while the download finishes.",
    placeholders: ["model"],
  },
  {
    key: "settings.voice.removeEngineDescription",
    description: "Settings copy: The downloaded model file is deleted from this machine. Dictation through this engine stops until you download it again.",
  },
  {
    key: "settings.profileShare.copyImage",
    description: "Profile share Settings copy: Copy activity image",
  },
  {
    key: "settings.profileShare.saveImage",
    description: "Profile share Settings copy: Save activity image as PNG",
  },
  {
    key: "settings.profileShare.shareOn",
    description: "Profile share Settings copy: Share activity on {platform}",
    placeholders: ["platform"],
  },
  {
    key: "power.section.title",
    description: "Settings projection copy: Performance & Power",
  },
  {
    key: "power.keepAwake.label",
    description: "Settings projection copy: Keep this PC awake during active tasks",
  },
  {
    key: "power.keepAwake.helper",
    description: "Settings projection copy: This prevents automatic idle sleep only while at least one task is running. Codevalanche releases the request the moment the last task finishes or Codevalanche closes. The screen may still turn off.",
  },
  {
    key: "power.keepAwake.unavailable",
    description: "Settings projection copy: This PC's power authority is unavailable, so Codevalanche cannot make this request. The setting stays off.",
  },
  {
    key: "power.keepAwake.unsupportedPlatform",
    description: "Settings projection copy: Keeping the PC awake during tasks is a Windows capability. Codevalanche will not pretend to hold it here.",
  },
  {
    key: "power.lid.label",
    description: "Settings projection copy: When the lid is closed",
  },
  {
    key: "power.lid.sleep",
    description: "Settings projection copy: Sleep — tasks will pause",
  },
  {
    key: "power.lid.doNothing",
    description: "Settings projection copy: Do nothing — tasks can continue",
  },
  {
    key: "power.lid.unreadable",
    description: "Settings projection copy: Could not be read",
  },
  {
    key: "power.openSettings.action",
    description: "Settings projection copy: Open Windows power settings",
  },
  {
    key: "power.interruption.title",
    description: "Settings projection copy: This PC slept while a task was running",
  },
  {
    key: "power.interruption.body",
    description: "Settings projection copy: Windows suspended this PC while {count} task(s) were running. Nothing ran while it was asleep. Codevalanche saved where each run had reached and reconciled it after wake — review it before assuming it finished.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.terminal.sectionTitle",
    description: "Settings projection copy: Terminal",
  },
  {
    key: "settings.terminal.integratedShellLabel",
    description: "Settings projection copy: Integrated terminal shell",
  },
  {
    key: "settings.terminal.integratedShellDescription",
    description: "Settings projection copy: Applies to new interactive terminal sessions. Only shells detected on this PC are listed.",
  },
  {
    key: "settings.terminal.integratedShellAuto",
    description: "Settings projection copy: Auto",
  },
  {
    key: "settings.terminal.integratedShellNoneDetected",
    description: "Settings projection copy: Codevalanche could not detect a supported shell on this PC, so it cannot offer a choice.",
  },
  {
    key: "settings.terminal.integratedShellPreferenceUnavailable",
    description: "Settings projection copy: The shell you chose is not installed on this PC anymore, so new sessions use Auto.",
  },
  {
    key: "settings.sourceControl.diffsGroupTitle",
    description: "Settings projection copy: Diffs (group title on the Git page)",
  },
  {
    key: "settings.sourceControl.ignoreWhitespaceLabel",
    description: "Settings projection copy: Ignore whitespace changes by default",
  },
  {
    key: "settings.sourceControl.ignoreWhitespaceDescription",
    description: "Settings projection copy: Hides changes that only alter spacing or indentation. Off by default, so a diff shows every byte that changed.",
  },
  {
    key: "settings.appearance.rows.mode.label",
    description: "Settings projection copy: Theme mode",
  },
  {
    key: "settings.appearance.rows.theme.label",
    description: "Settings projection copy: Theme",
  },
  {
    key: "settings.appearance.rows.theme.description",
    description: "Settings projection copy: Pick a palette to recolor the whole app, not just code.",
  },
  {
    key: "settings.appearance.rows.accent.label",
    description: "Settings projection copy: Accent",
  },
  {
    key: "settings.appearance.rows.accent.description",
    description: "Settings projection copy: Buttons, focus rings, and selection in this pack.",
  },
  {
    key: "settings.appearance.rows.surface.label",
    description: "Settings projection copy: Surface",
  },
  {
    key: "settings.appearance.rows.surface.description",
    description: "Settings projection copy: The page and panel background of this pack.",
  },
  {
    key: "settings.appearance.rows.ink.label",
    description: "Settings projection copy: Text",
  },
  {
    key: "settings.appearance.rows.ink.description",
    description: "Settings projection copy: Body text in this pack. Codevalanche checks that it stays readable on the surface.",
  },
  {
    key: "settings.appearance.rows.contrast.label",
    description: "Settings projection copy: Contrast",
  },
  {
    key: "settings.appearance.rows.contrast.description",
    description: "Settings projection copy: Border and secondary-text strength.",
  },
  {
    key: "settings.appearance.rows.uiFont.label",
    description: "Settings projection copy: Interface font",
  },
  {
    key: "settings.appearance.rows.codeFont.label",
    description: "Settings projection copy: Code font",
  },
  {
    key: "settings.appearance.rows.codeFont.description",
    description: "Settings projection copy: The font used for code, diffs, and the terminal.",
  },
  {
    key: "settings.appearance.rows.uiDensity.label",
    description: "Settings projection copy: UI density",
  },
  {
    key: "settings.appearance.rows.uiDensity.description",
    description: "Settings projection copy: Control spacing without changing font size.",
  },
  {
    key: "settings.appearance.rows.chatFontSize.label",
    description: "Settings projection copy: Base font size",
  },
  {
    key: "settings.appearance.rows.chatFontSize.description",
    description: "Settings projection copy: Adjust app text in pixels. Chat and interface typography scale proportionally.",
  },
  {
    key: "settings.appearance.rows.terminalFontSize.label",
    description: "Settings projection copy: Terminal font size",
  },
  {
    key: "settings.appearance.rows.terminalFontSize.description",
    description: "Settings projection copy: Adjust terminal text independently from the app and chat font size.",
  },
  {
    key: "settings.appearance.rows.nativeFontSmoothing.label",
    description: "Settings projection copy: Font smoothing",
  },
  {
    key: "settings.appearance.rows.nativeFontSmoothing.description",
    description: "Settings projection copy: Use macOS-style antialiasing for lighter, crisper text rendering on macOS.",
  },
  {
    key: "settings.appearance.rows.opaqueWindows.label",
    description: "Settings projection copy: Translucent sidebar",
  },
  {
    key: "settings.appearance.rows.opaqueWindows.description",
    description: "Settings projection copy: Use transparency for the sidebar where the platform provides a native vibrancy layer.",
  },
  {
    key: "settings.appearance.rows.appIcon.label",
    description: "Settings projection copy: App icon",
  },
  {
    key: "settings.appearance.rows.appIcon.description",
    description: "Settings projection copy: Choose the icon Codevalanche uses in the dock or taskbar.",
  },
  {
    key: "settings.appearance.rows.reset.label",
    description: "Settings projection copy: Reset this pack",
  },
  {
    key: "settings.appearance.rows.reset.description",
    description: "Settings projection copy: Return this pack to Codevalanche's defaults. The other pack is untouched.",
  },
  {
    key: "settings.appearance.rows.appIcon.disabledReason",
    description: "Settings projection copy: Available in the Codevalanche app, which owns the dock and taskbar tile.",
  },
  {
    key: "settings.appearance.rows.reset.disabledReason",
    description: "Settings projection copy: This pack is already at its defaults.",
  },
  {
    key: "settings.appearance.modes.light.label",
    description: "Settings projection copy: Light",
  },
  {
    key: "settings.appearance.modes.light.description",
    description: "Settings projection copy: Always use the light pack.",
  },
  {
    key: "settings.appearance.modes.dark.label",
    description: "Settings projection copy: Dark",
  },
  {
    key: "settings.appearance.modes.dark.description",
    description: "Settings projection copy: Always use the dark pack.",
  },
  {
    key: "settings.appearance.modes.system.label",
    description: "Settings projection copy: System",
  },
  {
    key: "settings.appearance.modes.system.description",
    description: "Settings projection copy: Follow the operating system and switch packs when it does.",
  },
  {
    key: "settings.appearance.density.compact",
    description: "Settings projection copy: Compact",
  },
  {
    key: "settings.appearance.density.comfortable",
    description: "Settings projection copy: Comfortable",
  },
  {
    key: "settings.appearance.density.spacious",
    description: "Settings projection copy: Spacious",
  },
  {
    key: "settings.appearance.font.default",
    description: "Settings projection copy: Codevalanche default",
  },
  {
    key: "settings.appearance.font.system",
    description: "Settings projection copy: System UI",
  },
  {
    key: "settings.appearance.rows.opaqueWindows.disabledReason",
    description: "Available in the macOS Codevalanche app, where a native vibrancy layer is present.",
  },
  {
    key: "settings.import.chatgptExport",
    description: "Settings copy: ChatGPT export",
  },
  {
    key: "settings.localModels.runtimeStatus.stopped",
    description: "Settings copy: Stopped",
  },
  {
    key: "settings.localModels.runtimeStatus.starting",
    description: "Settings copy: Starting…",
  },
  {
    key: "settings.localModels.runtimeStatus.ready",
    description: "Settings copy: Ready",
  },
  {
    key: "settings.localModels.runtimeStatus.busy",
    description: "Local model runtime status while the engine is answering a request.",
  },
  {
    key: "settings.localModels.runtimeStatus.stopping",
    description: "Settings copy: Stopping…",
  },
  {
    key: "settings.localModels.runtimeStatus.error",
    description: "Settings copy: Error",
  },
  {
    key: "settings.localModels.runtimeStatus.needsRecovery",
    description: "Settings copy: Needs recovery",
  },
  {
    key: "settings.restore.empty.removable",
    description: "Settings copy: No removable Codevalanche data was found.",
  },
  {
    key: "settings.restore.empty.preserved",
    description: "Settings copy: No additional registered paths were reported as preserved.",
  },
  {
    key: "settings.restore.empty.refused",
    description: "Settings copy: The native host reported no refused paths.",
  },
  {
    key: "settings.restore.reportSummary",
    description: "Settings copy: Removed: {removed}. Preserved: {preserved}. Refused: {refused}. Codevalanche will close after a completed reset.",
    placeholders: ["removed","preserved","refused"],
  },
  {
    key: "settings.restore.restAtNextStart",
    description: "Settings copy under a completed reset: what Codevalanche still uses is removed the next time it starts, before it opens.",
  },
  {
    key: "settings.restore.planChanged",
    description: "Settings copy above the reset button, when the list of what is deleted changed after the person confirmed it: the new list is already on screen and waits for a new confirmation.",
  },
  {
    key: "settings.restore.leftAfterReset",
    description: "One line in the Studio after a reset and a restart, and under a reset that stopped before it deleted anything: {files} are the names of files or folders that could not be deleted, usually because another program uses them.",
    placeholders: ["files"],
  },
  {
    key: "settings.voice.verifyingChecksum",
    description: "Settings copy: Verifying checksum",
  },
  {
    key: "settings.voice.status.unavailable",
    description: "Settings copy: Unavailable",
  },
  {
    key: "settings.voice.status.working",
    description: "Settings copy: Working",
  },
  {
    key: "settings.voice.status.failed",
    description: "Settings copy: Failed",
  },
  {
    key: "settings.voice.status.paused",
    description: "Settings copy: Paused",
  },
  {
    key: "settings.voice.status.notInstalled",
    description: "Settings copy: Not installed",
  },
  {
    key: "settings.voice.status.available",
    description: "Settings copy: Available",
  },
  {
    key: "settings.voice.status.notSupported",
    description: "Settings copy: Not supported",
  },
  {
    key: "settings.voice.status.notChecked",
    description: "Settings copy: Not checked",
  },
  {
    key: "settings.connections.pairedDeviceCount",
    description: "Count of paired companion devices.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.localModels.modelCount",
    description: "Count of local models in a producer group.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.voice.installedAt",
    description: "Surrounding copy for a localized speech-engine installation date.",
    placeholders: ["date"],
  },
  {
    key: "settings.voice.models.whisper-large-v3-turbo-q5.label",
    description: "Settings projection copy: Balanced",
  },
  {
    key: "settings.voice.models.whisper-large-v3-turbo-q5.summary",
    description: "Settings projection copy: The best speed-to-accuracy trade-off. Start here.",
  },
  {
    key: "settings.voice.models.whisper-large-v3-turbo-q5.languageNotes",
    description: "Settings projection copy: 99 languages. Romanian measured at 8.24% word-error rate for the large-v3 family (FLEURS, arXiv:2509.14128).",
  },
  {
    key: "settings.voice.models.whisper-large-v3-turbo-q5.speedNote",
    description: "Settings projection copy: Roughly 4–8× faster than the accuracy model on CPU.",
  },
  {
    key: "settings.voice.models.whisper-large-v3-q5.label",
    description: "Settings projection copy: Most accurate",
  },
  {
    key: "settings.voice.models.whisper-large-v3-q5.summary",
    description: "Settings projection copy: Slower, and worth it when the balanced model keeps missing words.",
  },
  {
    key: "settings.voice.models.whisper-large-v3-q5.languageNotes",
    description: "Settings projection copy: 99 languages. Romanian measured at 8.24% word-error rate (FLEURS, arXiv:2509.14128).",
  },
  {
    key: "settings.voice.models.whisper-large-v3-q5.speedNote",
    description: "Settings projection copy: Roughly 2–5× slower than real time on a mid-range CPU.",
  },
  {
    key: "settings.voice.models.whisper-small-q5.label",
    description: "Settings projection copy: Light",
  },
  {
    key: "settings.voice.models.whisper-small-q5.summary",
    description: "Settings projection copy: For older machines, or when disk space matters more than accuracy.",
  },
  {
    key: "settings.voice.models.whisper-small-q5.languageNotes",
    description: "Settings projection copy: 99 languages, noticeably weaker outside the best-resourced ones. No Codevalanche-verified Romanian measurement for this size.",
  },
  {
    key: "settings.voice.models.whisper-small-q5.speedNote",
    description: "Settings projection copy: Comfortably faster than real time on almost any machine.",
  },
  {
    key: "settings.voice.provider.openai.note",
    description: "Settings projection copy: Uses the user's own OpenAI key.",
  },
  {
    key: "settings.voice.provider.gemini.unverified",
    description: "Settings projection copy: Gemini accepts audio, but Codevalanche's dictation transport has not been verified in this build.",
  },
  {
    key: "settings.voice.provider.grok.unverified",
    description: "Settings projection copy: xAI exposes speech-to-text, but Codevalanche's dictation transport has not been verified in this build.",
  },
  {
    key: "settings.voice.provider.anthropic.absent",
    description: "Settings projection copy: Anthropic's API accepts text, images and documents — not audio.",
  },
  {
    key: "settings.voice.provider.zai.unverified",
    description: "Settings projection copy: Z.ai's transcription endpoint has not been verified against a live call.",
  },
  {
    key: "settings.voice.provider.moonshot.absent",
    description: "Settings projection copy: Moonshot's platform exposes chat completions only. Kimi-Audio is an open model, not a hosted endpoint.",
  },
  {
    key: "settings.voice.provider.meta.unverified",
    description: "Settings projection copy: Meta publishes a muse-voice-transcribe-1.0 endpoint, but Codevalanche has not verified it against a live call.",
  },
  {
    key: "settings.voice.provider.deepseek.absent",
    description: "Settings projection copy: DeepSeek's API exposes chat and reasoning models only — no audio input.",
  },
  {
    key: "settings.voice.provider.local.absent",
    description: "Settings projection copy: Local text models cannot process audio. Use the local speech engine instead.",
  },
  {
    key: "settings.voice.provider.openaiCompatibleLocal.unverified",
    description: "Settings projection copy: Whether this server exposes /v1/audio/transcriptions depends on which runtime is behind it.",
  },
  {
    key: "settings.voice.provider.openaiCompatibleCloud.absent",
    description: "Settings projection copy: This connection provides text generation only.",
  },
  {
    key: "settings.localModels.roles.coder",
    description: "Settings projection copy: Coder Agent",
  },
  {
    key: "settings.localModels.roles.architect",
    description: "Settings projection copy: Architect Agent",
  },
  {
    key: "settings.localModels.roles.quick",
    description: "Settings projection copy: Quick Assistant",
  },
  {
    key: "settings.localModels.roles.product",
    description: "Settings projection copy: UX/Product Agent",
  },
  {
    key: "settings.localModels.otherModels",
    description: "Settings projection copy: Other models",
  },
] as const
