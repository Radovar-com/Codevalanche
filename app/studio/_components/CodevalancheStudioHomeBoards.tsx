"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CODEVALANCHE_STUDIO_BOARD_SLOT_ID } from "./codevalancheStudioHomeBoardsStore.ts"
import { ArrowUpDown, Archive, FolderPlus, LayoutGrid, List, MessageSquarePlus, Plus, Star, Users } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { ProjectCover } from "./CodevalancheStudioVisualPicker"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { CodevalancheStudioBoardProjectCard } from "./CodevalancheStudioBoardProjectCard"
import { ProviderIcon } from "./ProviderIcon"
import { useCodevalancheStudioProjectStatuses } from "./CodevalancheStudioProjectTabBar"
import type { CodevalancheStudioProjectTabStatus } from "./codevalancheStudioProjectTabsModel.ts"
import { formatCodevalancheStudioTimeAgo } from "./codevalancheStudioProjectTabCardModel.ts"
import type { CodevalancheStudioOpenBoardEntry } from "./codevalancheStudioHomeBoardItems.ts"
import { useCodevalancheStudioBoardView, type CodevalancheStudioBoardView } from "./codevalancheStudioBoardViewPreference.ts"
import {
  classifyCodevalancheStudioBoardActivity,
  groupCodevalancheStudioConversationBoard,
  listCodevalancheStudioConversationBoard,
  listCodevalancheStudioOpenBoard,
  listCodevalancheStudioProjectBoard,
  matchesCodevalancheStudioConversationBoardFilter,
  matchesCodevalancheStudioProjectBoardFilter,
  type CodevalancheStudioBoardActivity,
  type CodevalancheStudioConversationBoardFilter,
  type CodevalancheStudioConversationBoardGroup,
  type CodevalancheStudioConversationBoardItem,
  type CodevalancheStudioConversationBoardSort,
  type CodevalancheStudioOpenBoardFilter,
  type CodevalancheStudioProjectBoardFilter,
  type CodevalancheStudioProjectBoardSort,
} from "./codevalancheStudioHomeBoardsModel.ts"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { ChipGroup } from "@/components/ui/chip-group"
import { unarchiveCodevalancheStudioProject } from "./project-settings/codevalancheStudioArchiveProject.ts"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { CardButton, CardTitle, CardDescription } from "@/components/ui/card"
import { StatusPill, AgentStatusDot } from "@/components/ui/status"
import { BlankSlate } from "@/components/ui/blank-slate"

export { CODEVALANCHE_STUDIO_BOARD_SLOT_ID }

const ACTIVITY_KEY: Record<CodevalancheStudioBoardActivity, CodevalancheStudioLocaleKey> = {
  now: "studio.boards.activeNow", today: "studio.boards.activeToday", week: "studio.boards.activeWeek", quiet: "studio.boards.activeQuiet",
}
const GROUP_KEY: Record<CodevalancheStudioConversationBoardGroup, CodevalancheStudioLocaleKey> = {
  waiting: "studio.boards.filterWaiting", today: "studio.boards.groupToday", week: "studio.boards.groupWeek", older: "studio.boards.groupOlder",
}

export function BoardFrame(input: { testId: string; title: string; subtitle?: string; action?: ReactNode; tools?: ReactNode; children: ReactNode; embedded?: boolean }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (!input.embedded) setSlot(document.getElementById(CODEVALANCHE_STUDIO_BOARD_SLOT_ID))
  }, [input.embedded])
  const board = <section className={input.embedded ? "cv-board cv-board--embedded" : "cv-board"} data-testid={input.testId} aria-label={input.title} onKeyDown={(event) => event.stopPropagation()}>
    {input.subtitle || input.tools ? <div className="cv-board-top">
      {input.subtitle ? <header className="cv-board-head"><div><h2>{input.title}</h2><p>{input.subtitle}</p></div>{input.action}</header> : null}
      {input.tools ? <div className="cv-board-tools">{input.tools}</div> : null}
    </div> : null}
    <div className="cv-board-content">{input.children}</div>
  </section>
  return input.embedded ? board : slot ? createPortal(board, slot) : null
}

export function BoardNew(input: { onClick: () => void; disabled?: boolean; label?: string }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  return (
    <Button
      type="button"
      data-testid="board-new"
      aria-busy={input.disabled || undefined}
      onClick={() => { if (!input.disabled) input.onClick() }}
    >
      {input.disabled ? <BusyIndicator size="sm" decorative /> : <Plus aria-hidden="true" />}
      {input.disabled ? studioT("studio.core.loading") : (input.label ?? studioT("studio.boards.newShort"))}
    </Button>
  )
}

