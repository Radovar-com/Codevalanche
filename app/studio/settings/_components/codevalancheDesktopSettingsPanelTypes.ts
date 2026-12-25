import type { ReactNode } from "react"
import type { CodevalancheModelFavoritesUpdate } from "@/lib/desktop/settings/modelFavoritesSettings"
import type { CodevalancheSettingsPreferenceReceipt } from "@/lib/contracts/settings/codevalancheSettingsSaveFeedbackContract"
import type {
  CodevalancheDesktopCodexAuthAction,
  CodevalancheDesktopProviderConnectOutcome,
  CodevalancheDesktopSettingsSection,
} from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import type { CodevalancheDesktopSettingsClientResult } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import type {
  CodevalancheDesktopBrowserSettings,
  CodevalancheDesktopComposerSettings,
  CodevalancheDesktopDiffSettings,
  CodevalancheDesktopGitSettings,
  CodevalancheDesktopProfileSettings,
  CodevalancheDesktopSettings,
  CodevalancheDesktopTerminalSettings,
  CodevalancheNotificationSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import type { CodevalancheDesktopLocalizationSettings } from "@/lib/localization/codevalancheLocalizationSettingsContract.ts"
import type { CodevalancheDesktopQuickAskSettings } from "@/lib/desktop/codevalancheDesktopQuickAsk"
import type { CodevalancheDesktopCompanionSettings } from "@/lib/contracts/settings/codevalancheDesktopCompanionSettingsContract.ts"
import type { CodevalancheDesktopComputerUseSettings, CodevalancheDesktopPowerSettings } from "@/lib/contracts/settings/codevalancheDesktopPowerAndComputerUseSettingsContract.ts"
import type { CodevalancheDesktopArchiveSettings } from "@/lib/desktop/settings/codevalancheDesktopArchiveSettings"
import type { CodevalancheDesktopVoiceSettings } from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings"
import type { CodevalancheDesktopUpdateSettings } from "@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes"
import type { CodevalancheSettingsSectionPolicy } from "@/lib/browser-remote/browserRemoteSettingsPolicy"

export type CodevalancheDesktopSettingsPanelSharedProps = {
  sectionPolicy?: CodevalancheSettingsSectionPolicy
  /** Browser general composition owns viewer locale and capability-backed PC preferences. */
  browserGeneralContent?: ReactNode
  voiceModelId?: string | null
  activeSection: CodevalancheDesktopSettingsSection
  workspaces?: readonly CodevalancheWorkspaceSummary[]
  onSectionChange: (section: CodevalancheDesktopSettingsSection) => void
  onClose?: () => void
  workspaceRoot?: string | null
  projectId: string | null
  boundProjectId: string | null
  result: CodevalancheDesktopSettingsClientResult | null
  isLoading: boolean
  isSaving: boolean
  error: string | null
  /** #190: the app's own text for `error`, folded under Details in the banner. */
  errorDetail?: string | null
  notice: string | null
  /** Present in the desktop dialog, which reserves space for its save receipt. */
  preferenceFeedback?: CodevalancheSettingsPreferenceReceipt<CodevalancheDesktopSettingsSection> | null
  onProviderSave: (provider: {
    providerId: string
    enabled: boolean
    baseUrlOverride: string
    secretName: string
    pinnedModelId: string
    hiddenModelIds?: readonly string[]
    modelVisibilityChange?: { modelId: string; visible: boolean }
    modelSettingsChange?: import("@/lib/desktop/settings/connectionModelSettings").CodevalancheConnectionModelSettingsChange
  }) => Promise<void>
  onProviderOrderChange: (providerOrder: readonly string[]) => Promise<void>
  onModelFavoritesChange?: (next: CodevalancheModelFavoritesUpdate) => Promise<boolean>
  onProviderConnect: (
    providerId: string,
    action: CodevalancheDesktopCodexAuthAction,
  ) => void | CodevalancheDesktopProviderConnectOutcome | Promise<void | CodevalancheDesktopProviderConnectOutcome>
  connectionsProfileKey?: string | null
  onRetrySettings: () => void
  onNotificationsChange: (next: CodevalancheNotificationSettings) => void
  onComposerChange: (next: CodevalancheDesktopComposerSettings) => void
  onLocalizationChange: (next: CodevalancheDesktopLocalizationSettings) => void
  onPowerChange: (next: CodevalancheDesktopPowerSettings) => void
  /** W6-TRAY: the system-wide Quick Ask shortcut. Absent where there is no desktop shell to register it. */
  onQuickAskChange?: (next: CodevalancheDesktopQuickAskSettings) => void
  onComputerUseChange: (next: CodevalancheDesktopComputerUseSettings) => void
  onBrowserChange: (next: CodevalancheDesktopBrowserSettings) => void
  onCompanionChange: (next: CodevalancheDesktopCompanionSettings) => void
  /** Resolves false when the settings writer refused the save (busy, or not writable). */
  onProfileChange: (next: CodevalancheDesktopProfileSettings) => void | Promise<boolean>
  /**
   * Persist a settings object the restore-defaults model produced. Separate
   * from the per-field handlers because the whole point of a restore is that it
   * rewrites several fields at once and the SET of fields is decided by the
   * model, not by whichever handler happened to be reachable from the section.
   */
  onSettingsRestore: (next: CodevalancheDesktopSettings) => Promise<boolean> | void
  onTerminalChange?: (next: CodevalancheDesktopTerminalSettings) => void
  onDiffChange?: (next: CodevalancheDesktopDiffSettings) => void
  onGitChange?: (next: CodevalancheDesktopGitSettings) => void
  onArchiveChange: (next: CodevalancheDesktopArchiveSettings) => boolean | Promise<boolean>
  /** Settings > Voice, saved into the settings file like every other section. */
  onVoiceChange?: (next: CodevalancheDesktopVoiceSettings) => void
  onUpdatesChange: (next: CodevalancheDesktopUpdateSettings) => void
  /** AI Providers, CLIs: the automatic CLI update preference. */
  onCliAutoUpdateChange?: (enabled: boolean) => void
}
