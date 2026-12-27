"use client"
import { LoadingState, EmptyState } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { lazy, Suspense } from "react"
import { createPortal } from "react-dom"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import * as ContextMenu from "@/components/ui/context-menu"
import { showToast } from "@/components/ui/toast"
import { CodevalancheConversationOptionsContextMenu } from "./CodevalancheConversationOptionsMenu"
import { claimCodevalancheStudioTabContextMenu, finishCodevalancheStudioTabContextMenu, type CodevalancheStudioTabContextRequest } from "./codevalancheStudioTabContextMenu.ts"
import { readCodevalancheStudioProjectTabs } from "./codevalancheStudioProjectTabsStore.ts"
import { codevalancheStudioTabId } from "./codevalancheStudioProjectTabsModel.ts"
import { translateCodevalancheStudio as sidebarT, formatCodevalancheStudioNumber } from "@/lib/localization/codevalancheStudioLocalization"
import { isWorkspaceConversationUnread } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { codevalancheStudioSidebarLiveRunKey, resolveCodevalancheStudioSidebarRowRunState } from "./codevalancheStudioSidebarRowActivity.ts"
import { deriveSidebarConversationSignal, deriveSidebarGoalSignal, isCodevalancheStudioMissionClosed, isSidebarCardInTab, sidebarCardNeedsYou, sidebarClosedKey,
  SIDEBAR_TABS, type SidebarCardFacts, type SidebarConversationAttention, type SidebarTab } from "./codevalancheStudioSidebarCardModel.ts"
