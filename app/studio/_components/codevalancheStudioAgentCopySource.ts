import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"

export function codevalancheStudioAgentCopySource(source: ProjectsOverviewTask["worktreeSource"]) {
  if (!source?.repository || !source.commit) return null
  return {
    label: source.mode === "local" ? "studio.coordinator.copySource.local" : "studio.coordinator.copySource.commit",
    location: [source.repository, source.branch, source.commit.slice(0, 12)].filter(Boolean).join(" · "),
    detail: source.hasLocalChanges ? "studio.diffStats.title.local" : "studio.remaining.git.noLocalChanges",
    ...(source.skippedLinks?.count ? { skippedLinks: source.skippedLinks } : {}),
  } as const
}
