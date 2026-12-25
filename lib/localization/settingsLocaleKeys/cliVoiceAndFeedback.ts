export const SETTINGS_CLI_VOICE_AND_FEEDBACK_LOCALE_KEYS = [
  {
    key: "settings.cli.state.ready",
    description: "Settings projection copy: Ready",
  },
  {
    key: "settings.cli.state.installed",
    description: "Settings projection copy: Installed",
  },
  {
    key: "settings.cli.state.authRequired",
    description: "Settings projection copy: Sign-in required",
  },
  {
    key: "settings.cli.state.missing",
    description: "Settings projection copy: Not installed",
  },
  {
    key: "settings.cli.state.unsupported",
    description: "Settings projection copy: Update required",
  },
  {
    key: "settings.cli.state.error",
    description: "Settings projection copy: Check failed",
  },
  {
    key: "settings.cli.state.blocked",
    description: "Settings projection copy: Not runnable",
  },
  {
    key: "settings.cli.remediation.blocked",
    description: "CLI Settings remediation: Codevalanche can't safely run {label} here, so it offers no install or update for it.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.remediation.unsupported",
    description: "CLI Settings remediation: {label} {detected} does not satisfy {requirement} required by {authority}. Update {label}, then re-run this check.",
    placeholders: ["label","detected","requirement","authority"],
  },
  {
    key: "settings.cli.remediation.sessionRejected",
    description: "CLI Settings remediation: {label} is installed but its saved session was rejected. Sign in again {where}, then re-run this check.",
    placeholders: ["label","where"],
  },
  {
    key: "settings.cli.remediation.sessionUnverified",
    description: "CLI Settings remediation: {label} is installed and a saved session exists, but it has not been confirmed. Confirm the connection, then re-run this check.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.remediation.signIn",
    description: "CLI Settings remediation: {label} is installed but no signed-in session was found. Sign in {where}, then re-run this check.",
    placeholders: ["label","where"],
  },
  {
    key: "settings.cli.remediation.inTerminal",
    description: "CLI Settings remediation: in a terminal",
  },
  {
    key: "settings.cli.remediation.inApp",
    description: "CLI Settings remediation: in the {label} app",
    placeholders: ["label"],
  },
  {
    key: "settings.providers.keySavedEncrypted",
    description: "API-key Settings status: Key saved to encrypted local storage.",
  },
  {
    key: "settings.providers.keyRemoved",
    description: "API-key Settings status: Key removed.",
  },
  {
    key: "settings.providers.keyRemoveFailed",
    description: "API-key Settings status: Could not remove the key. Try again.",
  },
  {
    key: "settings.dialog.technicalFailure",
    description: "Settings dialog status: Settings operation failed. Technical detail: {technical}",
    placeholders: ["technical"],
  },
  {
    key: "settings.dialog.providerSyncFailed",
    description: "Settings dialog status: Could not synchronize provider settings.",
  },
  {
    key: "settings.dialog.providerOrderSaveFailed",
    description: "Settings dialog status: Could not save provider order.",
  },
  {
    key: "settings.dialog.codexProviderSyncFailed",
    description: "Settings dialog status: Could not synchronize Codex provider settings.",
  },
  {
    key: "settings.common.removing",
    description: "Settings dialog copy: Removing…",
  },
  {
    key: "settings.providers.confirmRemoveKeyTitle",
    description: "Settings dialog copy: Remove this API key?",
  },
  // Lot G — integrator (UI-07)
  {
    key: "settings.providers.confirmRemoveAccount",
    description: "Settings > AI Providers: the inline question before an additional Claude/ChatGPT account is removed (its saved sign-in is deleted). {account} is the account alias.",
    placeholders: ["account"],
  },
  {
    key: "settings.localModels.confirmRemoveModelTitle",
    description: "Settings dialog copy: Remove this local model?",
  },
  {
    key: "settings.localModels.confirmRemoveModelDescription",
    description: "Settings dialog copy: The downloaded model files are deleted from this computer. Downloading again can take a while.",
  },
  {
    key: "settings.localModels.confirmRemoveEngineTitle",
    description: "Settings dialog copy: Remove this local engine?",
  },
  {
    key: "settings.localModels.confirmRemoveEngineDescription",
    description: "Settings dialog copy: Codevalanche Local AI stops running on this computer until you set up the engine again.",
  },
  {
    key: "settings.localModels.removeModelFailed",
    description: "Settings dialog copy: Could not remove the local model.",
  },
  {
    key: "settings.localModels.removeEngineFailed",
    description: "Settings dialog copy: Could not remove the local engine.",
  },
  {
    key: "settings.voice.speechEnginesDiskUse",
    description: "Total disk space used by installed speech engines.",
    placeholders: ["size"],
  },
  {
    key: "settings.voice.progress.receivedOfTotal",
    description: "Settings copy: {received} of {total}",
    placeholders: ["received","total"],
  },
  {
    key: "settings.voice.progress.downloaded",
    description: "Settings copy: {received} downloaded",
    placeholders: ["received"],
  },
  {
    key: "settings.voice.progress.timeLeft",
    description: "Settings copy: {eta} left",
    placeholders: ["eta"],
  },
  {
    key: "settings.voice.progress.determinateAria",
    description: "Settings copy: {percent}% — {detail}",
    placeholders: ["percent","detail"],
  },
  {
    key: "settings.voice.progress.indeterminateAria",
    description: "Settings copy: {headline} — {detail}",
    placeholders: ["headline","detail"],
  },
  {
    key: "settings.voice.downloadSize",
    description: "Settings copy: Download · {size}",
    placeholders: ["size"],
  },
  {
    key: "settings.voice.sizeUnknown",
    description: "Settings copy: Size unknown",
  },
  {
    key: "settings.localModels.installedCount",
    description: "Settings copy: plural count",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.localModels.modelsDiskUse",
    description: "Settings copy: Models use {size}",
    placeholders: ["size"],
  },
  {
    key: "settings.localModels.effectiveContextTitle",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopLocalAiInstalledModelRow.tsx: Context this PC loads, and the model's maximum",
  },
  {
    key: "settings.localModels.previousStorageBody",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Models from an earlier version are still on this disk. Nothing here is used or deleted automatically.",
  },
  {
    key: "settings.localModels.previousStorageTitle",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Previous storage",
  },
  {
    key: "settings.localModels.reclaimSpace",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Reclaim space",
  },
  {
    key: "settings.localModels.previousStorageReclaimable",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: {size} in {count} duplicate or unfinished files can be freed safely",
    placeholders: ["size", "count"],
  },
  {
    key: "settings.localModels.diskUseBreakdown",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: {models} models, {partial} unfinished downloads, {unclaimed} unclaimed",
    placeholders: ["models", "partial", "unclaimed"],
  },
  {
    key: "settings.localModels.installInferenceRuntime",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Install local inference runtime",
  },
  {
    key: "settings.localModels.inferenceRuntimeUnavailableBody",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: No local inference runtime is available for this computer, so local models cannot run here.",
  },
  {
    key: "settings.localModels.inferenceRuntimeRequiredBody",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Local models cannot start until the signed inference runtime is installed on this PC. It is downloaded once and verified before use.",
  },
  {
    key: "settings.localModels.inferenceRuntimeRequiredTitle",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx: Local inference runtime required",
  },
  {
    key: "settings.restore.category.settings",
    description: "Settings copy: Settings",
  },
  {
    key: "settings.restore.category.connections",
    description: "Settings copy: Connections",
  },
  {
    key: "settings.restore.category.cache",
    description: "Settings copy: Cache",
  },
  {
    key: "settings.restore.category.conversation_state",
    description: "Settings copy: Conversation state",
  },
  {
    key: "settings.restore.category.project_metadata",
    description: "Settings copy: Project metadata",
  },
  {
    key: "settings.restore.category.selected_project",
    description: "Settings copy: Selected project",
  },
  {
    key: "settings.restore.kind.file",
    description: "Label for a file target in the Safe Reset preview.",
  },
  {
    key: "settings.restore.kind.directory",
    description: "Label for a directory target in the Safe Reset preview.",
  },
  {
    key: "settings.restore.reason.registeredProjectNotSelected",
    description: "Settings copy: Registered project was not selected",
  },
  {
    key: "settings.restore.reason.protectedCommsuitePath",
    description: "Settings copy: Protected communication-suite path",
  },
  {
    key: "settings.restore.reason.technical",
    description: "Settings copy: Reason: {reason}",
    placeholders: ["reason"],
  },
  {
    key: "settings.cli.failure.rolledBack",
    description: "Why a CLI install or update failed: the install step failed and the CLI was left exactly as it was. Tells the person to close whatever is using the CLI and retry.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.failure.nothingChanged",
    description: "Why a CLI install or update failed: the download failed, stalled or could not be verified, so nothing on disk was changed. Tells the person to check the connection and retry.",
  },
  {
    key: "settings.cli.failure.checkTimedOut",
    description: "Why a Codex update failed: the new version was downloaded, but its trial start did not finish within the time limit, so the version in use was kept. Not a failed safety check. Tells the person to try again.",
  },
  {
    key: "settings.cli.failure.noNewerVersion",
    description: "Why a CLI update did nothing: Codevalanche installs only versions it has qualified, and there is none newer than the installed one yet. The installed version was kept.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.failure.restoreFailed",
    description: "Why a CLI update failed badly: the install step failed AND the previous version could not be put back. Tells the person to reinstall the CLI if it no longer starts.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.failure.untrustedInstall",
    description: "Why a CLI update was refused: the CLI on disk is not a standard npm global installation the app may safely change. Tells the person to update or reinstall it from a terminal.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.failure.updaterUnavailable",
    description: "Why a CLI install or update could not start: Codevalanche's own bundled updater could not run. Tells the person to update or reinstall Codevalanche.",
  },
  {
    key: "settings.cli.failure.inUse",
    description: "Why a CLI install or update failed when a running copy of the CLI, or another program holding its files, is the known cause: close whatever is using the CLI and retry.",
    placeholders: ["label"],
  },
  {
    key: "settings.cli.failure.tryAgain",
    description: "Why a CLI install or update failed when the cause is not known: a neutral sentence that names no cause and asks the person to retry. Settings keeps the error code under a Details disclosure beside it; onboarding shows the sentence alone.",
  },
  {
    key: "settings.cli.autoUpdate.failing",
    description: "CLI row, after automatic updates of this CLI failed twice in a row: which version could not be installed, the plain reason sentence, and the local time of the next automatic try. A Try again button sits beside it and the error code is under Details.",
    placeholders: ["label", "version", "reason", "time"],
  },
  {
    key: "settings.voice.checksumUnavailable",
    description: "Settings copy: This engine has no verified checksum yet, so Codevalanche will not download it. Run {command}.",
    placeholders: ["command"],
  },
  {
    key: "settings.voice.engineTechnicalFailure",
    description: "Settings copy: The speech engine reported: {error}",
    placeholders: ["error"],
  },
  {
    key: "settings.localModels.technicalFailure",
    description: "Settings copy: Local AI reported: {error}",
    placeholders: ["error"],
  },
  {
    key: "settings.localModels.actionCompleted",
    description: "Settings copy: Local AI action completed.",
  },
  {
    key: "settings.localModels.enterFullGgufPath",
    description: "Settings copy: Enter the full path to a .gguf model file on this PC.",
  },
  {
    key: "settings.localModels.onlyGgufFiles",
    description: "Settings copy: Only .gguf model files can be imported.",
  },
  {
    key: "settings.localModels.runtimeNotResponding",
    description: "Settings copy: Local AI is not responding. Your models and downloads are untouched.",
  },
  {
    key: "settings.localModels.downloadFailed",
    description: "Fallback error label for a failed Local AI model download.",
  },
  {
    key: "settings.localModels.timeLeft",
    description: "Remaining Local AI model download time shown beside progress: {eta} left.",
    placeholders: ["eta"],
  },
  {
    key: "settings.localModels.pausing",
    description: "In-progress label while a Local AI model download is being paused.",
  },
  {
    key: "settings.localModels.canceling",
    description: "In-progress label while a Local AI model download is being canceled.",
  },
  {
    key: "settings.voice.readyWithEngine",
    description: "Voice readiness status that names the active speech engine: Ready · {engine}.",
    placeholders: ["engine"],
  },
  {
    key: "settings.voice.speechEngineFallbackName",
    description: "Fallback display name when the active speech engine has no reported label.",
  },
  {
    key: "settings.voice.speedValue",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): {value}×",
    placeholders: ["value"],
  },
  {
    key: "settings.voice.statusReadyLocal",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Ready — speech runs on this computer ({engine})",
    placeholders: ["engine"],
  },
  {
    key: "settings.voice.statusStartsWhenYouSpeak",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): It starts when you first speak.",
  },
  {
    key: "settings.voice.statusReadyGroq",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Ready — speech goes to Groq, using your key",
  },
  {
    key: "settings.voice.statusReadyOpenAi",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Ready — speech goes to OpenAI, using your key",
  },
  {
    key: "settings.voice.statusFallbackGroq",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Ready — no speech engine on this computer, so speech goes to Groq with your key",
  },
  {
    key: "settings.voice.statusFallbackOpenAi",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Ready — no speech engine on this computer, so speech goes to OpenAI with your key",
  },
  {
    key: "settings.voice.statusNotReady",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Not ready — {reason}",
    placeholders: ["reason"],
  },
  {
    key: "settings.voice.localEngineUnavailableOnLinux",
    description: "Settings > Voice on Linux (1.1.85.2): why no local speech engine download is offered there, and what to use instead.",
  },
  {
    key: "settings.cli.autoUpdate.unavailableHere",
    description: "Settings > Your AIs, the automatic CLI update row on Linux (1.1.85.2): the bundled Codex is updated with the app release only, so there is no switch.",
  },
  {
    key: "settings.cli.signInLinkFallback",
    description: "Codex sign-in on Linux (1.1.85.2): label above the copyable sign-in link, for computers where no browser opened.",
  },
  {
    key: "settings.cli.signInLinkCopied",
    description: "Codex sign-in on Linux (1.1.85.2): confirmation after the sign-in link was copied.",
  },
  {
    key: "settings.voice.reason.noLocalEngine",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): no speech engine on this computer yet",
  },
  {
    key: "settings.voice.reason.localEngineFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): the speech engine on this computer did not start",
  },
  {
    key: "settings.voice.reason.noGroqKey",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): add your Groq key",
  },
  {
    key: "settings.voice.reason.noOpenAiKey",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): add your OpenAI key",
  },
  {
    key: "settings.voice.reason.openAiNeedsOpenAiModel",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): OpenAI works only while an OpenAI model is selected",
  },
  {
    key: "settings.voice.reason.unknown",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): the speech service did not say why",
  },
  {
    key: "settings.voice.downloadEngineWithSize",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Download {engine} ({size})",
    placeholders: ["engine","size"],
  },
  {
    key: "settings.voice.speechToText",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Speech to text",
  },
  {
    key: "settings.voice.routeQuestion",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Where should your voice be turned into text?",
  },
  {
    key: "settings.voice.route.local.label",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): On this computer",
  },
  {
    key: "settings.voice.route.local.hint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Free and private. Works offline.",
  },
  {
    key: "settings.voice.route.groq.label",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Groq (cloud, faster)",
  },
  {
    key: "settings.voice.route.groq.hint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Uses your own Groq key.",
  },
  {
    key: "settings.voice.route.openai.label",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): OpenAI (cloud)",
  },
  {
    key: "settings.voice.route.openai.hint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Uses your own OpenAI key. Only with OpenAI models.",
  },
  {
    key: "settings.voice.addKey",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Add key…",
  },
  {
    key: "settings.voice.manageKey",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Manage key…",
  },
  {
    key: "settings.voice.cloudFallback",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): If this computer can't, use my cloud key instead",
  },
  {
    key: "settings.voice.cloudFallbackHint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Only when no speech engine is installed here. Groq is tried first, then OpenAI while an OpenAI model is selected.",
  },
  {
    key: "settings.voice.cloudFallbackHintTo",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx (Settings > Voice, 2026-11-24), the same hint when the person accepted one provider in the composer's cloud warning; {provider} is Groq or OpenAI: Only when no speech engine is installed here. Your voice then goes to {provider} only, as you accepted.",
    placeholders: ["provider"],
  },
  {
    key: "settings.voice.holdToRecord",
    description: "Settings > Voice switch (moved from the composer microphone menu, owner 9 Nov 2026): Hold to record",
  },
  {
    key: "settings.voice.holdToRecordHint",
    description: "Settings > Voice, the one line under Hold to record: Press and hold the microphone to talk, let go to stop.",
  },
  {
    key: "settings.voice.languageYouSpeak",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Language you speak",
  },
  {
    key: "settings.voice.detectAutomatically",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Detect automatically",
  },
  {
    key: "settings.voice.spokenReplies",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Spoken replies (voice mode)",
  },
  { key: "settings.voice.naturalTitle", description: "Settings > Voice natural speech section title: Natural voices" },
  { key: "settings.voice.naturalHint", description: "Settings > Voice natural speech explanation: Free English voices generated on this computer. Download once to use them offline; reply audio stays on this computer." },
  { key: "settings.voice.naturalFemale", description: "Settings > Voice installed voice choice: Natural — Female" },
  { key: "settings.voice.naturalMale", description: "Settings > Voice installed voice choice: Natural — Male" },
  { key: "settings.voice.naturalPreview", description: "Settings > Voice button: Preview selected voice" },
  { key: "settings.voice.naturalStopPreview", description: "Settings > Voice button: Stop preview" },
  { key: "settings.voice.naturalStatusFailed", description: "Settings > Voice error: Could not check natural voices on this computer." },
  { key: "settings.voice.naturalDownloadFailed", description: "Settings > Voice error: Natural voice download failed. Retry to continue." },
  { key: "settings.voice.naturalPreviewFailed", description: "Settings > Voice error: Could not play the natural voice preview." },
  { key: "settings.voice.naturalProgress", description: "Settings > Voice download progress: Downloading {percent}% ({downloaded} of {total} MB)", placeholders: ["percent", "downloaded", "total"] },
  { key: "settings.voice.naturalSpeechFailed", description: "Voice mode error after selected spoken reply voice fails: Could not read this reply aloud. Check the selected voice in Settings > Voice." },
  {
    key: "settings.voice.readRepliesAloud",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Read replies aloud",
  },
  {
    key: "settings.voice.voice",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Voice",
  },
  {
    key: "settings.voice.matchMyLanguage",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Match my language",
  },
  {
    key: "settings.voice.speakingSpeed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Speaking speed",
  },
  {
    key: "settings.voice.speedNormal",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Normal",
  },
  {
    key: "settings.voice.stopWhenInterrupted",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Stop talking when I interrupt",
  },
  {
    key: "settings.voice.advanced",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Advanced",
  },
  {
    key: "settings.voice.speechEngineOnThisComputer",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Speech engine on this computer",
  },
  {
    key: "settings.voice.pauseThatEndsYourTurn",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Pause that ends your turn (voice mode)",
  },
  {
    key: "settings.voice.secondsValue",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): {value} s",
    placeholders: ["value"],
  },
  {
    key: "settings.voice.voiceModeShortcut",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Voice mode shortcut",
  },
  {
    key: "settings.voice.voiceModeShortcutHint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Starts or stops voice mode anywhere in Studio, except inside a terminal.",
  },
  {
    key: "settings.voice.shortcutNone",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): None",
  },
  {
    key: "settings.voice.changeShortcut",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Change",
  },
  {
    key: "settings.voice.pressNewShortcut",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Press the new voice mode shortcut",
  },
  {
    key: "settings.voice.providersThatTranscribe",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Which AI providers can transcribe audio",
  },
  {
    key: "settings.voice.showList",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx and its model (Settings > Voice, 2026-09-23): Show list",
  },
  {
    key: "settings.navigation.secureSettingsStorageUnavailable",
    description: "Explains that Settings could not open the desktop secure-settings storage.",
  },
  {
    key: "settings.localModels.start",
    description: "Starts an installed Local AI model.",
  },
  {
    key: "settings.localModels.restartEngine",
    description: "Restarts the unresponsive Local AI engine.",
  },
  {
    key: "settings.localModels.recover",
    description: "Recovers a Local AI runtime that requires repair.",
  },
  {
    key: "settings.localModels.engineStoppedResponding",
    description: "Explains why the Local AI engine restart control is offered.",
  },
  {
    key: "settings.localModels.incompatibleBuild",
    description: "Fallback shown when a model is incompatible and the native engine supplied no detail.",
  },
  {
    key: "settings.localModels.installOffer",
    description: "Local AI install button label with the artifact size: Install · {size}.",
    placeholders: ["size"],
  },
  {
    key: "settings.localModels.resumeOffer",
    description: "Plural Local AI resume button label with the remaining formatted byte amount: {remaining}.",
    placeholders: ["remaining"],
    plural: true,
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-qwen3-8-27b.hardware",
    description: "Hardware guidance for the Qwen3.8 27B Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-qwen3-8-27b.context",
    description: "Workload context description for the Qwen3.8 27B Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-deepseek-r1-14b.hardware",
    description: "Hardware guidance for the DeepSeek R1 Distill Qwen 14B Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-deepseek-r1-14b.context",
    description: "Workload context description for the DeepSeek R1 Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-gemma4-26b-a4b.hardware",
    description: "Hardware guidance for the Gemma 4 26B-A4B Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-gemma4-26b-a4b.context",
    description: "Workload context description for the Gemma 4 26B-A4B Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-lfm2-5-24b-a2b.hardware",
    description: "Hardware guidance for the LFM2.5 24B-A2B Local AI catalog row.",
  },
  {
    key: "settings.localModels.catalog.codevalanche-local-lfm2-5-24b-a2b.context",
    description: "Workload context description for the LFM2.5 24B-A2B Local AI catalog row.",
  },
  {
    key: "settings.restore.safeResetWasRefusedTechnical",
    description: "Safe Reset refusal with an untranslated native reason code: {reason}.",
    placeholders: ["reason"],
  },
  ...(["accountProvider", "localAi", "appPerformanceStability", "deviceConnection", "featureRequest", "somethingElse"] as const).flatMap((category) => [
    {
      key: `settings.feedback.categories.${category}.label`,
      description: `Feedback category label for ${category} reports in Settings.`,
    },
    {
      key: `settings.feedback.categories.${category}.description`,
      description: `Guidance shown beneath the ${category} feedback category in Settings.`,
    },
  ]),
] as const
