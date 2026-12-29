"use client"

import { BoardFrame } from "./CodevalancheStudioBoardFrame"
import { CodevalancheStudioProjectKindTag } from "./CodevalancheStudioProjectTools"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CODEVALANCHE_STUDIO_BOARD_SLOT_ID } from "./codevalancheStudioHomeBoardsStore.ts"
import { ArrowUpDown, Archive, FolderPlus, LayoutGrid, List, MessageSquarePlus, Plus, Star } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { ProjectCover } from "./CodevalancheStudioVisualPicker"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { CodevalancheStudioBoardProjectCard } from "./CodevalancheStudioBoardProjectCard"
import { useCodevalancheStudioProjectStatuses } from "./CodevalancheStudioProjectTabBar"
import type { CodevalancheStudioProjectTabStatus } from "./codevalancheStudioProjectTabsModel.ts"
import { formatCodevalancheStudioTimeAgo } from "./codevalancheStudioProjectTabCardModel.ts"
import type { CodevalancheStudioOpenBoardEntry } from "./codevalancheStudioHomeBoardItems.ts"
import type { CodevalancheStudioBoardView } from "./codevalancheStudioBoardViewFormat.ts"
import { useCodevalancheStudioBoardView } from "./codevalancheStudioBoardViewPreference.ts"
import {
  classifyCodevalancheStudioBoardActivity,
  layoutCodevalancheStudioTasks,
  revealTaskBoardRequests,
  toggleTaskBoardSection,
  type TaskBoardFolds,
  listCodevalancheStudioOpenBoard,
  listCodevalancheStudioProjectBoard,
  matchesCodevalancheStudioProjectBoardFilter,
  type CodevalancheStudioBoardActivity,
  type CodevalancheStudioConversationBoardColumn,
  type CodevalancheStudioConversationBoardItem,
  type CodevalancheStudioOpenBoardFilter,
  type CodevalancheStudioProjectBoardFilter,
  type CodevalancheStudioProjectBoardSort,
} from "./codevalancheStudioHomeBoardsModel.ts"
import { ShowMore } from "@/components/ui/show-more"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { Kbd } from "@/components/ui/kbd"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ChipGroup } from "@/components/ui/chip-group"
import { unarchiveCodevalancheStudioProject } from "./project-settings/codevalancheStudioArchiveProject.ts"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { CardButton, CardTitle, CardDescription } from "@/components/ui/card"
import { StatusPill, AgentStatusDot } from "@/components/ui/status"
import { BlankSlate } from "@/components/ui/blank-slate"

const ACTIVITY_KEY: Record<CodevalancheStudioBoardActivity, CodevalancheStudioLocaleKey> = {
  now: "studio.boards.activeNow", today: "studio.boards.activeToday", week: "studio.boards.activeWeek", quiet: "studio.boards.activeQuiet",
}
const COLUMNS: readonly (readonly [CodevalancheStudioConversationBoardColumn, CodevalancheStudioLocaleKey])[] = [
  ["waiting", "studio.boards.filterWaiting"], ["working", "studio.boards.filterWorking"], ["done", "studio.coordinator.sidebar.tabClosed"],
]

export { BoardFrame }

export function BoardNew(input: { onClick: () => void; disabled?: boolean; label?: string }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const label = input.label ?? studioT("studio.boards.newShort")
  return (
    <Button
      type="button"
      data-testid="board-new"
      aria-label={input.disabled ? undefined : label}
      title={label}
      aria-busy={input.disabled || undefined}
      onClick={() => { if (!input.disabled) input.onClick() }}
    >
      {input.disabled ? <BusyIndicator size="sm" decorative /> : <Plus aria-hidden="true" />}
      <span className="cv-board-new-label">{input.disabled ? studioT("studio.core.loading") : label}</span>
    </Button>
  )
}

export function BoardSearch(input: { value: string; placeholder: string; onChange: (value: string) => void; onKeyDown?: React.KeyboardEventHandler<HTMLInputElement> }) {
  return <SearchField className="cv-board-find" size="sm" data-testid="board-search" value={input.value} placeholder={input.placeholder} aria-label={input.placeholder} onValueChange={input.onChange} onKeyDown={input.onKeyDown} />
}

const EVERY_PROJECT = " all"

