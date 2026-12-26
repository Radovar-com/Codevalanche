"use client"

import { useState, type ReactNode } from "react"
import { Files } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { BlankSlate } from "@/components/ui/blank-slate"
import { Button } from "@/components/ui/button"
import { CardButton, CardDescription, CardTitle } from "@/components/ui/card"
import { ChipGroup } from "@/components/ui/chip-group"
import { LoadingState } from "@/components/ui/screen-states"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { BoardEmpty, BoardFrame, BoardSearch } from "./CodevalancheStudioHomeBoards"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { BoardThumbnail } from "./CodevalancheStudioPublishedBoardCard.tsx"
import { PageThumbnail } from "./CodevalancheStudioPageThumbnail.tsx"
import { formatCodevalancheStudioTimeAgo } from "./codevalancheStudioProjectTabCardModel.ts"
import {
  filterCodevalancheStudioPagesBoard, listCodevalancheStudioPagesBoardProjects,
  type CodevalancheStudioPageOrBoard,
} from "./codevalancheStudioPagesBoardModel.ts"
import { ignoreCodevalancheStudioPressesMeantForCard } from "./codevalancheStudioPressAfterOpening.ts"
import { useCodevalancheStudioPagesBoard } from "./useCodevalancheStudioPagesBoard.ts"

/** The search and the project chosen, while the window lives: opening a page and coming back does not lose them. */
const NO_CHOICE = { search: "", project: "" }
let boardChoice = NO_CHOICE

export function CodevalancheStudioPagesBoard(input: {
  projects: Parameters<typeof useCodevalancheStudioPagesBoard>[0]
  onOpen: (item: CodevalancheStudioPageOrBoard) => void
}) {
  const state = useCodevalancheStudioPagesBoard(input.projects)
  return <CodevalancheStudioPagesBoardView {...state} onOpen={input.onOpen}
    renderThumbnail={item => item.kind === "board"
      ? <BoardThumbnail workspaceId={item.workspaceId} frames={item.board.frames} />
      : item.kind !== "page" || item.page.supported === false ? <Files className="cv-board-page-mark" />
      : <PageThumbnail workspaceId={item.workspaceId} pageId={item.page.pageId} version={item.page.latestVersion} label={item.title} />}
    renderIcon={item => <CodevalancheStudioProjectIcon workspaceId={item.workspaceId} fallbackName={item.projectName} size={16} />} />
}

export function CodevalancheStudioPagesBoardView(input: {
  items: readonly CodevalancheStudioPageOrBoard[]
  loading: boolean
  /** Some project's pages could not be read; what is shown is not everything. */
  incomplete: boolean
  retry: () => void
  onOpen: (item: CodevalancheStudioPageOrBoard) => void
  renderThumbnail: (item: CodevalancheStudioPageOrBoard) => ReactNode
  renderIcon: (item: CodevalancheStudioPageOrBoard) => ReactNode
  embedded?: boolean
}) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const { items } = input
  const [{ search, project: chosenProject }, setChoice] = useState(input.embedded ? NO_CHOICE : boardChoice)
  const choose = (change: Partial<typeof NO_CHOICE>) => {
    const next = { search, project: chosenProject, ...change }
    if (!input.embedded) boardChoice = next
    setChoice(next)
  }
  const projects = listCodevalancheStudioPagesBoardProjects(items)
  // A project whose pages are gone cannot stay the filter: its chip is gone too.
  const projectId = projects.some(project => project.id === chosenProject) ? chosenProject : ""
  const shown = filterCodevalancheStudioPagesBoard(items, { projectId: projectId || null, search })
  const nowMs = Date.now()
  const title = t("studio.artifacts.pages")
  const frame = { embedded: input.embedded, testId: "board-pages", title, subtitle: t("studio.boards.pagesSubtitle") }
  const warning = input.incomplete
    ? <Banner tone="warning" className="mb-3" actionPlacement="end" data-testid="board-pages-incomplete"
        action={<Button variant="outline" size="sm" onClick={input.retry}>{t("studio.core.retry")}</Button>}>{t("studio.boards.pagesIncomplete")}</Banner>
    : null
  if (items.length === 0) return <BoardFrame {...frame}>
    {warning}
    {input.loading ? <LoadingState label={t("studio.core.loading")} />
      : input.incomplete ? null
      : <div data-testid="board-pages-first"><BlankSlate icon={<Files />} title={t("studio.boards.firstPagesTitle")} description={t("studio.boards.firstPagesBody")} /></div>}
  </BoardFrame>
  const tools = <>
    <BoardSearch value={search} onChange={value => choose({ search: value })} placeholder={t("studio.boards.searchPages")} />
    {projects.length > 1 ? <ChipGroup value={projectId} onValueChange={value => choose({ project: value })} ariaLabel={t("studio.boards.projects")} options={[
      { value: "", label: t("studio.boards.filterAll"), count: items.length },
      ...projects.map(project => ({ value: project.id, label: project.name, count: project.count })),
    ]} /> : null}
  </>
  return <BoardFrame {...frame} tools={tools}>
    {warning}
    {shown.length === 0 ? <BoardEmpty label={t("studio.boards.noPages")} canClear onClear={() => choose(NO_CHOICE)} />
      : <div className="cv-board-pages">{shown.map(item => {
        const damaged = item.kind === "damagedBoard" ? t("studio.artifacts.boardDamaged") : item.kind === "damagedPage" ? t("studio.artifacts.pageDamaged") : null
        const title = item.title || t(item.kind === "damagedPage" ? "studio.previewAnnotation.popover.page" : "studio.artifacts.board")
        const details = [damaged ?? (item.kind === "board" ? t("studio.artifacts.board") : null), item.projectName,
          damaged ? null : formatCodevalancheStudioTimeAgo(item.changedAt, nowMs, translator.formattingLocale)].filter(Boolean).join(" · ")
        return <CardButton key={item.key} padding="none" className="cv-board-page flex h-full w-full flex-col overflow-hidden" data-testid="board-page" data-kind={item.kind}
          disabled={!!damaged} aria-label={`${title}, ${details}`} title={title} onClick={event => { ignoreCodevalancheStudioPressesMeantForCard(event); input.onOpen(item) }}>
          <span className="cv-board-page-thumb">{input.renderThumbnail(item)}</span>
          <span className="block w-full min-w-0 space-y-1 p-3">
            <CardTitle as="span" className="block truncate">{title}</CardTitle>
            <span className="flex min-w-0 items-center gap-2">
              {input.renderIcon(item)}
              <CardDescription as="span" className={damaged ? "text-[var(--cv-warning)]" : "truncate"}>{details}</CardDescription>
            </span>
          </span>
        </CardButton>
      })}</div>}
  </BoardFrame>
}
