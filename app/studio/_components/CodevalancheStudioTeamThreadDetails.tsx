"use client"

import { AnchoredPopover, PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { classifyCodevalancheModelSelection } from "@/lib/ai/codevalancheProviderContracts.ts"
import type { ProjectsOverviewTask } from "@/lib/projects/codevalancheProjectsView.ts"
import { codevalancheProviderDisplayLabel } from "@/lib/ui/codevalancheProviderDisplayLabel.ts"
import { CodevalancheStudioAgentTakeover } from "./CodevalancheStudioAgentTakeover"
import { CodevalancheStudioStartMemory } from "./CodevalancheStudioStartMemory"
import { CODEVALANCHE_START_REASONS, CodevalancheStudioThreadUsage } from "./CodevalancheStudioThreadUsage"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { codevalancheStudioReasoningEffortLabel } from "./codevalancheStudioReasoningEffortLabel"
import { codevalancheConversationModelLabel } from "./codevalancheStudioSidebarCardData.ts"
import { useCodevalancheStudioTeam } from "./codevalancheStudioTeamContext.tsx"
import { useCodevalancheAgentLimitReset } from "./useCodevalancheAgentLimitReset.ts"
import { codevalancheStudioFailureText, codevalancheStudioTaskFailureText, describeCodevalancheStudioTeamRow } from "./codevalancheStudioTeamText.ts"

const ACCESS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  controlled: "studio.projects.autonomy.controlled", automatic: "studio.projects.autonomy.automatic", autonomous: "studio.projects.autonomy.autonomous",
  readOnly: "studio.permission.codex.readOnly.label",
}

/**
 * Under the title of a thread opened from the project: how it stands, in the list's own words, and on demand
 * what it runs with. Only what the engine knows is listed; a value nobody recorded has no line.
 */
export function CodevalancheStudioTeamThreadDetails({ conversationId, task }: { conversationId: string; task: ProjectsOverviewTask | null | undefined }) {
  const { t } = useCodevalancheStudioLocalization()
  const row = useCodevalancheStudioTeam()?.team?.rows.find(row => row.conversationId === conversationId)
  const surface = useCodevalancheStudioCoordinator()
  const limitReset = useCodevalancheAgentLimitReset({ assignmentId: task?.assignmentId ?? null, modelId: task?.modelId, enabled: !!row && !!task?.waitingForLimit,
    translate: t as Parameters<typeof useCodevalancheAgentLimitReset>[0]["translate"] })
  if (!row || !task) return null
  const why = task.started ? CODEVALANCHE_START_REASONS[task.started.why] : undefined
  // Work that ended has nobody to stop and nothing left to give.
  const canHandOver = !task.verifierOf && task.takeover?.state !== "stopping" && task.takeover?.state !== "started" && (row.state === "stopped" || row.section !== "finished" && row.section !== "check")
  // Whose limit it is: the AI this agent runs on. The engine records no account name, so none is claimed.
  const selection = task.waitingForLimit && task.modelId ? classifyCodevalancheModelSelection(task.modelId) : null
  const limitOf = selection?.kind === "qualified" ? codevalancheProviderDisplayLabel(selection.driverId) : null
  const access = task.access ? ACCESS[task.access] : undefined
  // The line above is cut when it is long; here the reason is whole.
  const failure = codevalancheStudioFailureText(row.failure, t) ?? codevalancheStudioTaskFailureText(task, t)
  const rows = [
    ...(failure ? [{ id: "failed", name: t("studio.coordinator.team.failed"), value: failure }] : []),
    ...(task.waitingForLimit ? [{ id: "limit", name: t("studio.coordinator.why.limit"), value: [limitOf, limitReset ? t("studio.coordinator.why.limitAt", { reset: limitReset }) : t("studio.coordinator.why.limitUnknown")].filter(Boolean).join(" · ") }] : []),
    ...(task.takesOver?.title ? [{ id: "takes-over", name: t("studio.coordinator.takeover.from"), value: task.takesOver.title }] : []),
    ...(why ? [{ id: "started", name: t("studio.coordinator.why.started"), value: [t(why), task.started?.atMs ? formatCodevalancheSettingsRelativeTime(new Date(task.started.atMs).toISOString()) : null].filter(Boolean).join(" · ") }] : []),
    ...(row.modelId ? [{ id: "model", name: t("studio.coordinator.model"), value: codevalancheConversationModelLabel(row.modelId) },
      { id: "effort", name: t("studio.core.effort"), value: task.effort ? codevalancheStudioReasoningEffortLabel(task.effort) : t("studio.coordinator.team.defaultEffort") }] : []),
    { id: "folder", name: t("studio.coordinator.team.folder"), value: `${!task.worktreePath ? t("studio.coordinator.takeover.shared") : task.copyBase?.branch ? t("studio.coordinator.takeover.fromBranch", { branch: task.copyBase.branch }) : t("studio.coordinator.team.ownCopy")} · ${t("studio.newTask.thisComputer")}` },
    ...(access ? [{ id: "access", name: t("studio.projects.autonomy.title"), value: t(access) }] : []),
    ...(row.updatedAt ? [{ id: "changed", name: t("studio.coordinator.team.lastChange"), value: formatCodevalancheSettingsRelativeTime(row.updatedAt) }] : []),
  ]
  const takeover = (fresh: boolean) => surface ? <CodevalancheStudioAgentTakeover fresh={fresh} workspaceId={surface.workspaceId} assignmentId={task.assignmentId} title={row.title} modelId={row.modelId} effort={task.effort} stoppedForNothing={task.takeover?.state === "failed"} onChanged={surface.refresh} /> : null
  return <div data-testid="project-thread-state" className="flex min-w-0 items-center gap-2 border-b border-[var(--cv-border-subtle)] px-4 py-1 text-platform-caption text-[var(--cv-fg-secondary)]">
    <span className="min-w-0 flex-1 truncate">{describeCodevalancheStudioTeamRow(row, t, formatCodevalancheSettingsRelativeTime)}</span>
    {surface ? <CodevalancheStudioThreadUsage workspaceId={surface.workspaceId} assignmentId={task.assignmentId} title={row.title} line={`${task.started?.atMs ?? ""}:${row.state}`}
      freshThread={canHandOver ? takeover(true) : null} /> : null}
    <AnchoredPopover side="bottom" align="end" openOnHover={false} label={t("studio.coordinator.evidence.details")} testId="project-thread-details"
      content={<div className="grid gap-3 p-3"><PropertyList rows={rows} />
        {surface ? <CodevalancheStudioStartMemory workspaceId={surface.workspaceId} assignmentId={task.assignmentId} /> : null}
        {canHandOver ? takeover(false) : null}</div>}>
      <Button type="button" variant="ghost" size="sm">{t("studio.coordinator.evidence.details")}</Button>
    </AnchoredPopover>
  </div>
}