export function BoardSearch(input: { value: string; placeholder: string; onChange: (value: string) => void }) {
  return <SearchField className="w-full sm:w-[calc(var(--cv-u)*224)]" size="sm" data-testid="board-search" value={input.value} placeholder={input.placeholder} aria-label={input.placeholder} onValueChange={input.onChange} />
}

export function BoardEmpty(input: { label: string; canClear: boolean; onClear: () => void }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  return <div data-testid="board-empty"><BlankSlate size="sm" title={input.label} action={input.canClear
    ? <Button variant="outline" onClick={input.onClear}>{studioT("studio.boards.showAll")}</Button> : null} /></div>
}

const FIRST_KEYS = {
  project: { title: "studio.boards.firstProjectTitle", body: "studio.boards.firstProjectBody", action: "studio.boards.firstProjectAction" },
  task: { title: "studio.boards.firstTaskTitle", body: "studio.boards.firstTaskBody", action: "studio.boards.firstTaskAction" },
} as const satisfies Record<string, Record<"title" | "body" | "action", CodevalancheStudioLocaleKey>>

/**
 * Report "utilizator nou" #2: a board with nothing in it yet is not a search
 * that found nothing. It says what will live here, offers the one way to make
 * the first, and shows no search, filters or sort until there is something
 * to search. (While the first is being made, the button is a quiet "Loading",
 * like BoardNew: no disabled control.)
 */
