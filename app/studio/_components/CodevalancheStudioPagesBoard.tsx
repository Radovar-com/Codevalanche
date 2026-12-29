"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { FileImage, Files, FileText } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { BlankSlate } from "@/components/ui/blank-slate"
import { Button } from "@/components/ui/button"
import { CardButton, CardDescription, CardTitle } from "@/components/ui/card"
import { ChipGroup } from "@/components/ui/chip-group"
import { LoadingState } from "@/components/ui/screen-states"
import { readCodevalancheStudioFormattingLocale, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { findConversation, PagesSourceCard, type PagesOrigin } from "./PagesSourceCard"
import { resultFileUrl } from "./codevalancheStudioResultVersions"
import { BoardEmpty, BoardFrame, BoardNew, BoardProject, BoardSearch } from "./CodevalancheStudioHomeBoards"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { BoardThumbnail } from "./CodevalancheStudioPublishedBoardCard.tsx"
import { PageThumbnail } from "./CodevalancheStudioPageThumbnail.tsx"
import { formatCodevalancheStudioTimeAgo } from "./codevalancheStudioProjectTabCardModel.ts"
import {
  filterCodevalancheStudioPagesBoard, listCodevalancheStudioPagesBoardProjects,
  addCodevalancheStudioVideos, codevalancheStudioPagesBoardType,
  type CodevalancheStudioPageItem, type CodevalancheStudioPageOrBoard, type PagesFilter,
} from "./codevalancheStudioPagesBoardModel.ts"
import { ignoreCodevalancheStudioPressesMeantForCard } from "./codevalancheStudioPressAfterOpening.ts"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient.ts"
import { CodevalancheStudioNewVideo } from "./CodevalancheStudioNewVideo"
import { requestStudioVideoOpen } from "./codevalancheStudioVideoOpen.ts"
import { VideoCover } from "./video/VideoCard.tsx"
import { useProjectVideos } from "./video/videoShelf.ts"
import { useCodevalancheStudioPagesBoard } from "./useCodevalancheStudioPagesBoard.ts"

/** The search and the project chosen, while the window lives: opening a page and coming back does not lose them. */
const NO_CHOICE = { search: "", project: "", kind: "all" as PagesFilter }
let boardChoice = NO_CHOICE

function ImagePreview({url}: {url: string}) {
  const [unavailable, setUnavailable] = useState<string | null>(null)
  if (unavailable === url) return <FileImage aria-hidden className="cv-board-page-mark" />
  return <img loading="lazy" decoding="async" alt="" className="object-contain" src={url} onError={() => setUnavailable(url)} />
}

export function CodevalancheStudioPagesBoard(input: PagesOrigin & {
  projects: Parameters<typeof useCodevalancheStudioPagesBoard>[0]
  onOpen: (item: CodevalancheStudioPageItem) => void
  /** Asked before anything is prepared elsewhere. Unfinished work on screen can say no; no conversation means a new one. */
  mayOpenConversation: (workspaceId: string, conversationId?: string) => boolean
}) {
  const { projects, onOpenConversation } = input
  const state = useCodevalancheStudioPagesBoard(projects)
  const videos = useProjectVideos(projects, input.conversationsForWorkspace)
  const items = useMemo(() => addCodevalancheStudioVideos(state.items, projects, videos), [state.items, projects, videos])
  const [screen, setScreen] = useState<"list" | "newVideo">("list")
  const [gone, setGone] = useState<readonly string[]>([])
  const opening = useRef<AbortController | null>(null)
  useEffect(() => () => opening.current?.abort(), [])
  // A video lives in its conversation: one that is no longer listed is looked up before going there.
  async function openVideo({ key, video: { workspaceId, conversationId, id } }: Extract<CodevalancheStudioPageOrBoard, { kind: "video" }>) {
    opening.current?.abort()
    const task = opening.current = new AbortController()
    if (!isDraftWorkspaceConversationId(conversationId) && !input.conversationsForWorkspace?.(workspaceId)?.some(row => row.id === conversationId)) {
      try {
        if (await findConversation(workspaceId, conversationId, task.signal) === "deleted") return setGone(keys => [...keys, key])
      } catch (error) {
        // eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
        console.debug("[mix] conversation", error)
      }
      if (task.signal.aborted) return
    }
    if (!input.mayOpenConversation(workspaceId, conversationId)) return
    requestStudioVideoOpen({ workspaceId, conversationId, start: { projectId: id } })
    onOpenConversation?.(workspaceId, conversationId)
  }
  const canStart = !!onOpenConversation && readCodevalancheDesktopModeFromGlobal().enabled
  if (screen === "newVideo" && onOpenConversation) return <CodevalancheStudioNewVideo projects={projects} suggestedProject={videos[0]?.workspaceId}
    onBack={() => setScreen("list")} mayStart={input.mayOpenConversation} onStarted={onOpenConversation} />
  return <CodevalancheStudioPagesBoardView {...state} items={items} onNewVideo={canStart ? () => setScreen("newVideo") : undefined} onOpen={item => {
      if (item.kind === "video") void openVideo(item)
      else input.onOpen(item)
    }} gone={gone}
    conversationsForWorkspace={input.conversationsForWorkspace} onOpenConversation={input.onOpenConversation}
    renderThumbnail={item => item.kind === "video" ? <VideoCover video={item.video} /> : item.kind === "image" ? <ImagePreview url={resultFileUrl(item.workspaceId, item.file, null, item.file.modifiedAt)} />
      : item.kind === "pdf" ? <FileText aria-hidden className="cv-board-page-mark" />
      : item.kind === "board"
      ? <BoardThumbnail workspaceId={item.workspaceId} frames={item.board.frames} />
      : item.kind !== "page" || item.page.supported === false ? <Files className="cv-board-page-mark" />
      : <PageThumbnail workspaceId={item.workspaceId} pageId={item.page.pageId} version={item.page.latestVersion} label={item.title} />}
    renderIcon={item => <CodevalancheStudioProjectIcon workspaceId={item.workspaceId} fallbackName={item.projectName} size={16} />} />
}

/** A project's name keeps its own direction inside a sentence of another. */
function joined(names: readonly string[]): string {
  const items = names.map(name => `\u2068${name}\u2069`)
  try { return new Intl.ListFormat(readCodevalancheStudioFormattingLocale(), { style: "long", type: "conjunction" }).format(items) } catch { return items.join(", ") }
}

export function CodevalancheStudioPagesBoardView(input: PagesOrigin & {
  items: readonly CodevalancheStudioPageOrBoard[]
  loading: boolean
  /** The names of the projects whose pages could not be read now, though trying again can help. */
  unreadProjects: readonly string[]
  retry: () => void
  onOpen: (item: CodevalancheStudioPageOrBoard) => void
  renderThumbnail: (item: CodevalancheStudioPageOrBoard) => ReactNode
  renderIcon: (item: CodevalancheStudioPageOrBoard) => ReactNode
  embedded?: boolean
  onNewVideo?: () => void
  /** The videos whose conversation turned out to be deleted. */
  gone?: readonly string[]
}) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const { items } = input
  const [shownSource, showSource] = useState<string | null>(null)
  const [{ search, project: chosenProject, kind }, setChoice] = useState(input.embedded ? NO_CHOICE : boardChoice)
  const choose = (change: Partial<typeof NO_CHOICE>) => {
    const next = { search, kind, project: chosenProject, ...change }
    if (!input.embedded) boardChoice = next
    setChoice(next)
  }
  const projects = listCodevalancheStudioPagesBoardProjects(items, chosenProject)
  // A project whose pages are gone cannot stay the filter: it left the list too.
  const projectId = projects.some(project => project.id === chosenProject) ? chosenProject : ""
  const shown = filterCodevalancheStudioPagesBoard(items, { projectId: projectId || null, search, kind })
  const nowMs = Date.now()
  const title = t("studio.artifacts.pages")
  const frame = { embedded: input.embedded, testId: "board-pages", title, subtitle: t("studio.boards.pagesSubtitle"),
    action: input.onNewVideo ? <BoardNew label={t("studio.video.new")} onClick={input.onNewVideo} /> : null }
  const count = (type: PagesFilter) => items.filter(item => codevalancheStudioPagesBoardType(item) === type).length
  // A refresh can remove Retry or a page. Resume in search, never on a different page.
  const focusBoard = useRef<HTMLElement | null>(null)
  const trackFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return
    return () => {
      if (document.activeElement === button) focusBoard.current = button.closest<HTMLElement>(".cv-board")
    }
  }, [])
  useLayoutEffect(() => {
    const board = focusBoard.current
    focusBoard.current = null
    if (board?.isConnected && document.activeElement === document.body && document.hasFocus()) {
      board.querySelector<HTMLInputElement>('.cv-board-tools input[type="search"]')?.focus()
    }
  }, [items, input.unreadProjects])
  const { unreadProjects } = input
  const names = [...unreadProjects.slice(0, 3), ...(unreadProjects.length > 3 ? [`+${unreadProjects.length - 3}`] : [])]
  const warning = unreadProjects.length
    ? <Banner tone="warning" className="w-fit max-w-full shrink-0 self-start" actionPlacement="end" data-testid="board-pages-incomplete"
        action={<Button ref={trackFocus} variant="outline" size="sm" onClick={input.retry}>{t("studio.core.retry")}</Button>}>{t("studio.boards.pagesUnread", { projects: joined(names) })}</Banner>
    : null
  return <BoardFrame {...frame}
    // Keep a temporarily missing project until the reader edits the search under the visible filter.
    search={<BoardSearch value={search} placeholder={t("studio.boards.searchPages")} onChange={value => choose({search:value, project:projectId})} />}
    filters={<ChipGroup<PagesFilter> value={kind} ariaLabel={t("studio.boards.fileType")}
      onValueChange={value => choose({kind:value, project:projectId})} options={[
        {value:"all", label:t("studio.boards.filterAll"), count:items.length, testId:"board-filter-all"},
        {value:"page", label:t("studio.artifacts.pages"), count:count("page"), testId:"board-filter-page"},
        {value:"video", label:t("studio.video.all"), count:count("video"), testId:"board-filter-video"},
        {value:"image", label:t("studio.artifacts.filterImages"), count:count("image"), testId:"board-filter-image"},
        {value:"pdf", label:t("studio.boards.pdfs"), count:count("pdf"), testId:"board-filter-pdf"},
      ]} />}
    end={projects.length > 1 ? <BoardProject value={projectId} onChange={project => choose({ project })} projects={projects} /> : null}>
    {warning}
    {items.length === 0 ? input.loading ? <LoadingState label={t("studio.core.loading")} />
      : unreadProjects.length ? null
      : <div data-testid="board-pages-first"><BlankSlate align="start" icon={<Files />} title={t("studio.boards.firstPagesTitle")} description={t("studio.boards.firstPagesBody")} /></div>
      : shown.length === 0 ? <BoardEmpty label={t("studio.boards.openEmpty")} canClear onClear={() => choose(NO_CHOICE)} />
      : <div className="cv-board-pages">{shown.map(item => {
        const damaged = item.kind === "damagedBoard" ? t("studio.artifacts.boardDamaged") : item.kind === "damagedPage" ? t("studio.artifacts.pageDamaged") : input.gone?.includes(item.key) ? t("studio.boards.deletedChat") : null
        const title = item.title || t(item.kind === "damagedPage" ? "studio.previewAnnotation.popover.page" : "studio.artifacts.board")
        const type = item.kind === "video" ? t("studio.video.name") : item.kind === "board" ? t("studio.artifacts.board") : item.kind === "image" ? t("studio.message.imageDialogTitle")
          : item.kind === "pdf" ? t("studio.boards.pdf") : t("studio.previewAnnotation.popover.page")
        const details = [damaged ?? type, item.projectName,
          damaged ? null : formatCodevalancheStudioTimeAgo(item.changedAt, nowMs, translator.formattingLocale)].filter(Boolean).join(" · ")
        return <PagesSourceCard key={item.key} item={item} shown={shownSource} show={showSource} conversationsForWorkspace={input.conversationsForWorkspace}
          onOpenConversation={input.onOpenConversation}>
          <CardButton ref={trackFocus} padding="none" className="cv-board-page flex h-full w-full flex-col overflow-hidden" data-testid="board-page" data-kind={item.kind}
          disabled={!!damaged} aria-label={`${title}, ${details}`} title={title} onClick={event => { ignoreCodevalancheStudioPressesMeantForCard(event); input.onOpen(item) }}>
          <span className="cv-board-page-thumb">{input.renderThumbnail(item)}</span>
          <span className="block w-full min-w-0 space-y-1 p-3">
            <CardTitle as="span" className="block truncate"><bdi>{title}</bdi></CardTitle>
            <span className="flex min-w-0 items-center gap-2">
              {input.renderIcon(item)}
              <CardDescription as="span" className={damaged ? "text-[var(--cv-warning)]" : "truncate"}>{details}</CardDescription>
            </span>
          </span>
          </CardButton>
        </PagesSourceCard>
      })}</div>}
  </BoardFrame>
}