/** Which project a section shows; "" is all of them. Always at the end of the row, so it costs the same with two projects or fifty. */
export function BoardProject(input: { value: string; label?: string; onChange: (project: string) => void; projects: readonly { readonly id: string; readonly name: string; readonly count?: number }[] }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  return <Select value={input.value || EVERY_PROJECT} onValueChange={value => input.onChange(value === EVERY_PROJECT ? "" : value)}>
    <SelectTrigger size="sm" className="cv-board-project bg-transparent" data-testid="board-project" aria-label={input.label ?? studioT("studio.boards.projects")}><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem value={EVERY_PROJECT}>{studioT("studio.dictationWords.all")}</SelectItem>
      {input.projects.map(project => <SelectItem key={project.id} value={project.id}><span className="truncate"><bdi>{project.name}</bdi></span>{project.count === undefined ? null : <> <span className="text-[var(--cv-fg-muted)]">{project.count}</span></>}</SelectItem>)}
    </SelectContent>
  </Select>
}

export function BoardEmpty(input: { label: string; canClear: boolean; onClear: () => void }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  return <div data-testid="board-empty"><BlankSlate align="start" title={input.label} action={input.canClear
    ? <Button variant="outline" onClick={event => {
      const field = event.currentTarget.closest(".cv-board")?.querySelector<HTMLInputElement>(
        '.cv-board-tools input[type="search"], .cv-board-content [data-slot="search-field"] input[type="search"]',
      )
      input.onClear()
      field?.focus()
    }}>{studioT("studio.boards.showAll")}</Button> : null} /></div>
}

const FIRST_KEYS = {
  project: { title: "studio.boards.firstProjectTitle", body: "studio.boards.firstProjectBody" },
  task: { title: "studio.boards.firstTaskTitle", body: "studio.boards.firstTaskBody" },
} as const satisfies Record<string, Record<"title" | "body", CodevalancheStudioLocaleKey>>

/**
 * A section with nothing in it yet says what will live here. The way to make
 * the first is the one it always is, at the top right (owner, 28 Dec 2026).
 */
export function BoardFirst(input: { kind: keyof typeof FIRST_KEYS }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const keys = FIRST_KEYS[input.kind]
  return <div data-testid="board-first" data-kind={input.kind}><BlankSlate align="start" icon={input.kind === "project" ? <FolderPlus /> : <MessageSquarePlus />}
    title={studioT(keys.title)} description={studioT(keys.body)} /></div>
}

function BigStatus({ status }: { status: CodevalancheStudioProjectTabStatus }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  // Nothing to say when nothing is waiting, working or failing: no "quiet" badge.
  if (!status.errors && !status.waiting && !status.working) return null
  const state = status.errors ? "error" : status.waiting ? "waiting" : "working"
  const label = status.errors ? studioT("studio.boards.statusErrors", { count: status.errors })
    : status.waiting ? studioT("studio.boards.statusWaiting", { count: status.waiting })
    : studioT("studio.projectTabs.working")
  const extraParts = [
    status.errors && status.waiting ? studioT("studio.boards.statusWaiting", { count: status.waiting }) : null,
    (status.errors || status.waiting) && status.working ? studioT("studio.projectTabs.working") : null,
  ].filter(Boolean)
  const title = extraParts.length ? [label, ...extraParts].join(" · ") : undefined
  return <StatusPill tone={status.errors ? "danger" : status.waiting ? "warning" : "accent"} title={title} indicator={<AgentStatusDot state={state} decorative />}>{label}</StatusPill>
}

function statusTone(status: CodevalancheStudioProjectTabStatus) {
  return status.errors ? "red" : status.waiting ? "amber" : undefined
}

export type CodevalancheStudioProjectBoardEntry = Pick<CodevalancheWorkspaceSummary, "coordinatorSummary"> & {
  id: string
  name: string
  favorite: boolean
  conversationCount: number | null
  lastActivityAt: string | null
  /** Its coordinator is on. */
  coordinator?: boolean
  /** Its folder was moved, removed or replaced; the card says so where the counts are. */
  folderMissing?: boolean
  /** Archived from Project settings (listed only under "Archived"). */
  archived?: boolean
}

