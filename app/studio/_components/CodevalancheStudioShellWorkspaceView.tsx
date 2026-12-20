"use client"
import {useEffect,useLayoutEffect,useState} from "react"
import { useCodevalancheNewTaskFocus } from "./useCodevalancheStudioPanelFocusReturn"
import type { PendingWorkspaceNavigation } from "./codevalancheStudioShellActions"
import { CodevalancheStudioArtifactsProvider } from "./CodevalancheStudioArtifactsContext.tsx"
import { CodevalancheStudioDecisionsHeaderProvider } from "./CodevalancheStudioDecisionsPopover"

import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import type { CSSProperties, Dispatch, PointerEvent, ReactNode, RefObject, SetStateAction } from "react"
import { AgentChatContainer } from "./containers/AgentChatContainer"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { Banner } from "@/components/ui/banner"
import { CodevalancheStudioDisplayMessageText } from "./CodevalancheStudioFailureText" // #191
import { CODEVALANCHE_ARCHIVED_CONVERSATION_READ_ONLY_NOTICE_KEY } from "./codevalancheArchivedThreadsModel"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { selectCodevalancheProjectIntakeBrief } from "./codevalancheStudioProjectIntakeBrief"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { useCodevalancheStudioPanePickerRows } from "./CodevalancheStudioPaneConversationPicker"
import { buildStudioConversationResourceKey } from "./containers/studioConversationResource"
import { buildStudioChatConversationKey } from "./containers/studioConversationChatState"
import { updateStudioConversationTransientState, type StudioConversationTransientState } from "./containers/studioConversationProjectionState"
import { CodevalancheSessionRecoveryPanel } from "./CodevalancheSessionRecoveryPanel"
import { CODEVALANCHE_STUDIO_BOARD_SLOT_ID } from "./CodevalancheStudioHomeBoards"
import { useCodevalancheStudioNewBarEnabled } from "./CodevalancheStudioProjectTabBar"
import { useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore.ts"
const HIDDEN_WHILE_BOARD_COVERS: ReadonlySet<string> = new Set(["toggle-sidebar"])
import { CodevalancheSessionSaveIndicator } from "./CodevalancheSessionSaveIndicator"
import { useCodevalancheStudioTabContextMenu } from "./codevalancheStudioTabContextMenu.ts"
import { CodevalancheStudioConversationSidebar } from "./CodevalancheStudioConversationSidebar"
import { CodevalancheStudioShellLayoutFrame } from "./CodevalancheStudioShellLayoutFrame"
import { CodevalancheStudioSidebarResizeHandle } from "./CodevalancheStudioSidebarResizeHandle"
import { CodevalancheStudioShellChatHeader, CodevalancheStudioShellChatBanners } from "./CodevalancheStudioShellChatHeader"
import { CodevalancheStudioSideChatPanel } from "./CodevalancheStudioSideChatPanel"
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
import { useCodevalancheSessionAutosave } from "./containers/useCodevalancheSessionAutosave"
import { usePreviewController } from "./containers/PreviewContainer"
import { useFileEditorController } from "./containers/FileEditorContainer"
import { useCodevalancheStudioSideChat } from "./containers/useCodevalancheStudioSideChat"
import { useCodevalancheStudioWorkspaceSnapshotRestore } from "./useCodevalancheStudioWorkspaceSnapshotRestore"
import { openCodevalancheReleaseHistory } from "./codevalancheStudioExternalLinkOpen"
import { useCodevalancheStudioAndroidPresence } from "./useCodevalancheStudioAndroidPresence"
import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"
import { openCodevalancheStudioNewProject } from "./codevalancheStudioNewProjectDoor"
import { setCodevalancheStudioAgentCopyScope } from "./codevalancheStudioAgentCopyScope.ts"
import { codevalancheStudioPaneLatestReview, useCodevalancheStudioAgentPaneCopyConversation } from "./codevalancheStudioAgentPaneScope.ts"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheDesktopWhatsNewGate, CodevalancheStudioAutomationsDialog, CodevalancheStudioCommandPalette } from "./CodevalancheStudioShellLazyParts"

