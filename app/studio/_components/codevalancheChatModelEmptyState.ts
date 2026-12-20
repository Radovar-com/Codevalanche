import type { CodevalancheDesktopSettingsSection } from "./codevalancheDesktopSettingsPanelModel"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"

/**
 * The picker's "nothing connected" routes. Each carries locale KEYS, not copy:
 * R3-15 (lane B4) measured these as English inside a Romanian composer. The
 * render boundary translates them.
 */
export type CodevalancheChatModelEmptyStateRoute = {
  id: "claude" | "codex" | "cloud-key" | "local"
  labelKey: CodevalancheStudioLocaleKey
  helperKey: CodevalancheStudioLocaleKey
  section: CodevalancheDesktopSettingsSection
  href: string
}

export function buildCodevalancheChatModelEmptyStateRoutes(input: {
  workspaceId?: string | null
  conversationId?: string | null
} = {}): CodevalancheChatModelEmptyStateRoute[] {
  return [
    {
      // New-user audit #1 (8 Nov 2026): the Claude subscription is the setup
      // guide's first choice, so it is the first way offered here too.
      id: "claude",
      labelKey: "studio.composer.modelPicker.route.claude",
      helperKey: "studio.composer.modelPicker.route.claudeHelper",
      section: "providers",
      href: buildCodevalancheChatModelSettingsHref(input, "providers"),
    },
    {
      id: "codex",
      labelKey: "studio.composer.modelPicker.route.chatgpt",
      helperKey: "studio.composer.modelPicker.route.chatgptHelper",
      section: "providers",
      href: buildCodevalancheChatModelSettingsHref(input, "providers"),
    },
    {
      id: "cloud-key",
      labelKey: "studio.composer.modelPicker.route.apiKey",
      helperKey: "studio.composer.modelPicker.route.apiKeyHelper",
      section: "providers",
      href: buildCodevalancheChatModelSettingsHref(input, "providers"),
    },
    {
      id: "local",
      labelKey: "studio.composer.modelPicker.route.local",
      helperKey: "studio.composer.modelPicker.route.localHelper",
      section: "localAi",
      href: buildCodevalancheChatModelSettingsHref(input, "localAi"),
    },
  ]
}

function buildCodevalancheChatModelSettingsHref(
  input: {
    workspaceId?: string | null
    conversationId?: string | null
  },
  section: CodevalancheDesktopSettingsSection,
) {
  const params = new URLSearchParams()
  const workspaceId = input.workspaceId?.trim()
  if (workspaceId) {
    params.set("workspaceId", workspaceId)
  }
  const conversationId = input.conversationId?.trim()
  if (conversationId) params.set("conversationId", conversationId)
  params.set("section", section)
  return `/studio/settings?${params.toString()}`
}