type ProjectsBoardProps = {
  projects: readonly CodevalancheStudioProjectBoardEntry[]
  onOpen: (projectId: string) => void
  onToggleFavorite: (projectId: string) => void
  projectOptions?: (projectId: string, open: boolean, onOpenChange: (open: boolean) => void) => ReactNode
  onNewProject?: () => void
}

type BoardViewControls = {
  view: CodevalancheStudioBoardView
  setView: (view: CodevalancheStudioBoardView) => void
  embedded?: boolean
}

export function CodevalancheStudioProjectsBoard(input: ProjectsBoardProps) {
  return (
    <CodevalancheStudioPanelBoundary name="board-projects" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID}>
      <ProjectsPanel {...input} />
    </CodevalancheStudioPanelBoundary>
  )
}

function ProjectsPanel(input: ProjectsBoardProps) {
  const statusOf = useCodevalancheStudioProjectStatuses(input.projects)
  const [view, setView] = useCodevalancheStudioBoardView("projects")
  return <CodevalancheStudioProjectsBoardView {...input} statusOf={statusOf} view={view} setView={setView}
    onUnarchive={unarchiveCodevalancheStudioProject}
    renderCover={item => <ProjectCover workspaceId={item.id} />}
    renderIcon={(item, size) => <CodevalancheStudioProjectIcon workspaceId={item.id} fallbackName={item.name} size={size} />} />
}

