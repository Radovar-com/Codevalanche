"use client"

import { showToast } from "@/components/ui/toast"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheDesktopExternalHost } from "@/lib/desktop/codevalancheDesktopHostContract"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { normalizeCodevalancheDesktopBrowserSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { isCodevalancheStudioLocalHttpLink, requestCodevalancheStudioBrowserOpen } from "./codevalancheStudioBrowserOpenRequest"

/**
 * Q14: a link clicked in the conversation goes where Settings ▸ Browser says
 * ("Local links open in" or "Web links open in"): the built-in browser — the
 * shipped default — or the person's default browser. The setting is read when
 * the link is clicked; when it cannot be read, the shipped default applies.
 */
export async function openCodevalancheStudioLocalLink(input: {
  url: string
  workspaceId: string | null
  onResult?: (opened: boolean) => void
}): Promise<void> {
  const destination = await readLinkDestination(input.url)
  if (destination === "default_browser") {
    openInDefaultBrowser(input.url, input.onResult)
    return
  }
  const request = requestCodevalancheStudioBrowserOpen({ url: input.url, workspaceId: input.workspaceId, source: "link" })
  input.onResult?.(request !== null)
}

async function readLinkDestination(url: string): Promise<"in_app" | "default_browser"> {
  try {
    const result = await fetchCodevalancheDesktopSettings()
    if (!result.ok) return "in_app"
    const browser = normalizeCodevalancheDesktopBrowserSettings(result.settings.browser)
    return isCodevalancheStudioLocalHttpLink(url) ? browser.localLinkDestination : browser.webLinkDestination
  } catch {
    return "in_app"
  }
}

/**
 * The person's default browser, never the built-in one: n10 V5 sends an MCP server's link there (a sign-in
 * belongs where the person's accounts are, as the Codex CLI opens it).
 */
export function openInDefaultBrowser(url: string, onResult?: (opened: boolean) => void): void {
  const desktop = (window as typeof window & {
    codevalancheDesktop?: Partial<Pick<CodevalancheDesktopExternalHost, "openExternal">>
  }).codevalancheDesktop
  if (typeof desktop?.openExternal === "function") {
    const report = (opened: boolean) => {
      if (onResult) onResult(opened)
      else if (!opened) showToast({ kind: "error", message: studioT("studio.links.openFailed") })
    }
    try {
      void desktop.openExternal(url).then(result => report(result?.ok !== false), () => report(false))
    } catch { report(false) }
    return
  }
  window.open(url, "_blank", "noopener,noreferrer")
  onResult?.(true)
}