const ANDROID_PRESENT: readonly CodevalancheStudioPaneKind[] = Object.freeze(["android"])
const NO_KINDS_PRESENT: readonly CodevalancheStudioPaneKind[] = Object.freeze([])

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
  serverSelected: CodevalancheStudioShellProps["selected"]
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
  conversationStoreRef: ConversationOwner["conversationStoreRef"]
  setClientConversationSwitch: ConversationOwner["setClientConversationSwitch"]
  setPendingConversationSlice: ConversationOwner["setPendingConversationSlice"]
  conversationSubject: ConversationOwner["conversationSubject"]
  conversationRevisions: ConversationOwner["conversationRevisions"]
  conversationHistoryLoad: ConversationOwner["conversationHistoryLoad"]
  conversationRequestTicketRef: ConversationOwner["conversationRequestTicketRef"]
  conversationRequestAbortRef: ConversationOwner["conversationRequestAbortRef"]
  requestConversationSlice: ConversationOwner["requestConversationSlice"]
  setPendingConversationNavigation: ConversationOwner["setPendingConversationNavigation"]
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
  sessionAutosave: ReturnType<typeof useCodevalancheSessionAutosave>
  previewController: ReturnType<typeof usePreviewController>
  fileEditorController: ReturnType<typeof useFileEditorController>
  sideChat: ReturnType<typeof useCodevalancheStudioSideChat>
  durabilitySnapshotRestore: ReturnType<typeof useCodevalancheStudioWorkspaceSnapshotRestore>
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
  const newBarEnabled = useCodevalancheStudioNewBarEnabled()
  const { board: homeBoard } = useCodevalancheStudioHomeBoards()
  const boardCoversChat = newBarEnabled && !!homeBoard
  const {
    composerDraftStorageSubject, workspaces, projectContext, initialProjectScopedDraft, router,
    selected, serverSelected, selectedWorkspace, selectedPath, filesPanelSelectedPath,
    selectedConversationId, conversationSummaries, selectedConversationArchived, selectedConversation, selectedConversationTitle,
    isDraftConversation, isOpeningConversation, isOpeningWorkspace, effectiveSelectedConversationId, activePendingWorkspaceNavigation,
    sidebarConversationTransientStates, visibleConversationTransientStates, setConversationTransientStates, conversationStoreRef, setClientConversationSwitch,
    setPendingConversationSlice, conversationSubject, conversationRevisions, conversationHistoryLoad, conversationRequestTicketRef,
    conversationRequestAbortRef, requestConversationSlice, setPendingConversationNavigation, setPendingWorkspaceNavigation, desktopTitleBar,
    conversationDetailBlendStyle, sidebarWidth, sidebarMinWidth, isResizingSidebar, isConversationSidebarCollapsed,
    placeCodevalancheIdentityInSidebar, sidebarPresence, browserTabsScope, navigationRail,
    panes, sideChatAttention, changedFileCount, composerHostRef,
    automationsReturnFocusRef, paletteReturnFocusRef, sessionRecovery,
    sessionAutosave, previewController, fileEditorController, sideChat,
    durabilitySnapshotRestore, filesLoading, filesUnavailable, onRetryFiles, error, setError, voiceModelSelection,
    setVoiceModelSelection, isSettingsOpen, handleSettingsOpenChange, settingsReturnFocusRef, settingsSection,
    isActivityAutomationsOpen, setIsActivityAutomationsOpen, isCommandPaletteOpen,
    setIsCommandPaletteOpen, isPinnedSummaryActive, setIsPinnedSummaryActive, isEditingConversationTitle, setIsEditingConversationTitle,
    isSavingConversationTitle, conversationTitleDraft, setConversationTitleDraft, conversationTitleInputRef, getSidebarMaxWidth,
    handleSidebarResizePointerDown, handleSidebarResizePointerMove, handleSidebarResizePointerEnd, openSettings, handleOpenFolderFromMenu,
    openCodeReview, openFilesSurface,
    saveConversationTitle, handleCodevalancheDesktopMenuAction,
  } = input

  const [automationsWasOpened,setAutomationsWasOpened]=useState(isActivityAutomationsOpen)
  // Owner, 8 Nov 2026: during a project switch the previous mission and its Overview stayed on screen,
  // dimmed, for as long as the next project took to read. A quick switch still swaps in place (no flash);
  // a slower one covers the old conversation and its panes with the next project's name after a beat.
  const [openingCoverDue, setOpeningCoverDue] = useState(false)
  useEffect(() => {
    if (!isOpeningWorkspace) { setOpeningCoverDue(false); return }
    const timer = window.setTimeout(() => setOpeningCoverDue(true), 180)
    return () => window.clearTimeout(timer)
  }, [isOpeningWorkspace])
  const chatCovered = isOpeningWorkspace || isOpeningConversation || boardCoversChat
  const coverOpeningWorkspace = isOpeningWorkspace && (!newBarEnabled || openingCoverDue)
  const [coordinatorDisplayModel, setCoordinatorDisplayModel] = useState<{ workspaceId: string; providerId: string | null; label: string } | null>(null)
  // 1.1.12 (Catalog Web): the selected workspace's own copy of the summary can be older than the list the sidebar
  // draws its mission card from; that list's summary counts too, else the coordinator opened as a plain task.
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
    const summary = conversationSummaries.find(row => row.id === conversation.id)
    if (!summary || summary.archived || isDraftWorkspaceConversationId(conversation.id)) return false
    const fromConversationId = serverSelected?.selectedConversationId
    if (!fromConversationId) return false
    const revision = conversationRevisions.get(conversation.id) ?? "absent"
    const key = buildStudioConversationResourceKey({ tenantId: conversationSubject.tenantId, userId: conversationSubject.userId,
      workspaceId: selectedWorkspace.id, conversationId: conversation.id, revision })
    window.history.pushState(null, "", buildStudioConversationHref(selectedWorkspace.id, conversation.id))
    if (fromConversationId === conversation.id) {
      setClientConversationSwitch(null); setPendingConversationSlice(null); setPendingConversationNavigation(null)
      return true
    }
    setPendingConversationSlice(null)
    setClientConversationSwitch({ workspaceId: selectedWorkspace.id, fromConversationId, conversationId: conversation.id, key })
    if (conversationStoreRef.current!.entries.has(key)) {
      conversationRequestTicketRef.current += 1
      conversationRequestAbortRef.current?.abort()
      setPendingConversationNavigation(null)
    } else {
      requestConversationSlice({ workspaceId: selectedWorkspace.id, conversationId: conversation.id, key, revision })
    }
    return true
  }
  function openProjectWorker(target: Omit<CodevalancheProjectWorkerOpenRequest, "tenantId" | "userId">): boolean {
    if (!target.coordinatorConversationId || target.conversationId === target.coordinatorConversationId) return false
    requestCodevalancheProjectWorkerOpen({ ...composerDraftStorageSubject, ...target })
    if (target.workspaceId === selectedWorkspace.id && selectedConversationId === target.coordinatorConversationId) return true
    const coordinator = target.workspaceId === selectedWorkspace.id
      ? conversationSummaries.find(row => row.id === target.coordinatorConversationId) : null
    if (!coordinator || !openMainConversation(coordinator)) router.push(buildStudioConversationHref(target.workspaceId, target.coordinatorConversationId))
    return true
  }
  // SPEC-DECISIONS §4: a row of the task pane's picker. A task opens in the same pane; the Coordinator
  // comes back as the main conversation (its card left the left bar) and the pane steps aside.
  function chooseProjectWorkerConversation(conversationId: string) {
    const target = projectWorker.target
    if (!target) return
    if (conversationId === target.coordinatorConversationId) {
      const coordinator = target.workspaceId === selectedWorkspace.id ? conversationSummaries.find(row => row.id === conversationId) : null
      if (!(target.workspaceId === selectedWorkspace.id && selectedConversationId === conversationId)
        && (!coordinator || !openMainConversation(coordinator))) router.push(buildStudioConversationHref(target.workspaceId, conversationId))
      void panes.close("worker")
      return
    }
    const conversation = conversationSummaries.find(row => row.id === conversationId)
    openProjectWorker({ workspaceId: target.workspaceId, coordinatorConversationId: target.coordinatorConversationId, conversationId, title: conversation?.title ?? "" })
  }
  // A project's conversation open in the Coordinator's place has the task pane's picker as its title, so the
  // way back to the Coordinator is always on screen (SPEC-DECISIONS §4, decided 14 Nov 2026). A row opens here.
  const mainPickerCoordinatorId = !coordinatorMode && !isDraftConversation && selectedConversation
    ? coordinatorSummary?.coordinatorConversationId ?? null : null
  const mainPicker = useCodevalancheStudioPanePickerRows({ workspaceId: selectedWorkspace.id, coordinatorId: mainPickerCoordinatorId,
    conversations: conversationSummaries, enabled: !!mainPickerCoordinatorId })
  function chooseMainConversation(conversationId: string) {
    const conversation = conversationSummaries.find(row => row.id === conversationId)
    if (!conversation || !openMainConversation(conversation)) router.push(buildStudioConversationHref(selectedWorkspace.id, conversationId))
  }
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
    // The closed artifacts pane does not poll. The assistant's final message
    // can arrive before a workspace write is visible to the file watcher.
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
    router.push(buildStudioConversationHref(target.workspaceId, target.conversationId))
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
  // The new bar keeps the sidebar across projects and rebuilds only the column beside it; the old one rebuilds it all, as it always did.
  return (
    <CodevalancheStudioArtifactsProvider key={newBarEnabled ? undefined : `${selectedWorkspace.id}:${selectedWorkspace.rootDir}`} workspaceId={selectedWorkspace.id} workspaceRoot={selectedWorkspace.rootDir}
      settledTurn={settledTurn} paneOpen={panes.openKinds.includes("artifacts")}
      conversationId={selectedConversationId} visible={panes.openKinds.includes("artifacts") && (!panes.layout.maximized || panes.layout.maximized === "artifacts")}
      onOpen={() => panes.open("artifacts")} onShowInFiles={path => { void fileEditorController.onSelectPath(path); panes.open("files") }}>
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
              // A conversation already held at its current revision switches on
              // click without a wait, so it gets no "Opening conversation"
              // overlay either. One that has to be read does, until it lands.
              if (conversationStoreRef.current!.entries.has(buildStudioConversationResourceKey({
                tenantId: conversationSubject.tenantId,
                userId: conversationSubject.userId,
                workspaceId: selectedWorkspace.id,
                conversationId: conversation.id,
                revision: conversationRevisions.get(conversation.id) ?? "absent",
              }))) return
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
        onComposerModelChange={setCoordinatorDisplayModel}
        discovery={selected?.conversationReport?.projectsAttentionDiscovery}
        coordinatorMode={coordinatorMode} workspaceName={selectedWorkspace.name} coordinatorSummary={coordinatorSummary}
        projectCoordinatorConversationId={coordinatorSummary?.coordinatorConversationId ?? null}
        workspaceRootDir={selectedWorkspace.rootDir}
        onViewChanges={() => openFilesSurface("changes")} onOpenFile={path => { void fileEditorController.onSelectPath(path); panes.open("files") }}>
      <CodevalancheStudioPaneWorkspace
        panes={panes}
        sidebarCollapsed={navigationRail ? navigationRail.contextHidden : isConversationSidebarCollapsed}
        boardOpen={boardCoversChat || coverOpeningWorkspace}
        // K4: the Coordinator (and a Home page) is the frame's lightest zone; a single conversation sits one step below.
        frame={newBarEnabled ? boardCoversChat || coordinatorMode ? "lead" : "task" : null}
        bar={boardCoversChat ? null : (
          <CodevalancheStudioPanelBoundary name="pane-bar"><CodevalancheStudioPaneBar
            selectedWorkspaceId={selectedWorkspace.id}
            onOpenBrowserAgent={openBrowserAgent}
            presentKinds={android.present ? ANDROID_PRESENT : NO_KINDS_PRESENT}
            unofferedKinds={panes.unofferedKinds}
            androidAgentUsing={android.agentUsing}
            openKinds={panes.openKinds}
            badges={{ changedFileCount, terminalBusy: false, sideChatUnread: sideChatAttention.unread.size > 0 }}
            onToggle={panes.toggle}
            // Owner, 14 Oct 2026: the subscription rings sit at the foot of the
            // bar, and a ring opens Settings > Providers.
            footer={<CodevalancheStudioPanelBoundary name="subscriptions" resetKey={selectedWorkspace.id}><CodevalancheSubscriptionRings onOpenProviders={() => openSettings("providers")} /></CodevalancheStudioPanelBoundary>}
          /></CodevalancheStudioPanelBoundary>
        )}
      >
        <>
        <div id={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} className="contents" />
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
        <CodevalancheStudioPanelBoundary name="session-save"><CodevalancheSessionSaveIndicator
          status={sessionAutosave.status}
          onRetry={sessionAutosave.retry}
          onTakeOver={() => void sessionAutosave.takeOver()}
        /></CodevalancheStudioPanelBoundary>
        <div
          className="contents"
          data-cv-opening={newBarEnabled && isOpeningWorkspace ? "" : undefined}
          inert={chatCovered || undefined}
          aria-hidden={chatCovered || undefined}
        >
        <CodevalancheStudioPanelBoundary name="conversation" resetKey={`${selectedWorkspace.id}:${effectiveSelectedConversationId ?? ""}`}>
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
              workspaceDurability={selected?.workspaceDurability || null} latestWorkspaceSnapshotId={selected?.latestWorkspaceSnapshotId || null}
              isRestoringSnapshot={durabilitySnapshotRestore.isRestoring}
              onRestoreLatestSnapshot={(snapshotId) => void durabilitySnapshotRestore.restoreLatestSnapshot(snapshotId)} />} fallback={isDraftConversation ? (
            <>
              {/* Keep start provenance in internal diagnostics only (owner, 2026-08-26). */}
              {error ? (
                <Banner tone="danger" className="mx-auto mt-3 w-full max-w-3xl">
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
              projectContext={projectContext}
              conversationTitleInputRef={conversationTitleInputRef}
              conversationTitleDraft={conversationTitleDraft}
              isEditingConversationTitle={isEditingConversationTitle}
              isSavingConversationTitle={isSavingConversationTitle}
              error={error}
              workspaceDurability={selected?.workspaceDurability || null}
              latestWorkspaceSnapshotId={selected?.latestWorkspaceSnapshotId || null}
              isRestoringSnapshot={durabilitySnapshotRestore.isRestoring}
              isPinnedSummaryActive={isPinnedSummaryActive}
              conversationId={selectedConversationId}
              report={selected?.conversationReport || null}
              activityLedgerReport={selected?.activityLedgerReport || null}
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
              onRestoreLatestSnapshot={(snapshotId) => void durabilitySnapshotRestore.restoreLatestSnapshot(snapshotId)}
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
            <CodevalancheStudioPaneHost
              panes={panes}
              names={{ worker: projectWorker.target?.title }}
              resetKeys={{
                worker: projectWorker.target?.conversationId, chat: sideChat.conversationId,
                files: fileEditorController.activeCodeSelectedPath ?? filesPanelSelectedPath,
                browser: browserTabsScope ?? selectedConversationId,
                terminal: selectedConversationId, changes: selectedConversationId,
                artifacts: selectedConversationId, android: selectedConversationId,
              }}
              // A side chat that is answering keeps its content, hidden, after its pane closes.
              keepMounted={[
                ...(sideChatAttention.running ? ["chat" as const] : []),
                ...(projectWorker.target && visibleConversationTransientStates[projectWorker.target.conversationId] === "running" ? ["worker" as const] : []),
              ]}
              renderPane={(kind, chrome) => (
                kind === "worker" ? projectWorker.target ? <CodevalancheStudioProjectWorkerPanel
                  {...sharedChatProps}
                  target={projectWorker.target} controls={chrome.controls} visible={!chrome.hidden && !chatCovered}
                  readOnlyReason={isOpeningWorkspace || isOpeningConversation ? studioT("studio.core.loadingChatHistory") : null}
                  latestWorkspaceSnapshotId={selected?.latestWorkspaceSnapshotId ?? null}
                  latestReview={paneLatestReview} onOpenCodeReview={openCodeReview}
                  conversations={conversationSummaries} onChooseConversation={chooseProjectWorkerConversation} coordinatorShownBeside={coordinatorMode}
                /> : null :
                <CodevalancheStudioPaneContent
                  kind={kind}
                  name={chrome.name}
                  controls={chrome.controls}
                  hidden={chrome.hidden}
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
                  browserConversationId={selectedConversationId}
                  onOpenBrowserAgent={openBrowserAgent}
                  conversations={conversationSummaries}
                  sideChat={sideChat}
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
          )}
        </AgentChatContainer>
        </CodevalancheStudioPanelBoundary>
        </div>
        {/* The new bar keeps what is on screen for a quick switch (no flash between tabs); a slow one gets this cover. */}
        {coverOpeningWorkspace || isOpeningConversation ? (
          <div
            aria-busy="true"
            aria-live="polite"
            className="absolute inset-0 z-30 flex min-h-0 flex-col bg-[var(--codevalanche-studio-panel-bg)]"
          >
            <div className="flex h-12 shrink-0 items-center gap-3 border-b border-[var(--cv-border-subtle)] px-6">
              {/* No spinner here: the centred "Loading chat history" below is
                  the same statement, and two of them in one overlay is noise. */}
              <div className="min-w-0">
                <h1 className="truncate text-platform-label font-semibold text-[var(--cv-fg)]">
                  {isOpeningWorkspace
                    ? activePendingWorkspaceNavigation?.workspaceName || studioT("studio.remaining.project")
                    : selectedConversationTitle}
                </h1>
                <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                  {isOpeningWorkspace ? studioT("studio.core.openingProject") : studioT("studio.core.openingConversation2")}
                </p>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-platform-label text-[var(--cv-fg-muted)]">
              {isOpeningWorkspace ? studioT("studio.core.loadingProjectChats") : studioT("studio.core.loadingChatHistory")}
            </div>
          </div>
        ) : null}
        </>
      </CodevalancheStudioPaneWorkspace>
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
          onOpenConversation={({ workspaceId, conversationId }) => {
            router.push(
              `/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=${encodeURIComponent(conversationId)}`,
            )
          }}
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
              title: `${studioT("studio.controls.palette.settings")} · Theme`,
              description: studioT("studio.controls.palette.settingsDescription"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["appearance", "theme", "colors", "font", "density"],
              onSelect: () => openSettings("appearance"),
            },
            {
              id: "settings:voice",
              title: `${studioT("studio.controls.palette.settings")} · Voice`,
              description: studioT("studio.controls.palette.settingsDescription"),
              group: studioT("studio.controls.palette.groupApp"),
              keywords: ["voice", "dictation", "microphone", "speech"],
              onSelect: () => openSettings("voice"),
            },
            {
              id: "settings:shortcuts",
              title: `${studioT("studio.controls.palette.settings")} · Shortcuts`,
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
                router.push(`/studio?workspaceId=${encodeURIComponent(ws.id)}`)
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
                router.push(buildStudioConversationHref(selectedWorkspace.id, conv.id))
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
