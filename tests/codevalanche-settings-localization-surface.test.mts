import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"

import { Node, Project, SyntaxKind, type SourceFile, type VariableDeclaration } from "ts-morph"
import { CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS } from "../lib/localization/codevalancheStudioWebRemoteLocaleKeys.ts"
import { HookFixture, deferred, find, nodes, settle } from "./_helpers/codevalancheSettingsOwnershipHarness.mts"
import * as appIcons from "../lib/ui/codevalanche-app-icon.ts"

import { createCodevalancheTranslator } from "../lib/localization/codevalancheLocaleMessages.ts"
import { listCodevalancheMessageForms } from "../lib/localization/codevalancheLocaleBundleContract.ts"
import { getCodevalancheLocaleBundle, listCodevalancheLocaleBundles } from "../lib/localization/codevalancheLocaleBundleRegistry.ts"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettingsMessage,
} from "../lib/localization/codevalancheSettingsLocalization.ts"
import {
  asCodevalancheSettingsTranslationKey,
  CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS,
} from "../lib/localization/codevalancheSettingsLocaleKeys.ts"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")

/**
 * Reviewed production census for the Settings route and the Studio-owned
 * Settings dialog/model which render its navigation and load failures.
 */
const SETTINGS_PRODUCTION_FILES = [
  "app/studio/settings/_components/CodevalancheSettingsSaveFeedback.tsx",
  "app/studio/settings/_components/CodevalancheSettingsRow.tsx",
  "app/studio/settings/_components/codevalancheSettingsSchema.ts",
  "app/studio/settings/_components/codevalancheSettingsSearchSchema.ts",
  "app/studio/settings/_components/SettingsNavigationScroll.tsx",
  "app/studio/settings/_components/feedback/codevalancheFeedbackSubmit.ts",
  "app/studio/settings/_components/feedback/codevalancheAccountFeedbackSend.ts",
  "app/studio/settings/_components/feedback/codevalancheFeedbackAccountContext.tsx",
  "app/studio/_components/codevalancheDesktopSettingsPanelModel.ts",
  "app/studio/_components/codevalancheStudioProjectTabsStore.ts",
  "app/studio/_components/CodevalancheStudioSettingsDialog.tsx",
  "app/studio/_components/CodevalancheStudioNativeDefaultModelOptions.tsx",
  "app/studio/settings/_components/AiProviderFamiliesSection.tsx",
  // The actual flat Connections center, its browser owners and presentation.
  "app/studio/settings/_components/AiConnectionActionConfirmation.tsx",
  "app/studio/settings/_components/AiConnectionAntigravityLimits.tsx",
  "app/studio/settings/_components/aiConnectionAntigravityUsageRequest.ts",
  "app/studio/settings/_components/aiConnectionApiActions.ts",
  "app/studio/settings/_components/AiConnectionDetails.tsx",
  "app/studio/settings/_components/AiConnectionModelsOptions.tsx",
  "app/studio/settings/_components/AiConnectionProof.tsx",
  "app/studio/settings/_components/aiConnectionModelsOptionsModel.ts",
  "app/studio/settings/_components/AiConnectionFields.tsx",
  // Your AIs limits and saved resets (de6d8a77a, 5eeb84452, 91823762a).
  "app/studio/settings/_components/AiConnectionLimitsCard.tsx",
  "app/studio/settings/_components/aiConnectionLimitsSource.ts",
  "app/studio/settings/_components/aiConnectionPageModel.ts",
  "app/studio/settings/_components/AiConnectionSavedResets.tsx",
  "app/studio/settings/_components/AiConnectionClaudeResets.tsx",
  "app/studio/settings/_components/aiConnectionPaceWarningModel.ts",
  "app/studio/settings/_components/aiConnectionSavedResetsModel.ts",
  // Your AIs round 2 (#7): the AI's program on one line under the connection's name.
  "app/studio/settings/_components/AiConnectionCliLine.tsx",
  "app/studio/settings/_components/aiConnectionCliLineModel.ts",
  // Your AIs round 2 (#8): one "Limits left" card for Codex and Claude.
  "app/studio/settings/_components/aiConnectionLimitsLeftModel.ts",
  "app/studio/settings/_components/AiConnectionAcpManualForm.tsx",
  "app/studio/settings/_components/AiConnectionDedicatedFields.tsx",
  "app/studio/settings/_components/AiConnectionsAcpCatalog.tsx",
  "app/studio/settings/_components/aiConnectionsAcpActions.ts",
  // One harness-to-CLI lookup from the registry (duplicate-code 0008, 338e01fcd).
  "app/studio/settings/_components/aiConnectionsCliIdentity.ts",
  "app/studio/settings/_components/aiConnectionsAcpAuthentication.ts",
  "app/studio/settings/_components/aiConnectionsAcpOffers.ts",
  "app/studio/settings/_components/aiConnectionsAcpSetupFlow.ts",
  "app/studio/settings/_components/codevalancheDesktopClaudeAuthRefresh.ts",
  "app/studio/settings/_components/aiConnectionsAuthenticationAction.ts",
  "app/studio/settings/_components/aiConnectionsClientOwner.ts",
  "app/studio/settings/_components/aiConnectionsConfiguredActions.ts",
  "app/studio/settings/_components/aiConnectionsFocus.ts",
  "app/studio/settings/_components/AiConnectionsList.tsx",
  "app/studio/settings/_components/aiConnectionsLocalAction.ts",
  "app/studio/settings/_components/aiConnectionsManagedBrowserActions.ts",
  "app/studio/settings/_components/aiConnectionsOffers.ts",
  "app/studio/settings/_components/aiConnectionsClaudeSignOut.ts",
  // Split out of large Settings sections (Lots 5-2b, 7-1, 7-2), plus the credits model and the named errors.
  "app/studio/settings/_components/CodevalancheAppearanceRowPrimitives.tsx",
  "app/studio/settings/_components/CodevalancheAppearanceThemePackEditor.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiAdvancedView.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiCancelDownloadButton.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiLibraryRows.tsx",
  "app/studio/settings/_components/aiConnectionCreditsModel.ts",
  "app/studio/settings/_components/codevalancheDesktopLocalAiSectionActions.ts",
  "app/studio/settings/_components/codevalancheDesktopSettingsPanelTypes.ts",
  "app/studio/settings/_components/codevalancheSettingsErrors.ts",
  "app/studio/settings/_components/codevalancheSettingsInlineEscape.ts",
  "app/studio/settings/_components/aiConnectionsOperationOwner.ts",
  "app/studio/settings/_components/aiConnectionsOrder.ts",
  "app/studio/settings/_components/aiConnectionsPendingIntentJournal.ts",
  "app/studio/settings/_components/aiConnectionsPresentation.tsx",
  "app/studio/settings/_components/aiConnectionsProfileObservation.ts",
  "app/studio/settings/_components/aiConnectionsRefresh.ts",
  "app/studio/settings/_components/aiConnectionsRuntimeEnrichment.ts",
  "app/studio/settings/_components/AiConnectionsRuntimeSetup.tsx",
  "app/studio/settings/_components/AiConnectionsSection.tsx",
  "app/studio/settings/_components/AiConnectionsSettings.tsx",
  "app/studio/settings/_components/aiConnectionsSettingsTypes.ts",
  "app/studio/settings/_components/AiConnectionsSubscriptionUsage.tsx",
  "app/studio/settings/_components/aiConnectionsSubscriptionUsageProjection.ts",
  "app/studio/settings/_components/aiConnectionStatePresentation.ts",
  "app/studio/settings/_components/aiConnectionsUiContracts.ts",
  "app/studio/settings/_components/aiProviderKeyRecognition.ts",
  "app/studio/settings/_components/AiConnectionWizard.tsx",
  "app/studio/settings/_components/useAiConnectionsFocus.ts",
  "app/studio/settings/_components/useAiConnectionsOrder.ts",
  // Favorite models: a section at the top of AI Providers and its direct picker.
  "app/studio/settings/_components/AiProviderModelFavoritesSection.tsx",
  "app/studio/settings/_components/CodevalancheFavoriteModelMenu.tsx",
  "app/studio/settings/_components/anthropicUsageCardModel.ts",
  "app/studio/settings/_components/ApiKeysSection.tsx",
  "app/studio/settings/_components/codevalancheAppArchiveGroupingModel.ts",
  "app/studio/settings/_components/codevalancheAppArchiveModel.ts",
  "app/studio/settings/_components/CodevalancheAppArchiveSection.tsx",
  // #94: the App Archive's removed projects, whose deletion the person finishes.
  "app/studio/settings/_components/codevalancheAppRemovedProjectsModel.ts",
  "app/studio/settings/_components/CodevalancheAppRemovedProjectsSection.tsx",
  "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx",
  "app/studio/settings/_components/CodevalancheComposerPredictionSetting.tsx",
  "app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx",
  "app/studio/settings/_components/CodevalancheDesktopAboutLegal.tsx",
  "app/studio/settings/_components/codevalancheDesktopAuthOperation.ts",
  "app/studio/settings/_components/codevalancheDesktopClaudeAccountSwitch.ts",
  // Request validation and lifecycle actions used by the CLI Settings panel.
  "app/studio/settings/_components/codevalancheDesktopCliMaintenanceActions.ts",
  "app/studio/settings/_components/codevalancheDesktopComputerUseSettingsModel.ts",
  "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx",
  "app/studio/settings/_components/CodevalancheDesktopImportSection.tsx",
  "app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts",
  "app/studio/settings/_components/t3ImportScope.ts",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiDiscoverPane.tsx",
  "app/studio/settings/_components/codevalancheDesktopLocalAiDiscoverReadme.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiEngineControls.tsx",
  // Astra 91: one Library row and its pure model replace the three row components.
  "app/studio/settings/_components/CodevalancheDesktopLocalAiLibraryRow.tsx",
  "app/studio/settings/_components/codevalancheDesktopLocalAiLibraryModel.ts",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiSettingsRows.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiModelSettings.tsx",
  "app/studio/settings/_components/CodevalancheDesktopLocalAiProducerMark.tsx",
  "app/studio/settings/_components/codevalancheDesktopLocalAiRowRuntimeControls.ts",
  "app/studio/settings/_components/codevalancheDesktopLocalAiRuntimeDraftModel.ts",
  "app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts",
  "app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx",
  "app/studio/settings/_components/CodevalancheMobileBridgeDeviceList.tsx",
  "app/studio/settings/_components/CodevalancheDesktopWebRemoteSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopWebRemoteView.tsx",
  "app/studio/settings/_components/CodevalancheDesktopPluginIcons.tsx",
  "app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard.tsx", // W6-TRAY: the Quick Ask shortcut card
  "app/studio/settings/_components/codevalancheDesktopPluginsSectionModel.ts",
  "app/studio/settings/_components/codevalancheDesktopProfileDraftModel.ts",
  "app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents.ts",
  "app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsActivityInboxSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsArchiveAutomationSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsAtoms.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsCompanionSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsBrowserSection.tsx",
  // Owner 12 Oct: Browser ▸ Browsing history as its own page. The page draws
  // its copy from `settings.browser.history*`; the model beside it holds no
  // copy at all (grouping, search, paging and selection over the store rows).
  "app/studio/settings/_components/CodevalancheDesktopSettingsBrowserHistoryPage.tsx",
  "app/studio/settings/_components/codevalancheDesktopBrowserHistoryModel.ts",
  "app/studio/settings/_components/CodevalancheDesktopSettingsComputerUseSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsLanguageSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsLimitsSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx",
  "app/studio/settings/_components/DesktopDeferredSettingsSection.tsx",
  "app/studio/settings/_components/desktopSettingsSections.tsx",
  "app/studio/settings/_components/desktopSettingsSectionState.ts",
  "app/studio/settings/_components/codevalancheDesktopSettingsFailure.ts",
  "app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts",
  "app/studio/settings/_components/CodevalancheDesktopSettingsPluginDetails.tsx",
  "app/studio/settings/_components/PluginAccessPreview.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsPluginsAddMcpDialog.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx",
  "app/studio/settings/_components/CodevalancheSettingsMcpEvidence.tsx",
  "app/studio/settings/_components/CodevalancheSupabaseSection.tsx",
  "app/studio/settings/_components/CodevalancheSignInLinkFallback.tsx",
  "app/studio/settings/_components/CodevalancheVercelSettings.tsx",
  "app/studio/settings/_components/vercelReconnect.ts",
  "app/studio/settings/_components/CodevalancheTerminalCommandRow.tsx",
  "app/studio/settings/_components/CodevalancheTranscriptDensityRow.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsPowerSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsProjectsSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsCard.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsRestoreDefaultsSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsUpdatesSection.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx",
  "app/studio/settings/_components/CodevalancheVoiceEngineList.tsx",
  "app/studio/settings/_components/CodevalancheNaturalVoicePanel.tsx",
  // Lot 4 / 4D.1: the section-visibility context. It renders no copy at all —
  // it is a provider plus a hook — but the census is an exact match against what
  // is on disk, so it is listed rather than excluded.
  // The 4D.1 precedence, in `.ts` rather than `.tsx` so a node test can import
  // it (the runner strips types from `.ts` and refuses `.tsx`). It carries no
  // copy of any kind — it is one pure function over two booleans.
  "app/studio/settings/_components/codevalancheDesktopSettingsObservationPolicy.ts",
  "app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity.tsx",
  "app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts",
  "app/studio/settings/_components/CodevalancheDesktopSetupGuideSection.tsx",
  "app/studio/settings/_components/codevalancheDesktopSubscriptionAuthPolling.ts",
  // The after-update card and its notes window, opened by the gate above.
  "app/studio/settings/_components/CodevalancheDesktopWhatsNewCard.tsx",
  "app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx",
  "app/studio/settings/_components/CodevalancheKeyboardShortcutRecorder.tsx",
  "app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx",
  "app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx",
  "app/studio/settings/_components/codevalancheProfileCoverage.ts",
  "app/studio/settings/_components/codevalancheProfileShare.ts",
  "app/studio/settings/_components/CodevalancheProfileShareDialog.tsx",
  "app/studio/settings/_components/CodevalancheProviderOfficialAction.tsx",
  "app/studio/settings/_components/CodevalancheRemotePcList.tsx",
  "app/studio/settings/_components/CodevalancheRemotePcsSection.tsx",
  "app/studio/settings/_components/codevalancheProviderOfficialActions.ts",
  // A subscription ring's Details lands on its account's row. No copy: it opens,
  // scrolls, focuses and lights what the cards already render.
  "app/studio/settings/_components/codevalancheProviderSettingsReveal.ts",
  // Codex's existing sandbox setup is reused inside configured connection details.
  "app/studio/settings/_components/CodexWindowsSandboxRow.tsx",
  "app/studio/settings/_components/export-logs/CodevalancheExportLogsSection.tsx",
  "app/studio/settings/_components/disk-cleanup/CodevalancheDiskCleanupSection.tsx",
  "app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx",
  "app/studio/settings/_components/providerConnectionUsageProjection.ts",
  "app/studio/settings/_components/providerFamilyReorder.ts",
  "app/studio/settings/_components/ImportSourceLogo.tsx",
  "app/studio/settings/_components/ProviderSubscriptionShared.tsx",
  // Lot D9: the shared models-authority snapshot hook the provider cards read.
  // It holds no copy.
  "app/studio/settings/_components/SettingsProviderCatalogState.tsx",
  "app/studio/settings/_components/UnsupportedSavedProviders.tsx",
  "app/studio/settings/_components/YourAisLocalModels.tsx",
  // New Settings file (12 Oct 2026): the pointer reorder the provider list and
  // the favorites share. It holds no copy - every label stays at its callers.
  "app/studio/settings/_components/useCodevalancheSettingsPointerReorder.ts",
  // The save-focus hook the Settings sections share. It holds no copy.
  "app/studio/settings/_components/useCodevalancheSettingsSaveFocus.ts",
  "app/studio/settings/page.tsx",
  // Codevalanche's own Codex sign-in row on the Codex page (3377df635).
  "app/studio/settings/_components/CodexOwnHistorySignInRow.tsx",
  // Your AIs: a verified key switches its route on, saved keys are checked (1486591b7). No copy.
  "app/studio/settings/_components/aiConnectionsApiKeyRoute.ts",
  "app/studio/settings/_components/aiConnectionsAutoVerify.ts",
  // Settings > App Archive > Storage row (56c576aa5).
  "app/studio/settings/_components/storage/CodevalancheStorageSection.tsx",
  // Settings > App Archive > Disk space (n10 H2.5 f63524e4).
  "app/studio/settings/_components/storage/CodevalancheDiskSpaceSection.tsx",
] as const

