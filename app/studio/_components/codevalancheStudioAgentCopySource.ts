import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * Where an agent's own copy started, only when that changes what the agent has in front of it: the
 * project had local changes, or links were left out. A plain copy of the last commit takes no row
 * (Maintainer, 13 Nov 2026: no status rows above the composer). The line names the branch; the folder
 * (named by an id for a project the app made) and the commit id stay in `full`, its tooltip.
 */
export function codevalancheStudioAgentCopySource(source: ProjectsOverviewTask["worktreeSource"]) {
  if (!source?.repository || !source.commit) return null
  if (!source.hasLocalChanges && !source.skippedLinks?.count) return null
  return {
    label: source.mode === "local" ? "studio.coordinator.copySource.local" : "studio.coordinator.copySource.commit",
    branch: source.branch?.trim() || null,
    full: [source.repository, source.branch, source.commit.slice(0, 12)].filter(Boolean).join(" · "),
    detail: source.hasLocalChanges ? "studio.diffStats.title.local" : "studio.remaining.git.noLocalChanges",
    ...(source.skippedLinks?.count ? { skippedLinks: source.skippedLinks } : {}),
  } as const
}
