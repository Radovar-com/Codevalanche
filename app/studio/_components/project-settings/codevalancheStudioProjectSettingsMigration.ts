/**
 * Missions → Projects data move (owner, approved 10 Nov 2026). Never logs
 * anyone out, never deletes: every step copies, and runs again harmlessly.
 *
 * - The goal is not moved into the Instructions: it is the owner's first
 *   message, not a standing rule (Sol, 24 Nov 2026).
 * - The mission's icon moves to the project when the project's was automatic.
 * - The project's folders and the mission's folders become one list.
 * - Old "Stopped" or "Archived" missions read as a coordinator that is off
 *   (`readProjectSettingsCoordinatorState`).
 */
import { codevalancheExecutionPathKey } from "../../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"

/** The mission's icon for the project, or `null` when the project already has its own (or the mission had none). */
export function projectIconFromMission<T>(projectIcon: T | null | undefined, missionIcon: T | null | undefined): T | null {
  return !projectIcon && missionIcon ? missionIcon : null
}

/** The folders each list is missing from the other; empty arrays when they already agree. */
export function projectFoldersToReconcile(project: readonly string[], mission: readonly string[]): { addToProject: string[]; addToMission: string[] } {
  const inProject = new Set(project.map(codevalancheExecutionPathKey)), inMission = new Set(mission.map(codevalancheExecutionPathKey))
  const unique = (list: readonly string[], seen: Set<string>) => {
    const out: string[] = []
    for (const folder of list) { const k = codevalancheExecutionPathKey(folder); if (folder.trim() && !seen.has(k)) { seen.add(k); out.push(folder.trim()) } }
    return out
  }
  return { addToProject: unique(mission, new Set(inProject)), addToMission: unique(project, new Set(inMission)) }
}
