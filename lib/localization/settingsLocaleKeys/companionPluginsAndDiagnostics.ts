import { LOCAL_PC_APPROVAL_KEYS, LOCAL_PC_PROFILE_KEYS } from "./localPcProfiles.ts"
import { SETTINGS_PLUGIN_EVIDENCE_LOCALE_KEYS } from "./pluginEvidence.ts"
import { CODEVALANCHE_SETTINGS_SETUP_LOCALE_KEY_DEFINITIONS } from "../codevalancheSettingsSetupLocaleKeys.ts"

export const SETTINGS_COMPANION_PLUGINS_AND_DIAGNOSTICS_LOCALE_KEYS = [
  {
    key: "settings.companion.title",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Companion",
  },
  {
    key: "settings.companion.navDescription",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: The small companion that stands on the composer",
  },
  {
    key: "settings.companion.enabledLabel",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Show the companion",
  },
  {
    key: "settings.companion.galleryLabel",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Choose a companion",
  },
  {
    key: "settings.companion.galleryReducedMotion",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: This system asks for reduced motion, so the companions hold still here and on the composer.",
  },
  {
    key: "settings.companion.soundsLabel",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Sounds",
  },
  {
    key: "settings.companion.scoresLabel",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Play record",
  },
  {
    key: "settings.companion.scoresEmpty",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Nothing played yet.",
  },
  {
    key: "settings.companion.scoresSummary",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: {plays} rounds, {wins} won, best streak {streak}.",
    placeholders: ["plays", "wins", "streak"],
  },
  {
    key: "settings.companion.scoresClear",
    description: "Settings > Companion copy used in app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx and app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Clear the play record",
  },
  {
    key: "settings.about.updateChecks",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Update checks",
  },
  {
    key: "settings.about.updateCheckFoundANewerBuild",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Update check found a newer build",
  },
  {
    key: "settings.about.updateCheckFoundNoNewerBuild",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Update check found no newer build",
  },
  {
    key: "settings.about.updateCheckFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: Update check failed",
  },
  {
    key: "settings.about.noUpdateCheckHasBeenRecordedYet",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: No update check has been recorded for this profile yet.",
  },
  {
    key: "settings.about.theUpdateCheckChainFailedVerification",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx: The update check chain failed verification.",
  },
  {
    key: "settings.plugins.installHint.signInNotInApp",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche can't sign you in to this service yet, so an agent may not be able to use it after you install it.",
  },
  {
    key: "settings.plugins.installHint.googleNotInApp",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Google needs a sign-in setup that Codevalanche can't do yet, so agents can't use this from Codevalanche.",
  },
  {
    key: "settings.plugins.import.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Import from Claude Code and Codex?",
  },
  {
    key: "settings.plugins.import.reads",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche reads your Claude Code and Codex settings and adds their MCP servers, plugins and skills to this list. Your Claude Code and Codex files are not changed.",
  },
  {
    key: "settings.plugins.import.manages",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: After the import, Codevalanche decides which MCP servers Claude Code uses in runs started here, so a server you turn off here stays off. Servers you add later in Claude Code are not used here until you import again, and servers that come with a project's own files are not used while the import is in place.",
  },
  {
    key: "settings.plugins.import.projects",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: A server you set up for one project stays limited to that project.",
  },
  {
    key: "settings.plugins.import.secrets",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Tokens and passwords from those settings are kept in Codevalanche's private folder, not in the plugin list.",
  },
  {
    key: "settings.plugins.import.undoable",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: You can undo the import from this page at any time.",
  },
  {
    key: "settings.plugins.import.confirm",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Import",
  },
  {
    key: "settings.plugins.claudeAuthorityLater",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Servers you add later in Claude Code are not used here until you import again. Undo the import to let Claude Code use its own list again.",
  },
  {
    key: "settings.plugins.importedNotice",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: This list includes what you imported from Claude Code and Codex.",
  },
  {
    key: "settings.plugins.undoImport",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Undo import",
  },
  {
    key: "settings.plugins.undoImport.title",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Undo the import?",
  },
  {
    key: "settings.plugins.undoImport.body",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Everything imported from Claude Code and Codex is removed from this list, and Claude Code and Codex go back to using their own MCP servers, plugins and skills. Servers you added here yourself stay.",
  },
  {
    key: "settings.plugins.undoImportResult",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Import undone. Claude Code and Codex use their own settings again.",
  },
  // #203 #209 #210 (13 Oct 2026): confirmations before a plugin is removed or disconnected, browsing data cleared, a site or an app rule forgotten, Claude Code or Codex signed out.
  {
    key: "settings.plugins.confirmRemove.title",
    description: "Settings › Plugins: the question asked before a plugin or MCP server is removed; it names the plugin.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.confirmRemove.body",
    description: "Settings › Plugins: under the remove question, what stops working and that the plugin's saved settings are deleted.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.confirmDisconnect.title",
    description: "Settings › Plugins: the question asked before a connected service is disconnected; it names the service.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.confirmDisconnect.body",
    description: "Settings › Plugins: under the disconnect question, what happens: Codevalanche signs out of the service and agents lose it until it is connected again.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.confirmDisconnect.googleConsent",
    description: "Warn that revoking shared Google consent can also sign out the other service.",
  },
  {
    key: "settings.plugins.removed",
    description: "Settings › Plugins: status line after a plugin or MCP server was removed; it names the plugin.",
    placeholders: ["name"],
  },
  {
    key: "settings.browser.clearDataConfirmTitle",
    description: "Settings › Browser › Browsing history: the question asked before Clear browsing data erases the history and download list.",
  },
  {
    key: "settings.browser.clearDataConfirmBody",
    description: "Settings › Browser › Browsing history: under the clear question, what is erased (history, download list, address-bar suggestions), what stays, and that it cannot be undone.",
  },
  {
    key: "settings.browser.clearDataConfirmAction",
    description: "Settings › Browser › Browsing history: the button that goes ahead and clears the browsing data, after the question.",
  },
  {
    key: "settings.browser.siteOverrideForgetTitle",
    description: "Settings › Browser › Remembered sites: the question asked before a remembered site is forgotten; the site's address is shown under it.",
  },
  {
    key: "settings.browser.siteOverrideForgetBody",
    description: "Settings › Browser › Remembered sites: under the forget question, what changes: the saved answers go and the site follows the general settings again.",
  },
  {
    key: "settings.browser.siteOverrideForgetAction",
    description: "Settings › Browser › Remembered sites: the button that goes ahead and forgets the site, after the question.",
  },
  {
    key: "settings.computerUse.removeRuleTitle",
    description: "Settings › Computer Use: the question asked before an app's always-allowed or denied rule is removed; the app's name is shown under it.",
  },
  {
    key: "settings.computerUse.removeAllowedRuleBody",
    description: "Settings › Computer Use: under the remove question for an always-allowed app, what changes: the agent asks again before using it.",
  },
  {
    key: "settings.computerUse.removeDeniedRuleBody",
    description: "Settings › Computer Use: under the remove question for a denied app, what changes: the agent may ask to use it again and the person decides each time.",
  },
  {
    key: "settings.providers.confirmDisconnect",
    description: "AI providers › Claude Code and Codex rows: asked before Disconnect signs the CLI out; names the account and the app, and says signing back in needs the browser.",
    placeholders: ["account","app"],
  },
  {
    key: "settings.plugins.state.on",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: On",
  },
  {
    key: "settings.plugins.state.off",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Off",
  },
  {
    key: "settings.plugins.openSettings",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Open settings",
  },
  {
    key: "settings.plugins.openSettingsAria",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Open {name} settings",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.browserManaged",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Managed in Browser settings.",
  },
  {
    key: "settings.plugins.openBrowserSettings",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Open Browser settings",
  },
  {
    key: "settings.plugins.details.inThisWorkspace",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: In this workspace",
  },
  {
    key: "settings.plugins.details.followsEverywhere",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Follows “Enabled everywhere”.",
  },
  {
    key: "settings.plugins.details.setForThisWorkspace",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Set for this workspace only.",
  },
  {
    key: "settings.plugins.details.useEverywhereSetting",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Use the everywhere setting",
  },
  {
    key: "settings.plugins.workspaceBadge",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: This workspace",
  },
  {
    key: "settings.plugins.details.project",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Only in this project",
  },
  {
    key: "settings.plugins.connector.connect",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Connect",
  },
  {
    key: "settings.plugins.connector.signIn",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Sign in",
  },
  {
    key: "settings.plugins.connector.signInAgain",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Sign in again",
  },
  {
    key: "settings.plugins.connector.waiting",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Waiting for sign-in…",
  },
  {
    key: "settings.plugins.connector.connectHint",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Sign in once in your browser. Codevalanche keeps the sign-in private and gives it to your Claude Code and Codex agents in every run.",
  },
  {
    key: "settings.plugins.connector.status.connected",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Connected",
  },
  {
    key: "settings.plugins.connector.status.connectedAs",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Connected as {account}",
    placeholders: ["account"],
  },
  ...SETTINGS_PLUGIN_EVIDENCE_LOCALE_KEYS,
  { key: "settings.plugins.notWorking", description: "Badge next to a plugin server that did not start in the latest run." },
  {
    key: "settings.plugins.connector.status.needsSignIn",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Needs you to sign in again",
  },
  {
    key: "settings.plugins.connector.status.notConnected",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Not signed in",
  },
  {
    key: "settings.plugins.connector.connectedNote",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche renews the sign-in by itself. Disconnect to remove it.",
  },
  {
    key: "settings.plugins.connector.inProgress",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Finish signing in to {name} in your browser. This page updates when you're done.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.connected",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Connected to {name}.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.disconnected",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Disconnected from {name}.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.disconnectedNotConfirmed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Disconnected from {name}. {name} didn't confirm it cancelled the sign-in, so you can also remove Codevalanche in your {name} account settings.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.disconnectedNotOffered",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Disconnected from {name}. {name} doesn't let apps cancel a sign-in, so remove Codevalanche in your {name} account settings if you want it gone there too.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.disconnectFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche could not disconnect {name}. Try again.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.error.denied",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Sign-in to {name} was cancelled.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.error.timeout",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Sign-in to {name} took too long. Try again.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.error.notSupported",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: {name} doesn't offer a sign-in Codevalanche can use yet.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.error.failed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche could not finish connecting to {name}. Try again in a moment.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.error.storeUnavailable",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche could not keep the sign-in private, so nothing was saved. Restart Codevalanche and try again.",
  },
  {
    key: "settings.plugins.connector.error.registryRefused",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche could not read its plugin list, so it can't add {name} right now.",
    placeholders: ["name"],
  },
  {
    key: "settings.plugins.connector.error.browserFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: Codevalanche could not open your browser.",
  },
  {
    key: "settings.plugins.connector.error.expired",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx: That sign-in is no longer waiting. Start again.",
  },
  {
    key: "settings.connections.error.revokeFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: The device could not be removed. Try again.",
  },
  {
    key: "settings.connections.error.deviceListFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: The list of paired devices could not be read. Try again; if it keeps failing, restart Codevalanche.",
  },
  {
    key: "settings.connections.error.pairingFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Codevalanche could not create a pairing code. Try again; if it keeps failing, restart Codevalanche.",
  },
  {
    key: "settings.connections.error.deviceNotFound",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: That device is no longer paired.",
  },
  {
    key: "settings.connections.error.tokenCleanupFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Access was revoked, but the phone's notification details could not be deleted. Remove the device again to finish.",
  },
  {
    key: "settings.connections.connectedNow",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx: Connected now",
  },
  {
    key: "settings.connections.renameDevice",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Rename",
  },
  {
    key: "settings.connections.deviceNameLabel",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Device name",
  },
  {
    key: "settings.connections.revokeAllOthers",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Revoke all others",
  },
  {
    key: "settings.connections.deviceKindBrowser",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Browser",
  },
  {
    key: "settings.connections.deviceKindPhone",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Phone",
  },
  ...LOCAL_PC_APPROVAL_KEYS,
  {
    key: "settings.connections.error.deviceNameInvalid",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Use a name of 1 to 64 characters, on one line.",
  },
  {
    key: "settings.connections.error.renameFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): The new name could not be saved. Try again.",
  },
  {
    key: "settings.connections.error.revokeAllFailed",
    description: "Settings UI copy used in app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx (Devices screen): Access could not be removed from every device. Try again.",
  },
  // Lane B1 (R3 first run, 25 Sep 2026).
  {
    key: "settings.dialog.codexFinishSigningInInBrowser",
    description: "Settings notice after Codex sign-in opened (app/studio/_components/CodevalancheStudioSettingsDialog.tsx): Finish signing in to ChatGPT in your browser. This updates by itself when you're done.",
  },
  {
    key: "settings.dialog.codexSignInDidNotStart",
    description: "Settings error when the Codex auth route refused to start a sign-in (app/studio/_components/CodevalancheStudioSettingsDialog.tsx): Codex sign-in didn't start. {reason}",
    placeholders: ["reason"],
  },
  {
    key: "settings.dialog.codexAuthRuntimeUnavailable",
    description: "Settings reason shown when the Codex auth route answers codex_bundled_runtime_unavailable (lib/desktop/codevalancheDesktopCodexAuthFailure.ts): The Codex runtime that comes with Codevalanche is missing. Update or reinstall Codevalanche.",
  },
  {
    key: "settings.dialog.codexAuthCredentialsChanged",
    description: "Settings reason shown when the Codex auth route answers codevalanche_desktop_secret_authority_stale (lib/desktop/codevalancheDesktopCodexAuthFailure.ts): Your saved sign-ins changed while this was running. Try again.",
  },
  {
    key: "settings.dialog.codexAuthSignOutFailed",
    description: "Settings reason shown when the Codex auth route answers codex_logout_failed (lib/desktop/codevalancheDesktopCodexAuthFailure.ts): Codevalanche could not sign out of Codex.",
  },
  {
    key: "settings.providers.claudeCodeNotInstalled",
    description: "Anthropic card line when Claude Code is not installed (app/studio/settings/_components/AnthropicUnifiedCard.tsx): Claude Code isn't installed on this computer. It's Anthropic's app that runs your Claude subscription here.",
  },
  {
    key: "settings.providers.installingClaudeCode",
    description: "Anthropic card install button while Claude Code installs (app/studio/settings/_components/AnthropicUnifiedCard.tsx): Installing Claude Code…",
  },
  {
    key: "settings.providers.claudeCodeInstalledSignIn",
    description: "Anthropic card notice after Claude Code installed (app/studio/settings/_components/AnthropicUnifiedCard.tsx): Claude Code is installed. Press Sign in to connect your Claude account.",
  },
  {
    key: "settings.providers.claudeActionFailedPlain",
    description: "Anthropic card error when a Claude action failed with only a code (app/studio/settings/_components/AnthropicUnifiedCard.tsx): That didn't work. Try again, or check that Claude Code is installed.",
  },
  ...CODEVALANCHE_SETTINGS_SETUP_LOCALE_KEY_DEFINITIONS,
  {
    key: "settings.cli.inventoryReadFailed",
    description: "Settings CLI panel: the check of which AI apps are installed failed. The raw code is shown only under the Details disclosure beside it.",
  },
  {
    key: "settings.cli.signInDidNotStart",
    description: "Settings CLI panel notice: the in-app sign-in for a CLI did not start; {label} is the CLI's exact name. The raw code is under Details.",
    placeholders: ["label"],
  },
  {
    key: "settings.common.details",
    description: "Settings: label of a collapsed disclosure that holds technical detail for support (a raw error, API paths, a build tag).",
  },
  {
    key: "settings.localModels.issue.generic",
    description: "Local Models: plain sentence shown when Local AI reported a problem Codevalanche cannot put in words; Local AI's own text is under Details.",
  },
  {
    key: "settings.localModels.issue.blocked",
    description: "Local Models row: plain sentence when a model is incompatible with this computer; Local AI's own reason is under Details.",
  },
  {
    key: "settings.localModels.issue.unavailable",
    description: "Local Models row: plain sentence when a model's download is unavailable; Local AI's own reason is under Details.",
  },
  {
    key: "settings.localModels.issue.runtime",
    description: "Local Models: plain sentence when the local engine reported an error; its own text is under Details.",
  },
  {
    key: "settings.localModels.runtime.engineBuild",
    description: "Local Models › Runtime, inside Details: label for the vendored inference engine's build (e.g. llama.cpp b10453).",
  },
  // Lot C — C2 (R3 F5/F6 leftovers, 25 Sep 2026).
  {
    key: "settings.providers.signInWithChatGpt",
    description: "Codex row in AI Providers (app/studio/settings/_components/CodexConnectionRow.tsx): the sign-in button; Codex signs in with the person's ChatGPT account. Same words as the setup guide's ChatGPT row. ChatGPT is a product name.",
  },
  {
    key: "settings.localModels.downloadsTitle",
    description: "Local Models › My Models (app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx): heading above models whose download is running, paused or failed, wherever it was started (the setup guide included).",
  },
  // C2, integrator follow-up: the free model is offered only where it can start.
  {
    key: "settings.setup.check.localAi.cannotStartHere",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when the free local model would not start on this computer, so it is not offered.",
  },
  {
    key: "settings.setup.check.localAi.cannotStartHereDetail",
    description: "Setup Guide and the walk: why nothing is downloaded, and the other ways to connect (ChatGPT, Claude, an API key). ChatGPT and Claude are product names.",
  },
  {
    key: "settings.setup.check.localAi.launchUnchecked",
    description: "Setup Guide and the walk: headline when this computer's hardware could not be read, so the free local model is not offered yet.",
  },
  {
    key: "settings.setup.check.localAi.launchUncheckedDetail",
    description: "Setup Guide and the walk: nothing downloads until the check works; check again or use another way to connect.",
  },
  {
    key: "settings.localModels.cannotStartHere",
    description: "Local Models › My Models › Downloading: a model whose download is listed but which would not start on this computer; its download is not continued, only cancelled.",
  },
  // C2, integrator follow-up 2: Discover and installed rows offer only what can start.
  {
    key: "settings.localModels.cannotStartHereInstalled",
    description: "Local Models › My Models: an installed model that would not start on this computer. Start is not offered; Remove still is.",
  },
  {
    key: "settings.localModels.discover.cannotStartHere",
    description: "Local Models › Discover: model detail note when its files would not start on this computer, so no Download is offered.",
  },
  {
    key: "settings.localModels.discover.cannotStartHereShort",
    description: "Local Models › Discover: short label shown in place of Download on a file that would not start on this computer.",
  },
  {
    key: "settings.localModels.discover.launchUnchecked",
    description: "Local Models › Discover: model detail note when this computer's hardware could not be read, so no Download is offered yet.",
  },
  // Lot D — D2 (Q85 "Plan: Pro", Q71 the Setup Guide names the tools it is true of).
  {
    key: "settings.common.planValue",
    description: "AI Providers and Safe reset: a connected account's plan, or a reset plan's id, with its label (\"Plan: Pro\"). The value is shown as reported.",
    placeholders: ["plan"],
  },
  {
    key: "settings.setup.check.providers.signedInWhenLastCheckedTools",
    description: "Setup Guide › Claude and ChatGPT sign-in, when the reading is not fresh: the tools that were signed in when last checked, by name.",
    placeholders: ["tools"],
  },
  // Lot G — G1 (UI-14): the Profile activity that belongs to another account.
  { key: "settings.navigation.profileActivityMismatch", description: "Settings UI copy used in app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx: Profile activity did not match the signed-in account." },
  { key: "settings.updates.automaticDownload.compactDescription", description: "Wave 2 settings copy." },
  { key: "settings.restore.projectProtectionUnavailable", description: "Reset cannot verify durable project protection; no data was deleted." },
  // Live register #84: provider family cards, release history, local model import and restore defaults.
  { key: "settings.providers.notAvailableYet", description: "AI providers ▸ family card: status of a connection Codevalanche cannot offer yet (e.g. the Muse subscription)." },
  { key: "settings.providers.meta.museSubscription", description: "AI providers ▸ Meta card: the name of the Muse subscription row that cannot be used from Codevalanche." },
  { key: "settings.providers.meta.museSubscriptionDescription", description: "AI providers ▸ Meta card: why the Muse subscription row has no sign-in button." },
  { key: "settings.providers.apiKeyMethod", description: "AI providers ▸ subscription card: badge naming a connection that uses an API key." },
  { key: "settings.about.dateUnavailable", description: "About ▸ Release history: shown in place of a release date the history does not carry." },
  { key: "settings.about.thirdPartyNotices", description: "About: row and page title for the licences of the third-party software Codevalanche includes." },
  { key: "settings.about.thirdPartyNoticesDescription", description: "About ▸ Third-party notices row: one line saying what the notices are." },
  { key: "settings.about.viewThirdPartyNotices", description: "About ▸ Third-party notices row: button that opens the notices page." },
  { key: "settings.about.loadingThirdPartyNotices", description: "About ▸ Third-party notices page: shown while the notices file is read." },
  { key: "settings.about.thirdPartyNoticesReadFailed", description: "About ▸ Third-party notices page when the request fails or returns empty text." },
  { key: "settings.about.thirdPartyNoticesUnavailable", description: "About ▸ Third-party notices page: the notices file could not be read; asks the reader to check the installation folder." },
  { key: "settings.about.privacyPolicy", description: "About: row naming the public privacy policy page on codevalanche.com." },
  { key: "settings.about.termsOfService", description: "About: row naming the public terms of service page on codevalanche.com." },
  { key: "settings.about.openInBrowser", description: "About ▸ Privacy Policy / Terms of Service rows: link that opens the page in the system browser." },
  { key: "settings.localModels.rowWorking", description: "Local models ▸ model row: progress text while an action runs and no percentage is known yet." },
  { key: "settings.localModels.imported", description: "Local models ▸ Import: confirmation after a model file was imported." },
  { key: "settings.restore.restoreCount", description: "Restore defaults card: primary button when more than one preference will be restored.", placeholders: ["count"], plural: true },
  // Live register #84: Claude account switch, local engine install, feedback form and restore defaults.
  { key: "settings.providers.claudeSwitch.signOutUnverified", description: "AI providers ▸ Claude card: switching accounts stopped because the old account's sign-out could not be confirmed." },
  { key: "settings.providers.claudeSwitch.startSignInFailed", description: "AI providers ▸ Claude card: switching accounts could not open sign-in for the new account." },
  { key: "settings.providers.claudeSwitch.pending", description: "AI providers ▸ Claude card: the account switch has not finished yet." },
  { key: "settings.localModels.engineInstallFailed", description: "Local models ▸ engine: the local AI engine install did not finish and gave no reason." },
  { key: "settings.feedback.notConfigured", description: "Feedback form: this build has nowhere to send feedback." },
  { key: "settings.feedback.confirmFirst", description: "Feedback form: the consent box was not ticked." },
  { key: "settings.feedback.descriptionLength", description: "Feedback form: the description is empty or longer than 4,000 characters." },
  { key: "settings.feedback.serviceUnavailable", description: "Feedback form: the feedback service could not be reached." },
  { key: "settings.feedback.notConfirmed", description: "Feedback form: the service did not confirm it received the feedback." },
  { key: "settings.restore.willChangeCount", description: "Restore defaults card: how many preferences the restore will change, when more than one.", placeholders: ["count"], plural: true },
  { key: "settings.feedback.account.receivedWithoutReference", description: "Confirmed account feedback delivery without an invented reference ID." },
  { key: "settings.feedback.account.identifiedSendPrivacy", description: "Privacy text for reviewed account-linked feedback, keeping technical reports local." },
  { key: "settings.feedback.signInToSend", description: "Feedback form: Submit pressed without a signed-in account and no other delivery; local reports stay available." },
  { key: "settings.feedback.rateLimited", description: "Feedback form: the account service refused because several messages were sent in a short time; the text is kept." },
  { key: "settings.feedback.notAccepted", description: "Feedback form: the account service refused the text itself (empty after filtering or too long); the text is kept." },
  { key: "settings.feedback.accountRestricted", description: "Feedback form: the account service refused this account (for example blocked); the text is kept." },
  // Lane T (#136): CLI install/update/check outcomes when a version or an error detail is missing.
  { key: "settings.cli.installSucceededNoVersion", description: "CLI row: install finished but the CLI reported no version.", placeholders: ["label"] },
  { key: "settings.cli.updateSucceededTo", description: "CLI row: update finished; the previous version was not known.", placeholders: ["label", "after"] },
  { key: "settings.cli.updateSucceededNoVersion", description: "CLI row: update finished but the CLI reported no new version.", placeholders: ["label"] },
  { key: "settings.cli.remediation.errorNoDetail", description: "CLI row: the CLI could not be checked and gave no error detail.", placeholders: ["label"] },
  // 13 Oct 2026 (lane B2, #190/#191): plain sentences that sit above a folded technical message.
  { key: "settings.providers.claudeStillSignedIn", description: "AI providers ▸ Claude card: the reason shown when Claude Code still reports a signed-in session after a disconnect." },
  { key: "settings.dialog.operationFailedPlain", description: "Settings dialog: the plain sentence above the folded technical message when a settings operation failed." },
  // Lane N4 (B4): damaged settings.json explanation and its one repair.
  { key: "settings.damagedFile.title", description: "Banner title when settings.json exists but cannot be read (torn, hand-edited or written by a newer version)." },
  { key: "settings.damagedFile.body", description: "Damaged settings banner: what the user sees as a consequence (providers and models hidden, saves refused) and the likely causes, in plain words." },
  { key: "settings.damagedFile.keepsCopy", description: "Damaged settings banner: reassurance that restoring defaults keeps a copy of the damaged file beside it (nothing is deleted)." },
  { key: "settings.damagedFile.restoring", description: "Damaged settings banner: the Restore defaults button while the restore runs." },
  { key: "settings.damagedFile.restored", description: "Damaged settings banner after a successful restore; fileName is the kept copy's file name.", placeholders: ["fileName"] },
  { key: "settings.damagedFile.restoreFailed", description: "Damaged settings banner: the restore did not complete; the damaged file is unchanged." },
  // Lane B1 (#205, 13 Oct 2026): the shortcut recorder's refusals and the condition choices, in words.
  { key: "settings.shortcuts.capture.tab", description: "Keyboard shortcut recorder: Tab is refused because it moves focus." },
  { key: "settings.shortcuts.capture.unreadable", description: "Keyboard shortcut recorder: the pressed key could not be read; try another." },
  { key: "settings.shortcuts.capture.needsModifier", description: "Keyboard shortcut recorder: a shortcut needs a modifier key or a function key." },
  { key: "settings.shortcuts.capture.reserved", description: "Keyboard shortcut recorder: the operating system owns this key combination." },
  { key: "settings.shortcuts.condition.everywhere", description: "Keyboard shortcut condition choice: the binding applies everywhere." },
  { key: "settings.shortcuts.condition.onlyComposerFocus", description: "Keyboard shortcut condition choice: only while the message box has focus." },
  { key: "settings.shortcuts.condition.exceptComposerFocus", description: "Keyboard shortcut condition choice: only while the message box does not have focus." },
  { key: "settings.shortcuts.condition.onlyTerminalFocus", description: "Keyboard shortcut condition choice: only while a terminal has focus." },
  { key: "settings.shortcuts.condition.exceptTerminalFocus", description: "Keyboard shortcut condition choice: only while no terminal has focus." },
  { key: "settings.shortcuts.condition.onlySidePanelOpen", description: "Keyboard shortcut condition choice: only while the side panel is open." },
  { key: "settings.shortcuts.condition.exceptSidePanelOpen", description: "Keyboard shortcut condition choice: only while the side panel is closed." },
  { key: "settings.shortcuts.condition.onlyPaletteOpen", description: "Keyboard shortcut condition choice: only while the command palette is open." },
  { key: "settings.shortcuts.condition.exceptPaletteOpen", description: "Keyboard shortcut condition choice: only while the command palette is closed." },
  { key: "settings.shortcuts.groups.start", description: "Keyboard Shortcuts Settings copy: Start screen group title" },
  // Local Models > Runtime: the pane's validation notices, labels and the per-model settings card
  // (CodevalancheDesktopLocalAiModelSettings.tsx) were English literals in every language.
  { key: "settings.localModels.runtime.customLimitRequired", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): refusal shown when saving with the Custom load guardrail selected and no memory limit entered." },
  { key: "settings.localModels.runtime.customLimitInvalid", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): notice shown while editing the custom memory limit field (gigabytes) when the number is not positive or outside the supported numeric range." },
  { key: "settings.localModels.runtime.contextTokensInvalid", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): notice shown while editing the default context field when the token count is outside the range printed next to the field." },
  { key: "settings.localModels.runtime.settingsSavedApplyOnLoad", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): confirmation after saving the runtime defaults when the engine returned no message of its own; load settings apply on the next model load." },
  { key: "settings.localModels.runtime.customLimitPlaceholder", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): placeholder of the custom memory limit field. The number is in gigabytes and may have a decimal part. GB is the unit symbol." },
  { key: "settings.localModels.runtime.activeRunsKeptPlan", description: "Local Models (app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx): notice after Reload now when a conversation is still using the model, so the new load plan waits until the model is idle." },
  { key: "settings.localModels.runtime.allModelsHeading", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): group title over the runtime settings that apply to every local model (idle unload, loading guardrails)" },
  { key: "settings.localModels.runtime.thisModelHeading", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): group title over the load and answer settings of the one installed model picked in it" },
  { key: "settings.localModels.runtime.resetToDefaults", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): small button beside Save that puts every runtime setting on the pane back to its default before saving" },
  { key: "settings.localModels.runtime.unsavedChanges", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): short note beside Save while a runtime setting was changed and not saved yet" },
  { key: "settings.localModels.runtime.idleUnloadRow", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): row label: how long an unused model stays loaded before it is unloaded" },
  { key: "settings.localModels.runtime.idleUnloadRowHint", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one line under the idle unload row label" },
  { key: "settings.localModels.runtime.never", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): idle unload choice: never unload the model" },
  { key: "settings.localModels.runtime.minutesShort", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): idle unload choice, a number of minutes, abbreviated", placeholders: ["count"] },
  { key: "settings.localModels.runtime.hoursShort", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): idle unload choice, a number of hours, abbreviated", placeholders: ["count"] },
  { key: "settings.localModels.runtime.guardrailsRowHint", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one line under the loading guardrails row before a mode is chosen" },
  { key: "settings.localModels.runtime.freeRamLabel", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): row label: free system memory right now" },
  { key: "settings.localModels.runtime.freeVramLabel", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): row label: free graphics memory right now" },
  { key: "settings.localModels.runtime.contextSmallForAgents", description: "Settings > Local Models, one model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): under the context row, when the planned window is below 32K tokens" },
  { key: "settings.localModels.runtime.contextFitsHint", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one line under the context row: the context this PC's memory plan fits for the model", placeholders: ["tokens"] },
  { key: "settings.localModels.runtime.kvCacheRowHint", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one line under the KV cache row: what the non-automatic choice costs" },
  { key: "settings.localModels.runtime.responseCapRowHint", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one line under the answer length limit row" },
  { key: "settings.localModels.runtime.samplingLabel", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): row label: the model's sampling settings (temperature and similar)" },
  { key: "settings.localModels.runtime.samplingRowHint", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one line under the sampling row" },
  { key: "settings.localModels.modelSettings.modelLabel", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): label in front of the picker that chooses which installed model the settings below apply to." },
  { key: "settings.localModels.modelSettings.targetAria", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): accessible name of the picker that chooses which installed model the settings apply to." },
  { key: "settings.localModels.modelSettings.noEntry", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): empty state when no installed model artifact can be edited yet; the person must install or refresh the exact model file first." },
  { key: "settings.localModels.modelSettings.contextRequired", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): refusal shown when saving with manual context selected and no token number entered." },
  { key: "settings.localModels.modelSettings.storedPreserved", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): sentence placed right after the engine's own explanation when this model's saved settings cannot be edited; it says nothing stored was changed." },

  { key: "settings.localModels.modelSettings.unsupportedSaved", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): alert shown when this model's saved settings exist but use a format this version cannot edit." },
  { key: "settings.providers.apiKeyHeading", description: "Settings > API keys (app/studio/settings/_components/ApiKeysSection.tsx): heading of one provider's API key row; the provider placeholder is the provider's name (Anthropic, OpenAI).", placeholders: ["provider"] },
  { key: "settings.providers.officialActionUnavailable", description: "Settings > Providers (app/studio/settings/_components/CodevalancheProviderOfficialAction.tsx): this provider has no official page to open, or this window cannot open one; retrying does not help." },
  { key: "settings.localModels.runtime.unsupportedSavedValue", description: "Local Models > Runtime (app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx): one saved runtime value is not supported by this version; it was kept. The setting placeholder is that row's label.", placeholders: ["setting"] },
  { key: "settings.localModels.modelSettings.contextLabel", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): label of the context window row; the number is counted in tokens." },
  { key: "settings.localModels.modelSettings.automatic", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): the choice that lets the app decide a model setting itself (context window, keep weights in memory, KV cache, parallel requests). Same word as the default context Automatic." },
  { key: "settings.localModels.modelSettings.contextAria", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): accessible name of the number field for the model's context window in tokens." },
  { key: "settings.localModels.modelSettings.keepWeights", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): label (also the accessible name) of the choice that keeps the model's weights resident in memory instead of letting the system page them out. Choices are Automatic, On and Off." },
  { key: "settings.localModels.modelSettings.thinking", description: "Label of the per-model Automatic/On/Off thinking control." },
  { key: "settings.localModels.modelSettings.thinkingHint", description: "Explains thinking defaults and that a fixed per-model choice applies from the next answer." },
  { key: "settings.localModels.modelSettings.saveFailed", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): failure notice when one model's settings could not be saved and the engine gave no reason of its own." },
  { key: "settings.localModels.modelSettings.on", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): choice of the Keep weights in memory setting that turns it on." },
  { key: "settings.localModels.modelSettings.off", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): choice of the Keep weights in memory setting that turns it off." },
  { key: "settings.localModels.modelSettings.parallelRequests", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): label (also the accessible name) of the number field for how many requests the model may serve at the same time." },
  { key: "settings.localModels.modelSettings.kvCache", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): label of the KV cache choice. KV cache is the model's attention key/value memory; KV is an acronym that stays as written." },
  { key: "settings.localModels.modelSettings.kvCacheAria", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): accessible name of the KV cache choice (Automatic or disable quantization)." },
  { key: "settings.localModels.modelSettings.kvDisableQuantization", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): KV cache choice that stores the cache without quantization, at full F16 precision. F16 is the number format name and stays as written." },
  { key: "settings.localModels.modelSettings.responseCapLabel", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): label of the cap on the length of ONE answer of this local model (W6 item 10)." },
  { key: "settings.localModels.modelSettings.responseCapAria", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): accessible name of the number field for the cap on one answer, in tokens." },
  { key: "settings.localModels.modelSettings.reloadNow", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): button shown when the model is loaded with older settings; it reloads the model now so the saved settings take effect." },
  { key: "settings.localModels.modelSettings.reloadRequested", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): notice after Reload now when the engine returned no message of its own; a conversation that is still running may delay the reload." },
  { key: "settings.localModels.modelSettings.reloadDeferred", description: "Local Models > Runtime > Settings for this model (app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx): failure notice after Reload now when the engine gave no reason of its own; the reload was not performed and will happen later." },
  { key: "settings.quickAsk.title", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): title of the card. Quick Ask is a small always-on-top box opened from anywhere with a global keyboard shortcut; keep the same name as the tray menu's Quick Ask item." },
  { key: "settings.quickAsk.description", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): one-sentence explanation under the title: what the box is and that what is typed there starts a new conversation in the project open in Codevalanche." },
  { key: "settings.quickAsk.enabledLabel", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): label of the switch that turns the global keyboard shortcut for Quick Ask on or off." },
  { key: "settings.quickAsk.change", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): button that starts recording a new keyboard shortcut." },
  { key: "settings.quickAsk.pressKeys", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): shown in place of the shortcut while recording: the person should press the new key combination now." },
  { key: "settings.quickAsk.useDefault", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): button that puts back the default shortcut (Ctrl+Alt+Space)." },
  { key: "settings.quickAsk.refusal.unreadable", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): refusal after recording: the pressed key cannot be a Quick Ask key; only letters, digits, Space and F1-F24 can." },
  { key: "settings.quickAsk.refusal.needsTwoModifiers", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): refusal after recording: a letter, digit or Space needs two of the modifier keys Ctrl, Alt and Shift (key names stay as written on keyboards in that language)." },
  { key: "settings.quickAsk.refusal.altgrCollision", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): refusal after recording: Ctrl+Alt plus a letter or digit is AltGr on many keyboards and types characters such as @, so Shift must be added." },
  { key: "settings.quickAsk.refusal.needsModifier", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): refusal after recording: a function key needs Ctrl, Alt or Shift." },
  { key: "settings.quickAsk.refusal.reserved", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): refusal after recording: the combination (Windows key chords, Alt+F4) belongs to the operating system." },
  { key: "settings.quickAsk.heldByOtherApp", description: "Settings > Desktop app > Keyboard shortcuts > Quick Ask card (app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx): shown when another application already holds the saved shortcut, so Quick Ask cannot open with it; the person is asked to choose a different shortcut." },
  { key: "settings.exportLogs.title", description: "Settings > Provide feedback: the one Export logs action (section title, button and save-dialog title)." },
  { key: "settings.diagnosticPack.description", description: "Diagnostic pack: what the zip contains and what is removed or never included." },
  { key: "settings.diagnosticPack.creating", description: "Diagnostic pack: busy label of the create button." },
  { key: "settings.diagnosticPack.createFailed", description: "Diagnostic pack: creating failed or the final safety check refused; nothing saved." },
  {
    key: "settings.diskCleanup.title",
    description: "Disk cleanup: section title.",
  },
  {
    key: "settings.diskCleanup.description",
    description: "Disk cleanup: what is kept under a limit and what is never touched.",
  },
  {
    key: "settings.diskCleanup.lastRun",
    description: "Disk cleanup: result of the last run.",
    placeholders: ["bytes"],
  },
  {
    key: "settings.diskCleanup.neverRun",
    description: "Disk cleanup: no run yet in this session.",
  },
  {
    key: "settings.diskCleanup.cleanNow",
    description: "Disk cleanup: run now button.",
  },
  {
    key: "settings.diskCleanup.cleaning",
    description: "Disk cleanup: busy label.",
  },
  {
    key: "settings.diskCleanup.cleanFailed",
    description: "Disk cleanup: the run did not happen.",
  },
  {
    key: "settings.codexWindowsSandbox.title",
    description: "Codex Windows sandbox row: its label.",
  },
  {
    key: "settings.codexWindowsSandbox.ready",
    description: "Codex Windows sandbox row: the person's Codex uses its elevated Windows sandbox and it is set up.",
  },
  {
    key: "settings.codexWindowsSandbox.setupNeeded",
    description: "Codex Windows sandbox row: the one-time setup has not been done.",
  },
  {
    key: "settings.codexWindowsSandbox.updateNeeded",
    description: "Codex Windows sandbox row: the setup was done by an older Codex and must run again.",
  },
  {
    key: "settings.codexWindowsSandbox.setUp",
    description: "Codex Windows sandbox row: button that starts Codex's own one-time setup (Windows shows its UAC prompt).",
  },
  {
    key: "settings.codexWindowsSandbox.update",
    description: "Codex Windows sandbox row: button that runs the setup again after a Codex update.",
  },
  {
    key: "settings.codexWindowsSandbox.waiting",
    description: "Codex Windows sandbox row: the setup is running and waiting for Windows.",
  },
  {
    key: "settings.codexWindowsSandbox.failed",
    description: "Codex Windows sandbox row: the setup did not finish.",
  },
  {
    key: "settings.codexOwnHistory.title",
    description: "Codex separate history row: its label.",
  },
  {
    key: "settings.codexOwnHistory.description",
    description: "Codex separate history row: one official Codex sign-in inside Codevalanche keeps its conversations apart from the Codex app; same account; the Codex app stays signed in.",
  },
  {
    key: "settings.codexOwnHistory.signIn",
    description: "Codex separate history row: button that opens Codex's own sign-in in the browser, once.",
  },
  {
    key: "settings.codexOwnHistory.waiting",
    description: "Codex separate history row: waiting for the sign-in to finish in the browser.",
  },
  {
    key: "settings.codexOwnHistory.failed",
    description: "Codex separate history row: the sign-in could not be opened.",
  },
  { key: "settings.help.title", description: "Local diagnostic export: title." },
  { key: "settings.diagnosticExport.saved", description: "Local diagnostic export: saved." },
  { key: "settings.diagnosticExport.cancelled", description: "Local diagnostic export: cancelled." },
  { key: "settings.diagnosticExport.failed", description: "Local diagnostic export failed; a new filename avoids overwriting an existing file." },
  { key: "settings.diagnosticExport.collectFailed", description: "Export logs failed because the diagnostic route answered diagnostic_export_failed (lib/desktop/exportLogs/codevalancheExportLogsClient.ts): Codevalanche could not collect the logs. Try again in a moment. If it keeps happening, restart Codevalanche." },
  { key: "settings.diagnosticExport.saveFailed", description: "Export logs failed because the save dialog answered diagnostic_save_failed (lib/desktop/exportLogs/codevalancheExportLogsClient.ts): The file could not be saved there. Choose another folder or a new file name, then try again." },
  ...LOCAL_PC_PROFILE_KEYS,
] as const
