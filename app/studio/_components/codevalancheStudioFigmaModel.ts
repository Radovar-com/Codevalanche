import { buildCodevalancheFigmaSelectionKey, parseCodevalancheFigmaUrl, readCodevalancheFigmaFileName } from "../../../lib/codevalanche/browser/codevalancheFigmaUrl.ts"
import { readCodevalancheDesktopBrowserHistoryOpenedBy } from "../../../lib/desktop/codevalancheDesktopBrowserHistoryOrigin.ts"
// Types only: the Settings model's runtime pulls the Settings bundles in.
import type {
  CodevalancheDesktopPluginsCatalogEntryView,
  CodevalancheDesktopPluginsRegistryEntryView,
  CodevalancheDesktopPluginsSnapshot,
} from "../settings/_components/codevalancheDesktopPluginsSectionModel.ts"

/**
 * The Figma tab's start screen, as data (22 Oct 2026): whether the official
 * Figma connector is ready for the agent, and the Figma files the person
 * opened in this app's browser. No request is made here.
 */

/** The Plugins catalog row of the official Figma MCP server (lib/desktop/codevalancheDesktopPluginCatalog.ts). */
export const CODEVALANCHE_STUDIO_FIGMA_CATALOG_ID = "figma"

export type CodevalancheStudioFigmaConnection =
  | { readonly state: "checking" }
  | { readonly state: "unavailable" | "failed" | "needs_sign_in" }
  | { readonly state: "not_connected" }
  /**
   * Installed and on, signed in by the agents themselves: Figma lets only the
   * clients in its MCP catalog sign in (Codex, Claude Code), never this app,
   * so the app cannot see or claim that sign-in. It says how to do it.
   */
  | { readonly state: "added" }
  /** An explicit Codex login just finished. It proves no particular file permission. */
  | { readonly state: "codex_signed_in" }
  /** Signed in through the app's own connector; it can be redone from here. */
  | { readonly state: "connected" }

export type CodevalancheStudioFigmaPluginTarget = {
  readonly catalog: CodevalancheDesktopPluginsCatalogEntryView | null
  readonly entry: CodevalancheDesktopPluginsRegistryEntryView | null
  /** The connector to sign in with; null when the harness signs in on its own. */
  readonly connector: { readonly connectorId: string; readonly state: string } | null
}

/** The Figma row in a Plugins answer: the catalog row and the installed entry, if any. */
export function findCodevalancheStudioFigmaPlugin(snapshot: CodevalancheDesktopPluginsSnapshot | null): CodevalancheStudioFigmaPluginTarget {
  const catalog = snapshot?.catalog.find((row) => row.id === CODEVALANCHE_STUDIO_FIGMA_CATALOG_ID) ?? null
  const entries = snapshot?.registry.entries ?? []
  const matches = entries.filter(candidate => catalog?.matchedEntryIds?.includes(candidate.id)
    || candidate.catalogId === CODEVALANCHE_STUDIO_FIGMA_CATALOG_ID)
  const entry = matches.find(candidate => candidate.effectiveEnabled && !candidate.startupProblem)
    ?? matches.find(candidate => candidate.effectiveEnabled)
    ?? matches[0]
    ?? null
  // The same reading as resolveCodevalancheDesktopPluginsRowConnector (Settings > Plugins).
  const items = snapshot?.connectors?.items ?? []
  const stored = (entry ? items.find((item) => item.entryId === entry.id) : undefined)
    ?? (catalog?.connect?.state === "available" ? items.find((item) => item.connectorId === catalog.id) : undefined)
  const connector = stored
    ? { connectorId: stored.connectorId, state: stored.state }
    : catalog?.connect?.state === "available" && (!entry || entry.mcp?.type === "http")
      ? { connectorId: catalog.id, state: "not_connected" }
      : null
  return { catalog, entry, connector }
}

/**
 * From the Plugins answer: not installed or off; added for the agents (they
 * sign in themselves); or connected through the app's own sign-in. Null
 * snapshot: still checking.
 */
