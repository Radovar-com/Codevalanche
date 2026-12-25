import { lazy, type ReactNode } from "react"
import type { CodevalancheDesktopSettingsPanelSharedProps } from "./codevalancheDesktopSettingsPanelTypes"
import type { CodevalancheDesktopSettingsSection, buildCodevalancheDesktopSettingsPanelModel } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import { isCodevalancheSettingsSectionAllowed } from "@/lib/browser-remote/browserRemoteSettingsPolicy"
import { SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import {
  normalizeCodevalancheDesktopDiffSettings,
  normalizeCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopPowerSettings,
  normalizeCodevalancheDesktopBrowserSettings,
  normalizeCodevalancheDesktopTerminalSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { CodevalancheRecipesSection } from "@/app/studio/_components/CodevalancheRecipes"
import { CodevalancheDesktopSettingsProjectsSection } from "./CodevalancheDesktopSettingsProjectsSection"
import { CodevalancheAppearanceSettingsPanel } from "./CodevalancheAppearanceSettingsPanel"
import { CodevalancheKeyboardShortcutsPanel } from "./CodevalancheKeyboardShortcutsPanel"
import {
  normalizeCodevalancheDesktopCompanionSettings,
} from "@/lib/contracts/settings/codevalancheDesktopCompanionSettingsContract.ts"
import { CodevalancheDesktopSettingsPowerSection } from "./CodevalancheDesktopSettingsPowerSection"
import { CodevalancheDesktopSettingsLimitsSection } from "./CodevalancheDesktopSettingsLimitsSection"
import { CodevalancheDesktopSettingsBrowserSection } from "./CodevalancheDesktopSettingsBrowserSection"
import { CodevalancheDesktopSettingsCompanionSection } from "./CodevalancheDesktopSettingsCompanionSection"
import { CodevalancheDesktopSettingsSourceControlSection } from "./CodevalancheDesktopSettingsTerminalSection"
import { CodevalancheDesktopSettingsActivityInboxSection } from "./CodevalancheDesktopSettingsActivityInboxSection"
import { CodevalancheAppArchiveSection } from "./CodevalancheAppArchiveSection"
import {
  normalizeCodevalancheDesktopArchiveSettings,
} from "@/lib/desktop/settings/index.ts"
import { CodevalancheDesktopMobileBridgeSection } from "./CodevalancheDesktopMobileBridgeSection"
import { CodevalancheDesktopWebRemoteSection } from "./CodevalancheDesktopWebRemoteSection"
const CodevalancheRemotePcsSection = lazy(() => import("./CodevalancheRemotePcsSection").then(m => ({ default: m.CodevalancheRemotePcsSection })))
import { CodevalancheDesktopImportSection } from "./CodevalancheDesktopImportSection"

type SettingsContext = {
  input: CodevalancheDesktopSettingsPanelSharedProps & { workspaceId: string | null; workspaceName: string | null }
  model: ReturnType<typeof buildCodevalancheDesktopSettingsPanelModel> | null
  settingsError: string | null
  activeSection: CodevalancheDesktopSettingsSection
  browserSettings: boolean
  powerSurfaceAvailable: boolean
  phoneCompanionEnabled: boolean
  webRemoteEnabled: boolean
  remotePcsEnabled: boolean
}

// Render functions, never component types. Inactive slots do not read settings,
// create elements or normalize preferences. Power shares the Activity slot.
export function createDesktopSettingsSections(context: SettingsContext) {
  const {
    input, model, settingsError, activeSection, browserSettings,
    powerSurfaceAvailable, phoneCompanionEnabled, webRemoteEnabled, remotePcsEnabled,
  } = context
  const sections = {
    appearance: () => (
      <CodevalancheAppearanceSettingsPanel platform={browserSettings ? "browser" : "desktop"} />
    ),
    sourceControl: () => (
      <CodevalancheDesktopSettingsSourceControlSection
        settings={input.result
          ? normalizeCodevalancheDesktopDiffSettings(input.result.settings.diff)
          : null}
        gitSettings={input.result
          ? normalizeCodevalancheDesktopGitSettings(input.result.settings.git)
          : null}
        showTerminal={!browserSettings}
        terminalSettings={input.result
          ? normalizeCodevalancheDesktopTerminalSettings(input.result.settings.terminal)
          : null}
        onTerminalChange={input.onTerminalChange}
        workspaceId={input.workspaceId}
        workspaceName={input.workspaceName}
        onGitChange={input.onGitChange}
        isSaving={input.isSaving}
        canSave={Boolean(model?.canSave)}
        disabledReason={input.isLoading
          ? null
          : settingsError || settingsT("settings.navigation.secureSettingsStorageUnavailable")}
        onRetry={input.onRetrySettings}
        onChange={input.onDiffChange}
      />
    ),
    activityInbox: () => (
      <div className="space-y-8">
        <CodevalancheDesktopSettingsActivityInboxSection />
        {!browserSettings && (powerSurfaceAvailable || activeSection === "power") ? (
          <CodevalancheDesktopSettingsPowerSection
            settings={normalizeCodevalancheDesktopPowerSettings(input.result?.settings.power)}
            isSaving={input.isSaving}
            canSave={Boolean(model?.canSave)}
            disabledReason={settingsError}
            onRetry={input.onRetrySettings}
            onChange={input.onPowerChange}
          />
        ) : null}
      </div>
    ),
    connections: () => (phoneCompanionEnabled || webRemoteEnabled || remotePcsEnabled) ? (
      <div className={SETTINGS_PAGE_CLASS}>
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.connections.title")}</h2>
        {phoneCompanionEnabled && <CodevalancheDesktopMobileBridgeSection />}
        {remotePcsEnabled && <CodevalancheRemotePcsSection />}
        {webRemoteEnabled && <CodevalancheDesktopWebRemoteSection />}
      </div>
    ) : null,
    limits: () => (isCodevalancheSettingsSectionAllowed("limits", input.sectionPolicy)) ? (
      <CodevalancheDesktopSettingsLimitsSection />
    ) : null,
    browser: () => (
      <CodevalancheDesktopSettingsBrowserSection
        settings={normalizeCodevalancheDesktopBrowserSettings(input.result?.settings.browser)}
        isSaving={input.isSaving}
        canSave={Boolean(model?.canSave)}
        disabledReason={settingsError}
        onRetry={input.onRetrySettings}
        onChange={input.onBrowserChange}
      />
    ),
    companion: () => (
      <CodevalancheDesktopSettingsCompanionSection
        settings={normalizeCodevalancheDesktopCompanionSettings(
          input.result?.settings.companion,
        )}
        isSaving={input.isSaving}
        canSave={Boolean(model?.canSave)}
        disabledReason={settingsError}
        onRetry={input.onRetrySettings}
        onChange={input.onCompanionChange}
      />
    ),
    projects: () => (
      <CodevalancheDesktopSettingsProjectsSection workspaces={input.workspaces ?? []} selectedWorkspaceId={input.workspaceId} />
    ),
    recipes: () => <CodevalancheRecipesSection />,
    archive: () => (
      <CodevalancheAppArchiveSection
        workspaces={input.workspaces ?? []}
        archiveSettings={normalizeCodevalancheDesktopArchiveSettings(input.result?.settings.archive)}
        isSaving={input.isSaving}
        canSave={Boolean(model?.canSave)}
        disabledReason={settingsError}
        onArchiveSettingsChange={input.onArchiveChange}
      />
    ),
    import: () => (
      <CodevalancheDesktopImportSection canManage={Boolean(model?.canSave)} />
    ),
    shortcuts: () => (
      <CodevalancheKeyboardShortcutsPanel
        quickAsk={input.onQuickAskChange ? {
          settings: input.result?.settings.quickAsk,
          heldByOtherApp: input.result?.quickAskShortcutHeld === true,
          disabled: input.isSaving || !model?.canSave,
          onChange: input.onQuickAskChange,
        } : undefined}
      />
    ),
  } satisfies Partial<Record<CodevalancheDesktopSettingsSection, () => ReactNode>>
  const selected = activeSection === "power" ? "activityInbox" : activeSection
  return (section: keyof typeof sections) => selected === section ? sections[section]() : null
}