export function CodevalancheStudioProjectsBoardView(input: ProjectsBoardProps & BoardViewControls & {
  statusOf: (projectId: string) => CodevalancheStudioProjectTabStatus
  onUnarchive: (projectId: string) => Promise<boolean>
  renderCover: (project: CodevalancheStudioProjectBoardEntry) => ReactNode
  renderIcon: (project: CodevalancheStudioProjectBoardEntry, size: number) => ReactNode
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { statusOf, view, setView } = input
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<CodevalancheStudioProjectBoardFilter>("all")
  const [sort, setSort] = useState<CodevalancheStudioProjectBoardSort>("active")
  const [menuProjectId, setMenuProjectId] = useState<string | null>(null)
  const nowMs = Date.now()
  const items = useMemo(() => input.projects.map((project) => ({ ...project, status: statusOf(project.id) })), [input.projects, statusOf])
  const shown = listCodevalancheStudioProjectBoard(items, { filter, sort, search })
  const removedFavorite = useRef<{ id: string; index: number; button: HTMLButtonElement; board: Element } | null>(null)
  useLayoutEffect(() => {
    const pending = removedFavorite.current
    if (!pending) return
    if (pending.button.isConnected && pending.button === document.activeElement) return
    removedFavorite.current = null
    if (filter !== "favorites" || document.activeElement !== document.body ||
      !items.some(project => project.id === pending.id && !project.favorite)) return
    const cards = pending.board.querySelectorAll<HTMLButtonElement>('.cv-board-project-card > button[data-slot="card"]')
    const next = cards[Math.min(pending.index, cards.length - 1)] ??
      pending.board.querySelector<HTMLButtonElement>('.cv-board-content [data-slot="blank-slate"] button')
    next?.focus()
  })
  const [restores, setRestores] = useState<ReadonlyMap<string, "pending" | "failed">>(() => new Map())
  const archivedCount = items.filter(item => item.archived).length
  // Owner, 10 Nov 2026: "With coordinator" and "Archived" (the latter only once something is archived).
  const filters = ([["all", "studio.boards.filterAll"], ["waiting", "studio.coordinator.team.attention"], ["working", "studio.boards.filterWorking"], ["favorites", "studio.boards.filterFavorites"],
    ["coordinator", "studio.projectSettings.window.boardWithCoordinator"], ["archived", "studio.projectSettings.window.boardArchived"]] as const)
    .map(([value, key]) => ({ value, label: studioT(key), count: items.filter(item => matchesCodevalancheStudioProjectBoardFilter(item, value)).length }))
    .filter(({ value, count }) => value === "all" || value === filter || (value === "archived" ? archivedCount > 0 : count > 0))
  const bringBack = (project: CodevalancheStudioProjectBoardEntry) => {
    const label = studioT("studio.projectSettings.window.unarchive")
    const pending = restores.get(project.id) === "pending"
    const restore = async () => {
      if (pending) return
      setRestores(current => new Map(current).set(project.id, "pending"))
      const ok = await input.onUnarchive(project.id).catch(() => false)
      setRestores(current => {
        const next = new Map(current)
        if (ok) next.delete(project.id)
        else next.set(project.id, "failed")
        return next
      })
    }
    return <Button variant="outline" size="sm" type="button" data-testid="board-project-unarchive" aria-label={`${label}: ${project.name}`}
      aria-busy={pending || undefined} aria-disabled={pending || undefined}
      onClick={event => { event.stopPropagation(); void restore() }}>{pending ? studioT("studio.core.loading") : label}</Button>
  }
  const favorite = (project: CodevalancheStudioProjectBoardEntry) => {
    const label = studioT(project.favorite ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")
    return <Button variant="native" size="unstyled" type="button" className="cv-board-fav" data-on={project.favorite ? "" : undefined} data-testid="board-project-favorite" aria-label={label} aria-pressed={project.favorite} title={label}
      onBlur={event => { if (event.relatedTarget && removedFavorite.current?.button === event.currentTarget) removedFavorite.current = null }}
      onClick={event => {
        const button = event.currentTarget
        const board = button.closest(".cv-board")
        if (event.detail === 0 && filter === "favorites" && board) {
          removedFavorite.current = { id: project.id, index: shown.findIndex(item => item.id === project.id), button, board }
        }
        input.onToggleFavorite(project.id)
      }}><Star aria-hidden="true" /></Button>
  }
  const actions = (item: CodevalancheStudioProjectBoardEntry) => item.archived ? bringBack(item) : <>{favorite(item)}<span className="cv-board-project-menu">{input.projectOptions?.(item.id, menuProjectId === item.id, open => setMenuProjectId(open ? item.id : null))}</span></>
  // A project nobody touched lately just shows its task count, never "quiet".
  const projectActivityLabel = (at: string | null) => {
    const activity = at ? classifyCodevalancheStudioBoardActivity(at, nowMs) : "quiet"
    return activity === "quiet" ? null : studioT(ACTIVITY_KEY[activity])
  }
  const details = (item: (typeof items)[number]) => item.folderMissing ? studioT("studio.projectTabs.folderMissing") : [
    item.conversationCount === null ? null : studioT("studio.boards.conversationCount", { count: item.conversationCount }),
    projectActivityLabel(item.lastActivityAt),
  ].filter(Boolean).join(" · ")
  return <BoardFrame embedded={input.embedded} testId="board-projects" title={studioT("studio.boards.projects")} subtitle={studioT("studio.boards.projectsSubtitle")}
    action={input.onNewProject ? <BoardNew onClick={input.onNewProject} label={studioT("studio.core.newProject")} /> : null}
    search={<BoardSearch value={search} onChange={setSearch} placeholder={studioT("studio.boards.searchProjects")} onKeyDown={event => {
      if (event.key !== "ArrowDown" || event.defaultPrevented || event.nativeEvent.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const target = event.currentTarget.closest(".cv-board")?.querySelector<HTMLButtonElement>(
        '.cv-board-project-card > button[data-slot="card"], .cv-board-content [data-slot="blank-slate"] button',
      )
      if (!target) return
      event.preventDefault()
      target.focus()
    }} />}
    filters={<ChipGroup value={filter} onValueChange={setFilter} options={filters} ariaLabel={studioT("studio.boards.projects")} />}
    end={<>
      <Button variant="outline" size="sm" type="button" data-testid="board-sort" onClick={() => setSort(sort === "active" ? "name" : "active")}>
        {studioT(sort === "active" ? "studio.boards.sortActive" : "studio.boards.sortName")} <ArrowUpDown size="sm" />
      </Button>
      <SegmentedControl value={view} onValueChange={setView} ariaLabel={studioT("studio.boards.projects")} options={[
        { value: "grid", label: studioT("studio.boards.viewGrid"), icon: <LayoutGrid aria-hidden className="size-[var(--cv-icon)]" />, testId: "board-view-grid" },
        { value: "list", label: studioT("studio.boards.viewList"), icon: <List aria-hidden className="size-[var(--cv-icon)]" />, testId: "board-view-list" },
      ]} />
    </>}>
    {shown.filter(item => item.archived && restores.get(item.id) === "failed").map(item =>
      <p key={item.id} role="alert" data-testid="board-project-unarchive-failed" className="break-words text-platform-caption text-[var(--cv-danger)]">
        <bdi>{item.name}</bdi> — {studioT("studio.projectSettings.window.unarchiveFailed")}
      </p>)}
    {items.length === 0 ? <BoardFirst kind="project" />
      : shown.length === 0 ? <BoardEmpty label={studioT("studio.boards.noProjects")} canClear={!!search || filter !== "all"} onClear={() => { setSearch(""); setFilter("all") }} />
      : view === "grid" ? <div className="cv-board-tiles">{shown.map((item) =>
        <CodevalancheStudioBoardProjectCard key={item.id} variant="tile" tone={statusTone(item.status)} title={item.name} onOpen={() => input.onOpen(item.id)} onContextMenu={() => setMenuProjectId(item.id)} actions={actions(item)}>
          <span className="cv-board-thumb">
            {input.renderCover(item)}
            {input.renderIcon(item, 38)}
          </span>
          <span className="block min-w-0 space-y-1 p-3 pe-8">
            <CardTitle as="span" className="truncate">{item.name}</CardTitle>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <CodevalancheStudioProjectKindTag workspaceId={item.id} />
              <CardDescription as="span" className="truncate">{details(item)}</CardDescription>
              <BigStatus status={item.status} />
            </span>
          </span>
        </CodevalancheStudioBoardProjectCard>)}</div>
      : <div className="flex min-w-0 flex-col gap-2">{shown.map((item) =>
        <CodevalancheStudioBoardProjectCard key={item.id} variant="row" title={item.name} onOpen={() => input.onOpen(item.id)} onContextMenu={() => setMenuProjectId(item.id)} actions={actions(item)}>
          {input.renderIcon(item, 24)}
          <CardTitle as="span" className="truncate">{item.name}</CardTitle>
          <span className="flex min-w-0 items-center justify-start gap-2"><CodevalancheStudioProjectKindTag workspaceId={item.id} /><BigStatus status={item.status} /></span>
          <CardDescription as="span" className="hidden truncate sm:block">{details(item)}</CardDescription>
        </CodevalancheStudioBoardProjectCard>)}</div>}
  </BoardFrame>
}

export type CodevalancheStudioConversationBoardEntry = CodevalancheStudioConversationBoardItem & { key: string; card: ReactNode }

type ConversationsBoardProps = {
  conversations: readonly CodevalancheStudioConversationBoardEntry[]
  onNew?: () => void
  creating: boolean
  onOpenArchived?: () => void
  error?: string | null
}

type TasksPanelProps = ConversationsBoardProps & { onNew: () => void; onOpenArchived: () => void }

export function CodevalancheStudioConversationsBoard(input: TasksPanelProps) {
  return (
    <CodevalancheStudioPanelBoundary name="board-conversations" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID}>
      <TasksPanel {...input} />
    </CodevalancheStudioPanelBoundary>
  )
}

function TasksPanel(input: TasksPanelProps) {
  return <CodevalancheStudioConversationsBoardView {...input} />
}

const TASK_LINK = ".cv-tb-cell:not([hidden]) a.cv-tb"
const TASK_OVERLAY = '[role="menu"],[role="dialog"],[role="alertdialog"],dialog[open],[role="listbox"]'

function taskOverlayOpen() {
  return Array.from(document.querySelectorAll<HTMLElement>(TASK_OVERLAY))
    .some(node => !node.closest('[hidden],[inert],[aria-hidden="true"]') && node.getClientRects().length > 0)
}

function useTaskSearch(clear: (search: string) => void, embedded?: boolean) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
        (event.key !== "/" && event.key !== "Escape")) return
      const input = box.current?.querySelector("input")
      const board = input?.closest(".cv-board")
      if (!input || !board || board.closest('[hidden],[inert],[aria-hidden="true"]') || taskOverlayOpen()) return
      if (embedded && document.activeElement !== document.body && !board.contains(document.activeElement)) return
      const bounds = board.getBoundingClientRect()
      if (!board.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2))) return
      const target = event.target
      if (event.key === "/") {
        if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input,textarea,select,[role="textbox"],[role="combobox"]'))) return
      } else if (!input.value || (target !== input && target instanceof HTMLElement &&
        (target.isContentEditable || target.closest("input,textarea,select")))) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (event.key === "Escape") clear("")
      input.focus()
    }
    window.addEventListener("keydown", key, true)
    return () => window.removeEventListener("keydown", key, true)
  }, [clear, embedded])
  return box
}