export function resolveCodevalancheStudioFigmaConnection(snapshot: CodevalancheDesktopPluginsSnapshot | null): CodevalancheStudioFigmaConnection {
  if (!snapshot) return { state: "checking" }
  const target = findCodevalancheStudioFigmaPlugin(snapshot)
  if (!target.entry || !target.entry.effectiveEnabled) return { state: "not_connected" }
  if (target.entry.startupProblem) return { state: target.entry.startupProblem }
  if (!target.connector) return { state: "added" }
  return target.connector.state === "connected" ? { state: "connected" } : { state: "not_connected" }
}

export type CodevalancheStudioFigmaRecentFile = {
  /** The address last opened for this file (with the frame the person was on). */
  readonly url: string
  readonly name: string
  readonly visitedAt: string | null
}

/**
 * The Figma files the person opened here, newest first, one row per file. The
 * project's server history (it survives restarts) comes first; the renderer's
 * own list fills in what the server has not answered yet. Pages only the
 * agent opened are not the person's recent files.
 */
export function listCodevalancheStudioFigmaRecentFiles(input: {
  readonly server: readonly { readonly url: string; readonly title: string; readonly visitedAt?: string; readonly openedBy?: readonly unknown[] | null }[]
  readonly local: readonly { readonly url: string; readonly title: string }[]
  readonly limit?: number
}): CodevalancheStudioFigmaRecentFile[] {
  const limit = input.limit ?? 5
  const server = input.server
    .filter((entry) => readCodevalancheDesktopBrowserHistoryOpenedBy(entry).includes("person"))
    .sort((left, right) => (right.visitedAt ?? "").localeCompare(left.visitedAt ?? ""))
  const seen = new Set<string>()
  const rows: CodevalancheStudioFigmaRecentFile[] = []
  for (const entry of [...server, ...input.local]) {
    const link = parseCodevalancheFigmaUrl(entry.url)
    if (!link || seen.has(link.fileKey)) continue
    seen.add(link.fileKey)
    rows.push({
      url: entry.url,
      name: readCodevalancheFigmaFileName({ title: entry.title, url: entry.url }) ?? "Figma",
      visitedAt: "visitedAt" in entry && typeof entry.visitedAt === "string" ? entry.visitedAt : null,
    })
    if (rows.length >= limit) break
  }
  return rows
}

/** "today", "yesterday", or the calendar day (YYYY-MM-DD, local time) of a visit; null when unknown. */
export function describeCodevalancheStudioFigmaRecentDay(visitedAt: string | null, now: Date): "today" | "yesterday" | string | null {
  if (!visitedAt) return null
  const visited = new Date(visitedAt)
  if (Number.isNaN(visited.getTime())) return null
  const day = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`
  if (day(visited) === day(now)) return "today"
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (day(visited) === day(yesterday)) return "yesterday"
  return day(visited)
}

/**
 * "Compare with the app" puts the person's own request in the composer, in
 * their language: compare, one difference per row, fix, check again. Without
 * a running preview it first asks the agent to start one.
 */
export function resolveCodevalancheStudioFigmaComparePromptKey(input: { previewRunning: boolean }): "studio.figma.compare.prompt" | "studio.figma.compare.promptNoPreview" {
  return input.previewRunning ? "studio.figma.compare.prompt" : "studio.figma.compare.promptNoPreview"
}

/** The Figma file and frame a tab is on, or null; the key is for comparing, never for showing. */
export function readCodevalancheStudioFigmaTabSelection(tab: { readonly url: string; readonly title: string } | null): {
  readonly url: string
  readonly fileName: string
  readonly hasFrame: boolean
  readonly selectionKey: string
} | null {
  if (!tab) return null
  const link = parseCodevalancheFigmaUrl(tab.url)
  if (!link) return null
  return {
    url: link.canonicalUrl,
    fileName: readCodevalancheFigmaFileName({ title: tab.title, url: tab.url }) ?? link.slugName ?? "Figma",
    hasFrame: link.nodeId !== null,
    selectionKey: buildCodevalancheFigmaSelectionKey(link),
  }
}
