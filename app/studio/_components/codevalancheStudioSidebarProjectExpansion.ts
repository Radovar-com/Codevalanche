/**
 * Which project folders are open in the Project segment (owner bug #161,
 * 12 Oct 2026).
 *
 * THE DEFECT. A folder's openness used to be DERIVED from the selection: the
 * selected project was open unless collapsed, every other project was closed
 * unless "+" had opened it, and both maps were plain component
 * state. Opening a project or a conversation elsewhere therefore shut the
 * folder the user had just been working in, and a restart shut everything.
 *
 * THE RULE. A folder changes only when the user says so (its own click,
 * the "+" that adds a conversation to it), plus
 * ONE automatic change: the folder of a conversation the user has just opened
 * opens. Nothing ever closes a folder on its own. The record is a plain map
 * (`true` open, `false` closed) kept in the sidebar organizer document, so it
 * is persisted and restored exactly like the rest of the sidebar's layout.
 *
 * A project the map does not name falls back to the long-standing default:
 * open when it is the selected one, closed otherwise. When the selection moves
 * on, the folder it leaves is written down as it was ON SCREEN, so losing the
 * selection can never be what closes it.
 */

export type CodevalancheStudioSidebarProjectExpansion = Readonly<Record<string, boolean>>

/** A bound on the remembered folders, oldest dropped first; far above any real project count. */
export const CODEVALANCHE_STUDIO_SIDEBAR_PROJECT_EXPANSION_MAX = 200

/** `null` when the value is not a map this build would write; the reader then keeps the defaults. */
export function sanitizeSidebarProjectExpansion(value: unknown): Record<string, boolean> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const entries = Object.entries(value)
    .filter((entry): entry is [string, boolean] =>
      Boolean(entry[0].trim()) && entry[0].length <= 200 && typeof entry[1] === "boolean")
  return Object.fromEntries(entries.slice(-CODEVALANCHE_STUDIO_SIDEBAR_PROJECT_EXPANSION_MAX))
}

export function isCodevalancheStudioSidebarProjectExpanded(
  expansion: CodevalancheStudioSidebarProjectExpansion | undefined,
  workspaceId: string,
  selectedWorkspaceId: string,
): boolean {
  const recorded = expansion?.[workspaceId]
  return recorded ?? workspaceId === selectedWorkspaceId
}

/**
 * Records one folder. The same object comes back when nothing changes, so a
 * state setter bails out and nothing is re-published. A touched folder moves to
 * the newest end, which is what the bound drops from the other side.
 */
export function setCodevalancheStudioSidebarProjectExpanded(
  expansion: CodevalancheStudioSidebarProjectExpansion | undefined,
  workspaceId: string,
  expanded: boolean,
): CodevalancheStudioSidebarProjectExpansion {
  const current = expansion ?? {}
  if (current[workspaceId] === expanded) return current
  const next: Record<string, boolean> = {}
  for (const [id, value] of Object.entries(current)) if (id !== workspaceId) next[id] = value
  next[workspaceId] = expanded
  const ids = Object.keys(next)
  if (ids.length <= CODEVALANCHE_STUDIO_SIDEBAR_PROJECT_EXPANSION_MAX) return next
  return Object.fromEntries(Object.entries(next).slice(-CODEVALANCHE_STUDIO_SIDEBAR_PROJECT_EXPANSION_MAX))
}

/**
 * The selection moved from one conversation to another.
 *
 * - The folder the selection LEAVES keeps what it showed: an unrecorded folder
 *   was open only because it was selected, so it is recorded open.
 * - The folder of the conversation just opened opens.
 * - Every other folder is left exactly as it is.
 *
 * Only real project folders are recorded (`isProject`): a standalone task's
 * own workspace is drawn in the Tasks section, never as a folder.
 */
export function settleCodevalancheStudioSidebarProjectSelection(
  expansion: CodevalancheStudioSidebarProjectExpansion | undefined,
  input: {
    previousWorkspaceId: string | null
    nextWorkspaceId: string
    isProject: (workspaceId: string) => boolean
  },
): CodevalancheStudioSidebarProjectExpansion {
  let next = expansion ?? {}
  const previous = input.previousWorkspaceId
  if (previous && previous !== input.nextWorkspaceId && input.isProject(previous) && next[previous] === undefined) {
    next = setCodevalancheStudioSidebarProjectExpanded(next, previous, true)
  }
  if (input.isProject(input.nextWorkspaceId)) {
    next = setCodevalancheStudioSidebarProjectExpanded(next, input.nextWorkspaceId, true)
  }
  return next
}
