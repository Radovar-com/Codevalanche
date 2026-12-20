"use client"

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
}): Promise<void> {
  const destination = await readLinkDestination(input.url)
  if (destination === "default_browser") {
    openInDefaultBrowser(input.url)
    return
  }
  requestCodevalancheStudioBrowserOpen({ url: input.url, workspaceId: input.workspaceId, source: "link" })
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
export function openInDefaultBrowser(url: string): void {
  const desktop = (window as typeof window & {
    codevalancheDesktop?: { openExternal?: (targetUrl: string) => Promise<unknown> }
  }).codevalancheDesktop
  if (typeof desktop?.openExternal === "function") {
    void desktop.openExternal(url).catch(() => undefined)
    return
  }
  window.open(url, "_blank", "noopener,noreferrer")
}
