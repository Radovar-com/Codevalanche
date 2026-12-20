"use client"

import { useEffect, useMemo, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { useCodevalancheStudioArchivedProjects } from "./project-settings/useCodevalancheStudioArchivedProjects.ts"
import { SIDEBAR_VISIBLE_PROJECT_LIMIT } from "./CodevalancheStudioSidebarListsView"
import { forgetCodevalancheStudioSidebarConversations } from "./useCodevalancheStudioSidebarConversations"
import {
  orderCodevalancheStudioSidebarPinnedConversations,
  orderCodevalancheStudioSidebarProjects,
} from "./codevalancheStudioSidebarManualOrder.ts"
import { buildSidebarConversationUniverse } from "./codevalancheStudioSidebarConversationModel"
import { buildCodevalancheStudioSidebarConversationList } from "./codevalancheStudioSidebarListModel"
import { listCodevalancheStudioTaskWorkspaces } from "./codevalancheStudioProjectlessTask"
import {
  buildConversationOrganizerKey,
  partitionSidebarConversationEntries,
  resolveTasksHomeWorkspace,
  sortSidebarConversationEntries,
  type CodevalancheStudioSidebarConversationEntry,
  type CodevalancheStudioSidebarOrganizerState,
} from "./codevalancheStudioSidebarOrganizerModel"
import { useCodevalancheStudioSidebarViewState } from "./useCodevalancheStudioSidebarViewState"
import {
  filterCodevalancheStudioAutomationRunEntries,
  useCodevalancheStudioAutomationRunVisibility,
} from "./useCodevalancheStudioAutomationRunVisibility"

/** Render keys for the order freeze. One per list shape the sidebar renders. */
function sidebarEntryOrderKey(entry: CodevalancheStudioSidebarConversationEntry): string {
  return buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id)
}