const SETTINGS_IMPORTED_COPY_AUTHORITIES = [
  "app/studio/_components/codevalancheAppearanceSettingsModel.ts",
  "lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts",
  "lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts",
  "lib/desktop/codevalancheDesktopCliQualification.ts",
  "lib/desktop/codevalancheDesktopLocalAiCatalog.ts",
] as const

const AUTHORITY_VISIBLE_FIELDS = new Set([
  "ariaValueText",
  "description",
  "detail",
  "empty",
  "headline",
  "hardwareLabel",
  "hint",
  "label",
  "languageNotes",
  "message",
  "note",
  "reason",
  "roleLabel",
  "speedNote",
  "statusLabel",
  "summary",
  "contextLabel",
  "title",
])

const AUTHORITY_TECHNICAL_ALLOWLIST: ReadonlyArray<{
  file: string
  value: string
  reason: string
}> = [
  { file: "lib/desktop/codevalancheDesktopLocalAiCatalog.ts", value: "Qwen3.8 27B", reason: "exact model display name from the signed catalog" },
  { file: "lib/desktop/codevalancheDesktopLocalAiCatalog.ts", value: "DeepSeek R1 Distill Qwen 14B", reason: "exact model display name" },
  { file: "lib/desktop/codevalancheDesktopLocalAiCatalog.ts", value: "Gemma 4 26B-A4B", reason: "exact model display name from the signed catalog" },
  { file: "lib/desktop/codevalancheDesktopLocalAiCatalog.ts", value: "LFM2.5 24B-A2B", reason: "exact model display name from the signed catalog" },
  { file: "app/studio/_components/codevalancheAppearanceSettingsModel.ts", value: "Inter", reason: "exact installed font-family display name" },
  { file: "app/studio/_components/codevalancheAppearanceSettingsModel.ts", value: "Segoe UI", reason: "exact installed font-family display name" },
  { file: "app/studio/_components/codevalancheAppearanceSettingsModel.ts", value: "Cascadia Code", reason: "exact installed font-family display name" },
  { file: "app/studio/_components/codevalancheAppearanceSettingsModel.ts", value: "Consolas", reason: "exact installed font-family display name" },
  // Owner, 11 Oct 2026: for these states the Installed CLIs row shows only its
  // badge (or the Install button) and no sentence, so their locale keys were
  // removed. The English text below stays only in the inventory API payload,
  // which Settings never renders (`cli.remediation.message` is asserted absent
  // from the panel), so it has no Settings resource to project through.
  ...[
    "The Codex binary shipped with Codevalanche is",
    ", but this build requires",
    ". Repair or reinstall Codevalanche; installing a Codex CLI yourself will not change this.",
    "is installed and Codevalanche can reach it. No sign-in evidence is required for this CLI.",
    "is ready. Codevalanche found it through a login shell, not the inherited PATH — if it ever disappears, add its directory to the PATH your desktop session uses.",
    "The Codex binary that ships with Codevalanche is missing from this installation. Repair or reinstall Codevalanche — installing a Codex CLI yourself will not be used, because Codevalanche only runs its own pinned binary.",
  ].map((value) => ({
    file: "lib/desktop/codevalancheDesktopCliQualification.ts",
    value,
    reason: "API-only CLI remediation text for a state Settings shows as a badge without a sentence",
  })),
]

