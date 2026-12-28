"use client"
import {useEffect,useLayoutEffect,useState} from "react"
import { useCodevalancheNewTaskFocus } from "./useCodevalancheStudioPanelFocusReturn"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import type { PendingWorkspaceNavigation } from "./codevalancheStudioShellActions"
import { CodevalancheStudioArtifactsProvider } from "./CodevalancheStudioArtifactsContext.tsx"
import { CodevalancheStudioDecisionsHeaderProvider } from "./CodevalancheStudioDecisionsPopover"

import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import type { CSSProperties, Dispatch, PointerEvent, ReactNode, RefObject, SetStateAction } from "react"
import { SubagentPaneProvider } from "./SubagentPaneContext"
import { unsavedFileBadge } from "./unsavedFileBadge.ts"
import { AgentChatContainer } from "./containers/AgentChatContainer"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { Banner } from "@/components/ui/banner"
import { CodevalancheStudioDisplayMessageText, isCodevalancheStudioDeletedProjectNotice } from "./CodevalancheStudioFailureText" // #191
import { CODEVALANCHE_ARCHIVED_CONVERSATION_READ_ONLY_NOTICE_KEY } from "./codevalancheArchivedThreadsModel"
import { selectCodevalancheProjectIntakeBrief } from "./codevalancheStudioProjectIntakeBrief"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { useCodevalancheStudioMainConversationPicker } from "./useCodevalancheStudioMainConversationPicker.ts"
import { buildStudioChatConversationKey } from "./containers/studioConversationChatState"
import { updateStudioConversationTransientState, type StudioConversationTransientState } from "./containers/studioConversationProjectionState"
import { CodevalancheSessionRecoveryPanel } from "./CodevalancheSessionRecoveryPanel"
import { CodevalancheStudioBoardSlot } from "./CodevalancheStudioBoardFrame"
import { useCodevalancheStudioWorkspaceTree } from "./useCodevalancheStudioWorkspaceTreeKey"
import { useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore.ts"
const HIDDEN_WHILE_BOARD_COVERS: ReadonlySet<string> = new Set(["toggle-sidebar"])
import { useCodevalancheStudioTabContextMenu } from "./codevalancheStudioTabContextMenu.ts"
import { CodevalancheStudioConversationSidebar } from "./CodevalancheStudioConversationSidebar"
import { CodevalancheStudioShellLayoutFrame } from "./CodevalancheStudioShellLayoutFrame"
import { CodevalancheStudioProfileChat } from "./CodevalancheStudioLocalProfiles"
import { CodevalancheStudioSidebarResizeHandle } from "./CodevalancheStudioSidebarResizeHandle"
import { CodevalancheStudioDraftCoordinatorHeader, CodevalancheStudioShellChatHeader, CodevalancheStudioShellChatBanners } from "./CodevalancheStudioShellChatHeader"
import { CodevalancheStudioSideChatPanel } from "./CodevalancheStudioSideChatPanel"
import { CodevalancheStudioProjectPane } from "./CodevalancheStudioProjectPane"
import { useCodevalancheStudioResultsPlace } from "./useCodevalancheStudioResultsPlace.ts"
import { codevalancheStudioPresentKinds } from "./codevalancheStudioPresentKinds.ts"
import { CodevalancheStudioProjectWorkerPanel } from "./CodevalancheStudioProjectWorkerPanel"
import { useCodevalancheStudioProjectWorker } from "./useCodevalancheStudioProjectWorker"
import { requestCodevalancheProjectWorkerOpen, type CodevalancheProjectWorkerOpenRequest } from "./codevalancheStudioProjectWorkerOpenRequest"
import { CodevalancheStudioCoordinatorFrame } from "./CodevalancheStudioCoordinatorWorkspace.tsx"
import { CodevalancheStudioCoordinatorChatHeader } from "./CodevalancheStudioCoordinatorChatHeader.tsx"
import { CodevalancheStudioSnapshotRestoreDialog } from "./CodevalancheStudioSnapshotRestoreDialog"
import { CodevalancheStudioRunningWorkNotice } from "./CodevalancheStudioRunningWorkNotice"
import { CodevalancheStudioSettingsDialog } from "./CodevalancheStudioShellEmptyState"
import { CODEVALANCHE_STUDIO_PANEL_MOTION_CLASS, getCodevalancheStudioPanelPresence } from "./codevalancheStudioPanelMotion"
import { CodevalancheStudioPaneBar } from "./CodevalancheStudioPaneBar"
import { CodevalancheStudioPaneMix, StudioMixGate, useStudioPaneMix } from "./CodevalancheStudioPaneMix"
import { CodevalancheStudioOpeningCover, useStudioOpeningCover } from "./CodevalancheStudioOpeningCover"
import { isCodevalancheStudioSideChatOffered } from "./codevalancheStudioSideChatAvailability"
import { readCodevalancheStudioBrowserAgentTabFocus } from "./useCodevalancheStudioBrowserAgentActivity"
import { CodevalancheSubscriptionRings } from "./CodevalancheSubscriptionRings"
import type { CodevalancheStudioPaneContentProps } from "./CodevalancheStudioPaneContent"
import { CodevalancheStudioPaneHost } from "./CodevalancheStudioPaneHost"
import { CodevalancheStudioPaneWorkspace } from "./CodevalancheStudioPaneWorkspace"
import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"
import type { CodevalancheStudioSideChatAttention } from "./useCodevalancheStudioSideChatAttention"
import { StudioPanelLoadingState } from "./StudioPanelLoadingState"
import { getStudioPanelDescriptor } from "./studioPanelRegistry"
import type { CodevalancheStudioShellProps } from "./codevalancheStudioShellProps"
import type { CodevalancheStudioSettingsDialogSection } from "./CodevalancheStudioSettingsDialog"
import type { CodevalancheStudioDesktopMenuAction } from "./CodevalancheStudioDesktopTitleBar"
import { useStudioConversationResourceOwner } from "./useStudioConversationResourceOwner"
import { useCodevalancheSessionRecovery } from "./containers/useCodevalancheSessionRecovery"
import { CodevalancheSessionSaveIndicator } from "./CodevalancheSessionSaveIndicator"
import { CodevalancheStudioSessionAutosaveStatus, type CodevalancheStudioSessionAutosaveView } from "./CodevalancheStudioSessionAutosave"
import { usePreviewController } from "./containers/PreviewContainer"
import { useFileEditorController } from "./containers/FileEditorContainer"
import { useCodevalancheStudioSideChat } from "./containers/useCodevalancheStudioSideChat"
import { useCodevalancheStudioWorkspaceSnapshotRestore } from "./useCodevalancheStudioWorkspaceSnapshotRestore"
import type { WorkspaceRecovery } from "./codevalancheStudioWorkspaceDurability"
import { buildWorkspaceRecoveryControls } from "./CodevalancheStudioWorkspaceDurabilityBanner"
import { openCodevalancheReleaseHistory } from "./codevalancheStudioExternalLinkOpen"
import { useCodevalancheStudioAndroidPresence } from "./useCodevalancheStudioAndroidPresence"
import { openCodevalancheStudioNewProject } from "./codevalancheStudioNewProjectDoor"
import { setCodevalancheStudioAgentCopyScope } from "./codevalancheStudioAgentCopyScope.ts"
import { codevalancheStudioPaneLatestReview, useCodevalancheStudioAgentPaneCopyConversation } from "./codevalancheStudioAgentPaneScope.ts"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheDesktopWhatsNewGate, CodevalancheStudioAutomationsDialog, CodevalancheStudioCommandPalette } from "./CodevalancheStudioShellLazyParts"

