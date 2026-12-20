import { readFileSync } from "node:fs"
import path from "node:path"

/** Expand the extracted Sidebar views at their mounted call sites for source readers. */
export function readCodevalancheStudioSidebarSource(): string {
  const dir = path.join(process.cwd(), "app/studio/_components")
  const read = (name: string) => readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n")
  const sidebar = read("CodevalancheStudioConversationSidebar.tsx")
  const overlays = read("CodevalancheStudioSidebarOverlays.tsx")
  const lists = read("CodevalancheStudioSidebarListsView.tsx")
  const actions = read("codevalancheStudioSidebarProjectActions.ts")
  const actionsStart = sidebar.indexOf("  const {\n    openProjectRename, handleToggleProjectPin")
  const actionsEnd = sidebar.indexOf("  function toggleConversationListExpanded(", actionsStart)
  const actionsViewStart = actions.indexOf("  function openProjectRename(")
  const actionsViewEnd = actions.indexOf("  return { openProjectRename", actionsViewStart)
  if (actionsStart < 0 || actionsEnd < actionsStart || actionsViewStart < 0 || actionsViewEnd < actionsViewStart) {
    throw new Error("Studio Sidebar project actions source seam moved")
  }
  const withActions = sidebar.slice(0, actionsStart) + actions.slice(actionsViewStart, actionsViewEnd) + sidebar.slice(actionsEnd)
  const start = withActions.indexOf("      <CodevalancheStudioSidebarOverlays")
  const end = withActions.indexOf("      }} />", start) + "      }} />".length
  const viewStart = overlays.indexOf("  return (\n    <>\n", overlays.indexOf("export function CodevalancheStudioSidebarOverlays")) + "  return (\n    <>\n".length
  const viewEnd = overlays.lastIndexOf("\n    </>\n  )\n}")
  if (start < 0 || end < start || viewStart < 0 || viewEnd < viewStart) {
    throw new Error("Studio Sidebar overlay source seam moved")
  }
  const withOverlays = withActions.slice(0, start) + overlays.slice(viewStart, viewEnd) + withActions.slice(end)
  const listsStart = withOverlays.indexOf("      <CodevalancheStudioSidebarListsView")
  const listsEnd = withOverlays.indexOf("      }} />", listsStart) + "      }} />".length
  const listsViewStart = lists.indexOf("  return (\n", lists.indexOf("export function CodevalancheStudioSidebarListsView")) + "  return (\n".length
  const listsViewEnd = lists.lastIndexOf("\n  )\n}")
  if (listsStart < 0 || listsEnd < listsStart || listsViewStart < 0 || listsViewEnd < listsViewStart) {
    throw new Error("Studio Sidebar lists source seam moved")
  }
  return withOverlays.slice(0, listsStart) + lists.slice(listsViewStart, listsViewEnd) + withOverlays.slice(listsEnd)
    + "\n" + overlays.slice(0, overlays.indexOf("export function CodevalancheStudioSidebarOverlays"))
    + "\n" + read("useCodevalancheStudioSidebarOrderHold.ts")
    + "\n" + read("useCodevalancheStudioSidebarSearchResults.ts")
    + "\n" + read("useCodevalancheStudioSidebarOrganizerEntries.ts")
    + "\n" + read("codevalancheStudioSidebarNavigationHandlers.ts")
    // Last, because it is left open: the lists view's module scope and its body up to the view (the card helpers).
    + "\n" + lists.slice(0, listsViewStart)
}