const SETTINGS_TECHNICAL_LITERAL_ALLOWLIST: ReadonlyArray<{
  file: string
  value: string
  reason: string
}> = [
  { file: "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx", value: "return price * quantity;", reason: "Decorative source-code example, intentionally identical in every language." },
  { file: "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx", value: "const total = price * quantity;", reason: "Decorative source-code example, intentionally identical in every language." },
  { file: "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx", value: "return total;", reason: "Decorative source-code example, intentionally identical in every language." },
  { file: "app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts", value: "studio.projectSettings.navTitle", reason: "Registered Studio translation key passed to the Studio translator, not literal copy." },
  { file: "app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts", value: "studio.projectSettings.navDescription", reason: "Registered Studio translation key passed to the Studio translator, not literal copy." },
  { file: "app/studio/settings/_components/CodevalancheDesktopSettingsProjectsSection.tsx", value: "studio.projectSettings.project", reason: "Registered Studio translation key passed to the Studio translator, not literal copy." },
  // 1e74bc0f6 moved the empty Projects text from a <p> child into the shared EmptyState `message` prop: still t(key).
  { file: "app/studio/settings/_components/CodevalancheDesktopSettingsProjectsSection.tsx", value: "studio.projectSettings.noProjects", reason: "Registered Studio translation key passed to the Studio translator (EmptyState message), not literal copy." },
  // Recipes got their own Settings page (adf48d78f), named like Projects through the Studio translator.
  { file: "app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts", value: "studio.recipes.title", reason: "Registered Studio translation key passed to the Studio translator, not literal copy." },
  { file: "app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts", value: "studio.recipes.navDescription", reason: "Registered Studio translation key passed to the Studio translator, not literal copy." },
  { file: "app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx", value: "studio.projectSettings.navTitle", reason: "The Workspace menu's Projects tab (Settings 20 -> 10 menus, 23 Nov 2026) keeps the Projects page's own Studio label, passed to the Studio translator." },
  { file: "app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx", value: "studio.recipes.title", reason: "The Workspace menu's Recipes tab (Settings 20 -> 10 menus, 23 Nov 2026) keeps the Recipes page's own Studio label, passed to the Studio translator." },
  {
    file: "app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx",
    value: "studio.failure.retryHint",
    reason: "Studio resource key handed to studioT for the shared retry hint (1.1.0), now inside Astra 77's ErrorState variable; a translation key, not copy",
  },
  { file: "app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx", value: "` · ${runtime.kvCacheType.toUpperCase()}`", reason: "Separator plus the engine's own KV-cache type name (for example Q8_0), the same in every language; a technical token, not copy." },
  { file: "app/studio/settings/_components/aiConnectionCliLineModel.ts", value: "`bun add -g ${pkg}`", reason: "f14: the package manager's own update command, typed the same in every language; shown as a command, not as copy." },
  { file: "app/studio/settings/_components/aiConnectionCliLineModel.ts", value: "`pnpm add -g ${pkg}`", reason: "f14: the package manager's own update command, typed the same in every language; shown as a command, not as copy." },
  { file: "app/studio/settings/_components/aiConnectionCliLineModel.ts", value: "`npm install -g ${pkg}`", reason: "f14: the package manager's own update command, typed the same in every language; shown as a command, not as copy." },
  { file: "app/studio/settings/_components/CodevalancheSupabaseSection.tsx", value: "Supabase", reason: "Official service brand name, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionFields.tsx", value: "OpenRouter", reason: "1.1.74.2: name of a provider or local server on its one-click preset button, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionFields.tsx", value: "Groq", reason: "1.1.74.2: name of a provider or local server on its one-click preset button, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionFields.tsx", value: "Together AI", reason: "1.1.74.2: name of a provider or local server on its one-click preset button, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionFields.tsx", value: "Fireworks", reason: "1.1.74.2: name of a provider or local server on its one-click preset button, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionFields.tsx", value: "LM Studio", reason: "1.1.74.2: name of a provider or local server on its one-click preset button, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionFields.tsx", value: "vLLM", reason: "1.1.74.2: name of a provider or local server on its one-click preset button, rendered identically in every supported language." },
  { file: "app/studio/settings/_components/AiConnectionWizard.tsx", value: "sk-ant-…, sk-proj-…, AIza…", reason: "1.1.74.2: the paste field shows the beginnings of real key formats as its placeholder; key prefixes are the same in every language." },
  {
    file: "app/studio/settings/_components/CodevalancheSettingsRow.tsx",
    // One scale (16 Nov 2026): the row note is the caption role and its width follows the text unit
    // (was "mt-1 max-w-md text-platform-meta leading-4 text-[var(--ui-text-placeholder)]").
    // UI consolidation (26 Nov 2026) renamed the colour role to --cv-fg-muted; the class is otherwise unchanged.
    value: "mt-1 max-w-[calc(var(--cv-u)*448)] text-platform-caption text-[var(--cv-fg-muted)]",
    reason: "Unchanged row-note CSS moved with the common row; class names are not interface copy",
  },
  { file: "app/studio/settings/_components/AiConnectionClaudeResets.tsx", value: "studio.subscriptions.claudeResets.title", reason: "Locale resource key passed to studioT(), not authored copy." },
  { file: "app/studio/settings/_components/AiConnectionClaudeResets.tsx", value: "studio.subscriptions.claudeResets.confirmTitle", reason: "Locale resource key passed to studioT(), not authored copy." },
  { file: "app/studio/settings/_components/AiConnectionClaudeResets.tsx", value: "studio.subscriptions.claudeResets.continue", reason: "Locale resource key passed to studioT(), not authored copy." },
  { file: "app/studio/settings/_components/aiConnectionCreditsModel.ts", value: "studio.subscriptions.credits.balance", reason: "Locale resource key passed to t() for the Limits left credits row label, not authored copy." },
  { file: "app/studio/settings/_components/aiConnectionCreditsModel.ts", value: "studio.subscriptions.extra.label", reason: "Locale resource key passed to t() for the Limits left credits row label, not authored copy." },
  {
    file: "app/studio/settings/_components/CodevalancheNaturalVoicePanel.tsx",
    value: "Hello. I can read your replies aloud on this computer.",
    reason: "English-only audible sample text sent to the local English voice, not interface copy",
  },
  {
    file: "app/studio/settings/_components/CodevalancheDesktopSettingsPowerSection.tsx",
    value: "power.keepAwake.label",
    reason: "closed Power resource identifier resolved before it reaches the accessible label",
  },
  {
    file: "app/studio/settings/_components/codevalancheDesktopLocalAiRowRuntimeControls.ts",
    value: "`${root}.hardware`",
    reason: "closed catalog locale key assembled from the signed Local AI model identifier",
  },
  {
    file: "app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx",
    value: "GPU",
    reason: "hardware acronym rendered identically across every supported locale",
  },
  {
    file: "app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx",
    value: "RAM",
    reason: "hardware acronym rendered identically across every supported locale",
  },
  {
    // Lane B4 (R3-9): the build tag moved off the "Installed" line into the
    // Runtime tab's Details disclosure, so it no longer carries the " · " joint.
    file: "app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane.tsx",
    value: "llama.cpp b10453",
    reason: "vendored runtime build identifier, a technical fact never translated",
  },
]

/**
 * AST roots whose authored presentation data reaches Settings. This excludes
 * unrelated authorities that happen to share a module (for example the Voice
 * composer resolver) while still following every nested array/map/template
 * beneath each imported Settings projection root.
 */