const CodevalancheStudioPaneContent = dynamic<CodevalancheStudioPaneContentProps>(
  () => import("./CodevalancheStudioPaneContent").then((module) => module.CodevalancheStudioPaneContent),
  {
    ssr: false,
    loading: () => <StudioPanelLoadingState descriptor={getStudioPanelDescriptor("files")} label={studioT("studio.core.loading")} withHeader />,
  },
)

type ConversationOwner = ReturnType<typeof useStudioConversationResourceOwner>
type Workspace = NonNullable<CodevalancheStudioShellProps["selected"]>["workspace"]
type Presence = ReturnType<typeof getCodevalancheStudioPanelPresence>

type Props = {
  homeDirectory?: string
  renderSettingsDialog?: CodevalancheStudioShellProps["renderSettingsDialog"]
  browserRemote?: boolean
  composerDraftStorageSubject: CodevalancheStudioShellProps["composerDraftStorageSubject"]
  workspaces: CodevalancheStudioShellProps["workspaces"]
  projectContext: CodevalancheStudioShellProps["projectContext"]
  initialProjectScopedDraft: boolean
  router: ReturnType<typeof useRouter>
  selected: ConversationOwner["selected"]
  selectedWorkspace: Workspace
  selectedPath: string | null
  filesPanelSelectedPath: string | null
  selectedConversationId: string
  conversationSummaries: CodevalancheWorkspaceConversationSummary[]
  selectedConversationArchived: boolean
  selectedConversation: CodevalancheWorkspaceConversationSummary | null
  selectedConversationTitle: string
  isDraftConversation: boolean
  isOpeningConversation: boolean
  isOpeningWorkspace: boolean
  effectiveSelectedConversationId: string
  activePendingWorkspaceNavigation: PendingWorkspaceNavigation
  sidebarConversationTransientStates: Record<string, StudioConversationTransientState>
  visibleConversationTransientStates: Record<string, StudioConversationTransientState>
  setConversationTransientStates: Dispatch<SetStateAction<Record<string, StudioConversationTransientState>>>
  conversationHistoryLoad: ConversationOwner["conversationHistoryLoad"]
  setPendingConversationNavigation: ConversationOwner["setPendingConversationNavigation"]
  openConversation: ConversationOwner["openConversation"]
  hasRememberedConversation: ConversationOwner["hasRememberedConversation"]
  setPendingWorkspaceNavigation: Dispatch<SetStateAction<PendingWorkspaceNavigation>>
  desktopTitleBar: ReactNode
  conversationDetailBlendStyle: CSSProperties | undefined
  sidebarWidth: number
  sidebarMinWidth: number
  isResizingSidebar: boolean
  isConversationSidebarCollapsed: boolean
  navigationRail?: { contextHidden: boolean }
  placeCodevalancheIdentityInSidebar: boolean
  sidebarPresence: Presence
  /** Owner, 12 Oct 2026: whose Browser tabs the Browser pane shows -- the conversation on screen's. */
  browserTabsScope?: string
  /** Owner, 14 Oct 2026: the panes beside the conversation and their bar. */
  panes: CodevalancheStudioPanesController
  sideChatAttention: CodevalancheStudioSideChatAttention
  changedFileCount: number | null
  composerHostRef: RefObject<HTMLElement|null>
  automationsReturnFocusRef: RefObject<HTMLElement|null>
  paletteReturnFocusRef: RefObject<HTMLElement|null>
  sessionRecovery: ReturnType<typeof useCodevalancheSessionRecovery>
  sessionAutosaveView: CodevalancheStudioSessionAutosaveView
  previewController: ReturnType<typeof usePreviewController>
  fileEditorController: ReturnType<typeof useFileEditorController>
  sideChat: ReturnType<typeof useCodevalancheStudioSideChat>
  durabilitySnapshotRestore: ReturnType<typeof useCodevalancheStudioWorkspaceSnapshotRestore>
  recovery: WorkspaceRecovery
  filesLoading: boolean
  filesUnavailable?: boolean
  onRetryFiles?: () => void
  error: CodevalancheStudioDisplayMessage | null
  setError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
  voiceModelSelection: { workspaceId: string; conversationId: string; modelId: string | null } | null
  setVoiceModelSelection: Dispatch<SetStateAction<{ workspaceId: string; conversationId: string; modelId: string | null } | null>>
  isSettingsOpen: boolean
  handleSettingsOpenChange: (open: boolean) => void
  settingsReturnFocusRef: RefObject<HTMLElement | null>
  settingsSection: CodevalancheStudioSettingsDialogSection
  setSettingsSection: Dispatch<SetStateAction<CodevalancheStudioSettingsDialogSection>>
  setIsSettingsOpen: Dispatch<SetStateAction<boolean>>
  isActivityAutomationsOpen: boolean
  setIsActivityAutomationsOpen: Dispatch<SetStateAction<boolean>>
  isCommandPaletteOpen: boolean
  setIsCommandPaletteOpen: Dispatch<SetStateAction<boolean>>
  isPinnedSummaryActive: boolean
  setIsPinnedSummaryActive: Dispatch<SetStateAction<boolean>>
  isEditingConversationTitle: boolean
  setIsEditingConversationTitle: Dispatch<SetStateAction<boolean>>
  isSavingConversationTitle: boolean
  conversationTitleDraft: string
  setConversationTitleDraft: Dispatch<SetStateAction<string>>
  conversationTitleInputRef: RefObject<HTMLInputElement | null>
  getSidebarMaxWidth: () => number
  handleSidebarResizePointerDown: (event: PointerEvent<HTMLDivElement>) => void
  handleSidebarResizePointerMove: (event: PointerEvent<HTMLDivElement>) => void
  handleSidebarResizePointerEnd: (event: PointerEvent<HTMLDivElement>) => void
  openSettings: (section?: CodevalancheStudioSettingsDialogSection) => void
  handleOpenFolderFromMenu: () => Promise<void>
  openCodeReview: (path: string | null) => void
  openFilesSurface: (mode: "files" | "changes") => void
  saveConversationTitle: (nextTitleRaw?: string) => Promise<void>
  handleCodevalancheDesktopMenuAction: (action: CodevalancheStudioDesktopMenuAction | string) => void
}