/** Use the rendered coordinates, including when a grid wraps or is mirrored. */
function moveTaskFocus(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.key === "Enter" && (event.repeat || event.nativeEvent.isComposing)) {
    event.preventDefault()
    return
  }
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const link = event.target
  if (!(link instanceof HTMLAnchorElement) || !link.matches(TASK_LINK)) return
  const dx = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
  const dy = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
  if (!dx && !dy) return
  event.preventDefault()
  const from = link.getBoundingClientRect()
  let best = Infinity, next: HTMLAnchorElement | undefined
  for (const candidate of event.currentTarget.querySelectorAll<HTMLAnchorElement>(TASK_LINK)) {
    const rect = candidate.getBoundingClientRect()
    // A taller neighbour on the same row is not a step down.
    if (dx > 0 ? rect.left < from.right : dx < 0 ? rect.right > from.left :
      dy > 0 ? rect.top < from.bottom : rect.bottom > from.top) continue
    const distance = Math.hypot(rect.left + rect.right - from.left - from.right, rect.top + rect.bottom - from.top - from.bottom)
    if (distance < best) { best = distance; next = candidate }
  }
  next?.focus()
}

type TasksLayout = ReturnType<typeof layoutCodevalancheStudioTasks<CodevalancheStudioConversationBoardEntry>>