const AUTHORITY_SETTINGS_DATAFLOW_ROOTS: Readonly<Record<string, readonly string[]>> = {
  "app/studio/_components/codevalancheAppearanceSettingsModel.ts": [
    "CODEVALANCHE_APPEARANCE_UI_FONT_OPTIONS",
    "CODEVALANCHE_APPEARANCE_CODE_FONT_OPTIONS",
    "CODEVALANCHE_APPEARANCE_MODE_OPTIONS",
    "CODEVALANCHE_APPEARANCE_DENSITY_OPTIONS",
    "listCodevalancheAppearanceControlRows",
    "listCodevalancheAppearanceThemePackControlRows",
    "evaluateCodevalancheAppearanceReadability",
  ],
  "lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts": [
    "CODEVALANCHE_VOICE_MODEL_VARIANTS",
    "isCodevalancheVoiceModelInstallable",
  ],
  "lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts": [
    "CODEVALANCHE_VOICE_PROVIDER_VERDICTS",
  ],
  "lib/desktop/codevalancheDesktopLocalAiCatalog.ts": [
    "CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS",
    "CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG_CANDIDATES",
  ],
  "lib/desktop/codevalancheDesktopCliQualification.ts": [
    "CODEVALANCHE_DESKTOP_CLI_LABELS",
    "CODEVALANCHE_DESKTOP_CLI_DISCOVERY_SOURCE_LABELS",
    "CODEVALANCHE_DESKTOP_CLI_STATE_LABELS",
    "deriveCodevalancheDesktopCliRemediation",
    "buildCodevalancheDesktopCliMissingRemediation",
  ],
}

const REVIEWED_VISIBLE_TOKENS = new Map<string, string>([
  ...["Codevalanche", "Anthropic", "Claude", "Claude Code", "Codex", "ChatGPT", "Z.ai", "ZCode", "OpenAI", "DeepSeek", "Local AI", "Windows", "LinkedIn", "Reddit", "X"].map((token) => [token, "exact product or provider name"] as const),
  ...["Claude Code CLI", "ChatGPT Codex", "Z.ai Coding Plan", "Codevalanche Local AI Engine"].map((token) => [token, "exact CLI or product-plan name"] as const),
  ...["JetBrains Mono", "GGUF", "PNG", "API key", "0 B", "KB", "MB", "GB", "tok/s", "VRAM", "px", "v", "in", "r/", "C"].map((token) => [token, "technical token, unit, logo glyph, or model/file format"] as const),
  ["Automatic (best available)", "provider/model technical selector value"],
  ["OpenAI account", "provider account-kind token"],
  ["Provider remote API", "provider connection-kind token"],
  ["Remote API", "provider connection-kind token"],
  ["Cursor", "exact product name"],
  ["vision", "closed provider capability id, not authored presentation copy"],
  ["power.lid.unreadable", "closed resource identifier consumed by the typed Power string resolver"],
  ["power.section.title", "Power page title resource; the Settings menu item reads the same key as the page heading (#134)"],
])

const VISIBLE_ATTRIBUTE_NAMES = new Set([
  "aria-label",
  "aria-valuetext",
  "ariaLabel",
  "alt",
  "description",
  "detail",
  "disabledReason",
  "empty",
  "emptyMessage",
  "headline",
  "helper",
  "hint",
  "label",
  "message",
  "placeholder",
  "reason",
  "title",
  "ariaValueText",
  "buttonLabel",
  "cancelLabel",
  "confirmLabel",
  "pendingLabel",
  "statusLabel",
  "tooltip",
  "valueLabel",
])
const STRUCTURAL_IDENTIFIER_ATTRIBUTE_NAMES = new Set([
  "fill",
  "id",
  "aria-controls",
  "aria-labelledby",
  "aria-describedby",
  "data-testid",
  // Class lists composed with the shared card classes (e24b212ed) are styling, not copy.
  "className",
])
const COPY_PROPERTY_NAMES = new Set([
  "ariaLabel",
  "buttonLabel",
  "cancelLabel",
  "confirmLabel",
  "description",
  "detail",
  "displayName",
  "empty",
  "emptyMessage",
  "headline",
  "helper",
  "hint",
  "label",
  "message",
  "note",
  "placeholder",
  "pendingLabel",
  "reason",
  "summary",
  "statusLabel",
  "title",
  "tooltip",
  "valueLabel",
])