export function CodevalancheStudioShellWorkspaceView(input: Props) {
  const tabContextRequest = useCodevalancheStudioTabContextMenu()
  // The board lives with the sidebar's data and folds away with it.
  const { newBarEnabled, workspaceTreeKey } = useCodevalancheStudioWorkspaceTree(`${input.selectedWorkspace.id}:${input.selectedWorkspace.rootDir}`)
  const { board: homeBoard } = useCodevalancheStudioHomeBoards()
  const boardCoversChat = newBarEnabled && !!homeBoard
  const {
    composerDraftStorageSubject, workspaces, projectContext, initialProjectScopedDraft, router,
    selected, selectedWorkspace, selectedPath, filesPanelSelectedPath,
    selectedConversationId, conversationSummaries, selectedConversationArchived, selectedConversation, selectedConversationTitle,
    isDraftConversation, isOpeningConversation, isOpeningWorkspace, effectiveSelectedConversationId, activePendingWorkspaceNavigation,
    sidebarConversationTransientStates, visibleConversationTransientStates, setConversationTransientStates,
    conversationHistoryLoad, setPendingConversationNavigation, openConversation, hasRememberedConversation, setPendingWorkspaceNavigation, desktopTitleBar,
    conversationDetailBlendStyle, sidebarWidth, sidebarMinWidth, isResizingSidebar, isConversationSidebarCollapsed,
    placeCodevalancheIdentityInSidebar, sidebarPresence, browserTabsScope, navigationRail,
    panes, sideChatAttention, changedFileCount, composerHostRef,
    automationsReturnFocusRef, paletteReturnFocusRef, sessionRecovery,
    sessionAutosaveView, previewController, fileEditorController, sideChat,
    durabilitySnapshotRestore, recovery, filesLoading, filesUnavailable, onRetryFiles, error, setError, voiceModelSelection,
    setVoiceModelSelection, isSettingsOpen, handleSettingsOpenChange, settingsReturnFocusRef, settingsSection,
    isActivityAutomationsOpen, setIsActivityAutomationsOpen, isCommandPaletteOpen,
    setIsCommandPaletteOpen, isPinnedSummaryActive, setIsPinnedSummaryActive, isEditingConversationTitle, setIsEditingConversationTitle,
    isSavingConversationTitle, conversationTitleDraft, setConversationTitleDraft, conversationTitleInputRef, getSidebarMaxWidth,
    handleSidebarResizePointerDown, handleSidebarResizePointerMove, handleSidebarResizePointerEnd, openSettings, handleOpenFolderFromMenu,
    openCodeReview, openFilesSurface,
    saveConversationTitle, handleCodevalancheDesktopMenuAction,
  } = input

  const [automationsWasOpened,setAutomationsWasOpened]=useState(isActivityAutomationsOpen)
  const mix = useStudioPaneMix({
    tenantId: composerDraftStorageSubject.tenantId, userId: composerDraftStorageSubject.userId,
    workspace: selectedWorkspace, conversationId: selectedConversationId, browserRemote: input.browserRemote,
    busy: isOpeningConversation || isOpeningWorkspace,
  })
  const openingCoverDue = useStudioOpeningCover(isOpeningWorkspace)
  const chatCovered = isOpeningWorkspace || isOpeningConversation || boardCoversChat
  const coverOpeningWorkspace = isOpeningWorkspace && (!newBarEnabled || openingCoverDue)
  const [coordinatorDisplayModel, setCoordinatorDisplayModel] = useState<{ workspaceId: string; providerId: string | null; label: string } | null>(null)
  // The sidebar may have a newer coordinator summary than the selected workspace.
  const coordinatorSummary = selectedWorkspace.coordinatorSummary?.coordinatorConversationId === selectedConversationId
    ? selectedWorkspace.coordinatorSummary
    : workspaces.find(workspace => workspace.id === selectedWorkspace.id)?.coordinatorSummary ?? selectedWorkspace.coordinatorSummary
  const coordinatorMode = !!selectedConversation?.coordinatorIntent
    || !!selectedConversationId && (coordinatorSummary?.coordinatorConversationId === selectedConversationId
      || selected?.conversationReport?.projectsAttentionDiscovery?.conversationId === selectedConversationId)
  const projectWorker = useCodevalancheStudioProjectWorker({
    ...composerDraftStorageSubject, workspaceId: selectedWorkspace.id, conversationId: selectedConversationId,
    coordinatorConversationId: coordinatorSummary?.coordinatorConversationId ?? null, panes,
  })
  function openMainConversation(conversation: CodevalancheWorkspaceConversationSummary): boolean {
    if (typeof window === "undefined") return false
    if (projectWorker.active && conversation.id === selectedConversationId) {
      void panes.close("worker")
      return true
    }
    return openConversation(conversation)
  }
  const isShown = (workspaceId: string, conversationId: string) => workspaceId === selectedWorkspace.id && conversationId === selectedConversationId
  function goToConversation(workspaceId: string, conversationId: string): boolean {
    if (!isShown(workspaceId, conversationId) && !mayLeaveStudioConversation()) return false
    const known = workspaceId === selectedWorkspace.id ? conversationSummaries.find(row => row.id === conversationId) : null
    if (!known || !openMainConversation(known)) router.push(buildStudioConversationHref(workspaceId, conversationId))
    return true
  }
  function openProjectWorker(target: Omit<CodevalancheProjectWorkerOpenRequest, "tenantId" | "userId">): boolean {
    if (!target.coordinatorConversationId || target.conversationId === target.coordinatorConversationId) return false
    const beside = isShown(target.workspaceId, target.coordinatorConversationId)
    if (!beside && !mayLeaveStudioConversation()) return true // Answered: the caller must not go there another way.
    requestCodevalancheProjectWorkerOpen({ ...composerDraftStorageSubject, ...target })
    return beside || goToConversation(target.workspaceId, target.coordinatorConversationId)
  }
  // SPEC-DECISIONS §4: a row of the task pane's picker. A task opens in the same pane; the Coordinator
  // comes back as the main conversation (its card left the left bar) and the pane steps aside.
  function chooseProjectWorkerConversation(conversationId: string) {
    const target = projectWorker.target
    if (!target) return
    if (conversationId === target.coordinatorConversationId) {
      if (isShown(target.workspaceId, conversationId) || goToConversation(target.workspaceId, conversationId)) void panes.close("worker")
      return
    }
    const conversation = conversationSummaries.find(row => row.id === conversationId)
    openProjectWorker({ workspaceId: target.workspaceId, coordinatorConversationId: target.coordinatorConversationId, conversationId, title: conversation?.title ?? "" })
  }
  const { projectCoordinatorId, mainPickerCoordinatorId, mainPicker } = useCodevalancheStudioMainConversationPicker({ workspaceId: selectedWorkspace.id,
    coordinatorMode, coordinatorSummary, conversations: conversationSummaries, taskOpen: !isDraftConversation && !!selectedConversation })
  const chooseMainConversation = (conversationId: string) => { goToConversation(selectedWorkspace.id, conversationId) }
  const backToCoordinator = projectCoordinatorId ? () => chooseMainConversation(projectCoordinatorId) : null
  // The Simulator: its button only while relevant, and every agent action opens its pane.
  const android = useCodevalancheStudioAndroidPresence({ workspaceId: selectedWorkspace.id, conversationId: selectedConversationId,
    agentRunning: visibleConversationTransientStates[selectedConversationId] === "running",
    onAgentAction: () => panes.open("android") })
  const [paletteWasOpened,setPaletteWasOpened]=useState(isCommandPaletteOpen)
  // SOL-24n 0010: Git, Files and pull request reads follow the open conversation's agent copy.
  // Execuție 36 (Neon Coordonator 10): with a task open beside it, the copy of the agent pane the owner is in.
  const workerPaneConversationId = projectWorker.target?.workspaceId === selectedWorkspace.id && panes.openKinds.includes("worker")
    ? projectWorker.target.conversationId : null
  const copyConversationId = useCodevalancheStudioAgentPaneCopyConversation({ workspaceId: selectedWorkspace.id,
    mainConversationId: selectedConversationId, workerConversationId: workerPaneConversationId })
  const paneLatestReview = (paneConversationId: string, history: readonly { id: string }[]) => codevalancheStudioPaneLatestReview({
    paneConversationId, copyConversationId, loading: filesLoading, compare: selected?.latestReviewCompare ?? null,
    runId: selected?.latestReviewRunId ?? null, history })
  const mainLatestReview = paneLatestReview(selectedConversationId, selected?.agentLoopHistory ?? [])
  useLayoutEffect(()=>{setCodevalancheStudioAgentCopyScope(selectedWorkspace.id,copyConversationId)},[selectedWorkspace.id,copyConversationId])
  useLayoutEffect(()=>()=>setCodevalancheStudioAgentCopyScope(null,null),[])
  useLayoutEffect(()=>{if(isActivityAutomationsOpen)setAutomationsWasOpened(true)},[isActivityAutomationsOpen])
  useLayoutEffect(()=>{if(isCommandPaletteOpen)setPaletteWasOpened(true)},[isCommandPaletteOpen])
  const [settledTurn, setSettledTurn] = useState(0)
  // A run state of the main chat or of a side chat, as the conversation list shows it.
  const reportRunState = (conversationId: string, state: "running" | "completed" | "idle") => {
    // A reply may precede the file watcher while the artifacts pane is closed.
    if (conversationId === selectedConversationId && state !== "running") setSettledTurn(n => n+1)
    const conversationKey = buildStudioChatConversationKey(selectedWorkspace.id, conversationId)
    setConversationTransientStates((current) =>
      updateStudioConversationTransientState(current, conversationKey, state)
    )
  }
  const requestDraftFocus = useCodevalancheNewTaskFocus(
    composerHostRef, selectedWorkspace.id, selectedConversationId, isOpeningConversation, isOpeningWorkspace || boardCoversChat,
  )
  const sharedChatProps = {
    composerDraftStorageSubject,
    workspaces,
    selectedWorkspace,
    previewSession: previewController.state.session,
    workspaceModelPreference: selected?.studioModelPreference ?? null,
    intakeReport: selectCodevalancheProjectIntakeBrief(selected, selectedWorkspace),
    onConversationRunStateChange: reportRunState,
  }
  // "Runs waiting for you": the conversation of the run that waits, through
  // the same workspaceId + conversationId address the sidebar uses.
  const openRunConversation = (target: { workspaceId: string; conversationId: string }) => {
    if (isShown(target.workspaceId, target.conversationId) || mayLeaveStudioConversation()) router.push(buildStudioConversationHref(target.workspaceId, target.conversationId))
  }
  const openBrowserAgent: CodevalancheStudioPaneContentProps["onOpenBrowserAgent"] = (activity) => {
    if (activity.workspaceId !== selectedWorkspace.id || !activity.conversationId) return
    if (activity.conversationId === selectedConversationId) panes.open("browser")
    else openRunConversation({ workspaceId: activity.workspaceId, conversationId: activity.conversationId })
  }
  // After navigation, the pane controller has adopted this conversation's scope.
  // The Browser panel then consumes the exact recorded tab, never a URL substitute.
  useEffect(() => {
    const target = readCodevalancheStudioBrowserAgentTabFocus()
    if (target?.workspaceId === selectedWorkspace.id && target.conversationId === selectedConversationId) panes.open("browser")
  }, [selectedWorkspace.id, selectedConversationId, panes.open])
  const results = useCodevalancheStudioResultsPlace(selectedWorkspace.id, panes, !!projectWorker.target)
  const recoveryControls = buildWorkspaceRecoveryControls(selected, recovery, durabilitySnapshotRestore)
  // The new bar keeps the sidebar across projects and rebuilds only the column beside it; the old one rebuilds it all, as it always did.
  return (
    <CodevalancheStudioArtifactsProvider key={workspaceTreeKey} workspaceId={selectedWorkspace.id} workspaceRoot={selectedWorkspace.rootDir}
      tenantId={composerDraftStorageSubject.tenantId} userId={composerDraftStorageSubject.userId} taskScope={browserTabsScope}
      settledTurn={settledTurn} paneOpen={results.open} conversationId={selectedConversationId} visible={results.visible} conversations={conversationSummaries}
      onOpen={() => { if (!results.inPanel) panes.open("artifacts") }} onShowInFiles={path => { void fileEditorController.onSelectPath(path); panes.open("files") }}>
    <CodevalancheStudioDecisionsHeaderProvider>
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--codevalanche-studio-app-bg)]">
      <CodevalancheStudioPanelBoundary name="title-bar" resetKey={selectedWorkspace.id}>{desktopTitleBar}</CodevalancheStudioPanelBoundary>
      {/* Headless activity tracking; attention stays in Tasks and chats. */}
      <CodevalancheStudioPanelBoundary name="running-work"><CodevalancheStudioRunningWorkNotice
        currentWorkspaceId={selectedWorkspace.id}
        currentConversationId={effectiveSelectedConversationId || null}
        onOpenRun={openRunConversation}
      /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioShellLayoutFrame
        collapsed={!navigationRail && isConversationSidebarCollapsed}
        sidebarWidth={sidebarWidth}
        isResizing={isResizingSidebar}
        style={conversationDetailBlendStyle}
        frame={newBarEnabled}
        navigationRail={navigationRail}
      >
      <div
        data-cv-frame-zone={newBarEnabled ? "side" : undefined}
        data-state={navigationRail ? "open" : sidebarPresence.dataState}
        aria-hidden={navigationRail ? undefined : sidebarPresence.ariaHidden}
        inert={navigationRail ? undefined : sidebarPresence.inert}
        className={`relative min-h-0 min-w-0 overflow-hidden ${CODEVALANCHE_STUDIO_PANEL_MOTION_CLASS} ${navigationRail ? "" : sidebarPresence.className}`}
      >
        {/* The boards are drawn from the sidebar's data, so a hidden sidebar stays mounted under them. */}
        {navigationRail || sidebarPresence.shouldRender || boardCoversChat || tabContextRequest || coordinatorMode || coordinatorSummary ? (
          <CodevalancheStudioPanelBoundary name="sidebar" resetKey={selectedWorkspace.id}>
          <CodevalancheStudioConversationSidebar tabContextRequest={tabContextRequest}
            homeDirectory={input.homeDirectory} coordinatorDisplayModel={coordinatorMode ? coordinatorDisplayModel : null}
            composerDraftStorageSubject={composerDraftStorageSubject}
            showCodevalancheIdentity={placeCodevalancheIdentityInSidebar}
            navigationRail={navigationRail}
            workspaces={workspaces}
            selectedWorkspace={selectedWorkspace}
            conversations={conversationSummaries}
            selectedConversationId={effectiveSelectedConversationId}
            settledConversationId={selectedConversationId}
            selectedConversationArchived={selectedConversationArchived}
            projectWorkerConversationId={projectWorker.active ? projectWorker.target?.conversationId : null}
            onOpenProjectTask={({ workspaceId, coordinatorConversationId, conversation, requestEventRef }) => openProjectWorker({
              workspaceId, coordinatorConversationId, conversationId: conversation.id, title: conversation.title, requestEventRef,
            })}
            pendingWorkspaceId={activePendingWorkspaceNavigation?.workspaceId || null}
            pendingConversationId={activePendingWorkspaceNavigation?.conversationId || null}
            conversationTransientStates={sidebarConversationTransientStates}
            projectId={projectContext?.projectId ?? null}
            onOpenSettingsSection={openSettings}
            onNewProject={() => openCodevalancheStudioNewProject(() => void handleOpenFolderFromMenu())}
            onNavigateConversation={(conversation) => {
              // A cached current revision opens immediately, without a loading cover.
              if (hasRememberedConversation(conversation)) return
              setPendingConversationNavigation({
                workspaceId: selectedWorkspace.id,
                conversationId: conversation.id,
                title: conversation.title,
              })
            }}
            onOpenConversation={openMainConversation}
            onNavigateWorkspace={(navigation) => {
              requestDraftFocus(navigation)
              setPendingWorkspaceNavigation(navigation)
            }}
            setError={setError}
          />
          {!navigationRail?.contextHidden && <CodevalancheStudioSidebarResizeHandle
            minWidth={sidebarMinWidth}
            maxWidth={getSidebarMaxWidth()}
            width={sidebarWidth}
            isResizing={isResizingSidebar}
            onPointerDown={handleSidebarResizePointerDown}
            onPointerMove={handleSidebarResizePointerMove}
            onPointerEnd={handleSidebarResizePointerEnd}
          />}
          </CodevalancheStudioPanelBoundary>
        ) : null}
      </div>
      <CodevalancheStudioPanelBoundary name="coordinator" resetKey={selectedConversationId}><CodevalancheStudioCoordinatorFrame key={selectedWorkspace.id} workspaceId={selectedWorkspace.id} conversationId={selectedConversationId}
        onOpenProjectThread={(conversationId, requestEventRef) => openProjectWorker({
          workspaceId: selectedWorkspace.id, coordinatorConversationId: coordinatorSummary?.coordinatorConversationId ?? "",
          conversationId, title: conversationSummaries.find(row => row.id === conversationId)?.title ?? studioT("studio.core.tasks"), requestEventRef,
        })}
        conversations={conversationSummaries} onOpenProjectPanel={projectWorker.openPanel}
        onComposerModelChange={setCoordinatorDisplayModel}
        discovery={selected?.conversationReport?.projectsAttentionDiscovery}
        coordinatorMode={coordinatorMode} workspaceName={selectedWorkspace.name} coordinatorSummary={coordinatorSummary}
        projectCoordinatorConversationId={coordinatorSummary?.coordinatorConversationId ?? null}
        workspaceRootDir={selectedWorkspace.rootDir}
        onViewChanges={() => openFilesSurface("changes")} onOpenFile={path => { void fileEditorController.onSelectPath(path); panes.open("files") }}>
      <StudioMixGate.Provider value={mix.gate}>
      <CodevalancheStudioPaneWorkspace
        panes={panes} workspaceId={selectedWorkspace.id}
        modalOpen={!!mix.gate.owner && !mix.rail.active}
        sidebarCollapsed={navigationRail ? navigationRail.contextHidden : isConversationSidebarCollapsed}
        boardOpen={boardCoversChat || coverOpeningWorkspace}
        // K4: the Coordinator (and a Home page) is the frame's lightest zone; a single conversation sits one step below.
        frame={newBarEnabled ? boardCoversChat || coordinatorMode ? "lead" : "task" : null}
        bar={boardCoversChat ? null : (
          <CodevalancheStudioPanelBoundary name="pane-bar"><CodevalancheStudioPaneBar
            selectedWorkspaceId={selectedWorkspace.id}
            mix={mix.local ? mix.rail : undefined}
            onOpenBrowserAgent={openBrowserAgent}
            presentKinds={codevalancheStudioPresentKinds({ android: android.present, project: coordinatorMode })}
            unofferedKinds={panes.unofferedKinds}
            androidAgentUsing={android.agentUsing}
            openKinds={panes.openKinds}
            badges={{ changedFileCount, terminalBusy: false, sideChatUnread: sideChatAttention.unread.size > 0,
              extra: { files: unsavedFileBadge({ loading: isOpeningWorkspace || filesLoading || Boolean(filesUnavailable), selected, workspaceId: selectedWorkspace.id, path: filesPanelSelectedPath, editor: fileEditorController }) } }}
            onToggle={panes.toggle}
            footer={<CodevalancheStudioPanelBoundary name="subscriptions" resetKey={selectedWorkspace.id}><CodevalancheSubscriptionRings onOpenProviders={() => openSettings("providers")} /></CodevalancheStudioPanelBoundary>}
          /></CodevalancheStudioPanelBoundary>
        )}
      >
        <>
        <CodevalancheStudioBoardSlot open={boardCoversChat} />
        {sessionRecovery.notice.visible ? (
          <div className="px-4 pt-3">
            <CodevalancheStudioPanelBoundary name="session-recovery"><CodevalancheSessionRecoveryPanel
              notice={sessionRecovery.notice}
              onContinue={() => void sessionRecovery.runAction("continue_safely")}
              onDismiss={sessionRecovery.dismiss}
            /></CodevalancheStudioPanelBoundary>
          </div>
        ) : null}
        {/* No wrapper: healthy autosave renders nothing, and a padded box
            around nothing is still an 8px band above the conversation. The
            indicator carries its own spacing so the gap exists only when
            there is something in it. */}
        <CodevalancheStudioPanelBoundary name="session-save"><CodevalancheStudioSessionAutosaveStatus view={sessionAutosaveView}>{(saving) => (
          <CodevalancheSessionSaveIndicator status={saving.status} onRetry={saving.retry} onTakeOver={() => void saving.takeOver()} />
        )}</CodevalancheStudioSessionAutosaveStatus></CodevalancheStudioPanelBoundary>
        <CodevalancheStudioProfileChat
          opening={newBarEnabled && isOpeningWorkspace}
          covered={chatCovered}
        >
        <CodevalancheStudioPanelBoundary name="conversation" resetKey={`${selectedWorkspace.id}:${effectiveSelectedConversationId ?? ""}`}>
        <SubagentPaneProvider panes={panes} scope={JSON.stringify([selectedWorkspace.id, selectedConversationId])} key={JSON.stringify([composerDraftStorageSubject.tenantId, composerDraftStorageSubject.userId])}>
        <AgentChatContainer
          onSelectedVoiceModelChange={setVoiceModelSelection}
          composerHostRef={composerHostRef}
          key={selectedWorkspace.id}
          onOpenQueuedPromptInSideChat={isCodevalancheStudioSideChatOffered(selectedConversation) ? () => panes.open("chat") : undefined}
          {...sharedChatProps}
          workspaceTree={selected?.workspace.id === selectedWorkspace.id ? selected.tree : undefined}
          selectedPath={selectedPath}
          conversationId={selectedConversationId}
          // History the loader could not read, and the manual way to ask again.
          historyIncomplete={conversationHistoryLoad.status === "incomplete"}
          historyOlderRemaining={conversationHistoryLoad.olderRemaining}
          onRetryHistory={conversationHistoryLoad.retry}
          // Older history on demand: one page per climb to the start, all of it for select-all/find.
          historyLoading={conversationHistoryLoad.status === "loading"}
          onRequestOlderHistory={conversationHistoryLoad.requestOlder}
          onRequestWholeHistory={conversationHistoryLoad.requestWhole}
          projectScopedDraft={initialProjectScopedDraft}
          readOnlyReason={isOpeningWorkspace || isOpeningConversation
            ? studioT("studio.core.loadingChatHistory")
            : selectedConversationArchived
            ? studioT(CODEVALANCHE_ARCHIVED_CONVERSATION_READ_ONLY_NOTICE_KEY)
            : null}
          sidePanelOpen={panes.anyOpen}
          sidePanelExpanded={panes.layout.maximized !== null}
          onRevealChatComposer={panes.restore}
          chatHeader={<CodevalancheStudioPanelBoundary name="chat-header" resetKey={effectiveSelectedConversationId}><CodevalancheStudioCoordinatorChatHeader banners={<CodevalancheStudioShellChatBanners error={error}
              {...recoveryControls} />} fallback={isDraftConversation ? (
            <>
              {backToCoordinator ? <CodevalancheStudioDraftCoordinatorHeader title={selectedConversationTitle} onOpen={backToCoordinator} /> : null}
              {/* Keep start provenance in internal diagnostics only (owner, 2026-08-26). */}
              {error ? (
                <Banner tone={isCodevalancheStudioDeletedProjectNotice(error) ? "neutral" : "danger"} className="mx-auto mt-3 w-full max-w-3xl">
                  <CodevalancheStudioDisplayMessageText message={error} />
                </Banner>
              ) : null}
            </>
          ) : (
            <CodevalancheStudioShellChatHeader
              selectedWorkspace={selectedWorkspace}
              subject={composerDraftStorageSubject}
              selectedConversation={selectedConversation}
              selectedConversationTitle={selectedConversationTitle}
              conversationSummaries={conversationSummaries}
              conversationPicker={mainPickerCoordinatorId ? { ...mainPicker, onChoose: chooseMainConversation } : null}
              onBackToCoordinator={backToCoordinator}
              projectContext={projectContext}
              conversationTitleInputRef={conversationTitleInputRef}
              conversationTitleDraft={conversationTitleDraft}
              isEditingConversationTitle={isEditingConversationTitle}
              isSavingConversationTitle={isSavingConversationTitle}
              error={error} {...recoveryControls}
              isPinnedSummaryActive={isPinnedSummaryActive}
              conversationId={selectedConversationId}
              report={selected?.conversationReport || null}
              activityLedgerReport={selected?.activityLedgerReport || null}
              activityLedgerUnread={selected?.activityLedgerUnread}
              conversationTransientStates={visibleConversationTransientStates}
              previewSession={previewController.state.session}
              onTitleDraftChange={setConversationTitleDraft}
              onSaveConversationTitle={saveConversationTitle}
              onCancelConversationTitleEdit={() => {
                if (selectedConversation) setConversationTitleDraft(selectedConversation.title)
                setIsEditingConversationTitle(false)
              }}
              onStartConversationTitleEdit={() => {
                setError(null)
                setIsEditingConversationTitle(true)
              }}
              onTogglePinnedSummary={() => setIsPinnedSummaryActive((current) => !current)}
              onOpenChanges={() => openFilesSurface("changes")}
              onOpenEditorView={() => openFilesSurface("files")}
              onOpenOutput={(path) => openCodeReview(path)}
              onOpenAutomations={() => setIsActivityAutomationsOpen(true)}
              onOpenBrowser={() => panes.open("browser")}
              onOpenSettingsSection={openSettings}
              onStopPreview={previewController.onStopPreview}
            />
          )} /></CodevalancheStudioPanelBoundary>}
          conversation={selected?.conversationReport || null}
          agentLoopHistory={selected?.agentLoopHistory || []}
          activityLedger={selected?.activityLedgerEnabled ? selected.activityLedgerReport : null}
          latestReviewCompare={mainLatestReview.compare}
          latestReviewRunId={mainLatestReview.runId}
          latestWorkspaceSnapshotId={selected?.latestWorkspaceSnapshotId || null}
          projectContext={projectContext}
          setError={setError}
          onOpenCodeReview={openCodeReview}
        >
          {({ onSubmitPreviewEvidencePrompt, onAddTerminalSelectionToChat, currentModelSelection, pageCommentsToComposer }) => (
            <>
            <CodevalancheStudioPaneMix mix={mix} workspaceId={selectedWorkspace.id} conversationId={selectedConversationId} selection={currentModelSelection} addToChat={onAddTerminalSelectionToChat} entries={selected?.conversationReport?.entries} />
            <CodevalancheStudioPaneHost
              panes={panes}
              names={{ worker: projectWorker.target?.title, tasks: studioT("studio.subagents.title") }}
              resetKeys={{
                worker: projectWorker.target?.conversationId, chat: sideChat.conversationId,
                files: fileEditorController.activeCodeSelectedPath ?? filesPanelSelectedPath,
                browser: browserTabsScope ?? selectedConversationId,
                terminal: selectedConversationId, changes: selectedConversationId,
                artifacts: selectedConversationId, android: selectedConversationId, tasks: selectedConversationId,
              }}
              // A side chat that is answering keeps its content, hidden, after its pane closes.
              keepMounted={[
                ...(mix.recording.kept ? ["browser" as const] : []),
                ...(sideChatAttention.running ? ["chat" as const] : []),
                ...(projectWorker.target && visibleConversationTransientStates[projectWorker.target.conversationId] === "running" ? ["worker" as const] : []),
              ]}
              renderPane={(kind, chrome) => (
                kind === "worker" ? !projectWorker.target ? <CodevalancheStudioProjectPane controls={chrome.controls} gone={projectWorker.gone} onNoticed={projectWorker.back}
                  onShowCoordinator={() => { if (panes.narrow) void panes.close("worker") }} renderProps={{ onSubmitPreviewEvidencePrompt, onAddTerminalSelectionToChat, currentModelSelection, pageCommentsToComposer }} /> : <CodevalancheStudioProjectWorkerPanel
                  {...sharedChatProps}
                  target={projectWorker.target} controls={chrome.controls} visible={!chrome.hidden && !chatCovered}
                  readOnlyReason={isOpeningWorkspace || isOpeningConversation ? studioT("studio.core.loadingChatHistory") : null}
                  latestWorkspaceSnapshotId={selected?.latestWorkspaceSnapshotId ?? null}
                  latestReview={paneLatestReview} onOpenCodeReview={openCodeReview} onBack={projectWorker.back}
                  conversations={conversationSummaries} onChooseConversation={chooseProjectWorkerConversation} coordinatorShownBeside={coordinatorMode}
                /> :
                <CodevalancheStudioPaneContent
                  kind={kind}
                  name={chrome.name}
                  controls={chrome.controls}
                  hidden={chrome.hidden || (kind === "browser" && chatCovered)}
                  renderProps={{ onSubmitPreviewEvidencePrompt, onAddTerminalSelectionToChat, currentModelSelection, pageCommentsToComposer }}
                  selectedWorkspaceId={selectedWorkspace.id}
                  workspaceName={selectedWorkspace.name}
                  workspaceRoot={selectedWorkspace.rootDir}
                  tree={selected?.tree || []}
                  treeTruncated={selected?.treeTruncated}
                  selectedPath={filesPanelSelectedPath}
                  filesLoading={filesLoading}
                  filesUnavailable={filesUnavailable}
                  onRetryFiles={onRetryFiles}
                  fileEditorController={fileEditorController}
                  previewUrl={previewController.previewUrl}
                  previewState={previewController.state}
                  inspectorState={previewController.inspectorState}
                  previewDispatch={previewController.dispatch}
                  previewInspectorEnabled={selected?.previewInspectorEnabled || false}
                  onRefreshPreview={previewController.onRefreshPreview}
                  browserTabsScope={browserTabsScope}
                  onKeepBrowserRecording={mix.recording.keep}
                  browserRecordingScope={mix.scope}
                  browserConversationId={selectedConversationId}
                  onOpenBrowserAgent={openBrowserAgent}
                  conversations={conversationSummaries}
                  sideChat={sideChat} sideChatActiveId={panes.layout.activeTabs.chat ?? null}
                  sideChatUnread={sideChatAttention.unread}
                  onLastSideChatClosed={() => void panes.close("chat")}
                  renderSideChat={() => (
                    <CodevalancheStudioSideChatPanel
                      {...sharedChatProps}
                      controller={sideChat}
                      latestWorkspaceSnapshotId={selected?.latestWorkspaceSnapshotId || null}
                      setError={setError}
                      conversations={conversationSummaries}
                      mainEntries={selected?.conversationReport?.entries}
                      parentModelSelection={currentModelSelection}
                      onAddToMainComposer={onAddTerminalSelectionToChat}
                    />
                  )}
                />
              )}
            />
            </>
          )}
        </AgentChatContainer>
        </SubagentPaneProvider>
        </CodevalancheStudioPanelBoundary>
        </CodevalancheStudioProfileChat>
        {/* The new bar keeps what is on screen for a quick switch (no flash between tabs); a slow one gets this cover. */}
        {coverOpeningWorkspace || isOpeningConversation ? (
          <CodevalancheStudioOpeningCover
            workspaceName={isOpeningWorkspace ? activePendingWorkspaceNavigation?.workspaceName || studioT("studio.remaining.project") : null}
            conversationTitle={selectedConversationTitle}
          />
        ) : null}
        </>
      </CodevalancheStudioPaneWorkspace>
      </StudioMixGate.Provider>
      </CodevalancheStudioCoordinatorFrame></CodevalancheStudioPanelBoundary>
      </CodevalancheStudioShellLayoutFrame>
      <CodevalancheStudioPanelBoundary name="snapshot-restore" resetKey={durabilitySnapshotRestore.review}><CodevalancheStudioSnapshotRestoreDialog
        review={durabilitySnapshotRestore.review}
        isRestoring={durabilitySnapshotRestore.isRestoring}
        error={durabilitySnapshotRestore.reviewError}
        onConfirm={() => void durabilitySnapshotRestore.confirmRestore()}
        onCancel={durabilitySnapshotRestore.dismissReview}
      /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="settings" resetKey={isSettingsOpen ? settingsSection : null}><CodevalancheStudioSettingsDialog
        renderSettingsDialog={input.renderSettingsDialog}
          selectedChatModelId={voiceModelSelection?.workspaceId === selectedWorkspace?.id && voiceModelSelection?.conversationId === selectedConversationId ? voiceModelSelection.modelId : null}
        open={isSettingsOpen}
        onOpenChange={handleSettingsOpenChange}
        returnFocusRef={settingsReturnFocusRef}
        initialSection={settingsSection}
        workspaces={workspaces}
        selectedWorkspace={selectedWorkspace}
        projectId={projectContext?.projectId ?? null}
        boundProjectId={selectedWorkspace.projectContextId ?? null}
      /></CodevalancheStudioPanelBoundary>
      {!input.browserRemote ? <CodevalancheStudioPanelBoundary name="whats-new"><CodevalancheDesktopWhatsNewGate
        onViewHistory={openCodevalancheReleaseHistory}
        sidebarCollapsed={isConversationSidebarCollapsed}
      /></CodevalancheStudioPanelBoundary> : null}
      {isActivityAutomationsOpen || automationsWasOpened ? (
        <CodevalancheStudioPanelBoundary name="automations" resetKey={isActivityAutomationsOpen}><CodevalancheStudioAutomationsDialog
          returnFocusRef={automationsReturnFocusRef}
          composerHostRef={composerHostRef}
          open={isActivityAutomationsOpen}
          onOpenChange={setIsActivityAutomationsOpen}
          workspaces={workspaces}
          selectedWorkspaceId={selectedWorkspace.id}
          onOpenConversation={({ workspaceId, conversationId }) => { goToConversation(workspaceId, conversationId) }}
          onOpenFolder={() => void handleOpenFolderFromMenu()}
          setError={setError}
        /></CodevalancheStudioPanelBoundary>
      ) : null}
      {isCommandPaletteOpen || paletteWasOpened ? (
        <CodevalancheStudioPanelBoundary name="command-palette" resetKey={isCommandPaletteOpen}><CodevalancheStudioCommandPalette
          returnFocusRef={paletteReturnFocusRef}
          composerHostRef={composerHostRef}
          open={isCommandPaletteOpen}
          onOpenChange={setIsCommandPaletteOpen}
          onSelectAction={handleCodevalancheDesktopMenuAction}
          // Like the app menu: no "Toggle sidebar" while a board fills the window beside the navigation rail.
          hiddenActions={navigationRail && homeBoard ? HIDDEN_WHILE_BOARD_COVERS : undefined}
          extraItems={[
            {
              id: "pane:artifacts",
              title: studioT("studio.panes.artifacts"),
              description: studioT("studio.controls.palette.toggleSidePanelDescription"),
              group: studioT("studio.controls.palette.groupWorkspace"),
              keywords: ["artifacts", "outputs", "files", "preview"],
              onSelect: () => panes.open("artifacts"),
            },
            {
              id: "pane:changes",
              title: studioT("studio.panes.changes"),
              description: studioT("studio.remaining.changedFiles"),
              group: studioT("studio.controls.palette.groupWorkspace"),
              keywords: ["changes", "git", "diff", "staged"],
              onSelect: () => openFilesSurface("changes"),
            },
            ...(isCodevalancheStudioSideChatOffered(selectedConversation) ? [{
              id: "pane:side-chat",
              title: studioT("studio.panes.sideChat"),
              description: studioT("studio.core.openInSideChat"),
              group: studioT("studio.controls.palette.groupWorkspace"),
              keywords: ["side chat", "secondary", "ask"],
              onSelect: () => panes.open("chat"),
            }] : []),
            {
              id: "app:automations",
              title: studioT("studio.remaining.automations"),
              description: studioT("studio.boards.automationsSubtitle"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["automations", "schedule", "cron", "routines"],
              onSelect: () => {
                setAutomationsWasOpened(true)
                setIsActivityAutomationsOpen(true)
              },
            },
            {
              id: "settings:providers",
              title: `${studioT("studio.controls.palette.settings")} · AI`,
              description: studioT("studio.controls.palette.settingsDescription"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["ai", "models", "providers", "claude", "codex", "local ai", "api keys"],
              onSelect: () => openSettings("providers"),
            },
            {
              id: "settings:appearance",
              title: `${studioT("studio.controls.palette.settings")} · ${settingsT("settings.appearance.theme")}`,
              description: studioT("studio.controls.palette.settingsDescription"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["appearance", "theme", "colors", "font", "density"],
              onSelect: () => openSettings("appearance"),
            },
            {
              id: "settings:voice",
              title: `${studioT("studio.controls.palette.settings")} · ${settingsT("settings.voice.title")}`,
              description: studioT("studio.controls.palette.settingsDescription"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["voice", "dictation", "microphone", "speech"],
              onSelect: () => openSettings("voice"),
            },
            {
              id: "settings:shortcuts",
              title: `${studioT("studio.controls.palette.settings")} · ${settingsT("settings.navigation.shortcutsShort")}`,
              description: studioT("studio.controls.palette.settingsDescription"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["shortcuts", "keyboard", "hotkeys", "keymap"],
              onSelect: () => openSettings("shortcuts"),
            },
            ...workspaces.map((ws) => ({
              id: `project:${ws.id}`,
              title: ws.name,
              description: ws.rootDir,
              group: studioT("studio.boards.projects"),
              keywords: ["project", "workspace", ws.name],
              isActive: ws.id === selectedWorkspace.id,
              onSelect: () => {
                if (mayLeaveStudioConversation()) router.push(`/studio?workspaceId=${encodeURIComponent(ws.id)}`)
              },
            })),
            ...conversationSummaries.slice(0, 12).map((conv) => ({
              id: `task:${conv.id}`,
              title: conv.title || studioT("studio.core.newConversation"),
              description: selectedWorkspace.name,
              group: studioT("studio.core.tasks"),
              keywords: ["task", "chat", "conversation", conv.title ?? ""],
              isActive: conv.id === selectedConversationId,
              onSelect: () => {
                goToConversation(selectedWorkspace.id, conv.id)
              },
            })),
          ]}
        /></CodevalancheStudioPanelBoundary>
      ) : null}
    </div>
    </CodevalancheStudioDecisionsHeaderProvider>
    </CodevalancheStudioArtifactsProvider>
  )
}