function TaskColumns({ layout, toggle }: { layout: TasksLayout; toggle: (key: CodevalancheStudioConversationBoardColumn | "more") => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const root = useRef<HTMLDivElement>(null)
  const current = useRef<{ key: string; link: HTMLAnchorElement } | null>(null)
  const { cards, columns, openCount, searching } = layout

  function setStop(link: HTMLAnchorElement | null) {
    const previous = root.current?.querySelector<HTMLAnchorElement>('a.cv-tb[tabindex="0"]')
    if (previous && previous !== link) previous.tabIndex = -1
    if (link) link.tabIndex = 0
  }

  function remember(key: string, row: HTMLElement) {
    const link = row.querySelector<HTMLAnchorElement>(TASK_LINK)
    if (!link) return
    setStop(link)
    current.current = { key, link }
  }

  useLayoutEffect(() => {
    const node = root.current!
    const last = current.current
    if (last?.link.isConnected && last.link.matches(TASK_LINK)) return
    const row = last && node.querySelector<HTMLElement>(`[data-task-key="${CSS.escape(last.key)}"]`)
    const link = row?.querySelector<HTMLAnchorElement>(TASK_LINK)
    const first = link ?? node.querySelector<HTMLAnchorElement>(TASK_LINK)
    setStop(first)
    if (!last || document.activeElement !== document.body) { current.current = null; return }
    // A live update can reparent the focused card, even into the folded part of Done.
    if (link) link.focus()
    else {
      const target = COLUMNS.find(([id]) => columns[id].some(item => item.key === last.key))?.[0]
      if (target && !searching) toggle(cards[target].length ? "more" : target)
      else current.current = null
    }
  })

  const ordered = [...COLUMNS].sort(([a], [b]) => Number(!!cards[a].length) - Number(!!cards[b].length))
  return <div ref={root} hidden={!layout.shown.length} className="cv-tb-columns" data-open-count={openCount} onKeyDown={moveTaskFocus}>
    {ordered.map(([id, label]) => {
      const count = columns[id].length, open = cards[id].length > 0
      const visible = new Set(cards[id])
      const heading = <><AgentStatusDot state={count ? id : "idle"} decorative />{t(label)} <span className="cv-tb-count">{count}</span></>
      return <section key={id} className="cv-tb-column" data-column={id} data-empty={!count ? "" : undefined}
        data-folded={!open ? "" : undefined} data-testid={`board-column-${id}`} aria-label={t(label)}>
        <h3>{!count || searching ? heading : <Button type="button" variant="native" size="unstyled"
          aria-expanded={open} className="cv-tb-toggle" onClick={() => toggle(id)}>
          {heading}<DisclosureChevron open={open} />
        </Button>}</h3>
        {/* Keep the existing rows mounted so clearing a search does not rebuild every menu. */}
        <div className="cv-tb-cards" hidden={!open}>{layout.all[id].map(item =>
          <div key={item.key} data-task-key={item.key} className="cv-tb-cell" hidden={!visible.has(item)}
            data-testid={visible.has(item) ? "board-conversation" : undefined}
            onFocusCapture={event => remember(item.key, event.currentTarget)}
            onContextMenuCapture={event => remember(item.key, event.currentTarget)}
            onPointerDownCapture={event => event.stopPropagation()}>{item.card}</div>)}</div>
        {id === "done" && layout.showMore ? <ShowMore open={layout.expanded} className="cv-tb-more" onClick={() => toggle("more")}>
          {t(layout.expanded ? "studio.core.showLess" : "studio.boards.showAll")}
        </ShowMore> : null}
      </section>
    })}
  </div>
}

export function CodevalancheStudioConversationsBoardView({
  conversations, onNew, creating, onOpenArchived, error, embedded,
}: ConversationsBoardProps & { embedded?: boolean }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const [search, setSearch] = useState("")
  const [folds, setFolds] = useState<TaskBoardFolds>({})
  const previous = useRef<string[]>([])
  const box = useTaskSearch(setSearch, embedded)
  useLayoutEffect(() => {
    const waiting = conversations.filter(item => item.waiting).map(item => item.key)
    const before = previous.current
    previous.current = waiting
    if (waiting.length) setFolds(current => revealTaskBoardRequests(current, before, waiting))
  }, [conversations])
  const layout = layoutCodevalancheStudioTasks(conversations, search, folds)
  function fromSearch(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      (event.key !== "ArrowDown" && event.key !== "Enter")) return
    event.preventDefault()
    if (event.repeat) return
    const first = event.currentTarget.closest(".cv-board")?.querySelector<HTMLAnchorElement>(TASK_LINK)
    if (event.key === "Enter") first?.click()
    else first?.focus()
  }
  const field = <div ref={box} className="cv-tb-search">
    <BoardSearch value={search} onChange={setSearch} placeholder={studioT("studio.boards.searchConversations")} onKeyDown={fromSearch} />
    {!search ? <Kbd aria-hidden="true">/</Kbd> : null}
  </div>
  const failure = error ? <p role="alert" data-testid="board-conversations-error" className="text-platform-caption text-[var(--cv-danger)]">{error}</p> : null
  const archived = onOpenArchived ? <Button variant="outline" size="sm" type="button" data-testid="board-archived" onClick={onOpenArchived}><Archive aria-hidden="true" />{studioT("studio.core.archivedChats")}</Button> : null
  return <BoardFrame embedded={embedded} testId="board-conversations" title={studioT("studio.boards.conversations")} subtitle={studioT("studio.boards.conversationsSubtitle")}
    action={onNew ? <BoardNew onClick={onNew} disabled={creating} label={studioT("studio.core.newTask")} /> : null}
    search={field} end={archived}>
    {failure}
    {conversations.length === 0 ? <BoardFirst kind="task" />
      : layout.shown.length === 0 ? <BoardEmpty label={studioT("studio.boards.noConversations")} canClear={!!search} onClear={() => setSearch("")} />
      : null}
    <TaskColumns layout={layout} toggle={key => setFolds(state => toggleTaskBoardSection(state, key))} />
  </BoardFrame>
}

