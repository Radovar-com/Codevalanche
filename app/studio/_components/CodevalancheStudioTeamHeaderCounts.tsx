"use client"

import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioTeam } from "./codevalancheStudioTeamContext.tsx"

/** The Coordinator's header: "2 to decide · Needs attention: 1 · 2 in progress · 1 finished", from the panel's own rows; it opens the panel. */
export function CodevalancheStudioTeamHeaderCounts() {
  const { t } = useCodevalancheStudioLocalization(), source = useCodevalancheStudioTeam()
  if (!source?.openPanel) return null
  const counts = source.team?.counts
  // Stopped, failed or handed over is over, not finished: the panel names those, this line does not count them.
  const finished = source.team?.rows.filter(row => row.section === "finished" && !["stopped", "failed", "taken_over"].includes(row.state)).length ?? 0
  const parts = counts ? [
    counts.decide ? t("studio.coordinator.team.countDecide", { count: counts.decide }) : null,
    counts.attention ? t("studio.coordinator.team.countAttention", { count: counts.attention }) : null,
    counts.working ? t("studio.coordinator.team.countWorking", { count: counts.working }) : null,
    finished ? t("studio.coordinator.team.countFinished", { count: finished }) : null,
  ].filter(Boolean) : []
  // Nothing to count: the panel is still one click away in the pane bar.
  if (!parts.length) return null
  const text = parts.join(" · ")
  // The panel says when its numbers are old; so does this line, in its description.
  const said = typeof source.staleSinceMs === "number"
    ? `${text}. ${t("studio.coordinator.team.stale", { time: formatCodevalancheSettingsRelativeTime(source.staleSinceMs) })}` : text
  return <Button type="button" variant="ghost" size="sm" data-testid="coordinator-team-counts" title={said} aria-label={`${t("studio.coordinator.team.panel")}: ${said}`}
    onClick={source.openPanel} className="min-w-0 shrink px-2 text-platform-caption font-normal text-[var(--cv-fg-muted)]"><span className="truncate">{text}</span></Button>
}