export function useCodevalancheStudioSidebarOrganizerSync(input: {
  allWorkspaceIds: string[]
  visibleOrganizerConversations: Record<string, CodevalancheWorkspaceConversationSummary[]>
  organizerConversationsStatus: "idle" | "loading" | "ready" | "error"
  organizerConversationsStatusRef: RefObject<"idle" | "loading" | "ready" | "error">
  organizerPreferencesSettled: boolean
  firstSurfaceRevealed: boolean
  isArchivedOpen: boolean
  organizerRefreshNonce: number
  releaseBootGate: () => void
  hasPendingWorkspaceConversations: () => boolean
  composerDraftStorageSubject: unknown
  sidebarNavRef: RefObject<HTMLElement | null>
  rovingConversationId: string | null
  selectedConversationId: string
  selectedConversationArchived: boolean
  expandedConversationProjectIds: Record<string, true>
  allProjectsVisible: boolean
  setRovingConversationId: Dispatch<SetStateAction<string | null>>
  setExpandedConversationProjectIds: Dispatch<SetStateAction<Record<string, true>>>
  setAllProjectsVisible: Dispatch<SetStateAction<boolean>>
  setIsArchivedOpen: Dispatch<SetStateAction<boolean>>
}) {
  const scope = JSON.stringify(input.composerDraftStorageSubject ?? "local")
  const loadersMayStart = input.organizerPreferencesSettled || input.firstSurfaceRevealed
  const agendaKey = useMemo(
    () => JSON.stringify([scope, [...input.allWorkspaceIds].sort()]),
    [scope, input.allWorkspaceIds],
  )
  // Each turn belongs to the mounted agenda that scheduled it. Reentering a
  // project set after switching away gives its loaders a new turn.
  const agenda = useMemo(() => ({ key: agendaKey, loadersMayStart }), [agendaKey, loadersMayStart])
  const [confirmedIdleAgenda, setConfirmedIdleAgenda] = useState<typeof agenda | null>(null)

  useEffect(() => {
    if (!input.organizerPreferencesSettled && !input.firstSurfaceRevealed) return
    if (input.organizerConversationsStatus === "ready" || input.organizerConversationsStatus === "error") {
      input.releaseBootGate()
    }
  }, [input.organizerConversationsStatus, input.releaseBootGate, input.organizerPreferencesSettled, input.firstSurfaceRevealed])

  // The same moment, for the empty lines: idle after the loaders had their turn
  // means nothing will be read, and "No tasks yet." may be drawn.
  useEffect(() => {
    if (!input.organizerPreferencesSettled && !input.firstSurfaceRevealed) return
    const timer = window.setTimeout(() => {
      if (input.organizerConversationsStatusRef.current !== "idle" || input.hasPendingWorkspaceConversations()) return
      setConfirmedIdleAgenda(agenda)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [agenda, input.organizerPreferencesSettled, input.firstSurfaceRevealed, input.hasPendingWorkspaceConversations, input.organizerConversationsStatusRef])

  useCodevalancheStudioSidebarViewState({
    scope,
    navRef: input.sidebarNavRef,
    contentReady: input.organizerPreferencesSettled && input.organizerConversationsStatus === "ready"
      && input.allWorkspaceIds.every((id) => Object.hasOwn(input.visibleOrganizerConversations, id))
      && !input.hasPendingWorkspaceConversations(),
    state: {
      rovingConversationId: input.rovingConversationId,
      selectedConversationId: input.selectedConversationId,
      expandedConversationProjectIds: input.expandedConversationProjectIds,
      allProjectsVisible: input.allProjectsVisible,
      isArchivedOpen: input.isArchivedOpen,
    },
    restore: (saved) => {
      if (saved.selectedConversationId === input.selectedConversationId) input.setRovingConversationId(saved.rovingConversationId)
      input.setExpandedConversationProjectIds(saved.expandedConversationProjectIds)
      input.setAllProjectsVisible(saved.allProjectsVisible)
      input.setIsArchivedOpen(input.selectedConversationArchived || saved.isArchivedOpen)
    },
  })

  useEffect(() => {
    if (input.organizerRefreshNonce === 0) return
    forgetCodevalancheStudioSidebarConversations()
  }, [input.organizerRefreshNonce])

  return { organizerIdleSettled: confirmedIdleAgenda === agenda }
}

export function useCodevalancheStudioSidebarOrganizerEntries(input: {
  workspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspace: CodevalancheWorkspaceSummary
  conversations: CodevalancheWorkspaceConversationSummary[]
  conversationsFromServer: CodevalancheWorkspaceConversationSummary[]
  selectedConversationId: string
  pendingWorkspaceId: string | null
  visibleOrganizerConversations: Record<string, CodevalancheWorkspaceConversationSummary[]>
  organizerState: CodevalancheStudioSidebarOrganizerState
  organizerConversationsStatus: "idle" | "loading" | "ready" | "error"
  organizerIdleSettled: boolean
  isArchivedOpen: boolean
  pinnedProjectIds: Record<string, true>
  allProjectsVisible: boolean
  expandedConversationProjectIds: Record<string, true>
  withHeldSidebarOrder: <T>(listId: string, items: T[], keyOf: (item: T) => string) => T[]
  setOrganizerRefreshNonce: Dispatch<SetStateAction<number>>
}) {
  // The tasks home is a real workspace, but the sidebar renders it as the
  // Tasks section — never as a project row.
  const tasksHomeWorkspace = useMemo(
    () => resolveTasksHomeWorkspace(input.workspaces, input.organizerState.tasksHomeWorkspaceId),
    [input.workspaces, input.organizerState.tasksHomeWorkspaceId],
  )
  /**
   * The app-managed workspaces that hold projectless tasks.
   *
   * Read from each workspace's OWN reserved role, plus the legacy shared
   * "Tasks" home when an older install still has one. A task workspace is NOT a
   * project row: it is Codevalanche's own storage for one standalone task, and
   * listing it under Projects would invite the user to treat it as theirs.
   */
  const taskWorkspaces = useMemo(
    () => listCodevalancheStudioTaskWorkspaces({
      workspaces: input.workspaces,
      conversationsByWorkspace: input.visibleOrganizerConversations,
      legacyTasksHomeWorkspaceId: tasksHomeWorkspace?.id ?? null,
    }),
    [input.workspaces, input.visibleOrganizerConversations, tasksHomeWorkspace?.id],
  )

  // Owner, 10 Nov 2026: a project leaves the left bar only when it is archived from Project settings.
  // A coordinator that is off (an old "Archived" mission) is a pause: the project stays.
  const archivedProjects = useCodevalancheStudioArchivedProjects()
  const boardProjectWorkspaces = useMemo(() => {
    const ids = new Set(taskWorkspaces.map((workspace) => workspace.id))
    return input.workspaces.filter((workspace) => !ids.has(workspace.id))
  }, [taskWorkspaces, input.workspaces])
  const projectWorkspaces = useMemo(
    () => boardProjectWorkspaces.filter((workspace) => !(workspace.id in archivedProjects)),
    [boardProjectWorkspaces, archivedProjects],
  )
  const taskWorkspaceIds = useMemo(
    () => new Set(taskWorkspaces.map((workspace) => workspace.id)),
    [taskWorkspaces],
  )

  const { organizerState, pinnedProjectIds, organizerConversationsStatus } = input
  // Pinned first, then recency -- or, in "manual" mode, the user's drag order (report 5).
  const orderedWorkspacesSorted = useMemo(
    () => orderCodevalancheStudioSidebarProjects({ workspaces: projectWorkspaces, pinnedProjectIds, sortKey: organizerState.sortKey, projectOrder: organizerState.projectOrder }),
    [pinnedProjectIds, projectWorkspaces, organizerState.sortKey, organizerState.projectOrder],
  )
  const heldWorkspaces = input.withHeldSidebarOrder("projects", orderedWorkspacesSorted, (workspace) => workspace.id)
  // A deliberate project pin changes sections even while its former place is
  // held. Keep the freeze inside each section, never across the pinned line.
  const firstUnpinnedProjectIndex = heldWorkspaces.findIndex((workspace) => input.pinnedProjectIds[workspace.id] !== true)
  const orderedWorkspaces = firstUnpinnedProjectIndex >= 0
    && heldWorkspaces.slice(firstUnpinnedProjectIndex + 1).some((workspace) => input.pinnedProjectIds[workspace.id] === true)
    ? [...heldWorkspaces.filter((workspace) => input.pinnedProjectIds[workspace.id] === true), ...heldWorkspaces.filter((workspace) => input.pinnedProjectIds[workspace.id] !== true)]
    : heldWorkspaces
  const visibleWorkspaces = useMemo(() => {
    if (input.allProjectsVisible || orderedWorkspaces.length <= SIDEBAR_VISIBLE_PROJECT_LIMIT) {
      return orderedWorkspaces
    }
    const head = orderedWorkspaces.slice(0, SIDEBAR_VISIBLE_PROJECT_LIMIT)
    const selectedId = input.pendingWorkspaceId || input.selectedWorkspace.id
    if (!head.some((workspace) => workspace.id === selectedId)) {
      const selected = orderedWorkspaces.find((workspace) => workspace.id === selectedId)
      if (selected) head.push(selected)
    }
    return head
  }, [input.allProjectsVisible, orderedWorkspaces, input.pendingWorkspaceId, input.selectedWorkspace.id])
  const hiddenWorkspaceCount = orderedWorkspaces.length - visibleWorkspaces.length

  // One merged conversation universe, straight from the per-workspace cache.
  const automationRunVisibilityWorkspaces = useMemo(
    () => input.workspaces.filter((workspace) => (input.visibleOrganizerConversations[workspace.id] || [])
      .some((conversation) => !conversation.automationProvenance)),
    [input.workspaces, input.visibleOrganizerConversations],
  )
  const automationRunVisibility = useCodevalancheStudioAutomationRunVisibility(automationRunVisibilityWorkspaces)
  const organizerAllConversations = useMemo(() => {
    return filterCodevalancheStudioAutomationRunEntries(buildSidebarConversationUniverse({
      workspaces: input.workspaces,
      conversationsByWorkspace: input.visibleOrganizerConversations,
      selectedWorkspaceId: input.selectedWorkspace.id,
      conversations: input.conversations,
    }), automationRunVisibility)
  }, [input.visibleOrganizerConversations, input.workspaces, automationRunVisibility, input.selectedWorkspace.id, input.conversations])

  const sidebarConversationEntries = useMemo(
    () => partitionSidebarConversationEntries(organizerAllConversations),
    [organizerAllConversations],
  )
  const pinnedConversationEntriesSorted = useMemo(
    () => orderCodevalancheStudioSidebarPinnedConversations({
      entries: sidebarConversationEntries.pinned,
      sortKey: input.organizerState.sortKey,
      order: input.organizerState.pinnedConversationOrder,
    }),
    [sidebarConversationEntries, input.organizerState.sortKey, input.organizerState.pinnedConversationOrder],
  )
  const pinnedConversationEntries = input.withHeldSidebarOrder(
    "pinned-conversations",
    pinnedConversationEntriesSorted,
    sidebarEntryOrderKey,
  )

  const organizerTimelineEntriesSorted = useMemo(
    () => sortSidebarConversationEntries(sidebarConversationEntries.active, input.organizerState.sortKey),
    [sidebarConversationEntries, input.organizerState.sortKey],
  )
  const organizerTimelineEntries = input.withHeldSidebarOrder(
    "timeline",
    organizerTimelineEntriesSorted,
    sidebarEntryOrderKey,
  )
  const organizerArchivedEntriesSorted = useMemo(
    () => sortSidebarConversationEntries(sidebarConversationEntries.archived, "updated"),
    [sidebarConversationEntries],
  )
  const organizerArchivedEntries = input.withHeldSidebarOrder(
    "archived",
    organizerArchivedEntriesSorted,
    sidebarEntryOrderKey,
  )

  const taskEntriesSorted = useMemo(() => {
    const entries = sidebarConversationEntries.active.filter((entry) =>
      taskWorkspaceIds.has(entry.workspace.id))
    return sortSidebarConversationEntries(entries, "updated")
  }, [sidebarConversationEntries, taskWorkspaceIds])
  const taskEntries = input.withHeldSidebarOrder("tasks", taskEntriesSorted, sidebarEntryOrderKey)
  const taskEntryByConversationId = useMemo(
    () => new Map(taskEntries.map((entry) => [entry.conversation.id, entry])),
    [taskEntries],
  )
  const tasksHomeConversations = useMemo(
    () => taskEntries.map((entry) => entry.conversation),
    [taskEntries],
  )
  const coordinatorSelected = input.conversationsFromServer.some((row) => row.id === input.selectedConversationId && row.coordinatorIntent)
    || input.selectedWorkspace.coordinatorSummary?.coordinatorConversationId === input.selectedConversationId
  // Approved mockup (tab "Bara din stânga"): every project shows its coordinator first, from day one, not only
  // while the coordinator chat is open. The Projects view gets that layout; Group and Timeline keep theirs.
  const coordinatorMode = coordinatorSelected
    || !input.isArchivedOpen && input.organizerState.projectView === "by-project"
  const hasSidebarContent = projectWorkspaces.length > 0
    || pinnedConversationEntries.length > 0
    || tasksHomeConversations.length > 0
    || organizerArchivedEntries.length > 0
  const sidebarListsOrganizerState = coordinatorMode
    ? { ...input.organizerState, projectView: "by-project" as const, projectsSectionCollapsed: false }
    : hasSidebarContent || input.isArchivedOpen
      ? input.organizerState
      : {
          ...input.organizerState,
          projectView: "by-project" as const,
          projectsSectionCollapsed: false,
          tasksSectionCollapsed: false,
        }
  const organizerListsLoading = input.organizerConversationsStatus === "loading"
  const organizerListsAwaitingFirstRead = organizerListsLoading
    || (input.organizerConversationsStatus === "idle" && !input.organizerIdleSettled)
  const retryFailedOrganizerRead = organizerConversationsStatus === "error"
    ? () => input.setOrganizerRefreshNonce((nonce) => nonce + 1)
    : null

  // A constant, not a workspace id: the Tasks section now spans every
  // app-managed task workspace, so keying its "Show more" state on one of them
  // would reset the toggle whenever that particular task was removed.
  const tasksSectionToggleKey = "__codevalanche-tasks-home__"
  const tasksConversationList = buildCodevalancheStudioSidebarConversationList({
    conversations: tasksHomeConversations,
    expanded: input.expandedConversationProjectIds[tasksSectionToggleKey] === true,
    activeConversationId: input.selectedConversationId,
  })

  function canonicalConversationsForWorkspace(workspaceId: string): CodevalancheWorkspaceConversationSummary[] | null {
    return input.visibleOrganizerConversations[workspaceId] ?? (workspaceId === input.selectedWorkspace.id ? input.conversations : null)
  }

  return {
    tasksHomeWorkspace,
    taskWorkspaces,
    archivedProjects,
    boardProjectWorkspaces,
    projectWorkspaces,
    taskWorkspaceIds,
    orderedWorkspaces,
    visibleWorkspaces,
    hiddenWorkspaceCount,
    pinnedConversationEntries,
    organizerTimelineEntries,
    organizerArchivedEntries,
    taskEntries,
    taskEntryByConversationId,
    tasksHomeConversations,
    coordinatorMode,
    sidebarListsOrganizerState,
    organizerListsLoading,
    organizerListsAwaitingFirstRead,
    retryFailedOrganizerRead,
    tasksSectionToggleKey,
    tasksConversationList,
    canonicalConversationsForWorkspace,
  }
}