/** The page behind "+", as Figma's: what to narrow to, one search, then everything by when it last moved. */
type OpenPanelProps = { items: readonly CodevalancheStudioOpenBoardEntry[]; onNewProject?: () => void; onNewTask?: () => void }

export function CodevalancheStudioOpenBoard(input: OpenPanelProps) {
  return (
    <CodevalancheStudioPanelBoundary name="board-open" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID}>
      <OpenPanel {...input} />
    </CodevalancheStudioPanelBoundary>
  )
}

function OpenPanel(input: OpenPanelProps) {
  const { t: studioT, translator } = useCodevalancheStudioLocalization()
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<CodevalancheStudioOpenBoardFilter>("all")
  const shown = listCodevalancheStudioOpenBoard(input.items, { filter, search })
  const nowMs = Date.now()
  const pill = (value: CodevalancheStudioOpenBoardFilter, label: string) => <Button variant={filter === value ? "secondary" : "outline"} key={value} type="button" data-on={filter === value ? "" : undefined} aria-pressed={filter === value}
    data-testid={`board-open-filter-${value}`} onClick={() => setFilter(filter === value ? "all" : value)}>{label}</Button>
  return <BoardFrame testId="board-open" title={studioT("studio.projectTabs.openPage")}>
    <div className="mx-auto mt-6 flex w-full max-w-[860px] flex-col gap-4">
      <div className="flex flex-wrap justify-center gap-2">
        {pill("project", studioT("studio.boards.projects"))}{pill("task", studioT("studio.boards.conversations"))}
        {input.items.some((item) => item.kind === "mission") ? pill("mission", studioT("studio.boards.coordinators")) : null}
        {input.onNewProject ? <Button type="button" data-testid="board-open-new-project" onClick={input.onNewProject}><Plus aria-hidden="true" />{studioT("studio.core.newProject")}</Button> : null}
        {input.onNewTask ? <Button type="button" variant="outline" data-testid="board-open-new-task" onClick={input.onNewTask}><Plus aria-hidden="true" />{studioT("studio.core.newTask")}</Button> : null}
      </div>
      <SearchField autoFocus data-testid="board-search" value={search} placeholder={studioT("studio.boards.openSearch")} aria-label={studioT("studio.boards.openSearch")}
        onValueChange={setSearch} onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && !event.repeat) shown[0]?.onOpen()
        }} />
      <CardTitle as="h3">{studioT("studio.boards.openRecents")}</CardTitle>
      {shown.length === 0 ? <BoardEmpty label={studioT("studio.boards.openEmpty")} canClear={!!search || filter !== "all"} onClear={() => { setSearch(""); setFilter("all") }} />
        : <div className="flex min-w-0 flex-col gap-2">{shown.map((item) =>
          <CardButton padding="sm" key={item.key} className="grid min-h-[50px] grid-cols-[34px_minmax(0,2fr)_minmax(0,1fr)_minmax(90px,auto)] items-center gap-3" data-testid="board-open-row" data-kind={item.kind} aria-label={item.title} title={item.title} onClick={item.onOpen}>
            <CodevalancheStudioProjectIcon workspaceId={item.workspaceId} fallbackName={item.projectName ?? item.title} size={28} />
            <CardTitle as="span" className="truncate">{item.title}</CardTitle>
            <CardDescription as="span" className="truncate">{item.projectName}</CardDescription>
            <time className="text-end"><CardDescription as="span">{formatCodevalancheStudioTimeAgo(item.at, nowMs, translator.formattingLocale)}</CardDescription></time>
          </CardButton>)}</div>}
    </div>
  </BoardFrame>
}

