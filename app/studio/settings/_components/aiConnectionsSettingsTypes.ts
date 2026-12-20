import type { ReactNode } from "react"
import type { CodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventory"
import type { CodevalancheDesktopSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import type { CodevalancheDesktopSettingsPanelModel, CodevalancheDesktopCodexAuthAction, CodevalancheDesktopProviderConnectOutcome } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import type { CodevalancheConnectionModelSettingsChange } from "@/lib/desktop/settings/connectionModelSettings"

export type AiProviderFamiliesSectionProviderSave = {
  providerId: string; enabled: boolean; baseUrlOverride: string; secretName: string; pinnedModelId: string
  hiddenModelIds?: readonly string[]; modelVisibilityChange?: { modelId: string; visible: boolean }
  modelSettingsChange?: CodevalancheConnectionModelSettingsChange
}
/** Preserves the parent Settings write fence and all existing caller contracts. */
export type AiConnectionsSettingsProps = {
  favorites?: ReactNode; runtimeInventory?: CodevalancheDesktopRuntimeInventory | null; settings?: CodevalancheDesktopSettings | null
  model: CodevalancheDesktopSettingsPanelModel | null; isLoading: boolean; isSaving: boolean; error: string | null; notice: string | null
  onProviderSave: (provider: AiProviderFamiliesSectionProviderSave) => Promise<void>
  connectionsProfileKey?: string | null
  onProviderOrderChange: (order: readonly string[]) => Promise<void>
  onProviderConnect: (providerId: string, action: CodevalancheDesktopCodexAuthAction) => void | CodevalancheDesktopProviderConnectOutcome | Promise<void | CodevalancheDesktopProviderConnectOutcome>
  onOpenAbout: () => void; cliAutoUpdateControl?: ReactNode
  /** "Update CLIs automatically", read by the Settings panel that owns it; the CLI line says whether Codex updates itself. */
  automaticCliUpdates?: boolean
  /** The models of this PC inside "Your AIs" (owner, 11 Nov 2026): their side of the page, and an old link asking for them. */
  localContent?: (input: { view: "main" | "discover" | "advanced"; onViewChange: (view: "main" | "discover" | "advanced") => void }) => ReactNode
  initialView?: "local" | null
}
