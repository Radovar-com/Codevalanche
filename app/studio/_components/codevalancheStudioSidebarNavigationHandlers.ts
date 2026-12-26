"use client"

import { useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react"
import type { useRouter } from "next/navigation"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheDesktopSettingsSection } from "./codevalancheDesktopSettingsPanelModel"
import type { CodevalancheStudioConversationSidebarProps } from "./codevalancheStudioConversationSidebarProps"
import { buildStudioConversationHref } from "@/app/studio/_components/codevalancheStudioConversationData"
import {
  codevalancheStudioSnoozeUntilTomorrow,
  snoozeSidebarConversation,
  toggleSidebarClosedConversation,
  toggleSidebarConversationLabel,
  writeCodevalancheStudioSidebarOrganizerState,
  type CodevalancheStudioSidebarOrganizerState,
} from "./codevalancheStudioSidebarOrganizerModel"
import { saveStudioAppSidebarOrganizerState } from "./containers/studioDurableUiStateClient.ts"
import { sidebarClosedKey } from "./codevalancheStudioSidebarCardModel.ts"
import type { CodevalancheStudioSidebarCardEnvironment } from "./codevalancheStudioSidebarCardContext"

type ProjectOperation = "rename" | "archive" | "remove"

export function useCodevalancheStudioSidebarProjectDialogState() {
  const [pendingOperations, setPendingOperations] = useState<ReadonlySet<ProjectOperation>>(() => new Set())
  const { setIsRenamingProject, setIsArchivingProjectChats, setIsRemovingProject } = useMemo(() => {
    function setterFor(operation: ProjectOperation): Dispatch<SetStateAction<boolean>> {
      return (update) => setPendingOperations((current) => {
        const previous = current.has(operation)
        const pending = typeof update === "function" ? update(previous) : update
        if (pending === previous) return current
        const next = new Set(current)
        if (pending) next.add(operation)
        else next.delete(operation)
        return next
      })
    }

    return {
      setIsRenamingProject: setterFor("rename"),
      setIsArchivingProjectChats: setterFor("archive"),
      setIsRemovingProject: setterFor("remove"),
    }
  }, [setPendingOperations])
  const [projectActionError, setProjectActionError] = useState<string | null>(null)
  // The project whose "+" is making its Coordonator: its "+" turns into a
  // spinner at once and a second press waits for the first (ui-1141: it read
  // as doing nothing for 11.7 s).
  const [openingCoordinatorFor, setOpeningCoordinatorFor] = useState<string | null>(null)
  const openingCoordinatorRef = useRef<string | null>(null)
  const [projectPendingRename, setProjectPendingRename] = useState<CodevalancheWorkspaceSummary | null>(null)
  const [projectRenameValue, setProjectRenameValue] = useState("")
  const [projectPendingRemoval, setProjectPendingRemovalState] = useState<CodevalancheWorkspaceSummary | null>(null)
  // Lot G — G1 (UI-11): the project whose chats "Archive chats" asks about, and the archive in flight.
  const [projectPendingArchive, setProjectPendingArchiveState] = useState<CodevalancheWorkspaceSummary | null>(null)
  function setProjectPendingRemoval(workspace: CodevalancheWorkspaceSummary | null) {
    setProjectActionError(null)
    setProjectPendingRemovalState(workspace)
  }
  function setProjectPendingArchive(workspace: CodevalancheWorkspaceSummary | null) {
    setProjectActionError(null)
    setProjectPendingArchiveState(workspace)
  }
  /** Which project row has its options menu raised, from either gesture. */
  const [projectContextMenuWorkspaceId, setProjectContextMenuWorkspaceId] = useState<string | null>(null)

  return {
    projectActionError,
    setProjectActionError,
    openingCoordinatorFor,
    setOpeningCoordinatorFor,
    openingCoordinatorRef,
    projectPendingRename,
    setProjectPendingRename,
    projectRenameValue,
    setProjectRenameValue,
    isRenamingProject: pendingOperations.has("rename"),
    setIsRenamingProject,
    projectPendingRemoval,
    setProjectPendingRemoval,
    projectPendingArchive,
    setProjectPendingArchive,
    isArchivingProjectChats: pendingOperations.has("archive"),
    setIsArchivingProjectChats,
    projectContextMenuWorkspaceId,
    setProjectContextMenuWorkspaceId,
    isRemovingProject: pendingOperations.has("remove"),
    setIsRemovingProject,
  }
}

