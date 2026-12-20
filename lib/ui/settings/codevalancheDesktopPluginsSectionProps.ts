import type { ReactNode } from "react"
import type {
  CodevalancheDesktopPluginsBuiltinSettings,
  CodevalancheDesktopPluginsSnapshot,
} from "@/app/studio/settings/_components/codevalancheDesktopPluginsSectionModel.ts"


type PluginsFetch = (input: string, init?: RequestInit) => Promise<Response>

export type CodevalancheDesktopSettingsPluginsSectionProps = {
  connectedServices?: ReactNode
  workspaceId: string | null
  workspaceName?: string | null
  onOpenComputerUse?: () => void
  onOpenBrowser?: () => void
  /**
   * The real Computer Use and Browser switches, read by the Settings panel
   * from the settings the two pages render. Absent or null: no state is shown
   * for the built-in rows, only the way to their page.
   */
  builtinSettings?: CodevalancheDesktopPluginsBuiltinSettings | null
  fetchImpl?: PluginsFetch
  initialSnapshot?: CodevalancheDesktopPluginsSnapshot | null
}