import type { Dispatch, MouseEvent, PointerEvent as ReactPointerEvent, ReactElement, SetStateAction } from "react"
import { useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, Plus, Search, X, SquarePen } from "@/components/ui/icons"
import { CodevalancheConversationListSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { Spinner } from "@/app/_components/Spinner"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheStudioShowMore } from "@/lib/localization/codevalancheStudioControlLocalization"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import { DRAFT_WORKSPACE_CONVERSATION_ID, type CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { CodevalancheGuestAdoptionSidebarRow } from "./CodevalancheGuestAdoptionDialog"
import { ProjectOptionsMenu } from "./CodevalancheStudioProjectOptionsMenu"
import { focusCodevalancheStudioCoordinatorModelPicker } from "./codevalancheStudioCoordinatorModelPickerFocus.ts"
import { formatCodevalancheStudioProjectLocation } from "./codevalancheStudioProjectLocation.ts"
import { buildStudioConversationHref, fetchWorkspaceConversationList } from "./codevalancheStudioConversationData"
import { ConversationRow } from "./CodevalancheStudioConversationRow"
import { buildCodevalancheStudioSidebarConversationList, nestCodevalancheStudioSideChatsUnderSources } from "./codevalancheStudioSidebarListModel"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { readCodevalancheStudioProjectIcons, writeCodevalancheStudioProjectIcon } from "./codevalancheStudioProjectIcons.ts"
import { readStoredComposerDraftState } from "./containers/studioComposerDraftStorage"
import { isCodevalancheStudioUnusedTask } from "./codevalancheStudioUnusedTask.ts"
import { CodevalancheStudioConversationsBoard, CodevalancheStudioHomeFavorites, CodevalancheStudioOpenBoard, CodevalancheStudioProjectsBoard } from "./CodevalancheStudioHomeBoards"
import { buildCodevalancheStudioOpenBoardEntries } from "./codevalancheStudioHomeBoardItems.ts"
import { CodevalancheStudioProjectSidebarList, type ProjectSidebarListCard } from "./CodevalancheStudioProjectSidebarList"
import { useCodevalancheStudioProjectSidebarView } from "./codevalancheStudioProjectSidebarView.ts"
import { CodevalancheStudioSidebarProject } from "./CodevalancheStudioSidebarProject"
import { CodevalancheStudioDecisionsPopover, useCodevalancheStudioDecisionsHeader } from "./CodevalancheStudioDecisionsPopover"
import { CodevalancheStudioSidebarProjectDecisions, useCodevalancheStudioSidebarDecisions } from "./useCodevalancheStudioSidebarDecisions"
import { isProjectSidebarAgentClosed, projectSidebarGroupOf, projectSidebarStatusOf } from "./codevalancheStudioProjectSidebarGroupsModel.ts"
import { useCodevalancheStudioProjectSidebarAgents } from "./useCodevalancheStudioProjectSidebarAgents.ts"; import { tellCoordinatorOwnerAction } from "./codevalancheStudioTellCoordinator.ts"
import { CodevalancheStudioProjectCardContext, type CodevalancheStudioProjectCardSource } from "./CodevalancheStudioProjectSidebarCardParts"
import { useCodevalancheStudioSidebarCardEnvironment } from "./codevalancheStudioSidebarCardContext"
import { CodevalancheStudioProjectSidebarSelectionBar, CodevalancheStudioProjectSidebarSelectionProvider, useCodevalancheStudioProjectSidebarSelectionState } from "./CodevalancheStudioProjectSidebarSelection"
import { CodevalancheStudioSidebarFocusOptions, sortFocusConversations, useFocusOptions } from "./CodevalancheStudioSidebarFocusOptions"
import { CodevalancheStudioSidebarFocusSection } from "./CodevalancheStudioSidebarFocusSection"
import { CodevalancheStudioIndividualTasksSidebar } from "./CodevalancheStudioIndividualTasksSidebar"
import { latestCodevalancheStudioBoardActivity } from "./codevalancheStudioHomeBoardsModel.ts"
import type { CodevalancheStudioProjectTabStatus } from "./codevalancheStudioProjectTabsModel.ts"
import { CodevalancheStudioSidebarHomeProjectRow } from "./CodevalancheStudioSidebarHomeProjectRow"
import { closeCodevalancheStudioHomeBoard, leaveCodevalancheStudioBoardProject, openCodevalancheStudioBoardProject, type CodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"
import { CodevalancheStudioSidebarDropIndicator } from "./CodevalancheStudioSidebarDropIndicator"
import { SIDEBAR_ROW_WINDOW_THRESHOLD } from "./codevalancheStudioSidebarRowWindow.ts"
import { CodevalancheStudioSidebarWindowedRows, type CodevalancheStudioSidebarRowWindowContext } from "./CodevalancheStudioSidebarWindowedRows"
import type { CodevalancheStudioSidebarManualOrder } from "./useCodevalancheStudioSidebarManualOrder"
import { CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS, countCodevalancheStudioSidebarContiguousPrefix } from "./codevalancheStudioSidebarManualOrder.ts"
import { setCodevalancheStudioSidebarProjectExpanded } from "./codevalancheStudioSidebarProjectExpansion.ts"
import {
  CodevalancheStudioSidebarArchivedView,
  CodevalancheStudioSidebarFlatConversationList,
  CodevalancheStudioSidebarFilterMenu,
  CodevalancheStudioSidebarLoadFailedRow,
  ORGANIZER_ICON_BUTTON_CLASS,
} from "./CodevalancheStudioSidebarOrganizerViews"
import type {
  CodevalancheStudioSidebarConversationEntry,
  CodevalancheStudioSidebarOrganizerState,
  CodevalancheStudioSidebarProjectView,
  CodevalancheStudioSidebarSortKey,
} from "./codevalancheStudioSidebarOrganizerModel"
import { buildConversationOrganizerKey } from "./codevalancheStudioSidebarOrganizerModel"
import type { CodevalancheStudioConversationSidebar } from "./CodevalancheStudioConversationSidebar"

type SidebarInput = Parameters<typeof CodevalancheStudioConversationSidebar>[0]
const ProjectCoordinatorRow = lazy(() => import("./ProjectCoordinatorRow").then(module => ({ default: module.ProjectCoordinatorRow })))
const ProjectIconDialog = lazy(() => import("./CodevalancheStudioProjectIconDialog").then(module => ({ default: module.CodevalancheStudioProjectIconDialog })))
export const SIDEBAR_VISIBLE_PROJECT_LIMIT = 8

function SidebarProjectIconButton({ workspace }: { workspace: CodevalancheWorkspaceSummary }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const label = studioT("studio.projectSettings.iconDialogTitle")
  return <>
    <Button variant="native" size="unstyled" type="button" ref={button} className={cn("cv-sb-focus-icon cv-sb-focus-project-mark", PLATFORM_FOCUS_RING_INSET_CLASS)}
      aria-label={label} title={label} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <CodevalancheStudioProjectIcon workspaceId={workspace.id} fallbackName={workspace.name} size={26} />
    </Button>
    {open ? <Suspense fallback={null}>
      <ProjectIconDialog open onOpenChange={setOpen} projectName={workspace.name} current={readCodevalancheStudioProjectIcons()[workspace.id] ?? null}
        returnFocusRef={button} onSave={icon => writeCodevalancheStudioProjectIcon(workspace.id, icon)} />
    </Suspense> : null}
  </>
}

type Props = {
  tabContextRequest?: CodevalancheStudioTabContextRequest | null
  tabContextReady?: boolean
  tabContextWritable?: boolean
  onTabContextToggleClosed?(workspaceId: string, conversationId: string): void
  /** The board covering the main area, drawn from the data this list already holds. */
  newBarEnabled?: boolean
  homeBoard?: CodevalancheStudioHomeBoard | null; projectFavoritesInRail?: boolean
  loadWorkspaceConversations?: (workspaceIds: string[]) => void
  onSearchProject?: (workspaceId: string) => void; onSearchTasks?: () => void
  /** The one project this column shows instead of the home menu (Maintainer, 2 Nov). */
  focusedProject?: CodevalancheWorkspaceSummary | null
  focusedTasks?: boolean
  taskWorkspaceIds?: ReadonlySet<string>
  coordinatorMode?: boolean
  projectTabs?: Record<string, SidebarTab>
  setProjectTabs?: Dispatch<SetStateAction<Record<string, SidebarTab>>>
  tasksTab?: SidebarTab
  setTasksTab?: Dispatch<SetStateAction<SidebarTab>>
  sectionExpanded?: { pinned: boolean; projects: boolean; tasks: boolean }
  setSectionExpanded?: Dispatch<SetStateAction<{ pinned: boolean; projects: boolean; tasks: boolean }>>
  attention?: ReadonlyMap<string, SidebarConversationAttention>
  closedKeys?: ReadonlySet<string>
  /** The Lead's own conversation of a project (read from the raw list, where the project's rows leave it out). */
  coordinatorConversationFor?: (workspaceId: string) => CodevalancheWorkspaceConversationSummary | null
  /** The Missions board also needs the coordinator intent before it has a goal summary. */
  canonicalConversationsForWorkspace: (workspaceId: string) => CodevalancheWorkspaceConversationSummary[] | null
  onOpenProject?: (workspaceId: string) => void
  homeDirectory?: SidebarInput["homeDirectory"]
  coordinatorDisplayModel?: SidebarInput["coordinatorDisplayModel"]
  workspaces: SidebarInput["workspaces"]
  onOpenCoordinator(workspace: CodevalancheWorkspaceSummary): void; openingCoordinatorFor?: string | null // its "+" spins while its Coordonator is made
  onOpenCoordinatorConversation(workspace: CodevalancheWorkspaceSummary, conversationId: string, requestEventRef?: string): void
  composerDraftStorageSubject: SidebarInput["composerDraftStorageSubject"]
  conversationTransientStates: NonNullable<SidebarInput["conversationTransientStates"]>
  /** Conversations with a live run in the window's running-work snapshot (report 14). */
  liveRunKeys: ReadonlySet<string>
  selectedConversationId: SidebarInput["selectedConversationId"]
  settledConversationId: SidebarInput["settledConversationId"]
  isConversationSelected(workspaceId: string, conversationId: string): boolean
  selectedWorkspace: SidebarInput["selectedWorkspace"]
  onNavigateConversation: SidebarInput["onNavigateConversation"]
  onOpenConversation: SidebarInput["onOpenConversation"]
  onOpenProjectTask?: SidebarInput["onOpenProjectTask"]
  onNewProject: SidebarInput["onNewProject"]
  organizerState: CodevalancheStudioSidebarOrganizerState
  organizerConversationsStatus: "idle" | "loading" | "ready" | "error"
  organizerConversationsError: string | null
  organizerTimelineEntries: CodevalancheStudioSidebarConversationEntry[]
  organizerArchivedEntries: CodevalancheStudioSidebarConversationEntry[]
  pinnedConversationEntries: CodevalancheStudioSidebarConversationEntry[]
  organizerListsLoading: boolean
  /** Loading, or idle before the first read started: the empty lines are not drawn yet. */
  organizerListsAwaitingFirstRead?: boolean
  tasksConversationList: ReturnType<typeof buildCodevalancheStudioSidebarConversationList>
  tasksHomeConversations: CodevalancheWorkspaceConversationSummary[]
  taskEntryByConversationId: Map<string, CodevalancheStudioSidebarConversationEntry>
  tasksSectionToggleKey: string
  projectWorkspaces: CodevalancheWorkspaceSummary[]
  /** Every project for the Projects board, the archived ones too (they are listed only under "Archived"). */
  boardProjectWorkspaces?: CodevalancheWorkspaceSummary[]
  archivedProjects?: Readonly<Record<string, number>>
  orderedWorkspaces: CodevalancheWorkspaceSummary[]
  visibleWorkspaces: CodevalancheWorkspaceSummary[]
  hiddenWorkspaceCount: number
  allProjectsVisible: boolean
  setAllProjectsVisible: Dispatch<SetStateAction<boolean>>
  expandedConversationProjectIds: Record<string, true>
  pinnedProjectIds: Record<string, true>
  projectActionError: string | null
  projectContextMenuWorkspaceId: string | null
  setProjectContextMenuWorkspaceId: Dispatch<SetStateAction<string | null>>
  isArchivedOpen: boolean
  archivedPendingActionKey: string | null
  isCreating: boolean
  isCreatingIndividualTask: boolean
  isProjectExpanded: (workspaceId: string) => boolean
  conversationsForWorkspace: (workspaceId: string) => CodevalancheWorkspaceConversationSummary[] | null
  retryFailedOrganizerRead: (() => void) | null
  holdSidebarOrder: () => void
  releaseSidebarOrder: () => void
  toggleConversationListExpanded: (workspaceId: string) => void
  /** Report 5: drag / Alt+Arrow ordering of project folders and their conversations. */
  manualOrder: CodevalancheStudioSidebarManualOrder
  updateOrganizerState: (updater: (current: CodevalancheStudioSidebarOrganizerState) => CodevalancheStudioSidebarOrganizerState) => void
  handleToggleProjectPin: (workspaceId: string) => void
  openProjectRename: (workspace: CodevalancheWorkspaceSummary) => void
  handleOpenProjectInExplorer: (workspace: CodevalancheWorkspaceSummary) => Promise<void>
  handleMarkProjectChatsRead: (workspaceId: string) => Promise<void>
  handleRemoveProject?: (workspace: CodevalancheWorkspaceSummary) => Promise<boolean>
  handleProjectClick: (event: MouseEvent<HTMLAnchorElement>, workspaceId: string) => void
  handleCreateConversationLinkClick: (event: MouseEvent<HTMLAnchorElement>, workspaceId: string) => void
  handleCreateConversationPointerDown: (event: ReactPointerEvent<HTMLAnchorElement>, workspaceId: string, href: string) => void
  handleCreateIndividualTask: () => Promise<void>
  handleUnarchiveConversation: (entry: CodevalancheStudioSidebarConversationEntry) => Promise<void>
  buildCrossProjectNavigationHandler: (workspace: CodevalancheWorkspaceSummary) => (conversation: CodevalancheWorkspaceConversationSummary) => void
  renderOrganizerConversationRow: (entry: CodevalancheStudioSidebarConversationEntry, options?: { reorderable?: boolean }) => ReactElement
  resolveOrganizerProjectLabel: (workspaceId: string) => string
  resolveConversationRowTabIndex: (conversationId: string, isActive: boolean) => number
  setOrganizerRefreshNonce: Dispatch<SetStateAction<number>>
  setArchivedPendingDelete: Dispatch<SetStateAction<CodevalancheStudioSidebarConversationEntry | null>>
  setProjectPendingRemoval: (workspace: CodevalancheWorkspaceSummary | null) => void
  setProjectPendingArchive: (workspace: CodevalancheWorkspaceSummary | null) => void
  /**
   * R04: long lists mount only the rows near the viewport. The shell hands over the keyboard registry and the rows it
   * keeps mounted wherever they are (the open conversation, the Tab stop); absent, the lists still window by viewport.
   */
  rowWindow?: CodevalancheStudioSidebarRowWindowContext
  onProjectViewChange: (view: CodevalancheStudioSidebarProjectView) => void
  onSortKeyChange: (sortKey: CodevalancheStudioSidebarSortKey) => void
  onToggleArchived: () => void
}

/**
 * The project's "+" menu. Its one item is a link whose handler opens the draft
 * itself and prevents the click (after a mouse press, so the press is not
 * handled twice); Radix closes a menu only on an unprevented select, so the
 * menu closes here on every click of the item.
 */
function SidebarProjectCreateMenu({ trigger, href, label, onLinkClick, onLinkPointerDown }: {
  trigger: ReactElement
  href: string
  label: string
  onLinkClick: (event: MouseEvent<HTMLAnchorElement>) => void
  onLinkPointerDown: (event: ReactPointerEvent<HTMLAnchorElement>) => void
}) {
  const [open, setOpen] = useState(false)
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem asChild>
        <a href={href} data-testid="sidebar-project-new-conversation" onClick={(event) => { onLinkClick(event); setOpen(false) }}
          onPointerDown={onLinkPointerDown}>
          <SquarePen className="size-[var(--cv-icon)]" />
          {label}
        </a>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}

export function CodevalancheStudioSidebarListsView(input: Props) {
  const {
    composerDraftStorageSubject, conversationTransientStates, liveRunKeys, selectedConversationId, settledConversationId, isConversationSelected,
    selectedWorkspace, onNavigateConversation, onOpenConversation, onNewProject,
    organizerState, organizerConversationsStatus, organizerConversationsError, organizerTimelineEntries, organizerArchivedEntries, pinnedConversationEntries,
    organizerListsLoading, organizerListsAwaitingFirstRead = organizerListsLoading, tasksHomeConversations, taskEntryByConversationId,
    tasksSectionToggleKey, projectWorkspaces, boardProjectWorkspaces = projectWorkspaces, archivedProjects, orderedWorkspaces, visibleWorkspaces,
    hiddenWorkspaceCount, allProjectsVisible, setAllProjectsVisible, expandedConversationProjectIds, pinnedProjectIds,
    projectActionError, projectContextMenuWorkspaceId, setProjectContextMenuWorkspaceId,
    isArchivedOpen, archivedPendingActionKey, isCreatingIndividualTask,
    conversationsForWorkspace, retryFailedOrganizerRead, holdSidebarOrder, releaseSidebarOrder, toggleConversationListExpanded, manualOrder,
    handleToggleProjectPin, openProjectRename, handleOpenProjectInExplorer, handleMarkProjectChatsRead,
    handleCreateConversationLinkClick, handleCreateConversationPointerDown, handleCreateIndividualTask,
    handleUnarchiveConversation, buildCrossProjectNavigationHandler, renderOrganizerConversationRow, resolveOrganizerProjectLabel,
    resolveConversationRowTabIndex, setOrganizerRefreshNonce, setArchivedPendingDelete, setProjectPendingRemoval, setProjectPendingArchive,
    rowWindow,
  } = input
  // The selected project kept on screen after "Show more" is not part of the leading run.
  const projectsOnScreen = countCodevalancheStudioSidebarContiguousPrefix(visibleWorkspaces, orderedWorkspaces)
  const latestInput = useRef(input); latestInput.current = input
  const [tabContext, setTabContext] = useState<{ request: CodevalancheStudioTabContextRequest; workspace: CodevalancheWorkspaceSummary; conversations: CodevalancheWorkspaceConversationSummary[]; conversation: CodevalancheWorkspaceConversationSummary | null; open: boolean } | null>(null)
  const tabContextAnchor = useRef<HTMLSpanElement | null>(null), tabTaskTrigger = useRef<HTMLSpanElement | null>(null), tabRelease = useRef<(() => void) | null>(null)
  const tabContextDataReady = input.tabContextRequest?.kind === "task" ? input.tabContextReady !== false : true
  useEffect(() => {
    const request = input.tabContextRequest
    if (!request) { setTabContext(null); return }
    if (!tabContextDataReady) return
    claimCodevalancheStudioTabContextMenu(request.id)
    tabRelease.current?.(); tabRelease.current = null
    const controller = new AbortController()
    const timeout = window.setTimeout(() => { controller.abort(); showToast({ kind: "error", message: studioT("studio.failure.actionFailed") }); finishCodevalancheStudioTabContextMenu(request.id) }, 10_000)
    const resolve = async () => {
      const tab = readCodevalancheStudioProjectTabs().tabs.find(row => codevalancheStudioTabId(row) === request.tabId)
      const workspace = latestInput.current.workspaces.find(row => row.id === request.workspaceId)
      if (!tab || !workspace || workspace.ownerId !== request.ownerId || workspace.tenantId !== request.tenantId || tab.workspaceId !== request.workspaceId || (request.kind === "task" && tab.conversationId !== request.conversationId) || (tab.kind === "task") !== (request.kind === "task")) throw new CodevalancheStudioError("stale_tab")
      const cached = latestInput.current.conversationsForWorkspace(workspace.id)
      const conversations = cached && (request.kind !== "task" || cached.some(row => row.id === request.conversationId)) ? cached
        : request.kind === "project" ? await fetchWorkspaceConversationList({ workspaceId: workspace.id, signal: controller.signal }).catch(() => [])
        : await fetchWorkspaceConversationList({ workspaceId: workspace.id, signal: controller.signal })
      if (controller.signal.aborted) return
      const now = latestInput.current.workspaces.find(row => row.id === workspace.id)
      const stillOpen = readCodevalancheStudioProjectTabs().tabs.some(row => codevalancheStudioTabId(row) === request.tabId && row.workspaceId === request.workspaceId && (request.kind !== "task" || row.conversationId === request.conversationId))
      if (!now || now.ownerId !== workspace.ownerId || now.tenantId !== workspace.tenantId || !stillOpen) throw new CodevalancheStudioError("stale_scope")
      const conversation = request.kind === "task" ? conversations.find(row => row.id === request.conversationId && row.workspaceId === workspace.id && !row.deletedAt) ?? null : null
      if (request.kind === "task" && !conversation) throw new CodevalancheStudioError("missing_conversation")
      setTabContext({ request, workspace: now, conversations, conversation, open: true })
    }
    void resolve().catch(() => { if (!controller.signal.aborted) { showToast({ kind: "error", message: studioT("studio.failure.actionFailed") }); finishCodevalancheStudioTabContextMenu(request.id) } }).finally(() => clearTimeout(timeout))
    return () => { clearTimeout(timeout); controller.abort() }
  }, [input.tabContextRequest?.id, tabContextDataReady])
  // Let a menu item open its existing dialog before releasing the temporary hidden sidebar.
  function releaseTabContext(request: CodevalancheStudioTabContextRequest) {
    tabRelease.current?.()
    let frame = 0, observer: MutationObserver | null = null, cancelled = false
    const stop = () => { cancelled = true; if (frame) cancelAnimationFrame(frame); observer?.disconnect() }
    tabRelease.current = stop
    const finishWhenClear = () => {
      if (cancelled || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      stop(); tabRelease.current = null
      const focused = document.activeElement
      const restore = !focused || focused === document.body || tabContextAnchor.current?.contains(focused) || focused.closest('[role="dialog"], [role="alertdialog"]')
      finishCodevalancheStudioTabContextMenu(request.id)
      if (restore && request.origin?.isConnected) requestAnimationFrame(() => {
        const active = document.activeElement
        if ((!active || active === document.body || tabContextAnchor.current?.contains(active)) && request.origin?.isConnected) request.origin.focus({ preventScroll: true })
      })
    }
    frame = requestAnimationFrame(() => { observer = new MutationObserver(finishWhenClear); observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"] }); finishWhenClear() })
  }
  useEffect(() => () => { tabRelease.current?.(); tabRelease.current = null }, [])
  useEffect(() => {
    if (!tabContext || tabContext.request.kind !== "task" || !tabContext.open) return
    const request = tabContext.request, frame = requestAnimationFrame(() => tabTaskTrigger.current?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: request.x, clientY: request.y })))
    return () => cancelAnimationFrame(frame)
  }, [tabContext?.request.id])
  const [projectSearch, setProjectSearch] = useState("")
  const projectSearchRef = useRef<HTMLInputElement>(null)
  const matchingProjects = orderedWorkspaces.filter((project) => project.name.toLocaleLowerCase().includes(projectSearch.trim().toLocaleLowerCase()))
  const [fallbackProjectTabs, setFallbackProjectTabs] = useState<Record<string, SidebarTab>>({})
  const [fallbackTasksTab, setFallbackTasksTab] = useState<SidebarTab>("open")
  const [fallbackSections, setFallbackSections] = useState({ pinned: true, projects: true, tasks: true })
  const sections = input.sectionExpanded ?? fallbackSections
  const setSections = input.setSectionExpanded ?? setFallbackSections
  const toggleSection = (section: keyof typeof sections) => setSections((current) => ({ ...current, [section]: !current[section] }))
  const projectTabs = input.projectTabs ?? fallbackProjectTabs
  const setProjectTabs = input.setProjectTabs ?? setFallbackProjectTabs
  const tasksTab = input.tasksTab ?? fallbackTasksTab
  const setTasksTab = input.setTasksTab ?? setFallbackTasksTab
  const attention = input.attention ?? EMPTY_ATTENTION
  const closedKeys = input.closedKeys ?? EMPTY_KEYS
  // Per project: show only the cards that wait on you (the yellow count was clicked).
  const [needsOnly, setNeedsOnly] = useState<Record<string, true>>({})
  const focusedProject = input.focusedProject ?? null
  const focusedAgents = useCodevalancheStudioProjectSidebarAgents(focusedProject)
  const focusedSelection = useCodevalancheStudioProjectSidebarSelectionState(focusedProject?.id ?? "")
  const { view: focusedView, setView: setFocusedView } = useCodevalancheStudioProjectSidebarView(focusedProject?.id ?? (input.focusedTasks ? "individual-tasks" : ""))
  // One flat list is newest first by itself, for tasks as for projects: that is what the menu shows as chosen.
  const { options: focusOptions, update: updateFocusOptions } = useFocusOptions(focusedProject?.id ?? "individual-tasks", focusedProject || focusedView === "flat" ? "created" : "updated")
  const cardEnvironment = useCodevalancheStudioSidebarCardEnvironment()
  const decisionsHeader = useCodevalancheStudioDecisionsHeader(focusedProject?.id ?? "")
  const [openDecisionsAt, setOpenDecisionsAt] = useState<HTMLDivElement | null>(null)
  const decisionsOpen = !!decisionsHeader && openDecisionsAt === decisionsHeader
  const decisions = useCodevalancheStudioSidebarDecisions({ project: focusedProject, rows: focusedProject ? conversationsForWorkspace(focusedProject.id) : null,
    sort: sortFocusConversations, options: focusOptions, active: decisionsOpen })
  // Maintainer, 2 Nov: with the new bar Home lists names only; what a project holds shows once inside it.
  const homeClean = !!input.newBarEnabled && !focusedProject && !input.focusedTasks
  // The sidebar reads only the projects it shows; every tile counts its conversations.
  const boardProjectIds = input.homeBoard === "projects" || input.homeBoard === "open" ? projectWorkspaces.map((workspace) => workspace.id).join(" ") : ""
  const { loadWorkspaceConversations } = input
  useEffect(() => {
    if (boardProjectIds) loadWorkspaceConversations?.(boardProjectIds.split(" "))
  }, [boardProjectIds, loadWorkspaceConversations])
  const nowMs = useMemo(() => Date.now(), [organizerTimelineEntries])

  function conversationFacts(workspaceId: string, conversation: CodevalancheWorkspaceConversationSummary): SidebarCardFacts {
    const run = resolveCodevalancheStudioSidebarRowRunState({ workspaceId, conversationId: conversation.id,
      isSelectedWorkspace: workspaceId === selectedWorkspace.id, transientStates: conversationTransientStates, liveRunKeys })
    const agent = workspaceId === focusedProject?.id ? focusedAgents.get(conversation.id) : null
    const closed = closedKeys.has(sidebarClosedKey(workspaceId, conversation.id)) || isProjectSidebarAgentClosed(agent)
    return {
      closed,
      signal: closed ? null : deriveSidebarConversationSignal({ isRunning: run.isRunning, isAwaitingApproval: run.isAwaitingApproval,
        attention: attention.get(codevalancheStudioSidebarLiveRunKey(workspaceId, conversation.id)) ?? null }),
      unread: isWorkspaceConversationUnread(conversation),
      updatedAt: conversation.updatedAt,
    }
  }
  function goalFacts(workspace: CodevalancheWorkspaceSummary): SidebarCardFacts | null {
    const summary = workspace.coordinatorSummary, id = summary?.coordinatorConversationId
    if (!summary || !id) return null // A closed mission waits in Closed, where it can be reopened.
    return { closed: closedKeys.has(sidebarClosedKey(workspace.id, id)) || !!summary.finishedAt || isCodevalancheStudioMissionClosed(summary), signal: deriveSidebarGoalSignal(summary), unread: false, updatedAt: summary.lastActivityAt }
  }
  const isCoordinatorEntry = (entry: CodevalancheStudioSidebarConversationEntry) =>
    !!entry.conversation.coordinatorIntent || entry.conversation.id === entry.workspace.coordinatorSummary?.coordinatorConversationId
  const entryFacts = (entry: CodevalancheStudioSidebarConversationEntry) =>
    isCoordinatorEntry(entry) ? goalFacts(entry.workspace) ?? conversationFacts(entry.workspace.id, entry.conversation)
      : conversationFacts(entry.workspace.id, entry.conversation)
  const inTab = (tab: SidebarTab, facts: SidebarCardFacts | null) => !!facts && isSidebarCardInTab(tab, facts, nowMs)

  // Every card the person can reach, once: pinned ones in Pinned, the rest in their project or in No project.
  const universe = (() => {
    const cards: { workspaceId: string; facts: SidebarCardFacts }[] = []
    for (const entry of pinnedConversationEntries) cards.push({ workspaceId: entry.workspace.id, facts: entryFacts(entry) })
    for (const workspace of projectWorkspaces) {
      const goal = goalFacts(workspace)
      const goalPinned = !!input.coordinatorConversationFor?.(workspace.id)?.pinned
      if (goal && !goalPinned) cards.push({ workspaceId: workspace.id, facts: goal })
      for (const conversation of (conversationsForWorkspace(workspace.id) ?? []).filter((row) => !row.pinned)) {
        cards.push({ workspaceId: workspace.id, facts: conversationFacts(workspace.id, conversation) })
      }
    }
    for (const entry of taskEntryByConversationId.values()) cards.push({ workspaceId: TASKS_SECTION_ID, facts: conversationFacts(entry.workspace.id, entry.conversation) })
    return cards
  })() // Each render: it reads live run state, which changes without new props.
  const needsYouCount = (workspaceId: string) => universe.filter((card) => card.workspaceId === workspaceId && !card.facts.closed && sidebarCardNeedsYou(card.facts.signal)).length

  const renderCardList = function <T,>(listKey: string, items: T[], getKey: (item: T) => string, getRowId: (item: T) => string,
    renderRow: (item: T, index: number) => ReactElement | null, keepKeys: string[] = [], disableWindowing = false) {
    // Project folders share one viewport. An explicit threshold measures two adjacent
    // rows per folder before overscan, instead of mounting a full viewport in every folder.
    const threshold = listKey.startsWith("project:") ? SIDEBAR_ROW_WINDOW_THRESHOLD : undefined
    return <div className="cv-sb-cards">
      <CodevalancheStudioSidebarWindowedRows threshold={threshold} listKey={listKey} items={items} getKey={getKey} getRowId={getRowId} rowWindow={rowWindow}
        keepKeys={keepKeys} renderRow={renderRow} className="space-y-2" disableWindowing={disableWindowing} />
    </div>
  }
  const renderGoal = (workspace: CodevalancheWorkspaceSummary) => {
    const coordinatorConversationId = workspace.coordinatorSummary?.coordinatorConversationId
    if (!coordinatorConversationId) return null
    return <Suspense fallback={<div className="cv-sbc" aria-hidden="true" />}>
      <ProjectCoordinatorRow workspace={workspace} selected={isConversationSelected(workspace.id, coordinatorConversationId)}
        conversation={input.coordinatorConversationFor?.(workspace.id) ?? null}
        displayModel={input.coordinatorDisplayModel?.workspaceId === workspace.id ? input.coordinatorDisplayModel : undefined}
        onOpenModel={() => { input.onOpenCoordinatorConversation(workspace, coordinatorConversationId)
          focusCodevalancheStudioCoordinatorModelPicker(workspace.id, coordinatorConversationId) }}
        onOpen={(conversationId, requestEventRef) => input.onOpenCoordinatorConversation(workspace, conversationId, requestEventRef)} />
    </Suspense>
  }
  const renderProjectConversation = (workspace: CodevalancheWorkspaceSummary, conversation: CodevalancheWorkspaceConversationSummary,
    conversations: CodevalancheWorkspaceConversationSummary[], reorderable: boolean, homeRow = false, sideChatSource: CodevalancheWorkspaceConversationSummary | null = null, boardCard = false) => {
    const isSettledProject = workspace.id === selectedWorkspace.id
    const coordinatorId = workspace.coordinatorSummary?.coordinatorConversationId
    const openInProject = input.focusedProject?.id === workspace.id && !!coordinatorId && conversation.id !== coordinatorId
      && !conversation.archived && !!input.onOpenProjectTask
    return <ConversationRow
      conversation={conversation}
      homeRow={homeRow}
      boardCard={boardCard}
      favoriteMode={!!input.newBarEnabled && (!projectWorkspaces.some((candidate) => candidate.id === workspace.id) || homeRow && isCoordinatorEntry({ workspace, conversation }))}
      reorderable={reorderable}
      rovingTabIndex={resolveConversationRowTabIndex(conversation.id, isConversationSelected(workspace.id, conversation.id))}
      isActive={isConversationSelected(workspace.id, conversation.id)}
      isRouteActive={isSettledProject && conversation.id === settledConversationId}
      {...resolveCodevalancheStudioSidebarRowRunState({
        workspaceId: workspace.id, conversationId: conversation.id, isSelectedWorkspace: isSettledProject,
        transientStates: conversationTransientStates, liveRunKeys,
      })}
      workspaceId={workspace.id}
      workspace={workspace}
      conversations={conversations}
      composerDraftStorageSubject={composerDraftStorageSubject}
      onNavigateConversation={openInProject ? () => {} : isSettledProject ? onNavigateConversation : buildCrossProjectNavigationHandler(workspace)}
      onOpenConversation={openInProject ? target => input.onOpenProjectTask!({ workspaceId: workspace.id, coordinatorConversationId: coordinatorId!, conversation: target }) : isSettledProject ? onOpenConversation : undefined} sideChatSource={sideChatSource}
    />
  }
  const renderProjectOptions = (workspace: CodevalancheWorkspaceSummary, boardMenu?: { open: boolean; onOpenChange: (open: boolean) => void; rows?: CodevalancheWorkspaceConversationSummary[] }) => {
    return <ProjectOptionsMenu
      workspace={workspace}
      pinned={pinnedProjectIds[workspace.id] === true}
      favoriteMode={input.newBarEnabled}
      triggerClassName="h-6 w-6 rounded-[var(--cv-radius-control)]"
      triggerIconClassName="size-[var(--cv-icon)]"
      open={boardMenu ? boardMenu.open : projectContextMenuWorkspaceId === workspace.id}
      onOpenChange={boardMenu ? boardMenu.onOpenChange : (open) => setProjectContextMenuWorkspaceId(open ? workspace.id : null)}
      onTogglePin={() => handleToggleProjectPin(workspace.id)}
      onOpenInExplorer={() => void handleOpenProjectInExplorer(workspace)}
      onRename={() => openProjectRename(workspace)}
      onMarkAllRead={() => void handleMarkProjectChatsRead(workspace.id)}
      onArchiveChats={() => setProjectPendingArchive(workspace)}
      onRemove={() => setProjectPendingRemoval(workspace)}
      onDelete={input.handleRemoveProject ? () => input.handleRemoveProject!(workspace) : undefined}
    />
  }
  const tabContextPortal = tabContext && typeof document !== "undefined" ? createPortal(
    <span ref={tabContextAnchor} aria-hidden="true" style={{ position: "fixed", left: tabContext.request.x, top: tabContext.request.y, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}>
      {tabContext.request.kind === "project" ? renderProjectOptions(tabContext.workspace, { open: tabContext.open, rows: tabContext.conversations, onOpenChange: open => {
        setTabContext(current => current?.request.id === tabContext.request.id ? { ...current, open } : current)
        if (!open) releaseTabContext(tabContext.request)
      } }) : tabContext.conversation ? <ContextMenu.Root onOpenChange={open => {
        if (!open) { setTabContext(current => current?.request.id === tabContext.request.id ? { ...current, open: false } : current); releaseTabContext(tabContext.request) }
      }}><ContextMenu.Trigger asChild><span ref={tabTaskTrigger} style={{ display: "block", width: 1, height: 1 }} /></ContextMenu.Trigger>
        <CodevalancheConversationOptionsContextMenu workspaceId={tabContext.workspace.id} workspace={tabContext.workspace} conversations={tabContext.conversations}
          conversation={tabContext.conversation} isActive={isConversationSelected(tabContext.workspace.id, tabContext.conversation.id)} favoriteMode
          stillWorking={!tabContext.conversation.archived && (run => run.isRunning || run.isAwaitingApproval)(resolveCodevalancheStudioSidebarRowRunState({ workspaceId: tabContext.workspace.id, conversationId: tabContext.conversation.id,
            isSelectedWorkspace: tabContext.workspace.id === selectedWorkspace.id, transientStates: conversationTransientStates, liveRunKeys }))}
          closedToggle={!tabContext.conversation.archived && input.tabContextWritable !== false && input.onTabContextToggleClosed ? { closed: closedKeys?.has(sidebarClosedKey(tabContext.workspace.id, tabContext.conversation.id)) ?? false,
            onToggle: () => input.onTabContextToggleClosed?.(tabContext.workspace.id, tabContext.conversation!.id) } : undefined} />
      </ContextMenu.Root> : null}
    </span>, document.body) : null
  const renderProjectCreate = (workspace: CodevalancheWorkspaceSummary, trigger: ReactElement) => {
    // projectScoped=1: the project is already chosen, so the composer hides its project selector.
    const newConversationHref = `${buildStudioConversationHref(workspace.id, DRAFT_WORKSPACE_CONVERSATION_ID)}&projectScoped=1`
    return <SidebarProjectCreateMenu trigger={trigger} href={newConversationHref}
      label={sidebarT("studio.coordinator.sidebar.newConversationIn", { name: workspace.name })}
      onLinkClick={(event) => handleCreateConversationLinkClick(event, workspace.id)}
      onLinkPointerDown={(event) => handleCreateConversationPointerDown(event, workspace.id, newConversationHref)} />
  }
  const showMoreButton = (testId: string, hiddenCount: number, expanded: boolean, onToggle: () => void) =>
    <Button variant="native" size="unstyled" type="button" onClick={onToggle} data-testid={testId} aria-expanded={expanded}
      className={cn("cv-sb-more", PLATFORM_TRANSITION_COLORS_CLASS, PLATFORM_FOCUS_RING_INSET_CLASS)}>
      <span className="truncate">{hiddenCount > 0 ? formatCodevalancheStudioShowMore(hiddenCount) : studioT("studio.core.showLess")}</span>
    </Button>

  const visiblePinned = pinnedConversationEntries
  const visibleTaskConversations = tasksHomeConversations.filter((conversation) => {
    const entry = taskEntryByConversationId.get(conversation.id)
    return !!entry && inTab(tasksTab, conversationFacts(entry.workspace.id, conversation))
  })
  const visibleTaskList = buildCodevalancheStudioSidebarConversationList({ conversations: visibleTaskConversations,
    expanded: expandedConversationProjectIds[tasksSectionToggleKey] === true, activeConversationId: selectedConversationId })
  const timelineEntries = organizerTimelineEntries

  if (focusedProject) {
    const workspace = focusedProject
    const rows = conversationsForWorkspace(workspace.id)
    const coordinatorId = workspace.coordinatorSummary?.coordinatorConversationId
    const allCards = (rows ?? []).filter((conversation) => conversation.id !== coordinatorId && !conversation.coordinatorIntent)
    const conversations = sortFocusConversations(allCards, focusOptions)
    const pinnedHere = conversations.filter((conversation) => conversation.pinned); const nestedHere = nestCodevalancheStudioSideChatsUnderSources(conversations.filter((conversation) => !conversation.pinned)) // Side chats list under their source (owner, 2 Nov 2026).
    // One list, in the Overview's groups; what the person closed waits behind "Closed N" (SPEC-BARA-STANGA).
    const cardSources = new Map<string, CodevalancheStudioProjectCardSource>()
    const describeCard = (conversation: CodevalancheWorkspaceConversationSummary): ProjectSidebarListCard => {
      const facts = conversationFacts(workspace.id, conversation), agent = focusedAgents.get(conversation.id) ?? null
      const ownRunFailed = conversation.lastRunFailed === true
      cardSources.set(conversation.id, { status: projectSidebarStatusOf({ signal: facts.signal, agent, ownRunFailed }), closed: facts.closed, agent: !!agent, fast: agent?.fast ?? false, worktreePath: agent?.worktreePath ?? null, stoppedWithCoordinator: agent?.stoppedWithCoordinator === true, verifierOf: agent?.verifierOf ?? null, task: agent ?? null })
      return { item: conversation.id, createdAt: conversation.createdAt ?? null, closed: facts.closed, group: projectSidebarGroupOf({ signal: facts.signal, agent, ownRunFailed }),
        render: () => renderProjectConversation(workspace, conversation, rows ?? [], false, false, nestedHere.sourceOf.get(conversation.id) ?? null) }
    }
    const listCards = nestedHere.rows.map(describeCard)
    const pinnedCards = pinnedHere.map(describeCard)
    // SNOOZE-24n: as on Tasks, a pinned card that is closed or snoozed waits under Closed, not under Pinned.
    const openPinnedCards = pinnedCards.filter((card) => !card.closed)
    const openCount = listCards.filter((card) => !card.closed).length + openPinnedCards.length
    // SPEC-DECISIONS §1 (Maintainer, 14 Nov 2026): the Coordinator's card leaves the left bar for good; the way back is
    // "Coordinator", first in the task pane's conversation list, and the Coordinator's rows in DECISIONS.
    const newConversationHref = `${buildStudioConversationHref(workspace.id, DRAFT_WORKSPACE_CONVERSATION_ID)}&projectScoped=1`
    const projectHeading = <div className="cv-sb-focus-head" data-testid="sidebar-focus-head">
        <SidebarProjectIconButton key={workspace.id} workspace={workspace} />
        <DropdownMenu onOpenChange={(open) => { if (!open) setProjectSearch(""); else if (orderedWorkspaces.length > 5) requestAnimationFrame(() => projectSearchRef.current?.focus()) }}>
          <DropdownMenuTrigger asChild>
            <Button variant="native" size="unstyled" type="button" className={cn("cv-sb-focus-project-switcher", PLATFORM_FOCUS_RING_INSET_CLASS)}
              title={workspace.name} data-testid="sidebar-focus-project-switcher">
              <span className="cv-sb-focus-name">{workspace.name}</span><ChevronDown className="cv-sb-focus-project-chevron" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="cv-sb-project-menu">
            {orderedWorkspaces.length > 5 ? <div className="cv-sb-project-menu-search">
              <Search aria-hidden="true" />
              <Input ref={projectSearchRef} variant="bare" value={projectSearch} onChange={(event) => setProjectSearch(event.target.value)}
                aria-label={studioT("studio.core.searchProjects")} placeholder={studioT("studio.boards.searchProjects")}
                onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.closest('[role="menu"]')?.querySelector<HTMLElement>('[role="menuitem"]')?.focus() } else if (event.key !== "Escape") event.stopPropagation() }} />
            </div> : null}
            <div className="cv-sb-project-menu-list">
            {matchingProjects.map((project) => <DropdownMenuItem key={project.id} onSelect={() => {
              if (project.id !== workspace.id) input.onOpenProject?.(project.id)
            }}>
              <CodevalancheStudioProjectIcon workspaceId={project.id} fallbackName={project.name} size={20} />
              <span className="truncate">{project.name}</span>
            </DropdownMenuItem>)}
            {matchingProjects.length === 0 ? <EmptyState variant="inline" as="div" className="cv-sb-project-menu-empty" message={studioT("studio.boards.noProjects")} /> : null}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="cv-sb-project-head-actions" data-testid="sidebar-project-head-actions">
          {renderProjectOptions(workspace)}
        </div>
    </div>
    return <>{tabContextPortal}<div className="cv-sb min-h-0 flex-1 overflow-y-auto" data-testid="sidebar-project-focus" data-workspace-id={workspace.id} data-show-metadata={focusOptions.metadata}
      onPointerEnter={holdSidebarOrder} onPointerMove={holdSidebarOrder} onPointerLeave={releaseSidebarOrder}>
      <CodevalancheStudioSidebarProject key={workspace.id}
        projectHeading={projectHeading}
        taskActions={<>
          <CodevalancheStudioSidebarFocusOptions options={focusOptions} update={updateFocusOptions} defaultSort="created" view={{ value: focusedView, onChange: setFocusedView }} />
          <Button variant="native" size="unstyled" type="button" className={cn("cv-sb-focus-icon", PLATFORM_FOCUS_RING_INSET_CLASS)} data-testid="sidebar-focus-search"
            aria-label={studioT("studio.boards.searchProject")} title={studioT("studio.boards.searchProject")} onClick={() => input.onSearchProject?.(workspace.id)}><Search aria-hidden="true" /></Button>
          <a href={newConversationHref} className={cn("cv-sb-focus-icon", PLATFORM_FOCUS_RING_INSET_CLASS)} data-testid="sidebar-focus-new-task"
            aria-label={sidebarT("studio.coordinator.sidebar.newConversationIn", { name: workspace.name })} title={sidebarT("studio.coordinator.sidebar.newConversationIn", { name: workspace.name })}
            onClick={(event) => handleCreateConversationLinkClick(event, workspace.id)} onPointerDown={(event) => handleCreateConversationPointerDown(event, workspace.id, newConversationHref)}><Plus aria-hidden="true" /></a>
        </>}
        pinned={openPinnedCards.length ? <CodevalancheStudioProjectCardContext.Provider value={cardSources}>
          <CodevalancheStudioSidebarFocusSection groupHeader testId="sidebar-focus-pinned" label={studioT("studio.core.pinnedConversations")}>
            {renderCardList(`focus-pinned:${workspace.id}`, openPinnedCards, (card) => card.item, (card) => card.item,
              (card) => <div key={card.item}>{card.render()}</div>)}
          </CodevalancheStudioSidebarFocusSection>
        </CodevalancheStudioProjectCardContext.Provider> : null}
        tasksCount={rows ? formatCodevalancheStudioNumber(openCount) : undefined}
        tasks={<>
        <CodevalancheStudioProjectSidebarSelectionProvider value={focusedSelection}><CodevalancheStudioProjectCardContext.Provider value={cardSources}><CodevalancheStudioProjectSidebarList workspaceId={workspace.id} cards={[...listCards, ...pinnedCards.filter((card) => card.closed)]} view={focusedView} sort={focusOptions}
          failed={rows === null && retryFailedOrganizerRead !== null} onRetry={retryFailedOrganizerRead ?? undefined}
          loading={rows === null ? <CodevalancheConversationListSkeleton label={studioT("studio.core.loadingProjectChats")} rows={3}
            testId="sidebar-project-conversations-skeleton" className="px-3 py-1" /> : null}
          emptyMessage={studioT(coordinatorId ? "studio.projectSettings.window.barEmpty" : "studio.projectSettings.window.barEmptyNoCoordinator")} /></CodevalancheStudioProjectCardContext.Provider></CodevalancheStudioProjectSidebarSelectionProvider>
        </>} />
      {projectActionError ? <p className="mt-3 px-3 text-platform-caption text-[var(--cv-fg-muted)]">{projectActionError}</p> : null}
      <CodevalancheStudioProjectSidebarSelectionBar selection={focusedSelection}
        onClose={cardEnvironment.setClosed ? ids => { for (const id of ids) { cardEnvironment.setClosed?.(workspace.id, id, true); void tellCoordinatorOwnerAction({ workspaceId: workspace.id, agent: focusedAgents.get(id), what: "closed" }) } } : undefined} />
    </div>
    {decisionsHeader ? <CodevalancheStudioDecisionsPopover anchor={decisionsHeader} count={decisions.view.count} open={decisionsOpen}
      onOpenChange={open => setOpenDecisionsAt(open ? decisionsHeader : null)}>
      <CodevalancheStudioSidebarProjectDecisions workspace={workspace} rows={rows} coordinatorId={coordinatorId ?? null} coordinator={input.coordinatorConversationFor?.(workspace.id) ?? null}
        decisions={decisions} otherProjects={orderedWorkspaces} onOpenProjectTask={input.onOpenProjectTask} onOpenCoordinatorConversation={input.onOpenCoordinatorConversation} onOpenProject={input.onOpenProject} />
    </CodevalancheStudioDecisionsPopover> : null}</>
  }
  if (input.focusedTasks) {
    return <>{tabContextPortal}<CodevalancheStudioIndividualTasksSidebar entries={[...pinnedConversationEntries.filter(entry => input.taskWorkspaceIds?.has(entry.workspace.id)), ...taskEntryByConversationId.values()]}
      factsOf={entryFacts} view={focusedView} onViewChange={setFocusedView} onNew={() => void handleCreateIndividualTask()} onSearch={() => input.onSearchTasks?.()} options={focusOptions} updateOptions={updateFocusOptions}
      onPointerEnter={holdSidebarOrder} onPointerMove={holdSidebarOrder} onPointerLeave={releaseSidebarOrder}
      renderRow={entry => renderProjectConversation(entry.workspace, entry.conversation, tasksHomeConversations, false)} />{projectActionError ? <p role="alert" data-testid="sidebar-tasks-error" className="mt-3 px-3 text-platform-caption text-[var(--cv-fg-muted)]">{projectActionError}</p> : null}</>
  }
  const openFromHome = (workspaceId: string) => {
    if (workspaceId === selectedWorkspace.id) openCodevalancheStudioBoardProject(workspaceId)
    input.onOpenProject?.(workspaceId)
  }
  const openCard = (workspace: CodevalancheWorkspaceSummary, conversationId: string) => () => {
    if (isConversationSelected(workspace.id, conversationId)) {
      closeCodevalancheStudioHomeBoard()
      if (projectWorkspaces.some((candidate) => candidate.id === workspace.id)) openCodevalancheStudioBoardProject(workspace.id)
    } else input.onOpenCoordinatorConversation(workspace, conversationId)
  }
  // Maintainer, 2 Nov: Home has favorites, not pins. The same two flags: a project's, and a task of no project's.
  const favoriteProjects = homeClean && !input.projectFavoritesInRail ? orderedWorkspaces.filter((workspace) => pinnedProjectIds[workspace.id] === true) : []
  const favoriteTasks = homeClean ? pinnedConversationEntries.filter((entry) => !projectWorkspaces.some((workspace) => workspace.id === entry.workspace.id) || isCoordinatorEntry(entry)) : []
  const allTaskEntries = [...favoriteTasks.filter((entry) => !projectWorkspaces.some((workspace) => workspace.id === entry.workspace.id)), ...taskEntryByConversationId.values()]
  const renderHomeProject = (workspace: CodevalancheWorkspaceSummary, projectIndex: number, status: CodevalancheStudioProjectTabStatus) => <CodevalancheStudioSidebarHomeProjectRow
    key={workspace.id} workspace={workspace} status={status} homeDirectory={input.homeDirectory} onOpen={() => openFromHome(workspace.id)}
    onContextMenu={() => setProjectContextMenuWorkspaceId(workspace.id)} onReorderKey={(event) => manualOrder.projectKeyDown(event, workspace.id)}
    favorite={pinnedProjectIds[workspace.id] === true} onToggleFavorite={() => handleToggleProjectPin(workspace.id)}
    pointerProps={projectIndex < projectsOnScreen ? manualOrder.projectPointerProps(workspace.id) : {}}
    dragging={manualOrder.drag?.kind === "project" && manualOrder.drag.id === workspace.id}
    dropPosition={manualOrder.dropTarget?.kind === "project" && manualOrder.dropTarget.id === workspace.id ? manualOrder.dropTarget.position : null}
    options={renderProjectOptions(workspace)} renderCreate={(trigger) => renderProjectCreate(workspace, trigger)} />

  return (
    <div
        data-sidebar-reorder-scope=""
        {...manualOrder.pointerScopeProps}
        // Rows show their normal cursor at rest; the grabbing hand appears only
        // while a row is being dragged (there is no grip to advertise the drag).
        className={cn("cv-sb min-h-0 flex-1 overflow-y-auto", manualOrder.drag ? "cursor-grabbing [&_*]:cursor-grabbing" : "")}
        onPointerEnter={holdSidebarOrder}
        onPointerMove={(event) => { holdSidebarOrder(); manualOrder.pointerScopeProps.onPointerMove(event) }}
        onPointerLeave={releaseSidebarOrder}
        onPointerCancel={() => { releaseSidebarOrder(); manualOrder.pointerScopeProps.onPointerCancel() }}
        // Opening the conversation already selected changes no selection, and it must still leave Home for its project.
        onClickCapture={input.newBarEnabled ? (event) => {
          const card = event.target instanceof Element ? event.target.closest("a[href], [data-sidebar-card]") : null
          if (!card) return
          closeCodevalancheStudioHomeBoard()
          const isSelectedCard = card.getAttribute("data-codevalanche-sidebar-row") === selectedConversationId
            || card.closest("[data-workspace-id]")?.getAttribute("data-workspace-id") === selectedWorkspace.id
          if (isSelectedCard && projectWorkspaces.some((workspace) => workspace.id === selectedWorkspace.id)) openCodevalancheStudioBoardProject(selectedWorkspace.id)
        } : undefined}
      >
        {tabContextPortal}
        {input.homeBoard === "projects" ? <CodevalancheStudioProjectsBoard
          projects={boardProjectWorkspaces.map((workspace) => {
            const rows = conversationsForWorkspace(workspace.id)
            return { id: workspace.id, name: workspace.name, favorite: pinnedProjectIds[workspace.id] === true, conversationCount: rows?.length ?? null,
              lastActivityAt: latestCodevalancheStudioBoardActivity([...(rows ?? []).map((row) => row.updatedAt), workspace.coordinatorSummary?.lastActivityAt, workspace.updatedAt]),
              coordinatorSummary: workspace.coordinatorSummary,
              coordinator: !!workspace.coordinatorSummary?.coordinatorConversationId && workspace.coordinatorSummary.lifecycle === "active",
              folderMissing: !!workspace.folderProblem,
              archived: !!archivedProjects && workspace.id in archivedProjects }
          })}
          onOpen={openFromHome}
          projectOptions={(id, open, onOpenChange) => { const workspace = boardProjectWorkspaces.find(item => item.id === id); return workspace ? renderProjectOptions(workspace, { open, onOpenChange }) : null }}
          onToggleFavorite={handleToggleProjectPin} onNewProject={onNewProject} /> : null}
        {input.homeBoard === "open" ? <CodevalancheStudioOpenBoard onNewProject={onNewProject} onNewTask={() => void handleCreateIndividualTask()} items={buildCodevalancheStudioOpenBoardEntries({ projects: projectWorkspaces, tasks: allTaskEntries,
          rowsFor: conversationsForWorkspace, openProject: openFromHome, openCard })} /> : null}
        {input.homeBoard === "conversations" ? <CodevalancheStudioConversationsBoard onNew={() => void handleCreateIndividualTask()} creating={isCreatingIndividualTask} error={projectActionError}
          onOpenArchived={() => { closeCodevalancheStudioHomeBoard(); leaveCodevalancheStudioBoardProject(); if (!isArchivedOpen) input.onToggleArchived() }} conversations={allTaskEntries
          // An empty "New task" is not listed: "+" opens it. One holding words not sent yet stays.
          .filter(({ workspace, conversation }) => !conversation.coordinatorIntent && (!isCodevalancheStudioUnusedTask(conversation)
            || !!readStoredComposerDraftState(composerDraftStorageSubject, workspace.id, conversation.id, "")?.body.trim()))
          .map((entry) => {
            const facts = conversationFacts(entry.workspace.id, entry.conversation)
            // SNOOZE-24n: only a real request; an unread reply is not one, and a closed card has no signal.
            const waiting = sidebarCardNeedsYou(facts.signal), working = facts.signal?.kind === "working" || facts.signal?.kind === "progress"
            return { key: `${entry.workspace.id}:${entry.conversation.id}`, title: entry.conversation.title, updatedAt: entry.conversation.updatedAt, waiting, working,
              searchText: `${entry.conversation.lastReplyRecap ?? ""} ${entry.conversation.modelId ?? ""}`,
              card: renderProjectConversation(entry.workspace, entry.conversation, tasksHomeConversations, false, false, null, true) }
          })} /> : null}
        {isArchivedOpen ? null : <CodevalancheStudioHomeFavorites projects={favoriteProjects} tasks={favoriteTasks.map((entry) => ({ key: `${entry.workspace.id}:${entry.conversation.id}`,
          row: renderProjectConversation(entry.workspace, entry.conversation, favoriteTasks.map((row) => row.conversation), false, true) }))}
          renderProject={(workspace, status) => renderHomeProject(workspace, projectsOnScreen, status)} />}
        {!isArchivedOpen && !input.newBarEnabled && visiblePinned.length > 0 ? (
          <section className="cv-sb-section" data-testid="sidebar-pinned-conversations" aria-labelledby="sidebar-pinned-conversations-title">
            <div className="cv-sb-head">
              <Button variant="native" size="unstyled" id="sidebar-pinned-conversations-title" type="button" className="cv-sb-section-toggle cv-sb-section-toggle--category" aria-expanded={sections.pinned} onClick={() => toggleSection("pinned")} data-testid="sidebar-pinned-toggle">
                <span>{studioT("studio.core.pinnedConversations")}</span><ChevronDown aria-hidden="true" />
              </Button>
            </div>
            <div className="cv-sb-project-content" data-expanded={sections.pinned} aria-hidden={sections.pinned ? undefined : true} inert={!sections.pinned}>
              <div className="cv-sb-project-content-inner">
            {renderCardList("pinned", visiblePinned,
              (entry) => buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id),
              (entry) => entry.conversation.id,
              (entry) => {
                const key = buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id)
                return <div key={key} data-sidebar-reorder-row="" {...manualOrder.pinnedPointerProps(key)}
                  onKeyDown={(event) => manualOrder.pinnedKeyDown(event, key)}
                  className={cn("relative", manualOrder.drag?.kind === "pinned" && manualOrder.drag.id === key ? "opacity-50" : "")}
                >
                  {manualOrder.dropTarget?.kind === "pinned" && manualOrder.dropTarget.id === key
                    ? <CodevalancheStudioSidebarDropIndicator position={manualOrder.dropTarget.position} /> : null}
                  {isCoordinatorEntry(entry) && entry.workspace.coordinatorSummary?.coordinatorConversationId ? renderGoal(entry.workspace)
                    : renderOrganizerConversationRow(entry, { reorderable: true })}
                </div>
              },
              // A row being dragged stays mounted wherever the window is (its pointer capture lives on it).
              manualOrder.drag?.kind === "pinned" ? [manualOrder.drag.id] : [],
              // Goal cards have content-driven height; the uniform-row virtualizer cannot safely estimate their spacers.
              visiblePinned.some((entry) => isCoordinatorEntry(entry) && !!entry.workspace.coordinatorSummary?.coordinatorConversationId))}
              </div>
            </div>
          </section>
        ) : null}
        {/* Maintainer, 30 Oct: one header for the project list. Filter & sort sit left of "+" and show on hover;
            an open archive says so and keeps its close. Maintainer, 2 Nov: Home's left column is Favorites; the rest lives on the boards. */}
        {homeClean && !isArchivedOpen ? null : <div
          data-testid="sidebar-projects-header"
          className="group/projects-header mt-6 flex h-8 min-w-0 select-none items-center gap-1 px-3 first:mt-0"
        >
          <div className="flex h-8 min-w-0 flex-1 items-center text-platform-caption font-semibold text-[var(--cv-fg-muted)]">
            {isArchivedOpen ? studioT("studio.core.archivedChats") : <Button variant="native" size="unstyled" type="button" className="cv-sb-section-toggle" aria-expanded={sections.projects} onClick={() => toggleSection("projects")} data-testid="sidebar-projects-toggle"><span>{studioT("studio.core.projectsTitlecase")}</span><ChevronDown aria-hidden="true" /></Button>}
          </div>
          {isArchivedOpen ? (
            <Button variant="native" size="unstyled" type="button" data-testid="sidebar-archived-close"
              aria-label={studioT("studio.core.closeArchivedChats")} title={studioT("studio.core.closeArchivedChats")}
              onClick={input.onToggleArchived} className={cn(ORGANIZER_ICON_BUTTON_CLASS, "-me-1")}>
              <X className="size-[var(--cv-icon)]" />
            </Button>
          ) : (
            <div className="-me-1 flex items-center gap-1">
              <div className="flex items-center opacity-0 transition-opacity group-hover/projects-header:opacity-100 group-focus-within/projects-header:opacity-100 has-[[data-state=open]]:opacity-100">
                <CodevalancheStudioSidebarFilterMenu
                  view={organizerState.projectView}
                  sortKey={organizerState.sortKey}
                  onViewChange={input.onProjectViewChange}
                  onSortKeyChange={input.onSortKeyChange}
                  onToggleArchived={input.onToggleArchived}
                />
              </div>
              {onNewProject ? (
                <Button variant="native" size="unstyled"
                  type="button"
                  data-testid="sidebar-projects-add"
                  onClick={onNewProject}
                  aria-label={studioT("studio.core.newProject")}
                  title={studioT("studio.core.newProject")}
                  className={ORGANIZER_ICON_BUTTON_CLASS}
                >
                  <Plus className="size-[var(--cv-icon)]" />
                </Button>
              ) : null}
            </div>
          )}
        </div>}
        {isArchivedOpen ? (
          <CodevalancheStudioSidebarArchivedView
            status={organizerConversationsStatus === "error" ? "error" : organizerListsLoading ? "loading" : "ready"}
            errorMessage={organizerConversationsError}
            entries={organizerArchivedEntries}
            resolveProjectLabel={resolveOrganizerProjectLabel}
            pendingConversationKey={archivedPendingActionKey}
            onUnarchive={(entry) => void handleUnarchiveConversation(entry)}
            onRequestDelete={setArchivedPendingDelete}
            onRetry={() => setOrganizerRefreshNonce((nonce) => nonce + 1)}
          />
        ) : homeClean ? <CodevalancheGuestAdoptionSidebarRow /> : organizerState.projectView === "timeline" ? (
          <div className="cv-sb-project-content cv-sb-projects-content" data-expanded={sections.projects} aria-hidden={sections.projects ? undefined : true} inert={!sections.projects}><div className="cv-sb-project-content-inner cv-sb-cards">
            <CodevalancheStudioSidebarFlatConversationList
              onRefresh={() => setOrganizerRefreshNonce((nonce) => nonce + 1)}
              entries={timelineEntries}
              renderConversationRow={(entry) => renderOrganizerConversationRow(entry)}
              emptyLabel={organizerListsAwaitingFirstRead ? studioT("studio.core.loadingChats") : studioT("studio.sidebar.noConversationsYet")}
              loading={organizerListsLoading}
              onRetryFailedLoad={retryFailedOrganizerRead}
              testId="sidebar-timeline-view"
              windowKey="timeline"
              rowWindow={rowWindow}
            />
          </div></div>
        ) : (
        <div className="cv-sb-list">
          <div className="cv-sb-project-content cv-sb-projects-content" data-expanded={sections.projects} aria-hidden={sections.projects ? undefined : true} inert={!sections.projects}>
          <div className="cv-sb-project-content-inner">
          {projectWorkspaces.length === 0 ? (
            <div data-testid="sidebar-projects-empty" className="cv-sb-empty">{studioT("studio.core.noProjectsYet")}</div>
          ) : null}
          {visibleWorkspaces.map((workspace, projectIndex) => {
            const isReorderableProject = projectIndex < projectsOnScreen
            const projectExpanded = organizerState.projectExpansion?.[workspace.id] !== false
            const toggleProject = () => input.updateOrganizerState((current) => ({
              ...current,
              projectExpansion: setCodevalancheStudioSidebarProjectExpanded(current.projectExpansion, workspace.id, current.projectExpansion?.[workspace.id] === false),
            }))
            const projectConversations = conversationsForWorkspace(workspace.id)
            const projectTab = projectTabs[workspace.id] ?? "open"
            const onlyNeeds = needsOnly[workspace.id] === true
            // The yellow count reaches every card that waits, whichever tab is open.
            const keep = (facts: SidebarCardFacts | null) => onlyNeeds ? !!facts && !facts.closed && sidebarCardNeedsYou(facts.signal) : inTab(projectTab, facts)
            const summary = workspace.coordinatorSummary
            const goalConversation = input.coordinatorConversationFor?.(workspace.id) ?? null
            const showGoal = !!summary?.coordinatorConversationId && !goalConversation?.pinned && keep(goalFacts(workspace))
            const unpinned = (projectConversations || []).filter((conversation) => !conversation.pinned && conversation.id !== summary?.coordinatorConversationId && !conversation.coordinatorIntent)
            const nested = nestCodevalancheStudioSideChatsUnderSources(unpinned.filter((conversation) => keep(conversationFacts(workspace.id, conversation)))), shownConversations = nested.rows
            const conversationList = buildCodevalancheStudioSidebarConversationList({
              conversations: shownConversations,
              expanded: expandedConversationProjectIds[workspace.id] === true,
              activeConversationId: selectedConversationId,
            })
            const conversationsOnScreen = countCodevalancheStudioSidebarContiguousPrefix(conversationList.visible, unpinned)
            // Counts describe only cards in this container; pinned cards are shown in Pinned instead.
            const projectFacts = [...(goalConversation?.pinned ? [] : [goalFacts(workspace)]), ...unpinned.map((conversation) => conversationFacts(workspace.id, conversation))].filter((facts): facts is SidebarCardFacts => facts !== null)
            const projectCounts = Object.fromEntries(SIDEBAR_TABS.map((tab) => [tab, projectFacts.filter((facts) => inTab(tab, facts)).length])) as Record<SidebarTab, number>
            const needs = needsYouCount(workspace.id)
            return (
              <div
                key={workspace.id}
                data-testid="sidebar-project"
                data-workspace-id={workspace.id}
                className="cv-sb-project cv-sb-project--container group/project-row relative min-w-0 select-none"
                onClick={(event) => {
                  const target = event.target
                  if (event.defaultPrevented || manualOrder.drag) return
                  if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)) return
                  // The header and the container's own edge toggle; the gaps between the cards do not.
                  if (target !== event.currentTarget && target.closest(".cv-sb-head")?.parentElement !== event.currentTarget) return
                  if (target === event.currentTarget || target.classList.contains("cv-sb-head") || !target.closest("button, a, input, select, textarea, [role='button'], [role='menuitem']")) toggleProject()
                }}
                // Right-click raises the project's own options menu, the same one the hover ⋯ opens.
                onContextMenu={(event) => {
                  if (event.defaultPrevented) return // A card inside raised its own menu.
                  event.preventDefault()
                  setProjectContextMenuWorkspaceId(workspace.id)
                }}
              >
                <div
                  // Report 5: the header is the drop target and the drag image of a project move.
                  data-sidebar-reorder-row=""
                  {...(isReorderableProject ? manualOrder.projectPointerProps(workspace.id) : {})}
                  className={cn("cv-sb-head group/project-header", manualOrder.drag?.kind === "project" && manualOrder.drag.id === workspace.id ? "opacity-50" : "")}
                >
                  {manualOrder.dropTarget?.kind === "project" && manualOrder.dropTarget.id === workspace.id
                    ? <CodevalancheStudioSidebarDropIndicator position={manualOrder.dropTarget.position} />
                    : null}
                  <Button variant="native" size="unstyled"
                    type="button"
                    data-testid="sidebar-project-toggle"
                    data-sidebar-reorder-link=""
                    className={cn("cv-sb-project-toggle", PLATFORM_FOCUS_RING_INSET_CLASS)}
                    aria-expanded={projectExpanded}
                    aria-label={studioT(projectExpanded ? "studio.controls.sidebar.collapseGroup" : "studio.controls.sidebar.expandGroup", { name: workspace.name })}
                    aria-keyshortcuts={CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS}
                    title={`${workspace.name}\n${formatCodevalancheStudioProjectLocation(workspace.rootDir, input.homeDirectory)}`}
                    onKeyDown={(event) => manualOrder.projectKeyDown(event, workspace.id)}
                    onClick={toggleProject}
                  >
                    <span className="cv-sb-head-icon"><CodevalancheStudioProjectIcon workspaceId={workspace.id} fallbackName={workspace.name} size={30} /></span>
                    <span className="cv-sb-head-name">{workspace.name}</span>
                    <ChevronDown className="cv-sb-project-chevron" aria-hidden="true" />
                  </Button>
                  <div className="cv-sb-head-tools">
                    <span className="cv-sb-head-more">
                      {renderProjectOptions(workspace)}
                    </span>
                    {renderProjectCreate(workspace, <Button variant="native" size="unstyled" type="button" className={cn("cv-sb-project-create", PLATFORM_FOCUS_RING_INSET_CLASS)}
                      aria-label={studioT("studio.core.newTask")} title={studioT("studio.core.newTask")} data-testid="sidebar-project-create">
                      <Plus aria-hidden="true" />
                    </Button>)}
                    {needs > 0 || onlyNeeds ? (
                      <Button variant="native" size="unstyled" type="button" className={cn("cv-sb-attn", PLATFORM_FOCUS_RING_INSET_CLASS)} data-testid="sidebar-project-needs-you"
                        aria-pressed={onlyNeeds}
                        aria-label={`${sidebarT("studio.coordinator.sidebar.needsYou", { count: needs })}. ${sidebarT(onlyNeeds ? "studio.coordinator.sidebar.showAll" : "studio.coordinator.sidebar.showNeedsYou")}`}
                        title={sidebarT(onlyNeeds ? "studio.coordinator.sidebar.showAll" : "studio.coordinator.sidebar.showNeedsYou")}
                        onClick={() => setNeedsOnly((current) => {
                          const next = { ...current }
                          if (next[workspace.id]) delete next[workspace.id]; else next[workspace.id] = true
                          return next
                        })}>
                        {formatCodevalancheStudioNumber(needs)}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div
                  className="cv-sb-project-content"
                  data-testid="sidebar-project-content"
                  data-expanded={projectExpanded}
                  aria-hidden={projectExpanded ? undefined : true}
                  inert={!projectExpanded}
                >
                  <div className="cv-sb-project-content-inner">
                <div role="tablist" aria-label={`${workspace.name} · ${sidebarT("studio.coordinator.sidebar.tabs")}`} className="cv-sb-project-tabs" data-testid="sidebar-project-tabs">
                  {SIDEBAR_TABS.map((tab) => <Button variant="native" size="unstyled" key={tab} type="button" role="tab" aria-selected={projectTab === tab}
                    data-testid={`sidebar-project-tab-${tab}`} className={cn("cv-sb-project-tab", PLATFORM_FOCUS_RING_INSET_CLASS)}
                    onClick={() => setProjectTabs((current) => ({ ...current, [workspace.id]: tab }))}>
                    <span>{sidebarT(tab === "open" ? "studio.coordinator.sidebar.tabOpen" : tab === "review" ? "studio.coordinator.sidebar.tabReview" : "studio.coordinator.sidebar.tabClosed")}</span>
                    <span data-needs-you={tab === "review" && projectFacts.some((facts) => !facts.closed && sidebarCardNeedsYou(facts.signal)) ? "" : undefined}>{formatCodevalancheStudioNumber(projectCounts[tab])}</span>
                  </Button>)}
                </div>
                <div className="cv-sb-project-cards">
                  {showGoal ? <div className="cv-sb-cards" data-testid="sidebar-project-goals">{renderGoal(workspace)}</div> : null}
                  <div data-testid="sidebar-project-conversations">
                  {projectConversations === null ? (
                    // Not read yet is not "none": bones where the cards are about to appear.
                    <CodevalancheConversationListSkeleton label={studioT("studio.core.loadingProjectChats")} rows={2}
                      testId="sidebar-project-conversations-skeleton" className="px-3 py-1" />
                  ) : shownConversations.length === 0 ? null : renderCardList(`project:${workspace.id}`, conversationList.visible, (conversation) => conversation.id, (conversation) => conversation.id,
                    (conversation, conversationIndex) => (
                      <div
                        key={conversation.id}
                        // Report 5: drop target, drag image and Alt+Arrow owner of a conversation move.
                        data-sidebar-reorder-row=""
                        {...(conversationIndex < conversationsOnScreen ? manualOrder.conversationPointerProps(workspace.id, conversation.id) : {})}
                        className={cn("relative", manualOrder.drag?.kind === "conversation" && manualOrder.drag.workspaceId === workspace.id && manualOrder.drag.id === conversation.id ? "opacity-50" : "")}
                        onKeyDown={(event) => manualOrder.conversationKeyDown(event, workspace.id, conversation.id)}
                      >
                        {manualOrder.dropTarget?.kind === "conversation" && manualOrder.dropTarget.workspaceId === workspace.id && manualOrder.dropTarget.id === conversation.id
                          ? <CodevalancheStudioSidebarDropIndicator position={manualOrder.dropTarget.position} />
                          : null}
                        {renderProjectConversation(workspace, conversation, projectConversations, conversationIndex < conversationsOnScreen && !nested.sourceOf.has(conversation.id), false, nested.sourceOf.get(conversation.id) ?? null)}
                      </div>
                    ),
                    manualOrder.drag?.kind === "conversation" && manualOrder.drag.workspaceId === workspace.id ? [manualOrder.drag.id] : [])}
                  {conversationList.showToggle ? showMoreButton("sidebar-conversations-show-more", conversationList.hiddenCount,
                    conversationList.hiddenCount === 0, () => toggleConversationListExpanded(workspace.id)) : null}
                  </div>
                </div>
                  </div>
                </div>
              </div>
            )
          })}
          {hiddenWorkspaceCount > 0 || (allProjectsVisible && orderedWorkspaces.length > SIDEBAR_VISIBLE_PROJECT_LIMIT)
            ? <div className="mt-2">{showMoreButton("sidebar-projects-show-more", hiddenWorkspaceCount, allProjectsVisible, () => setAllProjectsVisible((current) => !current))}</div>
            : null}
          {/* Under the list: right after a sign-in the account usually has no projects yet, and that is exactly when Guest still holds them. */}
          <CodevalancheGuestAdoptionSidebarRow />
          </div>
          </div>
          {/* Individual tasks belong to no project; a Lead needs a project folder. */}
          {(() => {
            const tasksLabel = studioT("studio.core.tasks")
            const hasTaskContent = tasksHomeConversations.length > 0 || organizerListsAwaitingFirstRead || retryFailedOrganizerRead !== null
            return <section className="cv-sb-project cv-sb-tasks-section" data-testid="sidebar-tasks-section">
              <div className="cv-sb-head">
                {hasTaskContent ? <Button variant="native" size="unstyled" type="button" className="cv-sb-section-toggle cv-sb-section-toggle--category" aria-expanded={sections.tasks} onClick={() => toggleSection("tasks")} data-testid="sidebar-tasks-toggle"><span>{tasksLabel}</span><ChevronDown aria-hidden="true" /></Button>
                  : <span className="cv-sb-section-toggle--category">{tasksLabel}</span>}
                <div className="cv-sb-head-tools">
                  {needsYouCount(TASKS_SECTION_ID) > 0 ? <span className="cv-sb-attn">{formatCodevalancheStudioNumber(needsYouCount(TASKS_SECTION_ID))}</span> : null}
                  <Button variant="native" size="unstyled" type="button" className={ORGANIZER_ICON_BUTTON_CLASS}
                    data-testid="sidebar-tasks-add" aria-label={studioT("studio.core.newIndividualTask")} title={studioT("studio.core.newIndividualTask")}
                    aria-busy={isCreatingIndividualTask || undefined} onClick={() => void handleCreateIndividualTask()}>{isCreatingIndividualTask ? <Spinner className="size-[var(--cv-icon)]" /> : <Plus className="size-[var(--cv-icon)]" aria-hidden="true" />}</Button>
                </div>
              </div>
              {hasTaskContent ? <div className="cv-sb-project-content" data-expanded={sections.tasks} aria-hidden={sections.tasks ? undefined : true} inert={!sections.tasks}><div className="cv-sb-project-content-inner cv-sb-group">
                {tasksHomeConversations.length > 0 ? <div role="tablist" aria-label={`${studioT("studio.core.tasks")} · ${sidebarT("studio.coordinator.sidebar.tabs")}`} className="cv-sb-project-tabs" data-testid="sidebar-tasks-tabs">
                  {SIDEBAR_TABS.map((tab) => <Button variant="native" size="unstyled" key={tab} type="button" role="tab" aria-selected={tasksTab === tab}
                    data-testid={`sidebar-tasks-tab-${tab}`} className={cn("cv-sb-project-tab", PLATFORM_FOCUS_RING_INSET_CLASS)} onClick={() => setTasksTab(tab)}>
                    <span>{sidebarT(tab === "open" ? "studio.coordinator.sidebar.tabOpen" : tab === "review" ? "studio.coordinator.sidebar.tabReview" : "studio.coordinator.sidebar.tabClosed")}</span>
                    <span>{formatCodevalancheStudioNumber(tasksHomeConversations.filter((conversation) => {
                      const entry = taskEntryByConversationId.get(conversation.id)
                      return !!entry && inTab(tab, conversationFacts(entry.workspace.id, conversation))
                    }).length)}</span>
                  </Button>)}
                </div> : null}
                {tasksHomeConversations.length === 0 && retryFailedOrganizerRead ? (
                  <CodevalancheStudioSidebarLoadFailedRow message={studioT("studio.sidebar.tasksLoadFailed")} onRetry={retryFailedOrganizerRead} testId="sidebar-tasks-load-failed" />
                ) : visibleTaskConversations.length === 0 ? (
                  organizerListsAwaitingFirstRead ? <LoadingState label={studioT("studio.core.loadingTasks")} rows={2} /> : null
                ) : renderCardList("tasks", visibleTaskList.visible.filter((conversation) => taskEntryByConversationId.has(conversation.id)),
                  (conversation) => `${taskEntryByConversationId.get(conversation.id)?.workspace.id}:${conversation.id}`,
                  (conversation) => conversation.id,
                  (conversation) => {
                    // Each task carries its own app-managed workspace; the card is bound to the entry's workspace.
                    const entry = taskEntryByConversationId.get(conversation.id)
                    if (!entry) return null
                    return <div key={`${entry.workspace.id}:${conversation.id}`}>{renderProjectConversation(entry.workspace, conversation, tasksHomeConversations, false)}</div>
                  })}
                {visibleTaskList.showToggle ? showMoreButton("sidebar-tasks-show-more", visibleTaskList.hiddenCount, visibleTaskList.hiddenCount === 0,
                  () => toggleConversationListExpanded(tasksSectionToggleKey)) : null}
              </div></div> : null}
            </section>
          })()}
        </div>
        )}
        {projectActionError ? (
          <p className="mt-3 rounded-[var(--cv-radius-panel)] px-3 py-2 text-platform-caption text-[var(--cv-fg-muted)] shadow-[inset_0_0_0_1px_var(--cv-border-subtle)]">
            {projectActionError}
          </p>
        ) : null}
      </div>
  )
}

const TASKS_SECTION_ID = "\u0000tasks"
const EMPTY_ATTENTION: ReadonlyMap<string, SidebarConversationAttention> = new Map()
const EMPTY_KEYS: ReadonlySet<string> = new Set()