export function createCodevalancheStudioSidebarNavigationHandlers(input: {
  workspaces: CodevalancheWorkspaceSummary[]
  taskWorkspaces: readonly CodevalancheWorkspaceSummary[]
  selectedWorkspace: CodevalancheWorkspaceSummary
  selectedConversationId: string
  projectWorkerConversationId?: string | null
  pendingWorkspaceId: string | null
  pendingConversationId: string | null
  projectId?: string | null
  router: ReturnType<typeof useRouter>
  onOpenSettingsSection?: CodevalancheStudioConversationSidebarProps["onOpenSettingsSection"]
  onNavigateConversation?: CodevalancheStudioConversationSidebarProps["onNavigateConversation"]
  onOpenConversation?: CodevalancheStudioConversationSidebarProps["onOpenConversation"]
  onNavigateWorkspace?: CodevalancheStudioConversationSidebarProps["onNavigateWorkspace"]
  conversationsForWorkspace: (workspaceId: string) => CodevalancheWorkspaceConversationSummary[] | null
  canonicalConversationsForWorkspace: (workspaceId: string) => CodevalancheWorkspaceConversationSummary[] | null
  openingCoordinatorRef: { current: string | null }
  setOpeningCoordinatorFor: Dispatch<SetStateAction<string | null>>
  setProjectActionError: Dispatch<SetStateAction<string | null>>
  setOrganizerRefreshNonce: Dispatch<SetStateAction<number>>
  organizerHydrated: boolean
  organizerDurablePublishable: boolean
  organizerForTabContext: { current: CodevalancheStudioSidebarOrganizerState }
  setOrganizerState: Dispatch<SetStateAction<CodevalancheStudioSidebarOrganizerState>>
}) {
  // One row is selected at a time: a click on another project moves the selection at once, not when its page lands.
  function isConversationSelected(workspaceId: string, conversationId: string) {
    if (!input.pendingWorkspaceId && input.projectWorkerConversationId && workspaceId === input.selectedWorkspace.id) {
      return conversationId === input.projectWorkerConversationId
    }
    return input.pendingWorkspaceId && input.pendingConversationId
      ? workspaceId === input.pendingWorkspaceId && conversationId === input.pendingConversationId
      : workspaceId === input.selectedWorkspace.id && conversationId === input.selectedConversationId
  }

  function buildCrossProjectNavigationHandler(workspace: CodevalancheWorkspaceSummary) {
    return (conversation: CodevalancheWorkspaceConversationSummary) => {
      input.onNavigateWorkspace?.({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
      })
    }
  }

  function resolveOrganizerProjectLabel(workspaceId: string) {
    // Every app-managed task workspace reads as "Tasks", not as its generated
    // directory name: those names exist to keep folders apart on disk, and
    // showing one in a project column would look like a project the user does
    // not remember creating.
    if (input.taskWorkspaces.some((workspace) => workspace.id === workspaceId)) return "Tasks"
    return input.workspaces.find((workspace) => workspace.id === workspaceId)?.name || "Project"
  }

  function buildStudioSettingsHref(section: CodevalancheDesktopSettingsSection) {
    const params = new URLSearchParams()
    params.set("workspaceId", input.selectedWorkspace.id)
    // No conversation selected is no conversation: there is no "General" to name.
    if (input.selectedConversationId) params.set("conversationId", input.selectedConversationId)
    params.set("section", section)
    if (input.projectId) {
      params.set("project", input.projectId)
    }
    return `/studio/settings?${params.toString()}`
  }

  function openStudioSettingsSection(section: CodevalancheDesktopSettingsSection) {
    if (input.onOpenSettingsSection) {
      input.onOpenSettingsSection(section)
      return
    }
    input.router.push(buildStudioSettingsHref(section))
  }

  function toggleTabContextClosed(workspaceId: string, conversationId: string) {
    if (!input.organizerHydrated) return
    const current = input.organizerForTabContext.current, key = sidebarClosedKey(workspaceId, conversationId)
    const next = toggleSidebarClosedConversation(current, key, !(current.closedConversations?.ids ?? []).includes(key), new Date().toISOString())
    if (!next) { input.setProjectActionError(studioT("studio.conversation.updateFailed")); return }
    input.organizerForTabContext.current = next; input.setOrganizerState(next)
    writeCodevalancheStudioSidebarOrganizerState(window.localStorage, next)
    if (input.organizerDurablePublishable) saveStudioAppSidebarOrganizerState(JSON.stringify(next))
  }

  function onOpenCoordinatorConversation(workspace: CodevalancheWorkspaceSummary, conversationId: string, requestEventRef?: string) {
    const known = input.conversationsForWorkspace(workspace.id)?.find((row) => row.id === conversationId)
    if (!requestEventRef && workspace.id === input.selectedWorkspace.id && known && input.onOpenConversation?.(known)) return
    if (workspace.id === input.selectedWorkspace.id && known) input.onNavigateConversation?.(known)
    else input.onNavigateWorkspace?.({
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      conversationId,
      conversationTitle: known?.title ?? studioT("studio.coordinator.title"),
    })
    input.router.push(buildStudioConversationHref(workspace.id, conversationId)
      + (requestEventRef ? `#projects-native-request-${encodeURIComponent(requestEventRef)}` : ""))
  }

  async function openCoordinatorForWorkspace(workspace: CodevalancheWorkspaceSummary) {
    input.openingCoordinatorRef.current = workspace.id
    input.setOpeningCoordinatorFor(workspace.id)
    input.setProjectActionError(null)
    // Listed without a Coordonator: make it straight away (see knownWithout).
    const knownWithout = input.workspaces.some((candidate) => candidate.id === workspace.id && !candidate.coordinatorSummary)
    try {
      const module = await import("./ProjectCoordinatorRow")
      const id = await module.openProjectCoordinatorConversation(workspace.id, undefined, { knownWithout })
      // The new Coordonator is not in the lists yet: read them again so it opens as one, not as a plain task.
      input.setOrganizerRefreshNonce((nonce) => nonce + 1)
      onOpenCoordinatorConversation(workspace, id)
      input.router.refresh()
    } catch {
      input.setProjectActionError(studioT("studio.coordinator.unavailable"))
    } finally {
      if (input.openingCoordinatorRef.current === workspace.id) {
        input.openingCoordinatorRef.current = null
        input.setOpeningCoordinatorFor(null)
      }
    }
  }

  function onOpenCoordinator(workspace: CodevalancheWorkspaceSummary) {
    // 1.1.12: "+" waited on a full Projects read (4-13 s) before anything moved, and read as doing nothing.
    // A project whose Coordonator is known opens it at once, its box ready for the next mission.
    const known = input.workspaces.find((candidate) => candidate.id === workspace.id)?.coordinatorSummary?.coordinatorConversationId
      ?? workspace.coordinatorSummary?.coordinatorConversationId
    if (known) {
      onOpenCoordinatorConversation(workspace, known)
      if (workspace.id === input.selectedWorkspace.id && known === input.selectedConversationId) {
        document.querySelector<HTMLElement>('[data-testid="codevalanche-composer-editor-row"] textarea, [data-testid="codevalanche-composer-editor-row"] [contenteditable="true"]')?.focus()
      }
      return
    }
    if (input.openingCoordinatorRef.current === workspace.id) return
    void openCoordinatorForWorkspace(workspace)
  }

  function coordinatorConversationFor(workspaceId: string) {
    const coordinatorId = input.workspaces.find((workspace) => workspace.id === workspaceId)?.coordinatorSummary?.coordinatorConversationId
    if (!coordinatorId) return null
    const rows = input.canonicalConversationsForWorkspace(workspaceId)
    return rows?.find((row) => row.id === coordinatorId && !row.archived && !row.deletedAt) ?? null
  }

  return {
    isConversationSelected,
    buildCrossProjectNavigationHandler,
    resolveOrganizerProjectLabel,
    openStudioSettingsSection,
    toggleTabContextClosed,
    onOpenCoordinatorConversation,
    onOpenCoordinator,
    coordinatorConversationFor,
  }
}

