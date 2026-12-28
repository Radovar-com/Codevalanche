"use client"
import { readProjectChatRemoval } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import type { CodevalancheStudioConversationSidebarProps, CodevalancheStudioOverlay, CodevalancheStudioSimpleOverlay } from "./codevalancheStudioConversationSidebarProps"
import { clearStudioComposerDraftState } from "./containers/studioComposerDraftContinuityActions.ts"
import { followCodevalancheStudioProjectPins } from "./codevalancheStudioProjectPins.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react"
import { useRouter } from "next/navigation"
import { useCodevalancheStudioBootHold } from "@/app/studio/_components/boot/CodevalancheStudioBootGate"
import { useCodevalancheStudioFirstSurfaceReadiness } from "./boot/CodevalancheStudioFirstSurfaceReadiness"
import { holdCodevalancheNewTaskKeys, holdCodevalancheNewTaskKeysUntilMade } from "./useCodevalancheStudioPanelFocusReturn"
import { DRAFT_WORKSPACE_CONVERSATION_ID, type CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { dispatchCodevalancheStudioNewChatRequested } from "@/app/studio/_components/codevalancheStudioNewChatEvent"
import { resolveCodevalancheStudioNewTaskTarget } from "@/app/studio/_components/codevalancheStudioNewTaskTarget"
import { useCodevalancheStudioSidebarRoving } from "./useCodevalancheStudioSidebarRoving.ts"

import { CodevalancheStudioSidebarAccountMenu } from "@/app/studio/_components/CodevalancheStudioSidebarAccountMenu"
import { CodevalancheStudioSidebarOverlays } from "./CodevalancheStudioSidebarOverlays"
import { CodevalancheStudioSidebarListsView } from "./CodevalancheStudioSidebarListsView"
import { CodevalancheStudioGuestProjectsRow } from "./CodevalancheStudioGuestProjectsRow"
import { CodevalancheStudioProfileLists } from "./CodevalancheStudioLocalProfiles"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import { createCodevalancheStudioSidebarProjectActions } from "./codevalancheStudioSidebarProjectActions"
import {
  CodevalancheStudioServerRefusalError,
  formatCodevalancheStudioFailure,
  readCodevalancheStudioServerReason,
} from "@/app/studio/_components/codevalancheStudioFailureMessage"
import {
  buildStudioConversationHref,
  buildWorkspaceConversationApiPath,
  fetchWorkspaceConversationList,
  mutateConversation,
  resolveCodevalancheStudioProjectLanding,
} from "@/app/studio/_components/codevalancheStudioConversationData"
import { useCodevalancheStudioSidebarSearchResults } from "./useCodevalancheStudioSidebarSearchResults"
import {
  hideCodevalancheStudioUnusedSideChatConversation,
  hideCodevalancheStudioUnusedSideChatConversations,
  readCodevalancheStudioSideChatConversationIds,
} from "./codevalancheStudioSideChatVisibility"
import { useCodevalancheStudioSidebarConversations } from "./useCodevalancheStudioSidebarConversations"
import { ConversationRow } from "./CodevalancheStudioConversationRow"
import { resolveCodevalancheStudioSidebarRowRunState } from "./codevalancheStudioSidebarRowActivity.ts"
import { useCodevalancheStudioSidebarLiveRuns } from "./useCodevalancheStudioSidebarLiveRuns"
import { useCodevalancheStudioSidebarUnreadRefresh } from "./useCodevalancheStudioSidebarUnreadRefresh"
import { useCodevalancheStudioSidebarManualOrder } from "./useCodevalancheStudioSidebarManualOrder"
import { useCodevalancheStudioSidebarProjectExpansion } from "./useCodevalancheStudioSidebarProjectExpansion"
import { buildCodevalancheStudioSidebarReorderableConversations, buildCodevalancheStudioSidebarReorderableProjects, orderCodevalancheStudioSidebarProjectConversations } from "./codevalancheStudioSidebarManualOrder.ts"
import { CodevalancheStudioSidebarHeader, CodevalancheStudioSidebarRailFrame, CodevalancheStudioSidebarWithoutRail } from "./CodevalancheStudioConversationSidebarButtons"
import { useCodevalancheStudioNewBarEnabled } from "./CodevalancheStudioProjectTabBar"
import { takeCodevalancheStudioSearchRequest } from "./codevalancheStudioSearchRequest"
import { closeCodevalancheStudioHomeBoard, leaveCodevalancheStudioBoardProject, noteCodevalancheStudioBoardSelection, openCodevalancheStudioBoardProject, revealCodevalancheStudioTaskStart, useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore.ts"
import { findCodevalancheStudioUnusedProjectlessTask } from "./codevalancheStudioUnusedTask"
import { useCodevalancheStudioSidebarOrderHold } from "./useCodevalancheStudioSidebarOrderHold"
import { createCodevalancheStudioProjectlessTask } from "./codevalancheStudioProjectlessTask"
import {
  buildConversationOrganizerKey,
  CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE,
  CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY,
  readCodevalancheStudioSidebarOrganizerState,
  wakeSidebarSnoozedConversations,
  writeCodevalancheStudioSidebarOrganizerState,
  type CodevalancheStudioSidebarConversationEntry,
  type CodevalancheStudioSidebarOrganizerState,
} from "./codevalancheStudioSidebarOrganizerModel"
import {
  decideStudioSidebarOrganizerHydration,
  hydrateStudioAppSidebarOrganizerState,
  saveStudioAppSidebarOrganizerState,
} from "./containers/studioDurableUiStateClient.ts"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import type { SidebarTab } from "./codevalancheStudioSidebarCardModel.ts"
import { CodevalancheStudioSidebarCardEnvironmentProvider } from "./codevalancheStudioSidebarCardContext"
import { CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT } from "./CodevalancheStudioNewProjectHost"
import { openCodevalancheStudioNewProject } from "./codevalancheStudioNewProjectDoor"
import { forgetDeletedConversationComposerDrafts } from "./containers/studioComposerDraftStorage.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  useCodevalancheStudioSidebarOrganizerEntries,
  useCodevalancheStudioSidebarOrganizerSync,
} from "./useCodevalancheStudioSidebarOrganizerEntries"
import {
  buildCodevalancheStudioSidebarCardEnvironment,
  createCodevalancheStudioSidebarNavigationHandlers,
  useCodevalancheStudioSidebarProjectDialogState,
} from "./codevalancheStudioSidebarNavigationHandlers"

const sidebarConversationOrderKey = (conversation: CodevalancheWorkspaceConversationSummary) => conversation.id

export function CodevalancheStudioConversationSidebar({
  tabContextRequest, homeDirectory, coordinatorDisplayModel,
  composerDraftStorageSubject,
  showCodevalancheIdentity = false,
  navigationRail,
  workspaces,
  selectedWorkspace,
  conversations: conversationsFromServer,
  selectedConversationId,
  projectWorkerConversationId, onOpenProjectTask,
  settledConversationId = selectedConversationId,
  selectedConversationArchived = false,
  pendingWorkspaceId = null,
  pendingConversationId = null,
  conversationTransientStates: windowTransientStates = {},
  projectId,
  onOpenSettingsSection,
  onNewProject,
  onNavigateConversation,
  onOpenConversation,
  onNavigateWorkspace,
  setError,
}: CodevalancheStudioConversationSidebarProps) {
  // Q48: the side chat's conversation joins this list with its first message.
  // Memoized on the server's array: the list feeds an effect keyed on identity.
  const conversations = useMemo(
    () => hideCodevalancheStudioUnusedSideChatConversation(
      conversationsFromServer,
      readCodevalancheStudioSideChatConversationIds(selectedWorkspace.id),
    ),
    [conversationsFromServer, selectedWorkspace.id],
  )
  const router = useRouter()
  const [isLogoutConfirmOpen, setIsLogoutConfirmOpen] = useState(false)
  const { sidebarNavRef, rovingConversationId, setRovingConversationId, sidebarRowWindow,
    resolveConversationRowTabIndex, handleSidebarRovingKeyDown } = useCodevalancheStudioSidebarRoving(selectedConversationId)
  const [projectTabs, setProjectTabs] = useState<Record<string, SidebarTab>>({})
  const [tasksTab, setTasksTab] = useState<SidebarTab>("open")
  const [sectionExpanded, setSectionExpanded] = useState({ pinned: true, projects: true, tasks: true })
  const isCreating = false
  const [studioOverlay, setStudioOverlay] = useState<CodevalancheStudioOverlay>({ kind: "none" })
  const [searchQuery, setSearchQuery] = useState("")
  const newConversationPointerActivationRef = useRef<string | null>(null)
  const [pinnedProjectIds, setPinnedProjectIds] = useState<Record<string, true>>({})
  useEffect(() => followCodevalancheStudioProjectPins(setPinnedProjectIds), [])
  const {
    projectActionError, setProjectActionError,
    openingCoordinatorFor, setOpeningCoordinatorFor, openingCoordinatorRef,
    projectPendingRename, setProjectPendingRename, projectRenameValue, setProjectRenameValue,
    isRenamingProject, setIsRenamingProject,
    projectPendingRemoval, setProjectPendingRemoval,
    projectPendingArchive, setProjectPendingArchive,
    isArchivingProjectChats, setIsArchivingProjectChats,
    projectContextMenuWorkspaceId, setProjectContextMenuWorkspaceId,
    isRemovingProject, setIsRemovingProject,
  } = useCodevalancheStudioSidebarProjectDialogState()
  // Organizer: project view and order, tasks home and archived view. Hydrated from localStorage after mount (the idiom the
  // collapsed-sidebar flag already uses) so SSR renders the default shape.
  const [organizerState, setOrganizerState] = useState<CodevalancheStudioSidebarOrganizerState>(
    CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE,
  )
  const organizerForTabContext = useRef(organizerState); organizerForTabContext.current = organizerState
  // A known cache can be mirrored for this boot. Durable writes also require
  // a successful read of the organizer document.
  const [organizerHydration, setOrganizerHydration] = useState<"pending" | "read-only" | "cache-only" | "writable">("pending")
  const organizerPreferencesSettled = organizerHydration !== "pending"
  const organizerHydrated = organizerHydration === "cache-only" || organizerHydration === "writable"
  const organizerDurablePublishable = organizerHydration === "writable"
  const firstSurface = useCodevalancheStudioFirstSurfaceReadiness()
  // Do not fan out from provisional defaults. The existing revealed fallback
  // still permits a usable, non-publishing view if preference transport hangs.
  const organizerReadsEnabled = firstSurface.identityAdmitted
    && (organizerPreferencesSettled || firstSurface.revealed)
  /**
   * D38, the visible half. The Archived list is open on first render whenever
   * the route opened an archived conversation, so a click on an archived row
   * leaves the list where it was even if the navigation remounts the sidebar.
   */
  const [isArchivedOpen, setIsArchivedOpen] = useState(selectedConversationArchived)
  const wasSelectedConversationArchivedRef = useRef(selectedConversationArchived)
  useEffect(() => {
    const wasArchived = wasSelectedConversationArchivedRef.current
    wasSelectedConversationArchivedRef.current = selectedConversationArchived
    if (selectedConversationArchived && !wasArchived) setIsArchivedOpen(true)
  }, [selectedConversationArchived])
  const [isCreatingIndividualTask, setIsCreatingIndividualTask] = useState(false)
  const { organizerConversations, organizerConversationsStatus,
    organizerConversationsError, loadWorkspaceConversations, adoptWorkspaceConversations, hasPendingWorkspaceConversations,
  } = useCodevalancheStudioSidebarConversations(workspaces.map((workspace) => workspace.id), {
    workspaceId: selectedWorkspace.id,
    conversations,
  })
  // Q48: every project list leaves out its side chat's conversation until that
  // conversation's first message (codevalancheStudioSideChatVisibility.ts).
  const visibleOrganizerConversations = useMemo(
    () => hideCodevalancheStudioUnusedSideChatConversations(organizerConversations),
    [organizerConversations],
  )
  // DEFERRED: a cross-workspace read for a column the user is not typing into.
  // It keeps the cover up so the sidebar arrives settled rather than as bones,
  // and it no longer decides whether the composer beside it accepts a key.
  const releaseBootGate = useCodevalancheStudioBootHold("studio-sidebar-conversations", "deferred")
  const organizerConversationsStatusRef = useRef(organizerConversationsStatus)
  organizerConversationsStatusRef.current = organizerConversationsStatus
  useEffect(() => {
    if (!organizerPreferencesSettled && !firstSurface.revealed) return
    const timer = window.setTimeout(() => {
      if (organizerConversationsStatusRef.current === "idle" && !hasPendingWorkspaceConversations()) releaseBootGate()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [releaseBootGate, organizerPreferencesSettled, firstSurface.revealed, hasPendingWorkspaceConversations])
  const { liveRunKeys, attention: sidebarAttention, transientStates: conversationTransientStates } = useCodevalancheStudioSidebarLiveRuns(windowTransientStates, { subject: composerDraftStorageSubject, onCoordinatorSummaryChange: () => router.refresh() })
  useCodevalancheStudioSidebarUnreadRefresh({ enabled: organizerReadsEnabled, liveRunKeys, conversationsByWorkspace: visibleOrganizerConversations, loadWorkspaceConversations })
  const [organizerRefreshNonce, setOrganizerRefreshNonce] = useState(0)
  useEffect(() => {
    const onProjectCreated = () => setOrganizerRefreshNonce((nonce) => nonce + 1)
    window.addEventListener(CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT, onProjectCreated)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT, onProjectCreated)
  }, [])
  const onNewProjectDoor = () => openCodevalancheStudioNewProject(() => onNewProject?.())
  // 31 Oct 2026: Open · To review · Done. The tab is this window's view, not a preference.
  const [archivedPendingDelete, setArchivedPendingDelete] = useState<CodevalancheStudioSidebarConversationEntry | null>(null)
  const [archivedPendingActionKey, setArchivedPendingActionKey] = useState<string | null>(null)
  const [isDeletingArchivedConversation, setIsDeletingArchivedConversation] = useState(false)
  const { withHeldSidebarOrder, adoptHeldSidebarOrder, holdSidebarOrder, releaseSidebarOrder,
    setSidebarReorderGestureActive,
  } = useCodevalancheStudioSidebarOrderHold()

  const workspaceIdList = useMemo(() => workspaces.map((workspace) => workspace.id).join("|"), [workspaces])
  const allWorkspaceIds = useMemo(() => workspaces.map((workspace) => workspace.id), [workspaceIdList])
  const [expandedConversationProjectIds, setExpandedConversationProjectIds] = useState<Record<string, true>>({})
  const [allProjectsVisible, setAllProjectsVisible] = useState(false)
  const { organizerIdleSettled } = useCodevalancheStudioSidebarOrganizerSync({
    allWorkspaceIds, visibleOrganizerConversations, organizerConversationsStatus, organizerConversationsStatusRef,
    organizerPreferencesSettled, firstSurfaceRevealed: firstSurface.revealed,
    isArchivedOpen, organizerRefreshNonce, releaseBootGate,
    hasPendingWorkspaceConversations, composerDraftStorageSubject, sidebarNavRef, rovingConversationId,
    selectedConversationId, selectedConversationArchived, expandedConversationProjectIds, allProjectsVisible,
    setRovingConversationId, setExpandedConversationProjectIds, setAllProjectsVisible, setIsArchivedOpen,
  })
  const coordinatorTaskCountsKey = JSON.stringify(workspaces.map(workspace => [workspace.id, workspace.coordinatorSummary?.counts.total ?? 0]))
  const previousCoordinatorTaskCounts = useRef("[]")
  useEffect(() => {
    if (!organizerReadsEnabled) return
    const previous = new Map<string, number>(JSON.parse(previousCoordinatorTaskCounts.current))
    const current: [string, number][] = JSON.parse(coordinatorTaskCountsKey)
    previousCoordinatorTaskCounts.current = coordinatorTaskCountsKey
    const changed = current.filter(([id, count]) => previous.has(id) ? previous.get(id) !== count : count > 0).map(([id]) => id)
    if (changed.length) loadWorkspaceConversations(changed, { force: true })
  }, [organizerReadsEnabled, coordinatorTaskCountsKey, loadWorkspaceConversations])
  useEffect(() => {
    if (!organizerReadsEnabled) return
    loadWorkspaceConversations(allWorkspaceIds)
  }, [organizerReadsEnabled, workspaceIdList, organizerRefreshNonce])
  useEffect(() => {
    if (!organizerReadsEnabled) return
    if (!isArchivedOpen) return
    loadWorkspaceConversations(allWorkspaceIds, { force: true })
  }, [organizerReadsEnabled, isArchivedOpen])
  const {
    tasksHomeWorkspace, taskWorkspaces, archivedProjects, boardProjectWorkspaces, projectWorkspaces,
    taskWorkspaceIds, orderedWorkspaces, visibleWorkspaces, hiddenWorkspaceCount, pinnedConversationEntries,
    organizerTimelineEntries, organizerArchivedEntries, taskEntries, taskEntryByConversationId,
    tasksHomeConversations, coordinatorMode, sidebarListsOrganizerState, organizerListsLoading,
    organizerListsAwaitingFirstRead, retryFailedOrganizerRead, tasksSectionToggleKey, tasksConversationList,
    canonicalConversationsForWorkspace,
  } = useCodevalancheStudioSidebarOrganizerEntries({
    workspaces, selectedWorkspace, conversations, conversationsFromServer, selectedConversationId,
    pendingWorkspaceId, visibleOrganizerConversations, organizerState, organizerConversationsStatus,
    organizerIdleSettled, isArchivedOpen, pinnedProjectIds, allProjectsVisible, expandedConversationProjectIds,
    withHeldSidebarOrder, setOrganizerRefreshNonce,
  })
  const searchOpen = studioOverlay.kind === "search"
  const automationsOpen = studioOverlay.kind === "automations"
  const searchProjectId = studioOverlay.kind === "search" ? studioOverlay.workspaceId ?? null : null
  const searchTasks = studioOverlay.kind === "search" && !!studioOverlay.tasks
  const searchWorkspaces = useMemo(() => searchTasks ? [...taskWorkspaces] : searchProjectId ? workspaces.filter((workspace) => workspace.id === searchProjectId) : workspaces, [searchTasks, taskWorkspaces, searchProjectId, workspaces])
  const { retrySearch, searchResultsQuery, conversationSearchResults, searchResultsWindow, isSearchLoading, isBodySearchLoading,
    searchLoadError, isSearchCoverageComplete, isSearchIncomplete, isSearchLimited, isSearchPending,
  } = useCodevalancheStudioSidebarSearchResults({ workspaces: searchWorkspaces, selectedWorkspaceId: selectedWorkspace.id, conversations, searchOpen, searchQuery })

  // Maintainer, 2 Nov: with the switch on, a board covers the chat and a project opened from it owns this column.
  const newBarEnabled = useCodevalancheStudioNewBarEnabled()
  const homeBoards = useCodevalancheStudioHomeBoards()
  const homeBoard = newBarEnabled ? homeBoards.board : null
  const focusedProject = newBarEnabled && homeBoards.projectId
    ? projectWorkspaces.find((workspace) => workspace.id === homeBoards.projectId) ?? null : null
  const focusedTasks = newBarEnabled && !homeBoard && !focusedProject && !isArchivedOpen && taskWorkspaceIds.has(selectedWorkspace.id) // MENIURI-24n: Archived chats wins
  // Before paint: the sidebar turns in the same frame as the conversation beside it.
  useLayoutEffect(() => {
    if (!noteCodevalancheStudioBoardSelection(`${selectedWorkspace.id}\u0000${selectedConversationId}`)) return
    closeCodevalancheStudioHomeBoard()
    if (!newBarEnabled) return
    // Two states: whatever belongs to a project opens that project, from any list or from search.
    if (projectWorkspaces.some((workspace) => workspace.id === selectedWorkspace.id)) openCodevalancheStudioBoardProject(selectedWorkspace.id)
    else leaveCodevalancheStudioBoardProject()
  }, [newBarEnabled, projectWorkspaces, selectedConversationId, selectedWorkspace.id])
  // #161: a folder opens and closes on the user's gesture only, persisted with the organizer.
  const { isProjectExpanded, toggleProject, revealProject } = useCodevalancheStudioSidebarProjectExpansion({
    organizerState, updateOrganizerState, selectedWorkspaceId: selectedWorkspace.id, selectedConversationId,
    projectWorkspaceIds: projectWorkspaces.map((workspace) => workspace.id), loadWorkspaceConversations,
  })

  useEffect(() => {
    const cached = window.localStorage.getItem(CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY)
    setOrganizerState(readCodevalancheStudioSidebarOrganizerState(window.localStorage))
    // An empty cache means one of two things, and after a restart it is always
    // the second: a first run, or a NEW loopback origin. The shell binds a
    // random one per boot, so the groups the user made and the sections they
    // collapsed are in the profile on disk, not here.
    //
    // The read is asked for on EVERY mount, cache or no cache. A cache entry
    // says what this boot is working from; it never says that the durable
    // document may be overwritten, and a mount that skipped the read used to
    // republish whatever the cache held — including the default shape that a
    // failed-read boot had mirrored into it.
    let cancelled = false
    // The organizer's durable document decides what the sidebar LOOKS like and
    // whether this boot may publish over it. Neither is a submit-gate fact, so
    // it waits behind the boot's request budget; `organizerReadsEnabled` keeps
    // its `firstSurface.revealed` fallback, so a sidebar whose preference read
    // never lands is still usable and still does not publish.
    void runAfterCodevalancheStudioBootAdmission(() => hydrateStudioAppSidebarOrganizerState()).then((hydration) => {
      if (cancelled) return
      const decision = decideStudioSidebarOrganizerHydration({ cachedEntry: cached, ...hydration })
      if (decision.seed) {
        try {
          window.localStorage.setItem(CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_STORAGE_KEY, decision.seed)
        } catch {
          // Quota or privacy mode: the state below still applies for this boot.
        }
        // Re-read through the organizer's own parser, which stays the only
        // thing that understands the shape.
        setOrganizerState(readCodevalancheStudioSidebarOrganizerState(window.localStorage))
      }
      setOrganizerHydration(decision.publishAllowed ? "writable" : decision.mirrorAllowed ? "cache-only" : "read-only")
    }).catch(() => {
      // An unavailable preference read grants neither cache nor durable writes.
      if (!cancelled) setOrganizerHydration("read-only")
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!organizerHydrated) return
    writeCodevalancheStudioSidebarOrganizerState(window.localStorage, organizerState)
    if (!organizerDurablePublishable) return
    saveStudioAppSidebarOrganizerState(JSON.stringify(organizerState))
  }, [organizerDurablePublishable, organizerHydrated, organizerState])

  // f47: a snoozed card opens again on its own when its time comes, also after a restart.
  const snoozedKey = JSON.stringify(organizerState.snoozedConversations ?? {})
  const [snoozeTick, setSnoozeTick] = useState(0)
  // SNOOZE-24n: a snoozed card whose agent now asks for an approval or an answer opens at once.
  // Only the organizer changes: the conversation on screen stays where it is.
  const waitingSnoozedKey = snoozedKey === "{}" ? "" : [...sidebarAttention.keys()]
    .map((key) => key.replace("\u0000", ":")).filter((key) => organizerState.snoozedConversations?.[key] !== undefined).sort().join("\n")
  useEffect(() => {
    if (!organizerHydrated || snoozedKey === "{}") return
    const woken = wakeSidebarSnoozedConversations(organizerState, Date.now(), new Set(waitingSnoozedKey ? waitingSnoozedKey.split("\n") : []))
    if (woken.state !== organizerState) { setOrganizerState(woken.state); return }
    if (woken.nextWakeMs === null) return
    const timer = window.setTimeout(() => setSnoozeTick((tick) => tick + 1), Math.min(Math.max(woken.nextWakeMs - Date.now(), 1_000), 2 ** 31 - 1))
    return () => window.clearTimeout(timer)
    // Keep the wake timer keyed to changes that affect snoozes.
  }, [organizerHydrated, snoozedKey, snoozeTick, waitingSnoozedKey])

  function updateOrganizerState(
    updater: (current: CodevalancheStudioSidebarOrganizerState) => CodevalancheStudioSidebarOrganizerState,
  ) {
    setOrganizerState(updater)
  }

  function conversationsForWorkspace(workspaceId: string): CodevalancheWorkspaceConversationSummary[] | null {
    const cached = canonicalConversationsForWorkspace(workspaceId)
    if (!cached) return null
    const coordinatorId = workspaces.find(workspace => workspace.id === workspaceId)?.coordinatorSummary?.coordinatorConversationId
    return withHeldSidebarOrder("project:" + workspaceId, orderCodevalancheStudioSidebarProjectConversations({
      conversations: cached.filter((conversation) => !conversation.archived
        && (!coordinatorMode || !conversation.coordinatorIntent && conversation.id !== coordinatorId)),
      sortKey: organizerState.sortKey, order: organizerState.conversationOrder?.[workspaceId],
    }), sidebarConversationOrderKey)
  }

  const manualOrder = useCodevalancheStudioSidebarManualOrder({
    organizerState, setOrganizerState, durablePublishable: organizerDurablePublishable,
    projects: () => buildCodevalancheStudioSidebarReorderableProjects({ ordered: orderedWorkspaces, visible: visibleWorkspaces, pinnedProjectIds }),
    conversations: (workspaceId) => buildCodevalancheStudioSidebarReorderableConversations({ conversations: conversationsForWorkspace(workspaceId) ?? [],
      expanded: expandedConversationProjectIds[workspaceId] === true, activeConversationId: selectedConversationId }),
    pinnedConversations: () => ({ rows: pinnedConversationEntries.map((entry) => ({ ...entry.conversation,
      id: buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id) })), reorderable: pinnedConversationEntries.length }),
    liveWorkspaceIds: allWorkspaceIds, adoptHeldOrder: adoptHeldSidebarOrder, setError: setProjectActionError,
    setGestureActive: setSidebarReorderGestureActive,
  })

  /**
   * An individual task gets its OWN app-managed workspace, created for it.
   *
   * No location is asked for and none is stored as a preference: the workspace
   * store places it under Codevalanche's own root because no `rootDir` is sent.
   * The conversation is then created inside that workspace with the projectless
   * binding stamped by the ledger, so "where does this task's work live" is
   * answered durably rather than re-derived from a name the user can change.
   */
  /**
   * Opens a fresh task and lets the composer ask where it belongs.
   *
   * The draft is hosted by the Tasks home so the URL has a workspace to hang
   * on, and it is opened WITHOUT `projectScoped=1` — that flag is precisely
   * what hides the composer's project picker, and the picker is the point here.
   * With no Tasks home yet there is nothing to host a draft, so the first task
   * creates one the old way and lands on it.
   */
  async function handleStartNewTask(options: { readonly inTasks?: boolean } = {}) {
    if (isCreating || isCreatingIndividualTask || !mayLeaveStudioConversation()) return
    setProjectActionError(null)
    setIsArchivedOpen(false)
    // Q47: a selected PROJECT is where the new task starts (the composer's
    // project choice stays open); otherwise the Tasks home, as before. A "New"
    // pressed in the Tasks section itself never starts in a project.
    const target = resolveCodevalancheStudioNewTaskTarget({
      selectedWorkspaceId: options.inTasks ? null : pendingWorkspaceId || selectedWorkspace.id,
      projectWorkspaceIds: projectWorkspaces.map((workspace) => workspace.id),
      tasksHomeWorkspaceId: tasksHomeWorkspace?.id ?? null,
    })
    if (target.kind === "create_individual_task") {
      await handleCreateIndividualTask()
      return
    }
    // The board closes on the gesture itself: the place (a project, or the Tasks
    // home) may already be the selection under it, and then no route change would.
    revealCodevalancheStudioTaskStart(target.kind === "project" ? target.workspaceId : null)
    // A fresh task, in a project or in the Tasks home: the place's unsent draft is not
    // carried into it, the same as the project's own "+" (and the model follows the one rule, Q22).
    clearStudioComposerDraftState(composerDraftStorageSubject, target.workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID)
    dispatchCodevalancheStudioNewChatRequested(target.workspaceId)
    const workspace = workspaces.find((candidate) => candidate.id === target.workspaceId)
    if (workspace) {
      onNavigateWorkspace?.({
        workspaceId: target.workspaceId,
        workspaceName: workspace.name,
        conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
        conversationTitle: studioT("studio.core.newConversation"), // Lot G — G1 (UI-14)
      })
    }
    router.push(buildStudioConversationHref(target.workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID))
  }

  /**
   * The Tasks section's "+", its tabs' "New" and the Tasks board's "New"
   * (owner, 9 Nov 2026: "New task works from a project, not from Tasks").
   * They used to create an empty task at once and open it, so the New task
   * page (logo, question, where the agent works) never showed. They now open
   * that same page, in the Tasks home.
   */
  const handleStartNewIndividualTask = () => handleStartNewTask({ inTasks: true })

  const lastMadeProjectlessTaskRef = useRef<Awaited<ReturnType<typeof createCodevalancheStudioProjectlessTask>> | null>(null)
  async function handleCreateIndividualTask() {
    if (isCreating || isCreatingIndividualTask) return
    setProjectActionError(null)
    setIsArchivedOpen(false)
    // The task made by the last "+" counts until the list shows it (the refresh can take seconds).
    const lastMade = lastMadeProjectlessTaskRef.current
    const lastMadeEntry = lastMade ? taskEntries.find(entry => entry.conversation.id === lastMade.conversation.id) : undefined
    const unused = findCodevalancheStudioUnusedProjectlessTask(taskEntries)
      ?? (lastMade && !lastMadeEntry ? { workspace: { id: lastMade.workspaceId }, conversation: lastMade.conversation } : null)
    if (unused) {
      revealCodevalancheStudioTaskStart(null)
      holdCodevalancheNewTaskKeys({ workspaceId: unused.workspace.id, conversationId: unused.conversation.id })
      onNavigateWorkspace?.({ workspaceId: unused.workspace.id, workspaceName: unused.conversation.title,
        conversationId: unused.conversation.id, conversationTitle: unused.conversation.title })
      router.push(buildStudioConversationHref(unused.workspace.id, unused.conversation.id))
      return
    }
    setIsCreatingIndividualTask(true)
    try {
      const created = await holdCodevalancheNewTaskKeysUntilMade(createCodevalancheStudioProjectlessTask({ title: studioT("studio.core.newTask") }))
      lastMadeProjectlessTaskRef.current = created
      revealCodevalancheStudioTaskStart(null)
      setOrganizerRefreshNonce((nonce) => nonce + 1)
      onNavigateWorkspace?.({
        workspaceId: created.workspaceId,
        workspaceName: created.conversation.title,
        conversationId: created.conversation.id,
        conversationTitle: created.conversation.title,
      })
      router.push(buildStudioConversationHref(created.workspaceId, created.conversation.id))
      // The new workspace is not in `workspaces` yet; the refresh is what puts
      // the task on screen under the Tasks section.
      router.refresh()
    } catch {
      setProjectActionError(studioT("studio.controls.sidebar.individualTaskFailed")) // Lot G — G1 (UI-14)
    } finally {
      setIsCreatingIndividualTask(false)
    }
  }

  async function handleUnarchiveConversation(entry: CodevalancheStudioSidebarConversationEntry) {
    setArchivedPendingActionKey(buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id))
    setProjectActionError(null)
    try {
      await mutateConversation({ workspaceId: entry.workspace.id, conversationId: entry.conversation.id, body: { archived: false } })
      setOrganizerRefreshNonce((nonce) => nonce + 1)
      router.refresh()
    } catch {
      setProjectActionError(studioT("studio.controls.confirm.chatRestoreFailed"))
    } finally {
      setArchivedPendingActionKey(null)
    }
  }

  const {
    isConversationSelected, buildCrossProjectNavigationHandler, resolveOrganizerProjectLabel,
    openStudioSettingsSection, toggleTabContextClosed,
    onOpenCoordinatorConversation, onOpenCoordinator, coordinatorConversationFor,
  } = createCodevalancheStudioSidebarNavigationHandlers({
    workspaces, taskWorkspaces, selectedWorkspace, selectedConversationId, projectWorkerConversationId,
    pendingWorkspaceId, pendingConversationId, projectId, router, onOpenSettingsSection,
    onNavigateConversation, onOpenConversation, onNavigateWorkspace, conversationsForWorkspace,
    canonicalConversationsForWorkspace, openingCoordinatorRef, setOpeningCoordinatorFor,
    setProjectActionError, setOrganizerRefreshNonce, organizerHydrated, organizerDurablePublishable,
    organizerForTabContext, setOrganizerState,
  })

  async function handleDeleteArchivedConversation() {
    const entry = archivedPendingDelete
    if (!entry || isDeletingArchivedConversation) return
    setIsDeletingArchivedConversation(true)
    setProjectActionError(null)
    try {
      const response = await requestCodevalancheRoute(buildWorkspaceConversationApiPath(entry.workspace.id, entry.conversation.id), { method: "DELETE" })
      const payload = await readProjectChatRemoval(response, { workspaceId: entry.workspace.id, conversationId: entry.conversation.id })
      if (!payload.ok) throw new CodevalancheStudioServerRefusalError("chat_delete_refused", payload.error)
      forgetDeletedConversationComposerDrafts(entry.workspace.id, entry.conversation.id)
      setArchivedPendingDelete(null)
      setOrganizerRefreshNonce((nonce) => nonce + 1)
      router.refresh()
    } catch (error) {
      setProjectActionError(formatCodevalancheStudioFailure("studio.controls.confirm.chatDeleteFailed", readCodevalancheStudioServerReason(error)))
    } finally {
      setIsDeletingArchivedConversation(false)
    }
  }

  async function navigateToProjectLanding(workspaceId: string) {
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId)
    if (!workspace) return
    let knownConversations = conversationsForWorkspace(workspaceId)
    if (knownConversations === null) {
      try {
        knownConversations = await fetchWorkspaceConversationList({ workspaceId, signal: new AbortController().signal })
        adoptWorkspaceConversations(workspaceId, knownConversations)
      } catch (error) {
        setProjectActionError(formatCodevalancheStudioFailure("studio.controls.projectMenu.listFailed", readCodevalancheStudioServerReason(error)))
        return
      }
    }
    const landing = resolveCodevalancheStudioProjectLanding(knownConversations)
    const conversationId = landing?.id || DRAFT_WORKSPACE_CONVERSATION_ID
    if ((workspaceId !== selectedWorkspace.id || conversationId !== selectedConversationId) && !mayLeaveStudioConversation()) return
    const href = landing ? buildStudioConversationHref(workspaceId, conversationId) : `${buildStudioConversationHref(workspaceId, conversationId)}&projectScoped=1`
    onNavigateWorkspace?.({ workspaceId, workspaceName: workspace.name, conversationId, conversationTitle: landing?.title || studioT("studio.core.newConversation") })
    router.push(href)
  }

  function handleProjectClick(event: MouseEvent<HTMLAnchorElement>, workspaceId: string) {
    event.preventDefault()
    if (workspaceId === selectedWorkspace.id || isProjectExpanded(workspaceId)) {
      toggleProject(workspaceId)
      return
    }
    revealProject(workspaceId)
    void navigateToProjectLanding(workspaceId)
  }

  function renderOrganizerConversationRow(
    entry: CodevalancheStudioSidebarConversationEntry,
    options: { reorderable?: boolean } = {},
  ) {
    const isSelectedWorkspaceRow = entry.workspace.id === selectedWorkspace.id
    const rowConversations = isSelectedWorkspaceRow
      ? conversations
      : (visibleOrganizerConversations[entry.workspace.id] || []).filter((conversation) => !conversation.archived)
    return (
      <ConversationRow
        conversation={entry.conversation}
        reorderable={options.reorderable}
        rovingTabIndex={resolveConversationRowTabIndex(
          entry.conversation.id,
          isConversationSelected(entry.workspace.id, entry.conversation.id),
        )}
        isActive={isConversationSelected(entry.workspace.id, entry.conversation.id)}
        isRouteActive={isSelectedWorkspaceRow && entry.conversation.id === settledConversationId}
        {...resolveCodevalancheStudioSidebarRowRunState({
          workspaceId: entry.workspace.id, conversationId: entry.conversation.id, isSelectedWorkspace: isSelectedWorkspaceRow,
          transientStates: conversationTransientStates, liveRunKeys,
        })}
        workspaceId={entry.workspace.id}
        workspace={entry.workspace}
        conversations={rowConversations}
        composerDraftStorageSubject={composerDraftStorageSubject}
        onNavigateConversation={isSelectedWorkspaceRow
          ? onNavigateConversation
          : buildCrossProjectNavigationHandler(entry.workspace)}
        onOpenConversation={isSelectedWorkspaceRow ? onOpenConversation : undefined}
      />
    )
  }

  function closeStudioOverlay(kind?: CodevalancheStudioOverlay["kind"]) {
    setStudioOverlay((current) => {
      if (kind && current.kind !== kind) return current
      return { kind: "none" }
    })
  }

  function setSimpleOverlayOpen(kind: CodevalancheStudioSimpleOverlay, open: boolean) {
    if (open) {
      setStudioOverlay({ kind })
      return
    }
    closeStudioOverlay(kind)
  }

  useEffect(() => {
    function handleOpenSearch() {
      if (takeCodevalancheStudioSearchRequest()) setSimpleOverlayOpen("search", true)
    }
    handleOpenSearch() // a Find that arrived while this sidebar was collapsed and unmounted
    window.addEventListener("codevalanche-studio-open-search", handleOpenSearch)
    return () => window.removeEventListener("codevalanche-studio-open-search", handleOpenSearch)
  }, [])

  const {
    openProjectRename, handleToggleProjectPin, handleOpenProjectInExplorer,
    handleRenameProject, handleMarkProjectChatsRead, handleArchiveProjectChats,
    handleRemoveProject,
  } = createCodevalancheStudioSidebarProjectActions({
    conversationsForWorkspace, orderedWorkspaces, activeWorkspaceId: selectedWorkspace.id, router, setError,
    projectPendingRename, setProjectPendingRename, projectRenameValue, setProjectRenameValue,
    isRenamingProject, setIsRenamingProject, projectPendingRemoval, setProjectPendingRemoval,
    isRemovingProject, setIsRemovingProject, projectPendingArchive, setProjectPendingArchive,
    isArchivingProjectChats, setIsArchivingProjectChats, setProjectActionError, setPinnedProjectIds,
    getPinnedProjectIds: () => pinnedProjectIds,
  })

  function toggleConversationListExpanded(workspaceId: string) {
    setExpandedConversationProjectIds((current) => {
      if (current[workspaceId]) {
        const next = { ...current }
        delete next[workspaceId]
        return next
      }
      return { ...current, [workspaceId]: true }
    })
  }

  function handleCreateConversationLinkClick(event: MouseEvent<HTMLAnchorElement>, workspaceId: string) {
    event.stopPropagation()
    if (newConversationPointerActivationRef.current === workspaceId) {
      event.preventDefault()
      newConversationPointerActivationRef.current = null
      return
    }
    // A modified click (new window, etc.) stays the browser's; a plain one (Enter
    // included) is the same in-app move as the pointer, never a full page load.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (!isCreating && mayLeaveStudioConversation()) startProjectConversation(workspaceId, event.currentTarget.getAttribute("href") || buildStudioConversationHref(workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID))
  }

  function handleCreateConversationPointerDown(event: ReactPointerEvent<HTMLAnchorElement>, workspaceId: string, href: string) {
    // Only a plain primary press starts the task: a right-click (context menu) or a
    // modified click must not wipe the project's draft.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    newConversationPointerActivationRef.current = workspaceId
    if (!isCreating && mayLeaveStudioConversation()) startProjectConversation(workspaceId, href)
  }

  function startProjectConversation(workspaceId: string, href: string) {
    // Hold the project open.
    //
    // `isProjectExpanded` answers true for the SELECTED workspace, and a
    // project-scoped draft does not leave the project selected -- so pressing
    // "+" collapsed the very project the user was about to add a conversation
    // to. Measured on 0.2.6475, 2026-09-04: two runs live in `snake-arcade`,
    // three conversations on disk and none archived, and the sidebar showed
    // the project row with nothing under it. Nothing was lost -- reopening the
    // project brought them back -- but while the work was running there was no
    // way to reach it, which is the entire point of running two at once.
    revealProject(workspaceId)
    revealCodevalancheStudioTaskStart(workspaceId)
    setProjectActionError(null)
    clearStudioComposerDraftState(
      composerDraftStorageSubject,
      workspaceId,
      DRAFT_WORKSPACE_CONVERSATION_ID,
    )
    dispatchCodevalancheStudioNewChatRequested(workspaceId)
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId)
    if (workspace) {
      onNavigateWorkspace?.({
        workspaceId,
        workspaceName: workspace.name,
        conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
        conversationTitle: studioT("studio.core.newConversation"), // Lot G — G1 (UI-14)
      })
    }
    router.push(href)
  }

  const closedKeys = new Set(organizerState.closedConversations?.ids ?? [])
  const sidebarCardEnvironment = buildCodevalancheStudioSidebarCardEnvironment({
    attention: sidebarAttention,
    closedKeys,
    organizerHydrated,
    organizerState,
    setOrganizerState,
    setError: setProjectActionError,
  })

  const account = <CodevalancheStudioSidebarAccountMenu
    compact={!!navigationRail}
    navigationRail={!!navigationRail}
    onOpenSettingsSection={openStudioSettingsSection}
    onLogout={() => setIsLogoutConfirmOpen(true)}
  />
  const sidebar = (
    <nav
      aria-label={studioT("studio.core.codevalancheStudioNavigation")}
      aria-hidden={navigationRail?.contextHidden || undefined}
      inert={navigationRail?.contextHidden || undefined}
      data-testid="codevalanche-studio-conversation-sidebar"
      ref={sidebarNavRef}
      onKeyDown={handleSidebarRovingKeyDown}
      className="cv-studio-sidebar flex h-full min-h-0 flex-col bg-[var(--codevalanche-studio-sidebar-bg)] [-webkit-app-region:no-drag]"
    >
      {!navigationRail && !focusedProject && !focusedTasks ? (
        <CodevalancheStudioSidebarHeader
          showCodevalancheIdentity={showCodevalancheIdentity}
          newBarEnabled={newBarEnabled}
          homeBoard={homeBoard}
          creating={isCreatingIndividualTask}
          onStartNewTask={handleStartNewTask}
          onOpenSearch={() => setSimpleOverlayOpen("search", true)}
          onOpenAutomations={() => setSimpleOverlayOpen("automations", true)}
        />
      ) : null}
      {/* The local list owns the shared D23 scroll container and pointer freeze. */}
      <CodevalancheStudioSidebarCardEnvironmentProvider value={sidebarCardEnvironment}>
      <CodevalancheStudioProfileLists onManage={() => openStudioSettingsSection("connections")}>
      <CodevalancheStudioSidebarListsView {...{
        tabContextRequest, tabContextReady: organizerPreferencesSettled, tabContextWritable: organizerHydrated, onTabContextToggleClosed: toggleTabContextClosed, newBarEnabled, homeBoard, focusedProject, focusedTasks, taskWorkspaceIds, loadWorkspaceConversations,
        projectFavoritesInRail: !!navigationRail,
        onSearchProject: (workspaceId: string) => setStudioOverlay({ kind: "search", workspaceId }), onSearchTasks: () => setStudioOverlay({ kind: "search", tasks: true }),
        projectTabs, setProjectTabs, tasksTab, setTasksTab, sectionExpanded, setSectionExpanded, attention: sidebarAttention, closedKeys, coordinatorConversationFor,
        onOpenProject: (workspaceId: string) => { revealProject(workspaceId); void navigateToProjectLanding(workspaceId) },
        homeDirectory, coordinatorDisplayModel, coordinatorMode, workspaces, onOpenCoordinator, openingCoordinatorFor, onOpenCoordinatorConversation,
        composerDraftStorageSubject, conversationTransientStates, liveRunKeys, selectedConversationId, settledConversationId, isConversationSelected,
        selectedWorkspace, onNavigateConversation, onOpenConversation, onOpenProjectTask, onNewProject: onNewProjectDoor,
        organizerState: sidebarListsOrganizerState, organizerConversationsStatus, organizerConversationsError, organizerTimelineEntries, organizerArchivedEntries, pinnedConversationEntries,
        organizerListsLoading, organizerListsAwaitingFirstRead, tasksConversationList, tasksHomeConversations, taskEntryByConversationId,
        tasksSectionToggleKey, projectWorkspaces, boardProjectWorkspaces, archivedProjects, orderedWorkspaces, visibleWorkspaces,
        hiddenWorkspaceCount, allProjectsVisible, setAllProjectsVisible, expandedConversationProjectIds, pinnedProjectIds,
        // A rename's refusal is said inside the rename dialog, not behind it.
        projectActionError: projectPendingRename ? null : projectActionError, projectContextMenuWorkspaceId, setProjectContextMenuWorkspaceId,
        isArchivedOpen, archivedPendingActionKey, isCreating, isCreatingIndividualTask, isProjectExpanded,
        canonicalConversationsForWorkspace, conversationsForWorkspace, retryFailedOrganizerRead, holdSidebarOrder, releaseSidebarOrder, toggleConversationListExpanded, manualOrder,
        updateOrganizerState, handleToggleProjectPin, openProjectRename, handleOpenProjectInExplorer, handleMarkProjectChatsRead, handleRemoveProject,
        handleProjectClick, handleCreateConversationLinkClick, handleCreateConversationPointerDown,
        // The Tasks section's "+" and "New" open the New task page (see handleStartNewIndividualTask).
        handleCreateIndividualTask: handleStartNewIndividualTask,
        handleUnarchiveConversation, buildCrossProjectNavigationHandler, renderOrganizerConversationRow, resolveOrganizerProjectLabel,
        resolveConversationRowTabIndex, setOrganizerRefreshNonce, setArchivedPendingDelete, setProjectPendingRemoval, setProjectPendingArchive,
        rowWindow: sidebarRowWindow,
        onProjectViewChange: (projectView) => updateOrganizerState((current) => ({ ...current, projectView })),
        onSortKeyChange: (sortKey) => updateOrganizerState((current) => ({ ...current, sortKey })),
        onToggleArchived: () => setIsArchivedOpen((current) => !current),
      }} />
      </CodevalancheStudioProfileLists>
      </CodevalancheStudioSidebarCardEnvironmentProvider>
      <CodevalancheStudioGuestProjectsRow onOpen={() => setIsLogoutConfirmOpen(true)} />
      {!navigationRail && account}
      <CodevalancheStudioSidebarOverlays {...{
        workspaces, selectedWorkspace, selectedConversationId, onNewProject: onNewProjectDoor, setError,
        retrySearch, searchResultsQuery, router, searchOpen, searchInProject: !!searchProjectId || searchTasks, searchInTasks: searchTasks, newBarEnabled, automationsBoardOpen: homeBoard === "automations", pagesBoardOpen: homeBoard === "pages", archivedProjects, navigateToProjectLanding, canonicalConversationsForWorkspace, automationsOpen, searchQuery, setSearchQuery,
        searchResultsWindow, conversationSearchResults, projectWorkspaces, isSearchLoading: isSearchLoading || isSearchPending, isBodySearchLoading,
        searchLoadError, isSearchCoverageComplete, isSearchIncomplete, isSearchLimited, closeStudioOverlay, setSimpleOverlayOpen, projectPendingRename, setProjectPendingRename,
        projectRenameValue, setProjectRenameValue, isRenamingProject, handleRenameProject, archivedPendingDelete,
        setArchivedPendingDelete, isDeletingArchivedConversation, handleDeleteArchivedConversation, projectPendingRemoval, setProjectPendingRemoval,
        isRemovingProject, handleRemoveProject, projectPendingArchive, setProjectPendingArchive, isArchivingProjectChats,
        handleArchiveProjectChats, projectActionError, setProjectActionError, isLogoutConfirmOpen, setIsLogoutConfirmOpen,
      }} />
    </nav>
  )
  if (!navigationRail) return <CodevalancheStudioSidebarWithoutRail>{sidebar}</CodevalancheStudioSidebarWithoutRail>
  return <CodevalancheStudioSidebarRailFrame
    contextHidden={navigationRail.contextHidden} homeBoard={homeBoard}
    projectWorkspaces={projectWorkspaces} orderedWorkspaces={orderedWorkspaces} pinnedProjectIds={pinnedProjectIds}
    focusedProjectId={focusedProject?.id ?? null} selectedWorkspaceId={selectedWorkspace.id}
    revealProject={revealProject} navigateToProjectLanding={navigateToProjectLanding}
    account={account} sidebar={sidebar}
  />
}
