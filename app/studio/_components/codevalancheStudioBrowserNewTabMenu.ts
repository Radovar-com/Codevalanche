import type { CodevalancheUserBrowserTab } from "../../../lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { isCodevalancheFigmaHostUrl, readCodevalancheFigmaFileName } from "../../../lib/codevalanche/browser/codevalancheFigmaUrl.ts"

/**
 * The tab strip's + (22 Oct 2026, as in the Codex app): a small menu with a
 * new tab, Figma, and the app preview while one runs. No entry is ever shown
 * disabled: the preview entry is simply absent while nothing runs.
 */
/** The product's own name, the same in every language. */
export const CODEVALANCHE_STUDIO_BROWSER_FIGMA_NAME = "Figma"

export type CodevalancheStudioBrowserNewTabMenuEntry = "new_tab" | "figma" | "preview"

export function listCodevalancheStudioBrowserNewTabMenuEntries(input: {
  readonly previewRunning: boolean
}): readonly CodevalancheStudioBrowserNewTabMenuEntry[] {
  return input.previewRunning ? ["new_tab", "figma", "preview"] : ["new_tab", "figma"]
}

/** A tab that shows Figma: the Figma tab itself, or any page tab on figma.com. */
export function isCodevalancheStudioBrowserFigmaTab(tab: Pick<CodevalancheUserBrowserTab, "kind" | "url">): boolean {
  return tab.kind === "figma" || (tab.kind === "web" && isCodevalancheFigmaHostUrl(tab.url))
}

/**
 * The Figma tab's label: "Figma" until a file is open, then the file's name.
 * Null for any tab that is not a Figma tab (it keeps its usual label).
 */
export function formatCodevalancheStudioBrowserFigmaTabLabel(tab: CodevalancheUserBrowserTab): string | null {
  if (!isCodevalancheStudioBrowserFigmaTab(tab)) return null
  if (!tab.url) return CODEVALANCHE_STUDIO_BROWSER_FIGMA_NAME
  return readCodevalancheFigmaFileName({ title: tab.title, url: tab.url }) ?? CODEVALANCHE_STUDIO_BROWSER_FIGMA_NAME
}