export function buildCodevalancheStudioSidebarCardEnvironment(input: {
  attention: CodevalancheStudioSidebarCardEnvironment["attention"]
  closedKeys: ReadonlySet<string>
  organizerHydrated: boolean
  organizerState: CodevalancheStudioSidebarOrganizerState
  setOrganizerState: Dispatch<SetStateAction<CodevalancheStudioSidebarOrganizerState>>
  setError: (message: string | null) => void
}): CodevalancheStudioSidebarCardEnvironment {
  // A change past the organizer's bound is refused by its model: the person is told instead of the click doing nothing.
  // `latest` follows several changes made in one gesture (closing a selection).
  let latest = input.organizerState
  function change(update: (current: CodevalancheStudioSidebarOrganizerState) => CodevalancheStudioSidebarOrganizerState | null) {
    const next = update(latest)
    latest = next ?? latest
    input.setError(next ? null : studioT("studio.conversation.updateFailed"))
    input.setOrganizerState((current) => update(current) ?? current)
  }
  return {
    attention: input.attention,
    closedKeys: input.closedKeys,
    setClosed: (workspaceId, conversationId, closed) => change((current) =>
      toggleSidebarClosedConversation(current, sidebarClosedKey(workspaceId, conversationId), closed, new Date().toISOString())),
    snooze: input.organizerHydrated ? (workspaceId, conversationId) => change((current) => {
      const now = new Date()
      return snoozeSidebarConversation(current, sidebarClosedKey(workspaceId, conversationId), codevalancheStudioSnoozeUntilTomorrow(now), now.toISOString())
    }) : undefined,
    labels: input.organizerState.conversationLabels,
    toggleLabel: input.organizerHydrated ? (workspaceId, conversationId, label) => change((current) =>
      toggleSidebarConversationLabel(current, sidebarClosedKey(workspaceId, conversationId), label)) : undefined,
  }
}
