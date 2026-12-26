/**
 * One "Project settings" window (owner, approved 10 Nov 2026, LISTA-PARITATE.md):
 * General, Coordinator, Folders, Memory, Usage. This file holds the rules that
 * decide what the window shows; the components only draw them.
 */

import { codevalancheExecutionPathKey } from "../../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"

export type ProjectSettingsTab = "general" | "coordinator" | "folders" | "memory" | "usage"

export const PROJECT_SETTINGS_TAB_LABELS = {
  general: "studio.projectSettings.window.tabGeneral",
  coordinator: "studio.projectSettings.window.tabCoordinator",
  folders: "studio.projectSettings.window.tabFolders",
  memory: "studio.projectSettings.window.tabMemory",
  usage: "studio.projectSettings.window.tabUsage",
} as const satisfies Record<ProjectSettingsTab, string>

/** "none": never had one; "on": running or idle; "off": stopped by the person (an old Stopped/Archived mission reads the same). */
export type ProjectSettingsCoordinatorState = "none" | "on" | "off"

export function readProjectSettingsCoordinatorState(summary: { coordinatorConversationId?: string | null; lifecycle?: string | null } | null | undefined): ProjectSettingsCoordinatorState {
  if (!summary?.coordinatorConversationId) return "none"
  return summary.lifecycle === "active" ? "on" : "off"
}

/** Memory appears once the coordinator was turned on, and stays after it is turned off so it can be read. */
export function projectSettingsTabs(coordinator: ProjectSettingsCoordinatorState): ProjectSettingsTab[] {
  return coordinator === "none" ? ["general", "coordinator", "folders", "usage"] : ["general", "coordinator", "folders", "memory", "usage"]
}

/** A tab that is no longer offered (the coordinator was never started) falls back to General. */
export function projectSettingsVisibleTab(requested: ProjectSettingsTab | undefined, coordinator: ProjectSettingsCoordinatorState): ProjectSettingsTab {
  return requested && projectSettingsTabs(coordinator).includes(requested) ? requested : "general"
}

/** The Principal folder and the added ones together are at most 32. */
export const PROJECT_SETTINGS_FOLDERS_MAX = 32

/**
 * The project's one list of folders (bug fix, 10 Nov 2026): the project's own
 * folders and the old mission's folders used to be two lists that did not see
 * each other. Principal first, then every other folder once, in the order it
 * was added, compared the way the engine compares them (letter case only on Windows).
 */
export function mergeProjectSettingsFolders(input: { principal: string | null | undefined; project: readonly string[]; mission: readonly string[] }): { principal: string | null; added: string[] } {
  const principal = input.principal?.trim() || null
  const seen = new Set(principal ? [codevalancheExecutionPathKey(principal)] : [])
  const added: string[] = []
  for (const folder of [...input.project, ...input.mission]) {
    const trimmed = folder.trim(), key = codevalancheExecutionPathKey(trimmed)
    if (!trimmed || seen.has(key)) continue
    seen.add(key); added.push(trimmed)
  }
  return { principal, added: added.slice(0, PROJECT_SETTINGS_FOLDERS_MAX - 1) }
}

export function canAddProjectSettingsFolder(added: readonly string[]): boolean {
  return added.length + 1 < PROJECT_SETTINGS_FOLDERS_MAX
}

/** `null` when the folder may be added; otherwise why not (the screen says it in words). */
export function projectSettingsFolderRefusal(folder: string, current: { principal: string | null; added: readonly string[] }): "already" | "limit" | null {
  const key = codevalancheExecutionPathKey(folder)
  if (current.principal && codevalancheExecutionPathKey(current.principal) === key || current.added.some(value => codevalancheExecutionPathKey(value) === key)) return "already"
  return canAddProjectSettingsFolder(current.added) ? null : "limit"
}

/**
 * Usage by model (owner, U5): at most three models by name, the others folded
 * into "Other (N)", then Total. Models arrive most-used first.
 */
export function projectSettingsUsageColumns<T>(models: readonly T[]): { named: T[]; other: T[] } {
  return { named: models.slice(0, 3), other: models.slice(3) }
}

/** The Usage page as plain text for "Copy": totals, the table by model, then every conversation. */
/**
 * A thread's (or the Coordinator's) part of the project's tokens, as a whole percent. A part
 * under 1% reads "<1%", never "1%" or "0%" (1.1.69.7 live: rows under 1% said "1%").
 */
export function projectsUsageSharePercent(value: number): string {
  return value > 0 && value < 0.01 ? "<1%" : `${Math.round(value * 100)}%`
}

/**
 * How much of a limit is used (0..1 is up to the limit), as a number without its "%". Under 1% it is "<1", and
 * it is never rounded up: "100" only once the limit is reached, when the app announces it.
 */
export function usageOfLimitPercent(value: number): string {
  return value > 0 && value < 0.01 ? "<1" : String(Math.floor(value * 100 + 1e-9))
}

export function usageAsText(input: { title: string; stats: readonly (readonly [string, string])[]; columns: readonly string[]; totalLabel: string
  rows: readonly (readonly string[])[]; threadsTitle: string; threads: readonly string[] }): string {
  const lines = [input.title, ...input.stats.map(([label, value]) => `${label}: ${value}`)]
  if (input.columns.length) {
    lines.push("", ["", ...input.columns, input.totalLabel].join("\t"), ...input.rows.map(row => row.join("\t")))
  }
  if (input.threads.length) lines.push("", input.threadsTitle, ...input.threads)
  return lines.join("\n")
}