/** Above Projects on Home; it does not exist until something has a star. */
export function CodevalancheStudioHomeFavorites<T extends { id: string; name: string }>(input: {
  projects: readonly T[]
  tasks: readonly { key: string; row: ReactNode }[]
  renderProject: (project: T, status: CodevalancheStudioProjectTabStatus) => ReactNode
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  if (input.projects.length === 0 && input.tasks.length === 0) return null
  return <section className="cv-sb-section cv-sb-favorites" data-testid="sidebar-favorites">
    <div className="cv-sb-head"><span className="cv-sb-section-toggle--category">{studioT("studio.boards.filterFavorites")}</span></div>
    <CodevalancheStudioHomeProjectRows projects={input.projects}>
      {(statusOf) => input.projects.map((project) => input.renderProject(project, statusOf(project.id)))}
    </CodevalancheStudioHomeProjectRows>
    {input.tasks.map((task) => <div key={task.key}>{task.row}</div>)}
  </section>
}

/** The Home list's rows ask for one status each; the running-work read stays one and only runs on Home. */
function CodevalancheStudioHomeProjectRows(input: {
  projects: readonly { id: string; name: string }[]
  children: (statusOf: (workspaceId: string) => CodevalancheStudioProjectTabStatus) => ReactNode
}) {
  return input.children(useCodevalancheStudioProjectStatuses(input.projects))
}
