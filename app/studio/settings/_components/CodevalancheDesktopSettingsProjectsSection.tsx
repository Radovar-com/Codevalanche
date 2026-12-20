"use client"

import { useState } from "react"
import { EmptyState } from "@/components/ui/screen-states"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes"
import { SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { listCodevalancheStudioTaskWorkspaces } from "@/app/studio/_components/codevalancheStudioProjectlessTask"
import { CodevalancheStudioProjectIcon } from "@/app/studio/_components/CodevalancheStudioProjectIcon"
import { CodevalancheStudioProjectSettingsBody } from "@/app/studio/_components/CodevalancheStudioProjectSettingsBody"

/** The person's projects: not the Tasks home, not a standalone task's own workspace, not an archived project. */
function listCodevalancheSettingsProjects(workspaces: readonly CodevalancheWorkspaceSummary[]): CodevalancheWorkspaceSummary[] {
  const tasks = new Set(listCodevalancheStudioTaskWorkspaces({ workspaces, conversationsByWorkspace: {}, legacyTasksHomeWorkspaceId: null })
    .map(workspace => workspace.id))
  return workspaces.filter(workspace => !tasks.has(workspace.id) && !workspace.projectsArchived)
}

/**
 * Settings > Projects (Maintainer, 30 Oct 2026): pick a project, then the same rows
 * its own "Project settings" shows. Removing a project stays in the sidebar,
 * where its confirmation lives.
 */
export function CodevalancheDesktopSettingsProjectsSection(input: {
  workspaces: readonly CodevalancheWorkspaceSummary[]
  selectedWorkspaceId: string | null
}) {
  const projects = listCodevalancheSettingsProjects(input.workspaces)
  const [chosenId, setChosenId] = useState<string | null>(null)
  const project = projects.find(workspace => workspace.id === chosenId)
    ?? projects.find(workspace => workspace.id === input.selectedWorkspaceId) ?? projects[0] ?? null
  return <section className={SETTINGS_PAGE_CLASS} data-testid="codevalanche-projects-settings">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{t("studio.projectSettings.title")}</h2>
      {project ? <Select value={project.id} onValueChange={setChosenId}>
        <SelectTrigger aria-label={t("studio.projectSettings.project")} data-testid="project-settings-picker" className="w-[calc(var(--cv-u)*256)] max-w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {projects.map(workspace => <SelectItem key={workspace.id} value={workspace.id}>
            <span className="flex min-w-0 items-center gap-2">
              <CodevalancheStudioProjectIcon workspaceId={workspace.id} fallbackName={workspace.name} size={16} />
              <bdi className="min-w-0 truncate">{workspace.name}</bdi>
            </span>
          </SelectItem>)}
        </SelectContent>
      </Select> : null}
    </div>
    {project ? <CodevalancheStudioProjectSettingsBody key={project.id} workspace={project} />
      : <EmptyState variant="inline" className="text-platform-caption text-[var(--cv-fg-muted)]" message={t("studio.projectSettings.noProjects")} />}
  </section>
}
