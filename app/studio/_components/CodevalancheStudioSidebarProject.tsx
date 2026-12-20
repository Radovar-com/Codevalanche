"use client"

import { useId, type ReactNode } from "react"
import { StatusPill } from "@/components/ui/status"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"

export function CodevalancheStudioSidebarProject(input: {
  projectHeading: ReactNode
  tasksCount?: string
  taskActions: ReactNode
  pinned?: ReactNode
  tasks: ReactNode
}) {
  const titleId = useId()
  return <section className="cv-sb-focus-section cv-sb-project-sidebar" data-testid="sidebar-focus-conversations">
    <div className="cv-sb-focus-sticky">{input.projectHeading}</div>
    {input.pinned}
    <section aria-labelledby={titleId} className="cv-sb-project-tasks" data-testid="sidebar-project-tasks">
      <div className="cv-sb-project-task-bar" data-testid="sidebar-project-task-bar">
        <h2 id={titleId}>{t("studio.core.tasks")}</h2>
        {input.tasksCount === undefined ? null : <StatusPill className="cv-sb-focus-tab-count" data-testid="sidebar-project-tasks-count">{input.tasksCount}</StatusPill>}
        <div className="cv-sb-project-task-actions">{input.taskActions}</div>
      </div>
      <div className="cv-sb-project-content-inner">{input.tasks}</div>
    </section>
  </section>
}