function normalizeVisibleLiteral(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function isReviewedToken(value: string): boolean {
  const normalized = normalizeVisibleLiteral(value)
  if (!/[A-Za-zÀ-ž]/.test(normalized)) return true
  if (REVIEWED_VISIBLE_TOKENS.has(normalized)) return true
  if ((CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS as readonly string[]).includes(normalized)) return true
  if (/^(?:common|settings|archive|time|language)\./.test(normalized)) return true
  if (/^(?:bg|border|font|hover|opacity|pl|px|ring|rounded|shadow|text|w)-/.test(normalized)) return true
  if (/^var\(--/.test(normalized)) return true
  if (/^(?:https?:\/\/|[A-Z]:\\|\/|#|--|[a-z0-9]+(?:[_-][a-z0-9]+)+$)/.test(normalized)) return true
  if (normalized.startsWith("`") && /(?:codevalanche-|settings-|local-ai-|appearance-|provider-family-|https?:\/\/|\.png)/.test(normalized)) return true
  if (normalized.startsWith("`") && /(?:provider-reorder-handle-|codevalanchemobile:\/\/|CODEVALANCHE_DESKTOP_LOCAL_AI_IMPORT_FIELD_CLASS|-peer-connections|-add-connection)/.test(normalized)) return true
  if (/^`settings\.activityInbox\./.test(normalized)) return true
  if (/^`\$\{(?:provider\.label|model\.label)\} \(\$\{/.test(normalized)) return true
  if (/^`\$\{.*\} (?:B|KB|MB)`$/.test(normalized)) return true
  if (/^`(?:mt|rounded|text|border|ring|w)-/.test(normalized)) return true
  if (/^`\$\{.*\}`$/.test(normalized)) return true
  if (/^`\$\{.*\}(?:s|k|m|b|\/s|:00)`$/.test(normalized)) return true
  return false
}

function listSettingsSourcesOnDisk(root: string): string[] {
  const settingsRoot = path.join(root, "app", "studio", "settings")
  const found: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(absolute)
      else if (/\.(?:ts|tsx)$/.test(entry.name)) found.push(path.relative(root, absolute).replaceAll("\\", "/"))
    }
  }
  visit(settingsRoot)
  found.push(
    "app/studio/_components/CodevalancheStudioSettingsDialog.tsx",
    // The actual Studio picker shares the Settings Automatic/observed-model resources.
    "app/studio/_components/CodevalancheStudioNativeDefaultModelOptions.tsx",
    "app/studio/_components/codevalancheDesktopSettingsPanelModel.ts",
    "app/studio/_components/codevalancheStudioProjectTabsStore.ts",
  )
  return found.sort()
}

function visibleLiteralOffenders(overrides: ReadonlyMap<string, string> = new Map()): string[] {
  const project = new Project({ tsConfigFilePath: path.join(REPO_ROOT, "tsconfig.json"), skipAddingFilesFromTsConfig: true })
  for (const file of SETTINGS_PRODUCTION_FILES) {
    const absolute = path.join(REPO_ROOT, file)
    const override = overrides.get(file)
    if (override === undefined) project.addSourceFileAtPath(absolute)
    else project.createSourceFile(absolute, override, { overwrite: true })
  }
  const offenders: string[] = []

  const report = (file: string, line: number, value: string) => {
    const normalized = normalizeVisibleLiteral(value)
    if (!normalized || isReviewedToken(normalized)) return
    if (SETTINGS_TECHNICAL_LITERAL_ALLOWLIST.some((entry) => (
      entry.file === file && entry.value === normalized && entry.reason.trim().length >= 12
    ))) return
    offenders.push(`${file}:${line}: ${JSON.stringify(normalized)}`)
  }
  const contains = (outer: Node, inner: Node) => inner.getStart() >= outer.getStart() && inner.getEnd() <= outer.getEnd()
  const isControlFlowLiteral = (node: Node): boolean => {
    const conditional = node.getFirstAncestorByKind(SyntaxKind.ConditionalExpression)
    if (conditional && contains(conditional.getCondition(), node)) return true
    const binary = node.getFirstAncestorByKind(SyntaxKind.BinaryExpression)
    if (binary && [
      SyntaxKind.EqualsEqualsToken,
      SyntaxKind.EqualsEqualsEqualsToken,
      SyntaxKind.ExclamationEqualsToken,
      SyntaxKind.ExclamationEqualsEqualsToken,
    ].includes(binary.getOperatorToken().getKind())) return true
    const caseClause = node.getFirstAncestorByKind(SyntaxKind.CaseClause)
    if (caseClause && contains(caseClause.getExpression(), node)) return true
    return false
  }

  const visibleVariableNamesByFile = new Map<string, Set<string>>()
  const variableDeclarationsByFile = new Map<string, Map<string, VariableDeclaration>>()
  const visibleFactoryProperties = new Map<string, Set<string>>()
  const collectVisibleValue = (
    source: SourceFile,
    node: Node | undefined,
    reportLiterals = false,
  ): void => {
    if (!node) return
    const file = path.relative(REPO_ROOT, source.getFilePath()).replaceAll("\\", "/")
    if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
      if (reportLiterals) report(file, node.getStartLineNumber(), node.getLiteralText())
      return
    }
    if (Node.isTemplateExpression(node)) {
      if (reportLiterals) report(file, node.getStartLineNumber(), node.getText())
      return
    }
    if (Node.isIdentifier(node)) {
      return
    }
    if (Node.isPropertyAccessExpression(node)) {
      const owner = node.getExpression()
      const initializer = Node.isIdentifier(owner)
        ? variableDeclarationsByFile.get(file)?.get(owner.getText())?.getInitializer()
        : undefined
      if (initializer && Node.isCallExpression(initializer)) {
        const factoryName = initializer.getExpression().getText().split(".").at(-1)!
        const properties = visibleFactoryProperties.get(factoryName) ?? new Set<string>()
        properties.add(node.getName())
        visibleFactoryProperties.set(factoryName, properties)
      } else if (initializer && Node.isObjectLiteralExpression(initializer)) {
        const property = initializer.getProperty(node.getName())
        if (property && Node.isPropertyAssignment(property)) {
          collectVisibleValue(source, property.getInitializer(), true)
        }
      }
      return
    }
    if (Node.isConditionalExpression(node)) {
      collectVisibleValue(source, node.getWhenTrue(), reportLiterals)
      collectVisibleValue(source, node.getWhenFalse(), reportLiterals)
      return
    }
    if (Node.isBinaryExpression(node)) {
      const operator = node.getOperatorToken().getKind()
      if (operator === SyntaxKind.BarBarToken || operator === SyntaxKind.QuestionQuestionToken) {
        collectVisibleValue(source, node.getLeft(), reportLiterals)
        collectVisibleValue(source, node.getRight(), reportLiterals)
      } else if (operator === SyntaxKind.AmpersandAmpersandToken) {
        collectVisibleValue(source, node.getRight(), reportLiterals)
      }
      return
    }
    if (Node.isCallExpression(node)) {
      for (const argument of node.getArguments()) {
        collectVisibleValue(source, argument, reportLiterals)
      }
      return
    }
    if (Node.isParenthesizedExpression(node)
      || Node.isAsExpression(node)
      || Node.isTypeAssertion(node)
      || Node.isNonNullExpression(node)) {
      collectVisibleValue(source, node.getExpression(), reportLiterals)
    }
  }

  for (const source of project.getSourceFiles()) {
    const file = path.relative(REPO_ROOT, source.getFilePath()).replaceAll("\\", "/")
    visibleVariableNamesByFile.set(file, new Set())
    variableDeclarationsByFile.set(file, new Map(
      source.getDescendantsOfKind(SyntaxKind.VariableDeclaration)
        .map((declaration) => [declaration.getNameNode().getText(), declaration] as const),
    ))
  }
  for (const source of project.getSourceFiles()) {
    const file = path.relative(REPO_ROOT, source.getFilePath()).replaceAll("\\", "/")
    const visibleVariables = visibleVariableNamesByFile.get(file)!
    const declarations = variableDeclarationsByFile.get(file)!
    const collectDirectVariable = (node: Node | undefined) => {
      if (node && Node.isIdentifier(node) && declarations.has(node.getText())) {
        visibleVariables.add(node.getText())
      }
    }
    for (const expression of source.getDescendantsOfKind(SyntaxKind.JsxExpression)) {
      const attribute = expression.getParentIfKind(SyntaxKind.JsxAttribute)
        ?? expression.getFirstAncestorByKind(SyntaxKind.JsxAttribute)
      if (!attribute || VISIBLE_ATTRIBUTE_NAMES.has(attribute.getNameNode().getText())) {
        collectDirectVariable(expression.getExpression())
        collectVisibleValue(source, expression.getExpression(), Boolean(attribute))
      }
    }
    let previousVisibleVariableCount = -1
    while (previousVisibleVariableCount !== visibleVariables.size) {
      previousVisibleVariableCount = visibleVariables.size
      for (const name of [...visibleVariables]) {
        const initializer = declarations.get(name)?.getInitializer()
        collectDirectVariable(initializer)
        collectVisibleValue(source, initializer)
      }
    }
  }
  for (const source of project.getSourceFiles()) {
    for (const fn of source.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
      const properties = visibleFactoryProperties.get(fn.getName() ?? "")
      if (!properties) continue
      for (const property of fn.getDescendantsOfKind(SyntaxKind.PropertyAssignment)) {
        if (properties.has(property.getNameNode().getText())) {
          collectVisibleValue(source, property.getInitializer(), true)
        }
      }
    }
  }

  for (const source of project.getSourceFiles()) {
    const file = path.relative(REPO_ROOT, source.getFilePath()).replaceAll("\\", "/")
    const visibleVariableNames = visibleVariableNamesByFile.get(file)!
    for (const node of source.getDescendants()) {
      if (Node.isJsxText(node)) {
        report(file, node.getStartLineNumber(), node.getText())
        continue
      }
      if (Node.isTemplateExpression(node)) {
        const variableName = node.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)?.getNameNode().getText() ?? ""
        if (visibleVariableNames.has(variableName)) {
          const keyCall = node.getFirstAncestorByKind(SyntaxKind.CallExpression)
          if (keyCall && /(?:settingsKey|settingsT|asCodevalancheSettingsTranslationKey)$/.test(keyCall.getExpression().getText())) continue
          report(file, node.getStartLineNumber(), node.getText())
          continue
        }
        const parent = node.getParent()
        const call = Node.isCallExpression(parent)
          ? parent
          : node.getFirstAncestorByKind(SyntaxKind.CallExpression)
        const callee = call?.getExpression().getText() ?? ""
        const isStateCopy = /^set[A-Za-z]*(?:Announcement|Error|Message|Notice)$/.test(callee)
        const isReturned = Node.isReturnStatement(parent)
        const attribute = node.getFirstAncestorByKind(SyntaxKind.JsxAttribute)
        // SVG paint references, ARIA IDREF relationships, and the exact test
        // selector attribute are structural metadata, not interface copy.
        // Other data-* attributes remain subject to the visible-copy scan.
        const isIdentifierAttribute = Boolean(
          attribute && STRUCTURAL_IDENTIFIER_ATTRIBUTE_NAMES.has(attribute.getNameNode().getText()),
        )
        const isJsx = parent?.getKind() === SyntaxKind.JsxExpression && !isIdentifierAttribute
        const isVisibleAttribute = attribute && VISIBLE_ATTRIBUTE_NAMES.has(attribute.getNameNode().getText())
        if (isStateCopy || isReturned || isJsx || isVisibleAttribute) report(file, node.getStartLineNumber(), node.getText())
        continue
      }
      if (!Node.isStringLiteral(node) && !Node.isNoSubstitutionTemplateLiteral(node)) continue

      const literal = node.getLiteralText()
      const variable = node.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)
      const variableName = variable?.getNameNode().getText() ?? ""
      if (visibleVariableNames.has(variableName)) {
        if (isControlFlowLiteral(node)) continue
        report(file, node.getStartLineNumber(), literal)
        continue
      }
      if (/(?:CAPABILIT|CATALOG|COPY|LABELS|MESSAGES|REMEDIATION|REMEDIES|TEXT|VERDICTS)/.test(variableName)) {
        report(file, node.getStartLineNumber(), literal)
        continue
      }

      const parent = node.getParent()
      if (Node.isCallExpression(parent)) {
        const callee = parent.getExpression().getText()
        if (/^set[A-Za-z]*(?:Announcement|Error|Message|Notice)$/.test(callee)) {
          report(file, node.getStartLineNumber(), literal)
          continue
        }
      }
      if (Node.isReturnStatement(parent) && (/\s/.test(literal) || /^[A-ZÀ-Ž]/.test(literal))) {
        report(file, node.getStartLineNumber(), literal)
        continue
      }
      if (Node.isJsxAttribute(parent) && VISIBLE_ATTRIBUTE_NAMES.has(parent.getNameNode().getText())) {
        report(file, node.getStartLineNumber(), node.getLiteralText())
        continue
      }
      const attribute = node.getFirstAncestorByKind(SyntaxKind.JsxAttribute)
      if (parent?.getKind() === SyntaxKind.JsxExpression
        && (!attribute || VISIBLE_ATTRIBUTE_NAMES.has(attribute.getNameNode().getText()))) {
        report(file, node.getStartLineNumber(), node.getLiteralText())
        continue
      }
      if (Node.isPropertyAssignment(parent) && COPY_PROPERTY_NAMES.has(parent.getNameNode().getText())) {
        report(file, node.getStartLineNumber(), node.getLiteralText())
        continue
      }
      const grandparent = parent?.getParent()
      if (grandparent && Node.isPropertyAssignment(grandparent) && COPY_PROPERTY_NAMES.has(grandparent.getNameNode().getText())) {
        report(file, node.getStartLineNumber(), node.getLiteralText())
      }
    }
  }
  return offenders
}

function importedAuthorityLiteralOffenders(overrides: ReadonlyMap<string, string> = new Map()): string[] {
  const project = new Project({ tsConfigFilePath: path.join(REPO_ROOT, "tsconfig.json"), skipAddingFilesFromTsConfig: true })
  for (const file of SETTINGS_IMPORTED_COPY_AUTHORITIES) {
    const absolute = path.join(REPO_ROOT, file)
    const override = overrides.get(file)
    if (override === undefined) project.addSourceFileAtPath(absolute)
    else project.createSourceFile(absolute, override, { overwrite: true })
  }
  const englishForms = new Set(
    Object.values(getCodevalancheLocaleBundle("en")!.messages).flatMap((message) => listCodevalancheMessageForms(message)),
  )
  const offenders: string[] = []
  const isEnglishResourceProjection = (value: string) => [...englishForms].some((form) => {
    const authoredLiteral = form.replace(/\{[A-Za-z][A-Za-z0-9_]*\}/g, "")
    if (!/[A-Za-zÀ-ž]{3}/.test(authoredLiteral)) return false
    const pattern = form
      .split(/(\{[A-Za-z][A-Za-z0-9_]*\})/g)
      .map((part) => /^\{/.test(part) ? ".+?" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("")
    return new RegExp(`^${pattern}$`, "u").test(value)
  })
  const allowed = (file: string, value: string) => AUTHORITY_TECHNICAL_ALLOWLIST.some((entry) => (
    entry.file === file && entry.value === value && entry.reason.trim().length >= 12
  ))

  for (const source of project.getSourceFiles()) {
    const file = path.relative(REPO_ROOT, source.getFilePath()).replaceAll("\\", "/")
    for (const property of source.getDescendantsOfKind(SyntaxKind.PropertyAssignment)) {
      if (!AUTHORITY_VISIBLE_FIELDS.has(property.getNameNode().getText())) continue
      const roots = AUTHORITY_SETTINGS_DATAFLOW_ROOTS[file]
      if (roots) {
        const variable = property.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)?.getNameNode().getText()
        const fn = property.getFirstAncestor((ancestor) => Node.isFunctionDeclaration(ancestor))
        const functionName = fn && Node.isFunctionDeclaration(fn) ? fn.getName() : undefined
        if (!roots.includes(variable ?? "") && !roots.includes(functionName ?? "")) continue
      }
      const value = property.getInitializer()
      if (Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value)) {
        const text = normalizeVisibleLiteral(value.getLiteralText())
        if (isReviewedToken(text) || allowed(file, text) || isEnglishResourceProjection(text)) continue
        offenders.push(`${file}:${value.getStartLineNumber()}: ${property.getNameNode().getText()}=${JSON.stringify(text)}`)
        continue
      }
      if (Node.isTemplateExpression(value)) {
        const chunks = [value.getHead().getLiteralText(), ...value.getTemplateSpans().map((span) => span.getLiteral().getLiteralText())]
          .map(normalizeVisibleLiteral)
          .filter((chunk) => /[A-Za-zÀ-ž]{3}/.test(chunk))
        for (const chunk of chunks) {
          if (allowed(file, chunk) || [...englishForms].some((form) => form.includes(chunk))) continue
          offenders.push(`${file}:${value.getStartLineNumber()}: ${property.getNameNode().getText()} template chunk=${JSON.stringify(chunk)}`)
        }
      }
    }
  }
  return offenders
}

test("the Settings production manifest exactly matches the route census", () => {
  assert.deepEqual([...SETTINGS_PRODUCTION_FILES].sort(), listSettingsSourcesOnDisk(REPO_ROOT))
})

test("imported copy authorities are projected through locale keys at the Settings boundary", () => {
  for (const file of SETTINGS_IMPORTED_COPY_AUTHORITIES) {
    assert.ok(readFileSync(path.join(REPO_ROOT, file), "utf8").length > 0, `${file} must stay in the reviewed authority manifest`)
  }

  const power = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsPowerSection.tsx"), "utf8")
  assert.doesNotMatch(power, /resolveCodevalancheDesktopPowerString/)

  const terminal = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection.tsx"), "utf8")
  assert.doesNotMatch(terminal, /uiTerminalCopy|uiDiffCopy/)

  const appearance = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx"), "utf8")
  assert.doesNotMatch(appearance, /describeAppearanceSelection\(/)
  assert.equal(
    appearance.match(/\.map\(localizeAppearanceRow\)/g)?.length,
    3,
    "global, palette and typography Appearance row registries must pass through locale keys",
  )

  const voiceModel = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts"), "utf8")
  assert.match(voiceModel, /localizeCodevalancheVoiceVariant/)
  assert.match(voiceModel, /localizeCodevalancheVoiceProviderVerdict/)
  assert.doesNotMatch(voiceModel, /detail:\s*verdict\.reason/)

  const localModels = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx"), "utf8")
  assert.doesNotMatch(localModels, /CODEVALANCHE_DESKTOP_LOCAL_AI_ROLE_LABELS/)

  const cli = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"), "utf8")
  assert.match(cli, /localizeCodevalancheCliRemediation/)
  assert.doesNotMatch(cli, />\{cli\.remediation\.message\}</)

  const settingsSources = SETTINGS_PRODUCTION_FILES.map((file) => readFileSync(path.join(REPO_ROOT, file), "utf8")).join("\n")
  assert.doesNotMatch(settingsSources, /ui(?:Action|Error|Success)Copy/)
})

test("imported Settings authorities have no untranslated authored dataflow literals", () => {
  assert.deepEqual(importedAuthorityLiteralOffenders(), [])
})

test("the guard rejects raw Local AI hardware authority copy and variable-fed button copy", () => {
  const catalogFile = "lib/desktop/codevalancheDesktopLocalAiCatalog.ts"
  const catalog = readFileSync(path.join(REPO_ROOT, catalogFile), "utf8")
    .replace('hardwareLabel: "64GB RAM recommended"', 'hardwareLabel: "Injected raw hardware guidance"')
  const catalogOffenders = importedAuthorityLiteralOffenders(new Map([[catalogFile, catalog]]))
  assert.ok(
    catalogOffenders.some((entry) => entry.includes("Injected raw hardware guidance")),
    `hardwareLabel must remain inside the imported-authority scan: ${JSON.stringify(catalogOffenders)}`,
  )

  const rowFile = "app/studio/settings/_components/CodevalancheDesktopLocalAiLibraryRow.tsx"
  const row = readFileSync(path.join(REPO_ROOT, rowFile), "utf8")
    // The mutation anchor is canonical LF; Windows checkouts may use CRLF.
    .replaceAll("\r\n", "\n")
    .replace("  const primary = input.primary\n", '  const primary = input.primary\n  const installLabel = "Injected raw resume button copy"\n')
    .replace("{primary.label}", "{installLabel}")
  assert.match(row, /const installLabel = "Injected raw resume button copy"/)
  assert.match(row, /\{installLabel\}/)
  const rowOffenders = visibleLiteralOffenders(new Map([[rowFile, row]]))
  assert.ok(
    rowOffenders.some((entry) => entry.includes("Injected raw resume button copy")),
    `copy stored in a variable and later rendered by JSX must remain inside the scan: ${JSON.stringify(rowOffenders)}`,
  )
})

test("the guard treats SVG paint and ARIA IDREF templates as identifiers while rejecting authored labels", () => {
  const file = "app/studio/settings/_components/CodevalancheDesktopLocalAiProducerMark.tsx"
  const identifiers = 'export function Mark({id}:{id:string}) { return <svg id={`glyph-${id}`} fill={`url(#${id})`} aria-labelledby={`caption-${id}`} aria-describedby={`detail-${id}`} /> }'
  assert.deepEqual(visibleLiteralOffenders(new Map([[file, identifiers]])), [])
  const authoredLabel = identifiers.replace('aria-labelledby={`caption-${id}`}', 'aria-label={`Injected raw label for ${id}`}')
  assert.ok(visibleLiteralOffenders(new Map([[file, authoredLabel]])).some(value => value.includes("Injected raw label")))
})

test("only exact JSX data-testid templates are structural; copy and other data attributes stay guarded", () => {
  const file = "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"
  const ownOffenders = (source: string) => visibleLiteralOffenders(new Map([[file, source]]))
    .filter((entry) => entry.startsWith(`${file}:`))
  const structural = 'export const Example = ({cli}:{cli:{cliId:string}}) => <div data-testid={`codevalanche-cli-qualification-row-${cli.cliId}`} />;'
  assert.deepEqual(ownOffenders(structural), [], "a dynamic test selector is structural metadata, not user-facing copy")

  const visibleAttributes = [
    ['aria-label={`Injected accessible copy ${cli.cliId}`}', "Injected accessible copy"],
    ['placeholder={`Injected placeholder copy ${cli.cliId}`}', "Injected placeholder copy"],
    ['data-debug={`Injected other data attribute ${cli.cliId}`}', "Injected other data attribute"],
  ] as const
  for (const [attribute, expected] of visibleAttributes) {
    const source = structural.replace(" />;", ` ${attribute} />;`)
    const offenders = ownOffenders(source)
    assert.ok(offenders.some((entry) => entry.includes(expected)), `${expected} must remain guarded: ${JSON.stringify(offenders)}`)
  }
  const visibleText = structural.replace(" />;", ">Injected visible text copy</div>;")
  const textOffenders = ownOffenders(visibleText)
  assert.ok(textOffenders.some((entry) => entry.includes("Injected visible text copy")),
    `visible child text must remain guarded: ${JSON.stringify(textOffenders)}`)
})

// Astra 91: the row's words now come from the Library model (one state, one
// button label), so that is where raw copy must still be caught.
test("the guard rejects raw copy fed through visible Local AI control properties", () => {
  const modelFile = "app/studio/settings/_components/codevalancheDesktopLocalAiLibraryModel.ts"
  const model = readFileSync(path.join(REPO_ROOT, modelFile), "utf8")
    .replace(
      'label: "settings.localModels.library.stop"',
      'label: "Injected raw stop label copy"',
    )
  assert.match(model, /label: "Injected raw stop label copy"/)

  const offenders = visibleLiteralOffenders(new Map([[modelFile, model]]))
  assert.ok(
    offenders.some((entry) => entry.includes("Injected raw stop label copy")),
    `primary.label feeds the row's button and must remain inside the scan: ${JSON.stringify(offenders)}`,
  )
  // The row's state is a `CodevalancheSettingsTranslationKey`, so raw text
  // there fails the typecheck before it could reach this scan.
})

test("the guard rejects raw copy inside nested visible conditional and logical fallbacks", () => {
  const generalFile = "app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx"
  const general = readFileSync(path.join(REPO_ROOT, generalFile), "utf8")
    .replace(
      /settingsError \|\| settingsT\("settings\.navigation\.secureSettingsStorageUnavailable"\)/,
      'settingsError || "Injected raw nested disabled reason copy"',
    )
  assert.match(general, /settingsError \|\| "Injected raw nested disabled reason copy"/)

  const offenders = visibleLiteralOffenders(new Map([[generalFile, general]]))
  assert.ok(
    offenders.some((entry) => entry.includes("Injected raw nested disabled reason copy")),
    `nested disabledReason fallbacks must remain inside the scan: ${JSON.stringify(offenders)}`,
  )
})

test("Settings copy scan distinguishes structural JSX identifiers from visible accessible text", () => {
  const file = "app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx"
  const structural = [
    'const scopeId = "fixture";',
    'export const Example = () => <section id={`${scopeId}-panel`} aria-labelledby={`${scopeId}-tab`} data-testid={"fixture-control"} />;',
  ].join("\n")
  const ownOffenders = (source: string) => visibleLiteralOffenders(new Map([[file, source]]))
    .filter((entry) => entry.startsWith(`${file}:`))
  assert.deepEqual(ownOffenders(structural), [], "structural ID references are not presented copy")

  const visible = structural.replace(
    " />;",
    ' aria-label={`Injected accessible copy ${scopeId}`} title={"Injected title copy"}> {`Injected visible copy ${scopeId}`} </section>;',
  )
  const offenders = ownOffenders(visible)
  for (const text of ["Injected accessible copy", "Injected title copy", "Injected visible copy"]) {
    assert.ok(offenders.some((entry) => entry.includes(text)), `visible copy must stay guarded: ${text}`)
  }
})

test("representative Settings sections switch between complete English and Romanian resources", () => {
  const en = createCodevalancheTranslator("en")
  const ro = createCodevalancheTranslator("ro")
  const expectations = [
    ["settings.navigation.search.placeholder", "Search", "Caută"],
    ["settings.general.account.title", "Account", "Cont de utilizator"],
    ["settings.appearance.title", "Appearance", "Aspect"],
    ["settings.providers.title", "Your AIs", "AI-urile tale"],
    ["settings.localModels.title", "Local models", "Modele locale"],
    ["settings.voice.title", "Voice", "Voce"],
    ["settings.connections.title", "Connections", "Conexiuni"],
    ["settings.feedback.title", "Send feedback", "Trimite feedback"],
    ["settings.about.title", "About", "Despre"],
    ["settings.shortcuts.title", "Keyboard shortcuts", "Comenzi rapide"],
  ] as const

  for (const [key, english, romanian] of expectations) {
    assert.equal(en.t(key), english, `English resource missing for ${key}`)
    assert.equal(ro.t(key), romanian, `Romanian resource missing for ${key}`)
  }
})

/**
 * The CLI row actions and the maintenance notices are the copy a user sees
 * after Settings installed or updated one named CLI. Every one of them must
 * name the CLI it acted on, in the user's own language: a resource that hard-
 * codes another CLI's name, or that is only authored in English, tells the
 * owner that Codevalanche did something to Claude Code when it touched Gemini.
 *
 * The `settings.cli.installCompleted` / `settings.cli.claudeUpdated` pair this
 * test used to read is retired. `claudeUpdated` names Claude Code in its own
 * copy and takes no label, and `installCompleted` was never carried by any
 * bundle. The live resources are the six below.
 */
test("every direct locale keeps CLI maintenance copy provider-bound", async () => {
  const label = "Google Gemini CLI"
  const bundles = await listCodevalancheLocaleBundles()
  assert.ok(bundles.length > 1, "the locale registry produced no bundles to check")
  const english = createCodevalancheTranslator("en")
  const render = (translator: ReturnType<typeof createCodevalancheTranslator>) => ({
    installAction: translator.t("settings.cli.installAction", { label }),
    updateAction: translator.t("settings.cli.updateAction", { label }),
    installSucceeded: translator.t("settings.cli.installSucceeded", { label, version: "1.0.0" }),
    // A failure notice carries a localized reason sentence, never the code.
    installFailed: translator.t("settings.cli.installFailed", {
      label,
      reason: translator.t("settings.cli.failure.inUse", { label }),
    }),
    updateSucceeded: translator.t("settings.cli.updateSucceeded", { label, before: "1.0.0", after: "1.1.0" }),
    updateDidNotComplete: translator.t("settings.cli.updateDidNotComplete", {
      label,
      reason: translator.t("settings.cli.failure.rolledBack", { label }),
    }),
    inventoryRefreshAfterUpdateFailed: translator.t(
      "settings.cli.inventoryRefreshAfterUpdateFailed",
      { label, error: "inventory_refresh_failed" },
    ),
  })
  const englishCopy = render(english)

  for (const bundle of bundles) {
    const locale = bundle.locale as never
    const translator = createCodevalancheTranslator(locale)
    const rendered = render(translator)
    for (const [name, value] of Object.entries(rendered)) {
      assert.match(value, /Google Gemini CLI/u, `${bundle.locale}/${name}: ${value}`)
      assert.doesNotMatch(value, /Claude Code|Codex CLI/u, `${bundle.locale}/${name}: ${value}`)
      assert.doesNotMatch(value, /\{(?:label|version|before|after|error|reason)\}/u, `${bundle.locale}/${name}: ${value}`)
      // A key the bundle does not own would silently resolve to English. Every
      // shipped language must own all seven, so only English may read English.
      assert.equal(
        translator.has(name === "installAction" ? "settings.cli.installAction" : `settings.cli.${name}`),
        true,
        `${bundle.locale} does not own settings.cli.${name}`,
      )
      if (bundle.locale !== "en") {
        assert.notEqual(
          value,
          englishCopy[name as keyof typeof englishCopy],
          `${bundle.locale}/${name} is still the English string`,
        )
      }
    }
  }
})

/**
 * The reason a CLI install or update failed is a sentence the person can act
 * on, in their own language, and it never contains the raw failure code. Each
 * reason that names the CLI names the right one.
 */
test("every direct locale explains CLI update failures in its own words, without codes", async () => {
  const label = "Google Gemini CLI"
  const reasons = [
    ["rolledBack", true],
    ["nothingChanged", false],
    ["checkTimedOut", false],
    ["noNewerVersion", true],
    ["restoreFailed", true],
    ["untrustedInstall", true],
    ["updaterUnavailable", false],
    // #138 (12 Oct 2026): only the known "in use" cause names the CLI and says
    // to close it; an unknown cause names nothing.
    ["inUse", true],
    ["tryAgain", false],
  ] as const
  const english = createCodevalancheTranslator("en")
  for (const bundle of await listCodevalancheLocaleBundles()) {
    const translator = createCodevalancheTranslator(bundle.locale as never)
    for (const [name, namesTheCli] of reasons) {
      const key = `settings.cli.failure.${name}` as const
      assert.equal(translator.has(key), true, `${bundle.locale} does not own ${key}`)
      const value = translator.t(key, { label })
      if (namesTheCli) assert.match(value, /Google Gemini CLI/u, `${bundle.locale}/${name}: ${value}`)
      assert.doesNotMatch(value, /cli_update_|cli_install_|\{[a-z]+\}/u, `${bundle.locale}/${name}: ${value}`)
      if (bundle.locale !== "en") {
        assert.notEqual(value, english.t(key, { label }), `${bundle.locale}/${name} is still the English string`)
      }
    }
    // Removed resources (read nowhere since 5d154bdd2): no locale keeps them.
    for (const gone of ["settings.cli.remediation.error", "settings.cli.updateFailedTechnical", "settings.cli.failure.details"]) {
      assert.equal(translator.has(gone as never), false, `${bundle.locale} still carries ${gone}`)
    }
  }
})

test("Settings counts use locale plurals instead of suffix concatenation", () => {
  const en = createCodevalancheTranslator("en")
  const ro = createCodevalancheTranslator("ro")
  assert.equal(en.t("settings.connections.pairedDeviceCount", { count: 2 }), "2 paired devices")
  assert.equal(ro.t("settings.connections.pairedDeviceCount", { count: 2 }), "2 dispozitive asociate")
  assert.equal(ro.t("settings.connections.pairedDeviceCount", { count: 20 }), "20 de dispozitive asociate")
  assert.equal(en.t("settings.localModels.modelCount", { count: 1 }), "1 model")
  assert.equal(ro.t("settings.localModels.modelCount", { count: 20 }), "20 de modele")
  assert.equal(en.t("settings.restore.fileCount", { count: 2 }), "2 files")
  assert.equal(ro.t("settings.restore.fileCount", { count: 20 }), "20 de fișiere")

  for (const file of SETTINGS_PRODUCTION_FILES) {
    const source = readFileSync(path.join(REPO_ROOT, file), "utf8")
    assert.doesNotMatch(source, /settings\.common\.s\b/, `${file} must use a plural resource`)
  }
})

test("mounted Settings state stores semantic messages and subscribes to locale revisions", () => {
  const dialog = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioSettingsDialog.tsx"), "utf8")
  const panel = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx"), "utf8")
  const apiKeys = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/ApiKeysSection.tsx"), "utf8")
  const cli = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"), "utf8")
  const voice = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx"), "utf8")
  const localAi = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx"), "utf8")
  const feedback = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx"), "utf8")
  const providerAction = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheProviderOfficialAction.tsx"), "utf8")
  const appearance = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx"), "utf8")
  const general = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx"), "utf8")
  const safeReset = readFileSync(path.join(REPO_ROOT, "app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx"), "utf8")

  assert.match(dialog, /useCodevalancheLocalization\(\)/)
  assert.match(panel, /useCodevalancheLocalization\(\)/)
  for (const [name, source] of [
    ["dialog", dialog],
    ["API keys", apiKeys],
    ["CLI", cli],
    ["Voice", voice],
    ["Local AI", localAi],
    ["Feedback", feedback],
    ["provider action", providerAction],
    ["General", general],
    ["Safe Reset", safeReset],
    // Astra 91: the Library row only draws words the section already resolved
    // from these messages, so the section above is where they are kept.
  ] as const) {
    assert.match(source, /CodevalancheSettingsMessage/, `${name} state must retain semantic messages`)
    assert.doesNotMatch(source, /set[A-Za-z]*(?:Error|Notice)\(settingsT\(/, `${name} must translate at render time`)
  }

  assert.match(appearance, /settingsT\("settings.appearance.codevalancheCouldNotChangeTheIconSoIt"\)/)
  assert.doesNotMatch(appearance, /set(?:ShareError|ShareNotice)/)
  const message = createCodevalancheSettingsMessage("settings.cli.validating")
  assert.equal(translateCodevalancheSettingsMessage(message, createCodevalancheTranslator("en")), "Validating…")
  assert.equal(translateCodevalancheSettingsMessage(message, createCodevalancheTranslator("ro")), "Se validează…")
})

test("Appearance icon reports a refused change and clears that failure after a successful change", async () => {
  const options = appIcons.listCodevalancheAppIconOptions()
  const requests: ReturnType<typeof deferred>[] = []
  const h = new HookFixture().load("app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx",
    ["AppearanceAppIconControl"], {
      ...appIcons,
      readCodevalancheDesktopAppIconFromGlobal: async () => ({ ok: true, iconId: options[0]!.id }),
      setCodevalancheDesktopAppIconFromGlobal: () => {
        const request = deferred()
        requests.push(request)
        return request.promise
      },
      settingsT: (key: string) => createCodevalancheTranslator("en").t(key),
      settingsKey: (key: string) => key,
      AppearanceOptionGroup: "IconOptions", APPEARANCE_FOCUS_CLASS: "", cn: () => "",
    })
  const control = () => find(h.tree, node => node.type === "IconOptions")
  const failures = () => nodes(h.tree).filter(node => node.props.role === "status")
  try {
    h.render({ row: { disabled: false, label: "App icon" } })
    await settle(); h.render()
    assert.equal(control().props.value, options[0]!.id)
    assert.equal(failures().length, 0)

    control().props.onChange(options[1]!.id); h.render()
    assert.equal(requests.length, 1)
    requests[0]!.resolve({ ok: false, iconId: options[0]!.id })
    await settle(); h.render()
    assert.equal(control().props.value, options[0]!.id, "a refused write keeps the confirmed icon")
    assert.equal(failures().length, 1, "result.ok=false must publish the failure state")
    assert.equal(failures()[0]!.props.children, createCodevalancheTranslator("en").t("settings.appearance.codevalancheCouldNotChangeTheIconSoIt"))

    control().props.onChange(options[2]!.id); h.render()
    assert.equal(requests.length, 2)
    requests[1]!.resolve({ ok: true, iconId: options[2]!.id })
    await settle(); h.render()
    assert.equal(control().props.value, options[2]!.id, "a successful write publishes its confirmed icon")
    assert.equal(failures().length, 0, "result.ok=true must clear the prior failure")
    assert.equal(h.tree.props["aria-busy"], false)
  } finally { h.unmount() }
})

test("Appearance descriptive subtitle and mode labels use real Romanian", () => {
  const ro = createCodevalancheTranslator("ro")
  // Owner, 12 Oct 2026: the descriptive subtitle is retired from every locale, so the
  // translator answers with the bare key (the "visibly missing" contract below).
  assert.equal(ro.t("settings.appearance.description" as never), "settings.appearance.description")
  assert.equal(ro.t("settings.appearance.darkTheme"), "Tema întunecată")
  assert.equal(ro.t("settings.appearance.lightTheme"), "Tema luminoasă")
})

test("an unknown computed Settings key stays visibly missing instead of crashing render", () => {
  const missing = "settings.dynamic-authority.unknown-row.label"
  const safe = asCodevalancheSettingsTranslationKey(missing)
  assert.equal(safe, missing)
  assert.equal(createCodevalancheTranslator("en").t(safe), missing)
})

test("Settings production files carry no unexplained visible or accessible literal copy", () => {
  const offenders = visibleLiteralOffenders()
  assert.deepEqual(offenders, [], `resource-key every visible Settings literal:\n${offenders.join("\n")}`)
})

test("Web remote accessible copy accepts only registered keys and still catches authored text and misspellings", () => {
  const file = "app/studio/settings/_components/CodevalancheDesktopWebRemoteView.tsx"
  const source = readFileSync(path.join(REPO_ROOT, file), "utf8")
  for (const value of ["Approve a browser now", "webRemote.misspelledKey"]) {
    const changed = source.replace('aria-label={t("webRemote.title")}', `aria-label={"${value}"}`)
    assert.notEqual(changed, source)
    assert.ok(visibleLiteralOffenders(new Map([[file, changed]])).some(offender => offender.includes(value)))
  }
})

/**
 * A declared resource nobody reads is not harmless. It is 17 translations that
 * a translator is asked to keep, a row every parity suite has to check, and a
 * name a future reader takes for evidence that the copy is still shown
 * somewhere. The `settings.cli.*` family is where that has actually happened:
 * keys survived the implementations that used to render them.
 *
 * The scan is over the SHIPPING tree only. The bundles carry every key by
 * construction and the inventory declares them, so counting either as a reader
 * would make this vacuous; the same is true of this repository's own reports.
 */
test("every declared settings.cli resource is read by shipping code", () => {
  const SEARCH_ROOTS = ["app", "components", "hooks", "lib"]
  const SKIP = [
    path.join(REPO_ROOT, "lib", "localization", "bundles"),
    path.join(REPO_ROOT, "lib", "localization", "codevalancheSettingsLocaleKeys.ts"),
    path.join(REPO_ROOT, "lib", "localization", "settingsLocaleKeys"),
  ]
  const sources: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (SKIP.some((skipped) => full === skipped || full.startsWith(`${skipped}${path.sep}`))) continue
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(?:ts|tsx|mts|mjs|js)$/u.test(entry.name)) continue
      sources.push(readFileSync(full, "utf8"))
    }
  }
  for (const root of SEARCH_ROOTS) walk(path.join(REPO_ROOT, root))
  const haystack = sources.join("\n")

  const declared = CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS
    .map((definition) => definition.key)
    .filter((key) => key.startsWith("settings.cli."))
  assert.ok(declared.length > 20, "the CLI resource family disappeared; this scan proves nothing")

  // Boundary-aware, or `settings.cli.updateFailed` counts every occurrence of
  // `settings.cli.updateFailedTechnical` as its own reader — which is exactly
  // the pair that is live and dead respectively.
  const unread = declared.filter((key) => !new RegExp(
    `${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![A-Za-z0-9_])`,
    "u",
  ).test(haystack))
  assert.deepEqual(
    unread,
    [],
    `these settings.cli resources are declared and translated but read nowhere:\n${unread.join("\n")}`,
  )
})
