import type { ProjectsAgentLinksView } from "../../../lib/projects/codevalancheProjectsView.ts"

/** Rows shown before "Show N more", as claude.ai shows them above a thread's composer. */
const PROJECTS_AGENT_LINKS_COLLAPSED = 2

/** The rows to draw: the ones the owner did not hide, the first two until the list is expanded. */
export function selectProjectsAgentLinks(view: ProjectsAgentLinksView | null, dismissed: ReadonlySet<string>, expanded: boolean) {
  const items = (view?.items ?? []).filter(item => !dismissed.has(item.id))
  const shown = expanded ? items : items.slice(0, PROJECTS_AGENT_LINKS_COLLAPSED)
  return { shown, hiddenCount: items.length - shown.length, canCollapse: expanded && items.length > PROJECTS_AGENT_LINKS_COLLAPSED }
}

const storageKey = (workspaceId: string, conversationId: string) => `codevalanche.projects.agentLinks.dismissed:${workspaceId}:${conversationId}`

/** Hidden rows are this computer's own convenience; storage that throws or is empty hides nothing. */
export function readProjectsAgentLinksDismissed(workspaceId: string, conversationId: string): Set<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(workspaceId, conversationId)) ?? "[]")
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(-200) : [])
  } catch { return new Set() }
}

export function writeProjectsAgentLinksDismissed(workspaceId: string, conversationId: string, ids: ReadonlySet<string>) {
  try { window.localStorage.setItem(storageKey(workspaceId, conversationId), JSON.stringify([...ids].slice(-200))) } catch { /* stays hidden until reload */ }
}
