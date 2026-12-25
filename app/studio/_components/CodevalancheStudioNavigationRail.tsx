"use client"

import { Files, LayoutGrid, MessagesSquare, Workflow } from "@/components/ui/icons"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { useCodevalancheStudioProjectStatuses } from "./CodevalancheStudioProjectTabBar"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { showCodevalancheStudioHomeBoard, type CodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"
import { countCodevalancheStudioProjectTabsWaiting } from "./codevalancheStudioProjectTabsModel.ts"

const destinations = [
  ["projects", "studio.boards.projects", LayoutGrid],
  ["conversations", "studio.boards.conversations", MessagesSquare],
  ["pages", "studio.artifacts.pages", Files],
  ["automations", "studio.sidebar.automations", Workflow],
] as const

export function CodevalancheStudioNavigationRail(input: {
  board: CodevalancheStudioHomeBoard | null
  projects: readonly CodevalancheWorkspaceSummary[]
  favorites: readonly CodevalancheWorkspaceSummary[]
  selectedProjectId: string | null
  onOpenProject: (id: string) => void
  footer: ReactNode
}) {
  const { t } = useCodevalancheStudioLocalization()
  const statusOf = useCodevalancheStudioProjectStatuses(input.projects)
  const waiting = countCodevalancheStudioProjectTabsWaiting(input.projects.map(project => statusOf(project.id)))
  const labelWithWaiting = (label: string, count: number) =>
    count ? `${label}: ${t("studio.projectTabs.waiting", { count })}` : label

  return <nav className="cv-studio-navigation-rail"
    data-testid="studio-navigation-rail" aria-label={t("studio.core.codevalancheStudioNavigation")}>
    <div className="cv-studio-navigation-links">
      {destinations.map(([board, key, Icon]) => {
        const title = t(key)
        const count = board === "projects" ? waiting : 0
        const label = labelWithWaiting(title, count)
        return <Button variant="unstyled" size="unstyled" type="button" key={board}
          className="cv-studio-rail-button" data-testid={`sidebar-board-${board}`}
          aria-label={label} title={label} aria-current={input.board === board ? "page" : undefined}
          onClick={() => showCodevalancheStudioHomeBoard(board)}>
          <Icon aria-hidden />
          {count > 0 && <span className="cv-studio-navigation-attention" aria-hidden />}
        </Button>
      })}
      {input.favorites.length > 0 && <section className="cv-studio-navigation-favorites"
        data-testid="sidebar-favorites" aria-label={t("studio.boards.filterFavorites")}>
        {input.favorites.map(project => {
          const count = statusOf(project.id).waiting
          const label = labelWithWaiting(project.name, count)
          return <Button variant="unstyled" size="unstyled" type="button" key={project.id}
            className="cv-studio-rail-button" data-testid="studio-navigation-favorite"
            aria-label={label} title={label} aria-current={input.selectedProjectId === project.id ? "page" : undefined}
            onClick={() => input.onOpenProject(project.id)}>
            <CodevalancheStudioProjectIcon workspaceId={project.id} fallbackName={project.name} size={22} />
            {count > 0 && <span className="cv-studio-navigation-attention" aria-hidden />}
          </Button>
        })}
      </section>}
    </div>
    {input.footer}
  </nav>
}