export function BoardFirst(input: { kind: keyof typeof FIRST_KEYS; onCreate?: () => void; creating?: boolean; secondary?: ReactNode }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const keys = FIRST_KEYS[input.kind]
  const icon = input.kind === "project" ? <FolderPlus /> : input.kind === "task" ? <MessageSquarePlus /> : <Users />
  const create = !input.onCreate ? null
    : input.creating ? <span role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.loading")}</span>
    : <Button type="button" data-testid="board-first-create" onClick={input.onCreate}><Plus aria-hidden="true" />{studioT(keys.action)}</Button>
  return <div data-testid="board-first" data-kind={input.kind}><BlankSlate icon={icon} title={studioT(keys.title)} description={studioT(keys.body)}
    action={create || input.secondary ? <>{create}{input.secondary}</> : null} /></div>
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
  const [unarchiveFailed, setUnarchiveFailed] = useState(false)
  const archivedCount = items.filter(item => item.archived).length
  // Owner, 10 Nov 2026: "With coordinator" and "Archived" (the latter only once something is archived).
  const filters = ([["all", "studio.boards.filterAll"], ["waiting", "studio.boards.filterWaiting"], ["working", "studio.boards.filterWorking"], ["favorites", "studio.boards.filterFavorites"],
    ["coordinator", "studio.projectSettings.window.boardWithCoordinator"], ["archived", "studio.projectSettings.window.boardArchived"]] as const)
    .map(([value, key]) => ({ value, label: studioT(key), count: items.filter(item => matchesCodevalancheStudioProjectBoardFilter(item, value)).length }))
    .filter(({ value, count }) => value === "all" || value === filter || (value === "archived" ? archivedCount > 0 : count > 0))
  const bringBack = (project: CodevalancheStudioProjectBoardEntry) => {
    const label = studioT("studio.projectSettings.window.unarchive")
    return <Button variant="outline" size="sm" type="button" data-testid="board-project-unarchive" aria-label={`${label}: ${project.name}`}
      onClick={event => { event.stopPropagation(); void input.onUnarchive(project.id).then(ok => setUnarchiveFailed(!ok)) }}>{label}</Button>
  }
  const favorite = (project: CodevalancheStudioProjectBoardEntry) => {
    const label = studioT(project.favorite ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")
    return <Button variant="native" size="unstyled" type="button" className="cv-board-fav" data-on={project.favorite ? "" : undefined} data-testid="board-project-favorite" aria-label={label} aria-pressed={project.favorite} title={label}
      onClick={() => input.onToggleFavorite(project.id)}><Star aria-hidden="true" /></Button>
  }
  const actions = (item: CodevalancheStudioProjectBoardEntry) => item.archived ? bringBack(item) : <>{favorite(item)}<span className="cv-board-project-menu">{input.projectOptions?.(item.id, menuProjectId === item.id, open => setMenuProjectId(open ? item.id : null))}</span></>
  // A project nobody touched lately just shows its task count, never "quiet".
  const projectActivityLabel = (at: string | null) => {
    const activity = at ? classifyCodevalancheStudioBoardActivity(at, nowMs) : "quiet"
    return activity === "quiet" ? null : studioT(ACTIVITY_KEY[activity])
  }
  const details = (item: (typeof items)[number]) => [
    item.conversationCount === null ? null : studioT("studio.boards.conversationCount", { count: item.conversationCount }),
    projectActivityLabel(item.lastActivityAt),
  ].filter(Boolean).join(" · ")
  if (items.length === 0) return <BoardFrame embedded={input.embedded} testId="board-projects" title={studioT("studio.boards.projects")} subtitle={studioT("studio.boards.projectsSubtitle")}>
    <BoardFirst kind="project" onCreate={input.onNewProject} />
  </BoardFrame>
  const tools = <>
    <BoardSearch value={search} onChange={setSearch} placeholder={studioT("studio.boards.searchProjects")} />
    <ChipGroup value={filter} onValueChange={setFilter} options={filters} ariaLabel={studioT("studio.boards.projects")} />
    <div className="ms-auto flex min-w-0 items-center gap-2">
      <Button variant="outline" size="sm" type="button" data-testid="board-sort" onClick={() => setSort(sort === "active" ? "name" : "active")}>
        {studioT(sort === "active" ? "studio.boards.sortActive" : "studio.boards.sortName")} <ArrowUpDown size="sm" />
      </Button>
      <SegmentedControl value={view} onValueChange={setView} ariaLabel={studioT("studio.boards.projects")} options={[
        { value: "grid", label: studioT("studio.boards.viewGrid"), icon: <LayoutGrid aria-hidden className="size-[var(--cv-icon)]" />, testId: "board-view-grid" },
        { value: "list", label: studioT("studio.boards.viewList"), icon: <List aria-hidden className="size-[var(--cv-icon)]" />, testId: "board-view-list" },
      ]} />
    </div>
  </>
  return <BoardFrame embedded={input.embedded} testId="board-projects" title={studioT("studio.boards.projects")} subtitle={studioT("studio.boards.projectsSubtitle")}
    action={input.onNewProject ? <BoardNew onClick={input.onNewProject} label={studioT("studio.core.newProject")} /> : null} tools={tools}>
    {unarchiveFailed ? <p role="alert" data-testid="board-project-unarchive-failed" className="text-platform-caption text-[var(--cv-danger)]">{studioT("studio.projectSettings.window.unarchiveFailed")}</p> : null}
    {shown.length === 0 ? <BoardEmpty label={studioT("studio.boards.noProjects")} canClear={!!search || filter !== "all"} onClear={() => { setSearch(""); setFilter("all") }} />
      : view === "grid" ? <div className="cv-board-tiles">{shown.map((item) =>
        <CodevalancheStudioBoardProjectCard key={item.id} variant="tile" tone={statusTone(item.status)} title={item.name} onOpen={() => input.onOpen(item.id)} onContextMenu={() => setMenuProjectId(item.id)} actions={actions(item)}>
          <span className="cv-board-thumb">
            {input.renderCover(item)}
            {input.renderIcon(item, 38)}
          </span>
          <span className="block min-w-0 space-y-1 p-3 pe-8">
            <CardTitle as="span" className="truncate">{item.name}</CardTitle>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <CardDescription as="span" className="truncate">{details(item)}</CardDescription>
              <BigStatus status={item.status} />
            </span>
          </span>
        </CodevalancheStudioBoardProjectCard>)}</div>
      : <div className="flex min-w-0 flex-col gap-2">{shown.map((item) =>
        <CodevalancheStudioBoardProjectCard key={item.id} variant="row" title={item.name} onOpen={() => input.onOpen(item.id)} onContextMenu={() => setMenuProjectId(item.id)} actions={actions(item)}>
          {input.renderIcon(item, 24)}
          <CardTitle as="span" className="truncate">{item.name}</CardTitle>
          <BigStatus status={item.status} />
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
  const [view, setView] = useCodevalancheStudioBoardView("tasks")
  return <CodevalancheStudioConversationsBoardView {...input} view={view} setView={setView} />
}

export function CodevalancheStudioConversationsBoardView({
  conversations, onNew, creating, onOpenArchived, error, view, setView, embedded,
}: ConversationsBoardProps & BoardViewControls) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<CodevalancheStudioConversationBoardFilter>("all")
  const [sort, setSort] = useState<CodevalancheStudioConversationBoardSort>("newest")
  const shown = listCodevalancheStudioConversationBoard(conversations, { filter, sort, search })
  const filters = ([
    { value: "all", label: studioT("studio.boards.filterAll") },
    { value: "waiting", label: studioT("studio.boards.filterWaiting") },
    { value: "working", label: studioT("studio.boards.filterWorking") },
    { value: "claude", label: "Claude", icon: <ProviderIcon provider="anthropic" /> },
    { value: "chatgpt", label: "ChatGPT", icon: <ProviderIcon provider="codex" symbol /> },
  ] as const).map(option => ({ ...option,
    count: conversations.filter(item => matchesCodevalancheStudioConversationBoardFilter(item, option.value)).length }))
    .filter(({ value, count }) => value === "all" || value === filter || value === "claude" || value === "chatgpt" || count > 0)
  const grid = (items: readonly CodevalancheStudioConversationBoardEntry[]) =>
    <div className={view === "grid" ? "cv-board-cards" : "flex min-w-0 flex-col gap-2"} data-board-view={view}>{items.map((item) => // A sidebar card starts on pointer down, and what that raises over the main area would take the click from it.
      <div key={item.key} data-testid="board-conversation" onPointerDownCapture={(event) => event.stopPropagation()}>{item.card}</div>)}</div>
  if (conversations.length === 0) return <BoardFrame embedded={embedded} testId="board-conversations" title={studioT("studio.boards.conversations")} subtitle={studioT("studio.boards.conversationsSubtitle")}>
    {error ? <p role="alert" data-testid="board-conversations-error" className="text-platform-caption text-[var(--cv-danger)]">{error}</p> : null}
    <BoardFirst kind="task" onCreate={onNew} creating={creating}
      secondary={onOpenArchived ? <Button variant="outline" type="button" data-testid="board-archived" onClick={onOpenArchived}><Archive aria-hidden="true" />{studioT("studio.core.archivedChats")}</Button> : null} />
  </BoardFrame>
  const tools = <>
    <BoardSearch value={search} onChange={setSearch} placeholder={studioT("studio.boards.searchConversations")} />
    <ChipGroup value={filter} onValueChange={setFilter} options={filters} ariaLabel={studioT("studio.boards.conversations")} />
    <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
      {onOpenArchived ? <Button variant="outline" size="sm" type="button" data-testid="board-archived" onClick={onOpenArchived}><Archive aria-hidden="true" />{studioT("studio.core.archivedChats")}</Button> : null}
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="outline" size="sm" type="button" data-testid="board-sort" onClick={() => setSort(sort === "newest" ? "name" : "newest")}>
          {studioT(sort === "newest" ? "studio.boards.sortNewest" : "studio.boards.sortName")} <ArrowUpDown size="sm" />
        </Button>
        <SegmentedControl value={view} onValueChange={setView} ariaLabel={studioT("studio.boards.conversations")} options={[
          { value: "grid", label: studioT("studio.boards.viewGrid"), icon: <LayoutGrid aria-hidden className="size-[var(--cv-icon)]" />, testId: "board-task-view-grid" },
          { value: "list", label: studioT("studio.boards.viewList"), icon: <List aria-hidden className="size-[var(--cv-icon)]" />, testId: "board-task-view-list" },
        ]} />
      </div>
    </div>
  </>
  return <BoardFrame embedded={embedded} testId="board-conversations" title={studioT("studio.boards.conversations")} subtitle={studioT("studio.boards.conversationsSubtitle")}
    action={onNew ? <BoardNew onClick={onNew} disabled={creating} label={studioT("studio.core.newTask")} /> : null} tools={tools}>
    {error ? <p role="alert" data-testid="board-conversations-error" className="text-platform-caption text-[var(--cv-danger)]">{error}</p> : null}
    {shown.length === 0 ? <BoardEmpty label={studioT("studio.boards.noConversations")} canClear={!!search || filter !== "all"} onClear={() => { setSearch(""); setFilter("all") }} />
      : sort === "name" ? grid(shown)
      : groupCodevalancheStudioConversationBoard(shown, Date.now()).map(({ group, items }) => <section key={group} className="flex min-w-0 flex-col gap-2" data-testid={`board-group-${group}`}>
        <div className="flex items-center gap-2"><CardTitle as="h3" className="text-platform-caption">{studioT(GROUP_KEY[group])}</CardTitle><StatusPill>{items.length}</StatusPill></div>
        {grid(items)}
      </section>)}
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
        onValueChange={setSearch} onKeyDown={(event) => { if (event.key === "Enter") shown[0]?.onOpen() }} />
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
