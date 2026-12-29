"use client"

import { useCodevalancheStudioNewBarEnabled } from "./useCodevalancheStudioNewBarEnabled.ts"
import { useCodevalancheStudioArchivedProjects } from "./project-settings/useCodevalancheStudioArchivedProjects.ts"
import { AgentActivity } from "./AgentActivity"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import { readStudioMixProtection } from "./codevalancheStudioMixProtection.ts"
import { alignCodevalancheStudioProjectStatusesWithDecisions, codevalancheStudioDecisionsOverviewWithApprovals } from "./codevalancheStudioDecisionsModel.ts"
import { useCodevalancheStudioDecisionsOverviewTasks } from "./useCodevalancheStudioProjectDecisions.ts"
import { useCodevalancheStudioOwnerApprovalCounts, useCodevalancheStudioOwnerApprovals, useCodevalancheStudioWatchOwnerApprovals } from "./useCodevalancheStudioOwnerApprovals.ts"
import { memo, type CSSProperties, type ReactNode, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { AppWindow, House as Home, MessageSquare, PanelLeft, PanelLeftClose, PanelLeftOpen, Plus, X } from "@/components/ui/icons"
import { CODEVALANCHE_STUDIO_NAVIGATION_RAIL_WIDTH } from "./CodevalancheStudioShellLayoutFrame"
import { useRouter } from "next/navigation"
import { showToast } from "@/components/ui/toast"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/schemas/manifest.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { useCodevalancheUnreadConversationItems } from "./CodevalancheAppIconBadge"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { CodevalancheStudioProjectTabCard } from "./CodevalancheStudioProjectTabCard"
import { CodevalancheStudioProjectTabList } from "./CodevalancheStudioProjectTabList"
import { requestCodevalancheStudioTabContextMenu } from "./codevalancheStudioTabContextMenu.ts"
import { CodevalancheStudioProjectTabMenuContext } from "./codevalancheStudioProjectTabMenuContext.ts"
import { buildStudioConversationHref, fetchWorkspaceConversationList, sortConversationsByUpdatedAt } from "./codevalancheStudioConversationData"
import { readCodevalancheStudioSidebarOrganizerState, resolveTasksHomeWorkspace } from "./codevalancheStudioSidebarOrganizerModel.ts"
import { resolveCodevalancheStudioProjectTabDemoStatus } from "./codevalancheStudioProjectTabsDemo.ts"
import {
  CODEVALANCHE_STUDIO_PROJECT_TAB_IDLE,
  CODEVALANCHE_STUDIO_PROJECT_TABS_HOME,
  buildCodevalancheStudioProjectTabStatuses,
  indexCodevalancheStudioTabUnread,
  codevalancheStudioTabId,
  codevalancheStudioTaskTabId,
  countCodevalancheStudioProjectTabsWaiting,
  listCodevalancheStudioProjectTabIds,
  moveCodevalancheStudioProjectTab,
  openCodevalancheStudioProjectTab,
  readCodevalancheStudioProjectTabShortcut,
  rememberCodevalancheStudioHomeConversation,
  removeCodevalancheStudioWorkspaceTabs,
  applyCodevalancheStudioConversationChangeToTabs,
  resolveCodevalancheStudioNextProjectTab,
  splitCodevalancheStudioTabNames,
  nameCodevalancheStudioSameNamedTabs,
  type CodevalancheStudioProjectTabStatus,
} from "./codevalancheStudioProjectTabsModel.ts"
import { createCodevalancheStudioProjectTabClose } from "./codevalancheStudioProjectTabClose.ts"
import {
  CODEVALANCHE_STUDIO_WORKSPACE_REMOVED_EVENT,
  readCodevalancheStudioProjectTabs,
  readCodevalancheStudioProjectTabsDemoEnabled,
  readCodevalancheStudioProjectTabsServerSnapshot,
  recallCodevalancheStudioMissingWorkspace,
  subscribeCodevalancheStudioProjectTabs,
  updateCodevalancheStudioProjectTabs,
} from "./codevalancheStudioProjectTabsStore.ts"
import { closeCodevalancheStudioHomeBoard, leaveCodevalancheStudioBoardProject, setCodevalancheStudioLastClosedProject, openCodevalancheStudioBoardProject, showCodevalancheStudioHomeBoard, useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore.ts"
import { CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS, useCodevalancheRunningWork } from "./useCodevalancheRunningWork"
import { registerCodevalancheStudioNextWaitingHandler, resolveCodevalancheStudioNextWaitingTarget } from "./codevalancheStudioNextWaitingConversation.ts"
import { useCodevalancheWindowControlsModel } from "./CodevalancheWindowControls"
import { useCodevalancheStudioTabZone } from "./codevalancheStudioTabZone.ts"
import { isCodevalancheShortcutRecorderTarget } from "@/lib/ui/keyboard-keymap.ts"
import { Button } from "@/components/ui/button"
import { handleSegmentKeyDown } from "@/components/ui/segmented-control"
import { StatusPill, AgentStatusDot } from "@/components/ui/status"

const runningFields = ["runId", "workspaceId", "conversationId", "needsAttention", "attentionId", "liveness", "activeChildCount", "cancelRequested", "currentStepTitle", "summary", "engineLabel"] as const

/** The empty element in `StudioLayoutChrome`, above the whole Studio. */
export const CODEVALANCHE_STUDIO_TOP_BAR_SLOT_ID = "codevalanche-studio-top-bar-slot"

const EMPTY_UNREAD: NonNullable<ReturnType<typeof useCodevalancheUnreadConversationItems>> = []
/** The page behind "+": a tab of its own while it is open. */
const OPEN_PAGE_TAB = "open-page"
const TAB_CARD_DELAY_MS = 400
const CARD_WIDTH = 216
/** As long as the Shell waits for a project before giving up on it. */
const PENDING_TAB_MS = 15_000

type PendingNavigation = { workspaceId: string; workspaceName: string; conversationId: string; conversationTitle: string }

type Props = {
  identityKey?: string
  workspaces: readonly CodevalancheWorkspaceSummary[]
  selectedWorkspaceId: string | null
  selectedConversationId: string
  selectedConversationTitle: string
  onNavigateWorkspace: (navigation: PendingNavigation | null) => void
  /** The project switch the shell has announced and is still reading (`activePendingWorkspaceNavigation`). */
  pendingWorkspace?: { readonly workspaceId: string; readonly workspaceName: string } | null
  sidebarCollapsed: boolean
  hasNavigationRail?: boolean
  onToggleSidebar?: () => void
  /** The application menu and the window buttons. */
  desktopActions: ReactNode
}

export { useCodevalancheStudioNewBarEnabled }

/**
 * With the switch off no bar mounts: the app is the one it was, except that
 * Ctrl+Shift+A (listed on the Shortcuts page either way) still answers.
 */
export function CodevalancheStudioProjectTabBar(props: Props) {
  return useCodevalancheStudioNewBarEnabled() ? <ProjectTabBar {...props} /> : <CodevalancheStudioNextWaitingShortcut {...props} />
}

/**
 * The "next waiting conversation" shortcut with the New bar off (bug hunt
 * 1.1.10: only the bar answered it, so with the bar off it did nothing). It
 * draws nothing and polls nothing new: the running list is the one the
 * Studio's running-work notice already reads, the unread list the app badge's.
 */
function CodevalancheStudioNextWaitingShortcut({ workspaces, selectedWorkspaceId, selectedConversationId, onNavigateWorkspace }: Props) {
  const running = useCodevalancheRunningWork({ fields: runningFields, pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS })
  const unread = useCodevalancheUnreadConversationItems() ?? EMPTY_UNREAD
  const router = useRouter()
  const nextWaitingRef = useRef<() => boolean>(() => false)
  useEffect(() => {
    nextWaitingRef.current = () => {
      const target = resolveCodevalancheStudioNextWaitingTarget({ running: running.items, unread, workspaces,
        current: { workspaceId: selectedWorkspaceId, conversationId: selectedConversationId } })
      if (!target) return false
      if (!mayLeaveStudioConversation()) return true
      onNavigateWorkspace({ workspaceId: target.workspace.id, workspaceName: target.workspace.name, conversationId: target.next.conversationId,
        conversationTitle: target.next.title ?? target.workspace.name })
      router.push(buildStudioConversationHref(target.workspace.id, target.next.conversationId))
      return true
    }
  })
  useEffect(() => registerCodevalancheStudioNextWaitingHandler(() => nextWaitingRef.current()), [])
  return null
}

/** One status per project, from what is running and what is unread; the tabs and the board read the same. */
export function useCodevalancheStudioProjectStatuses(projects: readonly Pick<CodevalancheWorkspaceSummary, "id" | "name" | "coordinatorSummary">[]) {
  return useCodevalancheStudioProjectActivity(projects).statusOf
}

function useCodevalancheStudioProjectActivity(projects: readonly Pick<CodevalancheWorkspaceSummary, "id" | "name" | "coordinatorSummary">[]) {
  const running = useCodevalancheRunningWork({ fields: runningFields, pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS })
  const unread = useCodevalancheUnreadConversationItems()
  const read = useCodevalancheStudioDecisionsOverviewTasks(projects)
  const approvalCopies = useCodevalancheStudioOwnerApprovals()
  // n10 U-2 p5: a project whose overview is not read counts its Coordinator's decisions from its approvals read.
  const overview = useMemo(() => codevalancheStudioDecisionsOverviewWithApprovals(read, approvalCopies), [read, approvalCopies])
  const approvals = useCodevalancheStudioOwnerApprovalCounts()
  const demo = readCodevalancheStudioProjectTabsDemoEnabled()
  const names = projects.map((project) => `${project.id}\u0000${project.name}`).join("\u0001")
  const unreadIndex = useMemo(() => indexCodevalancheStudioTabUnread(unread ?? []), [unread])
  const activity = useMemo(() => buildCodevalancheStudioProjectTabStatuses({ running: running.items, unread: unreadIndex }), [running.items, unreadIndex])
  const statuses = useMemo(() => {
    const real = alignCodevalancheStudioProjectStatusesWithDecisions({ statuses: activity.projects,
      running: running.items, overview, approvals, idle: CODEVALANCHE_STUDIO_PROJECT_TAB_IDLE })
    if (!demo) return real
    const painted = new Map(real)
    for (const project of projects) {
      const status = resolveCodevalancheStudioProjectTabDemoStatus(project.name)
      if (status) painted.set(project.id, status)
    }
    return painted
    // `names` stands for `projects`, a new array on each of the sidebar's renders.
  }, [demo, names, running.items, activity, overview, approvals])
  const statusOf = useCallback((workspaceId: string) => statuses.get(workspaceId) ?? CODEVALANCHE_STUDIO_PROJECT_TAB_IDLE, [statuses])
  return { statusOf, taskStatusOf: activity.taskStatusOf, running: running.items, unread: unread ?? EMPTY_UNREAD, overview, approvals }
}

// Only the open hover card needs elapsed time and last-event timestamps.
function LiveProjectCard(props: Omit<Parameters<typeof CodevalancheStudioProjectTabCard>[0], "running">) {
  const running = useCodevalancheRunningWork({ pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS })
  return <CodevalancheStudioProjectTabCard {...props} running={running.items} />
}

function StatusMark({ status, label }: { status: CodevalancheStudioProjectTabStatus; label: string }) {
  if (status.errors) return <StatusPill tone="danger" title={label}>{status.errors}</StatusPill>
  if (status.waiting) return <StatusPill tone="warning" title={label}>{status.waiting}</StatusPill>
  if (status.working) return <span title={label} className="inline-flex"><AgentStatusDot state="working" label={label} decorative={!label} /></span>
  return null
}

// Primitive presentation props let unrelated switches and activity frames skip both buttons.
const TabButtons = memo(function TabButtons({
  tabId, workspaceId, task, isActive, tabIndex, name, head, tail, label, statusLabel, waiting, errors, working,
  closeLabel, hideCard, select, closeTab, tabReorderKey,
}: CodevalancheStudioProjectTabStatus & {
  tabId: string; workspaceId: string; task: boolean; isActive: boolean; tabIndex: number
  name: string; head: string; tail: string; label: string; statusLabel: string; closeLabel: string
  hideCard: () => void; select: (id: string) => void; closeTab: (id: string) => void
  tabReorderKey: (event: ReactKeyboardEvent<HTMLButtonElement>, id: string) => void
}) {
  return <>
    <Button variant="native" size="unstyled" type="button" role="tab" className="cv-tab-main" data-testid="project-tab" data-tab-moves="" aria-label={label} aria-selected={isActive}
      data-segment="" tabIndex={tabIndex}
      style={{ touchAction: "pan-y" }} onDragStart={event => event.preventDefault()} onKeyDown={event => tabReorderKey(event, tabId)}
      onClick={() => { hideCard(); select(tabId) }}>
      {task ? <MessageSquare aria-hidden className="cv-tab-home-icon" /> : <CodevalancheStudioProjectIcon workspaceId={workspaceId} size={16} fallbackName={name} />}
      {tail ? <span dir="auto" className="cv-tab-name" data-split=""><span className="cv-tab-name-head">{head}</span><span className="cv-tab-name-tail">{tail}</span></span>
        : <span dir="auto" className="cv-tab-name">{name}</span>}
      <StatusMark status={{ waiting, errors, working }} label={statusLabel} />
    </Button>
    <Button variant="native" size="unstyled" type="button" className="cv-tab-close" data-testid="project-tab-close" title={closeLabel}
      tabIndex={isActive ? 0 : -1}
      aria-label={closeLabel} onClick={() => { hideCard(); closeTab(tabId) }}>
      <X aria-hidden />
    </Button>
  </>
})

function ProjectTabBar({ identityKey, workspaces, selectedWorkspaceId, selectedConversationId, selectedConversationTitle, onNavigateWorkspace, pendingWorkspace = null, sidebarCollapsed, hasNavigationRail, onToggleSidebar, desktopActions }: Props) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const dragRegionAttribute = useCodevalancheWindowControlsModel()?.dragRegionAttribute
  const router = useRouter()
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  // Keep the first commit usable; move the same chrome to its layout slot before paint.
  useLayoutEffect(() => setSlot(document.getElementById(CODEVALANCHE_STUDIO_TOP_BAR_SLOT_ID)), [])
  const state = useSyncExternalStore(subscribeCodevalancheStudioProjectTabs, readCodevalancheStudioProjectTabs, readCodevalancheStudioProjectTabsServerSnapshot)
  const [isListOpen, setIsListOpen] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)
  const activeTabRef = useRef<HTMLDivElement | null>(null)

  const tasksHome = useMemo(() => resolveTasksHomeWorkspace([...workspaces],
    readCodevalancheStudioSidebarOrganizerState(window.localStorage).tasksHomeWorkspaceId), [workspaces])
  // The same line the sidebar draws: app-managed task workspaces are not projects.
  // MENIURI-24n (T1): an archived project is not a tab until it is brought back.
  const archivedProjects = useCodevalancheStudioArchivedProjects()
  const projects = useMemo(() => workspaces.filter((workspace) => !workspace.reservedRole && workspace.id !== tasksHome?.id && !(workspace.id in archivedProjects)), [archivedProjects, tasksHome?.id, workspaces])
  const projectById = useMemo(() => new Map(projects.map((workspace) => [workspace.id, workspace])), [projects])
  // Listed or not, a project whose folder is not where it was says so.
  const hasFolder = useCallback((workspaceId: string) => {
    const project = projectById.get(workspaceId)
    return !!project && !project.folderProblem
  }, [projectById])
  const tabNames = useMemo(() => nameCodevalancheStudioSameNamedTabs(state.tabs.map((tab) => tab.kind === "task" ? { name: tab.name, folder: null }
    : { name: projectById.get(tab.workspaceId)?.name ?? tab.name, folder: projectById.get(tab.workspaceId)?.rootDir ?? null })), [projectById, state.tabs])
  // Drumul zilei (28 Nov 2026): tabs whose names start alike keep the part that tells them apart.
  const tabNameSplits = useMemo(() => splitCodevalancheStudioTabNames(tabNames), [tabNames])
  const selectedProject = selectedWorkspaceId ? projectById.get(selectedWorkspaceId) ?? null : null
  const selectedTaskWorkspace = selectedWorkspaceId ? workspaces.find(workspace => workspace.id === selectedWorkspaceId && (workspace.reservedRole || workspace.id === tasksHome?.id)) ?? null : null
  // Home is a place of its own: its board stands over whatever was selected last.
  const homeBoards = useCodevalancheStudioHomeBoards()
  const selectedTaskTab = selectedTaskWorkspace && selectedConversationId !== DRAFT_WORKSPACE_CONVERSATION_ID ? codevalancheStudioTaskTabId(selectedTaskWorkspace.id, selectedConversationId) : null
  const settledTab = homeBoards.board === "open" ? OPEN_PAGE_TAB
    : !homeBoards.board && selectedTaskTab && state.tabs.some(tab => codevalancheStudioTabId(tab) === selectedTaskTab) ? selectedTaskTab
    : !homeBoards.board && selectedProject ? selectedProject.id
    : homeBoards.projectId && projectById.has(homeBoards.projectId) ? homeBoards.projectId : CODEVALANCHE_STUDIO_PROJECT_TABS_HOME
  // The tab answers the click at once; the sidebar and the chat turn together when the project arrives.
  const [pendingTab, setPendingTab] = useState<string | null>(null)
  // Owner, 16 Nov 2026 (1.1.69.7): after "New project" the previous project's tab stayed selected for the
  // 10-20 s the new route took to land, under the new project's name. A project switch the shell announced
  // (from the sidebar or the New project window, not only from this bar) is the selected tab at once; a
  // project with no tab yet (just created, not listed until its route lands) shows as a busy tab of its own.
  const openingWorkspace = pendingWorkspace && pendingWorkspace.workspaceId !== selectedWorkspaceId && !homeBoards.board
    && !workspaces.some(workspace => workspace.id === pendingWorkspace.workspaceId && (workspace.reservedRole || workspace.id === tasksHome?.id))
    ? pendingWorkspace : null
  const openingTab = openingWorkspace && !state.tabs.some(tab => tab.kind !== "task" && tab.workspaceId === openingWorkspace.workspaceId) ? openingWorkspace : null
  const active = pendingTab ?? openingWorkspace?.workspaceId ?? settledTab
  const activeTabIntentRef = useRef(active)
  activeTabIntentRef.current = active
  const initialSelection = useRef(true)
  const initialBoard = useRef(homeBoards)
  const navigationRef = useRef<{ epoch: number; controller: AbortController | null }>({ epoch: 0, controller: null })
  // A switch announced before its landing was known: withdrawn when that read is cancelled (Home, "+", another tab).
  const announcedRef = useRef(false), navigateWorkspaceRef = useRef(onNavigateWorkspace)
  navigateWorkspaceRef.current = onNavigateWorkspace
  const cancelNavigation = useCallback(() => {
    navigationRef.current.epoch += 1
    navigationRef.current.controller?.abort()
    navigationRef.current.controller = null
    if (announcedRef.current) { announcedRef.current = false; navigateWorkspaceRef.current(null) }
  }, [])
  useEffect(() => cancelNavigation, [cancelNavigation, identityKey])

  useEffect(() => { if (pendingTab === settledTab) setPendingTab(null) }, [pendingTab, settledTab])
  useEffect(() => {
    if (!pendingTab) return
    const timer = window.setTimeout(() => setPendingTab(null), PENDING_TAB_MS)
    return () => window.clearTimeout(timer)
  }, [pendingTab])

  useLayoutEffect(() => {
    // Only an explicit workspace route can displace the board kept at launch.
    // A queryless launch may carry the last workspace underneath intentional
    // Home/Tasks, and a later board click supersedes an unfinished restore.
    const restoringSelection = initialSelection.current && homeBoards === initialBoard.current
      && new URLSearchParams(window.location.search).get("workspaceId") === selectedWorkspaceId
      && (selectedProject || selectedTaskTab)
    if (selectedProject && (!homeBoards.board || restoringSelection)) openCodevalancheStudioBoardProject(selectedProject.id)
    else if (restoringSelection) { closeCodevalancheStudioHomeBoard(); leaveCodevalancheStudioBoardProject() }
    if (selectedProject || selectedTaskTab) initialSelection.current = false
    if (selectedProject) recallCodevalancheStudioMissingWorkspace(selectedProject.id)
    updateCodevalancheStudioProjectTabs((current) => {
      if (selectedProject && !homeBoards.board) {
        return openCodevalancheStudioProjectTab(current, { workspaceId: selectedProject.id, name: selectedProject.name, conversationId: selectedConversationId })
      }
      if (selectedTaskWorkspace && selectedConversationId !== DRAFT_WORKSPACE_CONVERSATION_ID && !homeBoards.board) {
        return openCodevalancheStudioProjectTab(current, { workspaceId: selectedTaskWorkspace.id, name: selectedConversationTitle, conversationId: selectedConversationId, kind: "task" })
      }
      return selectedWorkspaceId
        ? rememberCodevalancheStudioHomeConversation(current, { workspaceId: selectedWorkspaceId, conversationId: selectedConversationId })
        : current
    })
  }, [selectedConversationId, selectedConversationTitle, selectedProject?.id, selectedProject?.name, selectedTaskWorkspace?.id, selectedTaskTab, selectedWorkspaceId, homeBoards.board])

  const activity = useCodevalancheStudioProjectActivity(projects)
  // n10 U1a: each project with a tab is watched, so its tab shows an agent waiting on a yes (read on change, not on a clock).
  useCodevalancheStudioWatchOwnerApprovals(state.tabs.filter(tab => tab.kind !== "task" && projectById.has(tab.workspaceId)).map(tab => tab.workspaceId))
  const projectStatusOf = activity.statusOf
  const taskStatusOf = activity.taskStatusOf
  const statusOf = useCallback((workspaceId: string): CodevalancheStudioProjectTabStatus => {
    const status = projectStatusOf(workspaceId)
    // Its tab stays, and says so in red.
    return hasFolder(workspaceId) ? status : { ...status, errors: Math.max(status.errors, 1) }
  }, [hasFolder, projectStatusOf])
  const describe = useCallback((workspaceId: string, status: CodevalancheStudioProjectTabStatus) => {
    if (!hasFolder(workspaceId)) return studioT("studio.projectTabs.folderMissing")
    if (status.errors) return studioT("studio.projectTabs.errors", { count: status.errors })
    if (status.waiting) return studioT("studio.projectTabs.waiting", { count: status.waiting })
    return status.working ? studioT("studio.projectTabs.working") : ""
  }, [hasFolder, studioT])

  const openHome = useCallback(() => {
    cancelNavigation()
    setPendingTab(null)
    activeTabIntentRef.current = CODEVALANCHE_STUDIO_PROJECT_TABS_HOME
    showCodevalancheStudioHomeBoard("projects")
  }, [cancelNavigation])

  const openProject = useCallback(async (workspaceId: string, afterClose = false) => {
    const currentTabs = readCodevalancheStudioProjectTabs()
    const task = [...currentTabs.tabs, ...currentTabs.closed].find(tab => tab.kind === "task" && codevalancheStudioTabId(tab) === workspaceId)
    const remembered = [...currentTabs.tabs, ...currentTabs.closed].find((tab) => tab.workspaceId === workspaceId)?.conversationId ?? null
    const risk = readStudioMixProtection()
    const same = (task?.workspaceId ?? workspaceId) === selectedWorkspaceId && (task?.conversationId ?? remembered) === selectedConversationId
    if (!same && !afterClose && !mayLeaveStudioConversation()) return
    cancelNavigation()
    const epoch = navigationRef.current.epoch
    const controller = new AbortController()
    navigationRef.current.controller = controller
    activeTabIntentRef.current = workspaceId
    setIsListOpen(false)
    if (task?.conversationId) {
      setPendingTab(workspaceId)
      closeCodevalancheStudioHomeBoard(); leaveCodevalancheStudioBoardProject()
      onNavigateWorkspace({ workspaceId: task.workspaceId, workspaceName: workspaces.find(item => item.id === task.workspaceId)?.name ?? task.name,
        conversationId: task.conversationId, conversationTitle: task.name })
      router.push(buildStudioConversationHref(task.workspaceId, task.conversationId))
      return
    }
    if (workspaceId === selectedWorkspaceId) { setPendingTab(null); openCodevalancheStudioBoardProject(workspaceId) }
    else setPendingTab(workspaceId)
    const workspace = projectById.get(workspaceId)
    // Owner, 8 Nov 2026: while the landing below is read, the previous project's mission stayed on screen
    // and usable. The switch is announced now; the landing's own call refines it once it is known.
    if (!remembered && workspace && workspaceId !== selectedWorkspaceId) {
      announcedRef.current = true
      onNavigateWorkspace({ workspaceId, workspaceName: workspace.name, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, conversationTitle: workspace.name })
    }
    // The landing a click on the project gives today: its latest conversation, or a new one.
    const latest = remembered ? null : await fetchWorkspaceConversationList({ workspaceId, signal: controller.signal })
      .then((conversations) => sortConversationsByUpdatedAt(conversations).find((conversation) => !conversation.archived) ?? null)
      .catch(() => null)
    if (epoch !== navigationRef.current.epoch || controller.signal.aborted) return
    // Do not carry consent across a new recording started during the read.
    if (!remembered && (risk ? !risk.current() : readStudioMixProtection()?.text)) {
      cancelNavigation()
      setPendingTab(null)
      return
    }
    announcedRef.current = false
    const conversationId = remembered ?? latest?.id ?? null
    openCodevalancheStudioBoardProject(workspaceId)
    if (workspace) {
      onNavigateWorkspace({ workspaceId, workspaceName: workspace.name, conversationId: conversationId ?? DRAFT_WORKSPACE_CONVERSATION_ID,
        conversationTitle: latest?.title ?? workspace.name })
    }
    router.push(conversationId
      ? buildStudioConversationHref(workspaceId, conversationId)
      : `${buildStudioConversationHref(workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID)}&projectScoped=1`)
  }, [cancelNavigation, onNavigateWorkspace, projectById, router, selectedWorkspaceId, selectedConversationId, workspaces])

  const select = useCallback((id: string, afterClose = false) => {
    const previousIntent = activeTabIntentRef.current
    if (id === active && id === previousIntent) {
      setIsListOpen(false)
      if (id === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME && homeBoards.board === null) openHome()
      return
    }
    if (id === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME) { setIsListOpen(false); openHome() }
    else void openProject(id, afterClose)
  }, [active, homeBoards.board, openHome, openProject])

  const closeIdentity = identityKey ?? JSON.stringify([...new Set(workspaces.map(workspace => JSON.stringify([workspace.tenantId, workspace.ownerId])))].sort())
  const closeScopeRef = useRef({ identity: closeIdentity, epoch: 0 })
  if (closeScopeRef.current.identity !== closeIdentity) closeScopeRef.current = { identity: closeIdentity, epoch: closeScopeRef.current.epoch + 1 }
  const mountedRef = useRef(true)
  useLayoutEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  const closePresentationRef = useRef({ select, studioT })
  closePresentationRef.current = { select, studioT }
  const selectTab = useCallback((id: string) => closePresentationRef.current.select(id), [])
  const [closeOwner] = useState(() => createCodevalancheStudioProjectTabClose({
    readState: readCodevalancheStudioProjectTabs, updateState: updateCodevalancheStudioProjectTabs,
    readActiveTab: () => activeTabIntentRef.current, readScope: () => JSON.stringify(closeScopeRef.current), isMounted: () => mountedRef.current,
    // The active close is confirmed before closeTab removes the tab.
    select: id => closePresentationRef.current.select(id, true),
    onLastProjectClosed: setCodevalancheStudioLastClosedProject,
    onFailure: () => showToast({ kind: "error", message: closePresentationRef.current.studioT("studio.projectTabs.closeStopFailed") }),
    isWorkspaceGone: workspaceId => !workspacesRef.current.some(workspace => workspace.id === workspaceId && !workspace.folderProblem),
  }))
  const closeScope = JSON.stringify(closeScopeRef.current)
  // Hiding the bar can reveal the chat without clearing the remembered board. Never carry a close into another profile.
  useLayoutEffect(() => () => setCodevalancheStudioLastClosedProject(null), [closeScope])
  // 1.1.36, bug 6: a deleted project closes every tab it owns; the active one hands over to its neighbour.
  useEffect(() => {
    const onRemoved = (event: Event) => {
      const workspaceId = (event as CustomEvent<{ workspaceId?: unknown }>).detail?.workspaceId
      if (typeof workspaceId !== "string") return
      event.preventDefault()
      let next: string | null = null
      updateCodevalancheStudioProjectTabs((current) => {
        const removed = removeCodevalancheStudioWorkspaceTabs(current, workspaceId, activeTabIntentRef.current)
        next = removed.next
        return removed.state
      })
      if (next !== null) closePresentationRef.current.select(next, true)
    }
    window.addEventListener(CODEVALANCHE_STUDIO_WORKSPACE_REMOVED_EVENT, onRemoved)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_WORKSPACE_REMOVED_EVENT, onRemoved)
  }, [])
  // MENIURI-24n (T2/T3): a deleted or archived task leaves its tab; a renamed one renames its tab, active or not.
  useEffect(() => {
    const onChanged = (event: Event) => {
      const conversation = (event as CustomEvent<{ conversation?: { id?: unknown; workspaceId?: unknown; title?: unknown; archived?: unknown; deletedAt?: unknown } }>).detail?.conversation
      if (!conversation || typeof conversation.id !== "string" || typeof conversation.workspaceId !== "string") return
      const change = { workspaceId: conversation.workspaceId, conversationId: conversation.id, gone: conversation.archived === true || !!conversation.deletedAt,
        title: typeof conversation.title === "string" ? conversation.title : null }
      updateCodevalancheStudioProjectTabs(current => applyCodevalancheStudioConversationChangeToTabs(current, change))
    }
    window.addEventListener("codevalanche-conversations-changed", onChanged)
    return () => window.removeEventListener("codevalanche-conversations-changed", onChanged)
  }, [])
  const closeTab = useCallback((tabId: string) => {
    if (tabId === activeTabIntentRef.current && !mayLeaveStudioConversation()) return
    void closeOwner.closeTab(tabId, closeScope)
  }, [closeOwner, closeScope])

  // Where "+" came from, so closing its page goes back there.
  const beforeOpenPage = useRef<string>(CODEVALANCHE_STUDIO_PROJECT_TABS_HOME)
  const openPage = useCallback(() => {
    if (active === OPEN_PAGE_TAB) return
    cancelNavigation()
    setPendingTab(null)
    activeTabIntentRef.current = OPEN_PAGE_TAB
    beforeOpenPage.current = active
    showCodevalancheStudioHomeBoard("open")
  }, [active, cancelNavigation])
  const closeOpenPage = useCallback(() => {
    const back = beforeOpenPage.current
    if (back === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME || !state.tabs.some((tab) => codevalancheStudioTabId(tab) === back)) openHome()
    else select(back)
  }, [openHome, select, state.tabs])
  const closedTabs = useMemo(() => state.closed.filter((tab) => tab.kind === "task" ? workspaces.some(workspace => workspace.id === tab.workspaceId) : projectById.has(tab.workspaceId))
    .map((tab) => ({ id: codevalancheStudioTabId(tab), name: tab.kind === "task" ? tab.name : projectById.get(tab.workspaceId)?.name ?? tab.name, task: tab.kind === "task" })), [projectById, state.closed, workspaces])
  const tabMenu = useMemo(() => ({
    closeTab: active === OPEN_PAGE_TAB ? closeOpenPage : active === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME ? null : () => closeTab(active),
    reopenTab: closedTabs[0] ? () => void openProject(closedTabs[0]!.id) : null,
    closed: closedTabs,
    reopen: (id: string) => void openProject(id),
  }), [active, closeOpenPage, closeTab, closedTabs, openProject])

  // Maintainer's idea (2 Nov 2026): the "next waiting" shortcut opens the next
  // conversation that needs the person, from the same two sources the counts read.
  const nextWaitingRef = useRef<() => boolean>(() => false)
  useEffect(() => {
    nextWaitingRef.current = () => {
      const target = resolveCodevalancheStudioNextWaitingTarget({ running: activity.running, unread: activity.unread, workspaces,
        current: { workspaceId: selectedWorkspaceId, conversationId: selectedConversationId } })
      if (!target) return false
      if (!mayLeaveStudioConversation()) return true
      const { next, workspace } = target
      setIsListOpen(false)
      closeCodevalancheStudioHomeBoard(); leaveCodevalancheStudioBoardProject()
      onNavigateWorkspace({ workspaceId: workspace.id, workspaceName: workspace.name, conversationId: next.conversationId,
        conversationTitle: next.title ?? workspace.name })
      router.push(buildStudioConversationHref(workspace.id, next.conversationId))
      return true
    }
  })
  useEffect(() => registerCodevalancheStudioNextWaitingHandler(() => nextWaitingRef.current()), [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A shortcut being recorded in Settings is the recorder's, whatever it is.
      if (isCodevalancheShortcutRecorderTarget(event.target)) return
      const shortcut = readCodevalancheStudioProjectTabShortcut({
        key: event.key, code: event.code, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, metaKey: event.metaKey,
        altGraph: event.getModifierState("AltGraph"),
      })
      if (!shortcut) return
      if (shortcut.kind !== "cycle" && shortcut.kind !== "position") {
        // In a terminal Ctrl W deletes a word: it stays the shell's.
        if (shortcut.kind === "close" && (event.target as Element | null)?.closest?.(".xterm")) return
        const run = shortcut.kind === "list" ? () => setIsListOpen(true) : shortcut.kind === "close" ? tabMenu.closeTab : tabMenu.reopenTab
        if (!run) return
        event.preventDefault()
        event.stopPropagation()
        run()
        return
      }
      const ids = listCodevalancheStudioProjectTabIds(state)
      const target = shortcut.kind === "cycle" ? resolveCodevalancheStudioNextProjectTab(ids, active, shortcut.step) : ids[shortcut.index]
      if (!target) return
      event.preventDefault()
      event.stopPropagation()
      select(target)
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [active, select, state, tabMenu])

  useEffect(() => {
    if (!isListOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!listRef.current?.contains(event.target as Node)) setIsListOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setIsListOpen(false) }
    window.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown)
    return () => { window.removeEventListener("pointerdown", onPointerDown, true); window.removeEventListener("keydown", onKeyDown) }
  }, [isListOpen])

  useEffect(() => { activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" }) }, [active])

  const [card, setCard] = useState<{ workspaceId: string; left: number; top: number } | null>(null)
  const cardTimer = useRef<number | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const hideCard = useCallback(() => {
    if (cardTimer.current !== null) window.clearTimeout(cardTimer.current)
    cardTimer.current = null
    setCard(null)
  }, [])
  const leaveCard = () => {
    // An error has controls. Keep it open across the gap between the tab and the card.
    if (cardRef.current?.getAttribute("role") !== "group") hideCard()
  }
  const showCardSoon = useCallback((workspaceId: string, element: HTMLElement) => {
    hideCard()
    cardTimer.current = window.setTimeout(() => {
      const box = element.getBoundingClientRect()
      const start = getComputedStyle(element).direction === "rtl" ? window.innerWidth - box.right : box.left
      setCard({ workspaceId, left: Math.max(0, Math.min(start, window.innerWidth - CARD_WIDTH - 16)), top: box.bottom + 6 })
    }, TAB_CARD_DELAY_MS)
  }, [hideCard])
  useEffect(() => hideCard, [hideCard])
  useEffect(() => {
    if (!card) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") hideCard()
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !cardRef.current?.contains(event.target)) hideCard()
    }
    window.addEventListener("keydown", escape)
    window.addEventListener("pointerdown", outside, true)
    return () => {
      window.removeEventListener("keydown", escape)
      window.removeEventListener("pointerdown", outside, true)
    }
  }, [card, hideCard])

  // A short pointer move remains a click; a real drag reorders without navigating.
  const tabStripRef = useRef<HTMLDivElement | null>(null)
  const tabPointer = useRef<{ id: string; pointerId: number; x: number; y: number; row: HTMLDivElement; started: boolean } | null>(null)
  const swallowTabClick = useRef(false)
  const [tabDrag, setTabDrag] = useState<{ source: string; target: string | null; position: "before" | "after" }>({ source: "", target: null, position: "before" })
  function tabDropAt(x: number, y: number) {
    const strip = tabStripRef.current
    const row = strip?.ownerDocument.elementFromPoint(x, y)?.closest<HTMLDivElement>("[data-reorder-tab]")
    if (!strip || !row || !strip.contains(row) || !row.dataset.reorderTab) return null
    const box = row.getBoundingClientRect(), rtl = getComputedStyle(strip).direction === "rtl"
    return { id: row.dataset.reorderTab, position: (x < box.left + box.width / 2) !== rtl ? "before" as const : "after" as const }
  }
  function tabPointerDown(event: ReactPointerEvent<HTMLDivElement>, id: string) {
    swallowTabClick.current = false
    if (event.button !== 0 || event.isPrimary === false || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (!(event.target instanceof Element) || !event.target.closest('[data-testid="project-tab"]')) return
    tabPointer.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, row: event.currentTarget, started: false }
  }
  function tabPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const pointer = tabPointer.current
    if (!pointer || pointer.pointerId !== event.pointerId) return
    if (!pointer.started) {
      if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 6) return
      pointer.started = true; hideCard()
      try { pointer.row.setPointerCapture(event.pointerId) } catch { /* Capture may be lost on window changes. */ }
    }
    event.preventDefault()
    const target = tabDropAt(event.clientX, event.clientY)
    setTabDrag({ source: pointer.id, target: target?.id ?? null, position: target?.position ?? "before" })
  }
  function finishTabPointer(event?: ReactPointerEvent<HTMLDivElement>, cancelled = false) {
    const pointer = tabPointer.current
    if (!pointer || event && pointer.pointerId !== event.pointerId) return
    const target = !cancelled && event && pointer.started ? tabDropAt(event.clientX, event.clientY) : null
    tabPointer.current = null
    if (pointer.started) swallowTabClick.current = true
    setTabDrag({ source: "", target: null, position: "before" })
    if (target) updateCodevalancheStudioProjectTabs(state => moveCodevalancheStudioProjectTab(state, pointer.id, target.id, target.position))
  }
  function tabClickCapture(event: ReactMouseEvent<HTMLDivElement>) {
    if (!swallowTabClick.current || event.detail === 0) return
    swallowTabClick.current = false; event.preventDefault(); event.stopPropagation()
  }
  const tabReorderKey = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, id: string) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return
    // Also at the end of the row: the window would answer the key with Back or Forward.
    event.preventDefault(); event.stopPropagation()
    const rtl = tabStripRef.current && getComputedStyle(tabStripRef.current).direction === "rtl"
    const step = (event.key === "ArrowRight" ? 1 : -1) * (rtl ? -1 : 1)
    const current = readCodevalancheStudioProjectTabs(), index = current.tabs.findIndex(tab => codevalancheStudioTabId(tab) === id)
    const target = current.tabs[index + step]
    if (!target || index < 0) return
    updateCodevalancheStudioProjectTabs(state => moveCodevalancheStudioProjectTab(state, id, codevalancheStudioTabId(target), step < 0 ? "before" : "after"))
  }, [])
  useEffect(() => {
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") finishTabPointer(undefined, true) }
    const blur = () => finishTabPointer(undefined, true)
    window.addEventListener("keydown", cancel); window.addEventListener("blur", blur)
    return () => { window.removeEventListener("keydown", cancel); window.removeEventListener("blur", blur); tabPointer.current = null }
  }, [])

  const tabContextFailureText = useRef(studioT); tabContextFailureText.current = studioT
  useEffect(() => {
    const unavailable = () => showToast({ kind: "error", message: tabContextFailureText.current("studio.failure.actionFailed") })
    window.addEventListener("codevalanche:tab-context-unavailable", unavailable)
    return () => window.removeEventListener("codevalanche:tab-context-unavailable", unavailable)
  }, [])

  const totalWaiting = countCodevalancheStudioProjectTabsWaiting(projects.map((project) => projectStatusOf(project.id)))
  const closeLabel = studioT("studio.projectTabs.closeTab")
  const homeLabel = studioT(hasNavigationRail ? "studio.boards.projects" : "studio.projectTabs.home")
  const homeTitle = totalWaiting ? `${homeLabel}: ${studioT("studio.projectTabs.waiting", { count: totalWaiting })}` : homeLabel

  const sidebarLabel = studioT(sidebarCollapsed ? "studio.controls.titleBar.showSidebar" : "studio.controls.titleBar.hideSidebar")
  const SidebarIcon = hasNavigationRail ? sidebarCollapsed ? PanelLeftOpen : PanelLeftClose : PanelLeft
  const cardTab = card ? state.tabs.find((tab) => tab.kind !== "task" && tab.workspaceId === card.workspaceId) ?? null : null
  const dragRegion = dragRegionAttribute ? { [dragRegionAttribute]: "" } : {}
  const barRef = useRef<HTMLElement | null>(null)
  const tabZone = useCodevalancheStudioTabZone(barRef, active)

  const bar = (
    <nav ref={barRef} className="cv-tabs" data-testid="project-tab-bar" data-tab-zone={tabZone}
      data-navigation-rail={hasNavigationRail || undefined}
      style={{ "--tabs-active": `var(--codevalanche-studio-frame-${tabZone})`, "--cv-studio-navigation-width": hasNavigationRail ? `${CODEVALANCHE_STUDIO_NAVIGATION_RAIL_WIDTH}px` : undefined } as CSSProperties} aria-label={studioT("studio.projectTabs.label")} {...dragRegion}>
      <div className={hasNavigationRail ? "cv-tabs-navigation-head" : "contents"}>
        {onToggleSidebar ? <Button variant="native" size="unstyled" type="button" className="cv-tabs-caption cv-tabs-sidebar" data-testid="project-tab-sidebar" title={sidebarLabel}
          aria-label={sidebarLabel} aria-pressed={hasNavigationRail ? undefined : !sidebarCollapsed}
          aria-expanded={hasNavigationRail ? !sidebarCollapsed : undefined} onClick={onToggleSidebar}>
          {hasNavigationRail && <span className="cv-tabs-sidebar-mark" aria-hidden />}
          <SidebarIcon aria-hidden className="cv-tab-home-icon" />
        </Button> : hasNavigationRail && <span className="cv-tabs-sidebar cv-tabs-sidebar-brand" aria-hidden>
          <span className="cv-tabs-sidebar-mark" />
        </span>}
      </div>
      {hasNavigationRail && <span className="cv-tabs-brand-wordmark" aria-hidden>Codevalanche</span>}
      <div className="cv-tabs-group" role="tablist" aria-label={studioT("studio.projectTabs.label")}
        onKeyDown={event => { if (!event.defaultPrevented) handleSegmentKeyDown(event) }}>
        {!hasNavigationRail && <div role="presentation" className="cv-tab cv-tab-home" data-active={active === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME || undefined}>
          <Button variant="native" size="unstyled" type="button" role="tab" className="cv-tab-main" data-testid="project-tab-home" title={homeTitle} aria-label={homeTitle}
            data-segment="" tabIndex={active === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME ? 0 : -1}
            aria-selected={active === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME} onClick={() => select(CODEVALANCHE_STUDIO_PROJECT_TABS_HOME)}>
            <Home aria-hidden className="cv-tab-home-icon" />
          </Button>
        </div>}
        <div ref={tabStripRef} className="cv-tabs-strip" onPointerMove={tabPointerMove} onPointerUp={event => finishTabPointer(event)} onPointerCancel={event => finishTabPointer(event, true)}>
        {state.tabs.map((tab, index) => {
          const tabId = codevalancheStudioTabId(tab), isActive = tabId === active
          const name = tabNames[index]!
          const split = tabNameSplits[index]!
          const status = tab.kind === "task" ? taskStatusOf(tab) : statusOf(tab.workspaceId)
          const statusLabel = tab.kind === "task" ? status.waiting ? studioT("studio.projectTabs.waiting", { count: status.waiting }) : status.working ? studioT("studio.projectTabs.working") : "" : describe(tab.workspaceId, status)
          const label = statusLabel ? `${name}: ${statusLabel}` : name
          return (
            <div key={tabId} ref={isActive ? activeTabRef : undefined} role="presentation" className="cv-tab" data-active={isActive || undefined}
              data-reorder-tab={tabId} data-tab-dragging={tabDrag.source === tabId || undefined}
              data-tab-drop={tabDrag.target === tabId && tabDrag.source !== tabId ? tabDrag.position : undefined}
              onContextMenu={event => { event.preventDefault(); hideCard(); const workspace = workspaces.find(row => row.id === tab.workspaceId); if (!workspace) { showToast({ kind: "error", message: studioT("studio.projectTabs.folderMissing") }); return }; const box = event.currentTarget.getBoundingClientRect(); requestCodevalancheStudioTabContextMenu({ tabId, workspaceId: tab.workspaceId, conversationId: tab.conversationId, kind: tab.kind === "task" ? "task" : "project", tenantId: workspace.tenantId, ownerId: workspace.ownerId, x: event.clientX || box.left, y: event.clientY || box.bottom, origin: event.currentTarget.querySelector<HTMLButtonElement>('[data-testid="project-tab"]') }) }}
              onPointerDownCapture={event => tabPointerDown(event, tabId)} onClickCapture={tabClickCapture} onLostPointerCapture={event => { if (event.target === event.currentTarget && tabPointer.current?.started) finishTabPointer(undefined, true) }}
              onFocus={tab.kind === "task" ? undefined : event => {
                if (event.target.matches('[role="tab"]:focus-visible')) showCardSoon(tab.workspaceId, event.currentTarget)
              }} onBlur={leaveCard}
              onKeyDown={event => {
                if (event.key !== "Tab" || event.shiftKey || tab.workspaceId !== card?.workspaceId) return
                const retry = cardRef.current?.querySelector("button")
                if (retry) { event.preventDefault(); retry.focus() }
              }}
              onPointerEnter={tab.kind === "task" ? undefined : (event) => showCardSoon(tab.workspaceId, event.currentTarget)} onPointerLeave={leaveCard}>
              <TabButtons tabId={tabId} workspaceId={tab.workspaceId} task={tab.kind === "task"} isActive={isActive}
                tabIndex={isActive || hasNavigationRail && active === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME && index === 0 ? 0 : -1}
                name={name} head={split.head} tail={split.tail} label={label} statusLabel={statusLabel} {...status}
                closeLabel={closeLabel} hideCard={hideCard} select={selectTab} closeTab={closeTab} tabReorderKey={tabReorderKey} />
            </div>
          )
        })}
        {openingTab && active === openingTab.workspaceId ? (
          <div ref={activeTabRef} role="presentation" className="cv-tab" data-active>
            <Button variant="native" size="unstyled" type="button" role="tab" className="cv-tab-main" data-testid="project-tab-opening" aria-selected aria-busy="true"
              aria-label={`${openingTab.workspaceName}: ${studioT("studio.core.openingProject")}`} title={studioT("studio.core.openingProject")} data-segment="" tabIndex={0}>
              <CodevalancheStudioProjectIcon workspaceId={openingTab.workspaceId} size={16} fallbackName={openingTab.workspaceName} />
              <span dir="auto" className="cv-tab-name">{openingTab.workspaceName}</span>
              <AgentStatusDot state="working" label={studioT("studio.core.openingProject")} decorative />
            </Button>
          </div>
        ) : null}
        {active === OPEN_PAGE_TAB ? (
          <div role="presentation" className="cv-tab" data-active>
            <Button variant="native" size="unstyled" type="button" role="tab" className="cv-tab-main" data-testid="project-tab-open-page" aria-selected data-segment="" tabIndex={0}>
              <span dir="auto" className="cv-tab-name">{studioT("studio.projectTabs.openPage")}</span>
            </Button>
            <Button variant="native" size="unstyled" type="button" className="cv-tab-close" data-testid="project-tab-open-page-close" title={studioT("studio.projectTabs.closeTab")}
              aria-label={studioT("studio.projectTabs.closeTab")} onClick={closeOpenPage}>
              <X aria-hidden />
            </Button>
          </div>
        ) : null}
        </div>
      </div>
      <Button variant="native" size="unstyled" type="button" className="cv-tabs-plus" data-testid="project-tab-new" title={studioT("studio.projectTabs.openPage")}
        aria-label={studioT("studio.projectTabs.openPage")} onClick={openPage}>
        <Plus aria-hidden />
      </Button>
      {/* The empty stretch is where the window is dragged from. */}
      <div className="cv-tabs-drag" {...dragRegion} />
      <div className="cv-tabs-end">
        <AgentActivity projects={workspaces} running={activity.running} overview={activity.overview} approvals={activity.approvals}
          onOpen={({workspaceId, workspaceName, conversationId, conversationTitle}) => {
            if ((workspaceId !== selectedWorkspaceId || conversationId !== selectedConversationId) && !mayLeaveStudioConversation()) return
            setIsListOpen(false)
            closeCodevalancheStudioHomeBoard(); leaveCodevalancheStudioBoardProject()
            onNavigateWorkspace({ workspaceId, workspaceName, conversationId, conversationTitle })
            router.push(buildStudioConversationHref(workspaceId, conversationId))
          }} />
        <div className="cv-tabs-list-anchor" ref={listRef}>
          <Button variant="native" size="unstyled" type="button" className="cv-tabs-caption" data-testid="project-tab-open-list" title={studioT("studio.projectTabs.tabList")}
            aria-label={studioT("studio.projectTabs.tabList")} aria-expanded={isListOpen} onClick={() => setIsListOpen((open) => !open)}>
            <AppWindow aria-hidden />
          </Button>
          {isListOpen ? <CodevalancheStudioProjectTabList
            open={[
              { id: CODEVALANCHE_STUDIO_PROJECT_TABS_HOME, name: homeLabel, active: active === CODEVALANCHE_STUDIO_PROJECT_TABS_HOME, home: true, mark: null },
              ...state.tabs.map((tab) => {
                const id = codevalancheStudioTabId(tab), task = tab.kind === "task"
                const status = task ? taskStatusOf(tab) : statusOf(tab.workspaceId)
                return { id, name: task ? tab.name : projectById.get(tab.workspaceId)?.name ?? tab.name, active: id === active, home: false, task,
                  mark: <StatusMark status={status} label={task ? "" : describe(tab.workspaceId, status)} /> }
              }),
            ]}
            closed={closedTabs}
            onSelect={select}
            onClose={closeTab}
            onReopen={(id) => void openProject(id)} /> : null}
        </div>
        <CodevalancheStudioProjectTabMenuContext.Provider value={tabMenu}>{desktopActions}</CodevalancheStudioProjectTabMenuContext.Provider>
      </div>
      {/* On the body, where a Browser page beneath it is opened for it (codevalancheUserBrowserFloatingCover.ts). */}
      {card && cardTab ? createPortal(<LiveProjectCard key={card.workspaceId} cardRef={cardRef} onClose={hideCard} workspaceId={card.workspaceId} left={card.left} top={card.top}
        name={tabNames[state.tabs.indexOf(cardTab)] ?? projectById.get(card.workspaceId)?.name ?? cardTab.name}
        problem={hasFolder(card.workspaceId) ? "" : studioT("studio.projectTabs.folderMissing")}
        unread={activity.unread} openConversationId={cardTab.conversationId} />, document.body) : null}
    </nav>
  )
  return slot ? createPortal(bar, slot) : bar
}
