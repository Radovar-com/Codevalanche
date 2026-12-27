"use client"

import { requestCodevalancheStudioBrowserAnnotate } from "./codevalancheStudioBrowserAnnotateShortcut.ts"
import { useCodevalancheStudioKeyboard } from "./useCodevalancheStudioKeyboard"
import { requestCodevalancheStudioNextWaitingConversation } from "./codevalancheStudioNextWaitingConversation.ts"
import { useCodevalancheStudioSidebarCollapseIntent } from "./useCodevalancheStudioSidebarCollapseIntent"
import { clearStudioComposerDraftState } from "./containers/studioComposerDraftContinuityActions.ts"
import { readStoredComposerDraftState } from "./containers/studioComposerDraftStorage.ts"
import { dispatchCodevalancheStudioQuickAskComposer } from "./containers/useAgentChatQuickAskEvent.ts"
import { useCodevalancheDesktopShellInbox } from "./useCodevalancheDesktopShellInbox.ts"
import type { CodevalancheDesktopShellInboxMessage } from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { followCodevalancheStudioRequestLink } from "./codevalancheStudioRequestAnchor"

import { useAppIconBadgeCurrentConversation } from "./CodevalancheAppIconBadge"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { createCodevalancheStudioRequestError, presentCodevalancheStudioFailure } from "./codevalancheStudioFailureMessage" // #191
import { publishCodevalancheKeyboardSurfaceContext } from "@/lib/ui/keyboard-surface-context.ts"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useCodevalancheStudioDialogOpenState } from "./useCodevalancheStudioPanelFocusReturn"
import { useRouter } from "next/navigation"
import {
  holdCodevalancheStudioBootBackgroundReads,
  runAfterCodevalancheStudioBootAdmission,
} from "@/lib/ui/codevalancheStudioBackgroundReads"
import { useCodevalancheStudioRuntimeInventory } from "./useCodevalancheStudioRuntimeInventory"
import { useStudioConversationResourceOwner } from "./useStudioConversationResourceOwner"
import { useStudioWorkspaceFilesRead, useStudioWorkspacePanelsRead, type StudioFilesRetryAfterFailure } from "./useStudioWorkspaceResourceReads"
import {
  buildStudioWorkspaceFilesRequest,
  buildStudioWorkspacePanelsRequest,
  projectStudioWorkspaceFilesSelection,
} from "@/app/studio/_components/containers/studioWorkspaceFilesRequest"
import { useCodevalancheStudioAgentCopyConversation } from "@/app/studio/_components/codevalancheStudioAgentCopyScope"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
import { useCodevalancheStudioNewBarEnabled } from "./CodevalancheStudioProjectTabBar"
import { closeCodevalancheStudioHomeBoard, useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore.ts"
import { resolveCodevalancheStudioStartScreenPaletteHiddenActions, revealCodevalancheStudioPaneShortcutOverBoard, runCodevalancheStudioPaneMenuAction } from "./codevalancheStudioPaneMenuActions"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheStudioCommandPalette } from "./CodevalancheStudioCommandPalette"
import { dropCodevalancheStudioSearchRequest, requestCodevalancheStudioSearch } from "./codevalancheStudioSearchRequest"
import {
  fetchStudioAppUiState,
  saveStudioAppSidebarCollapsed,
} from "@/app/studio/_components/containers/studioDurableUiStateClient.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { useFileEditorController } from "@/app/studio/_components/containers/FileEditorContainer"
import { usePreviewController } from "@/app/studio/_components/containers/PreviewContainer"
import {
  createCodevalancheStudioShellActions,
  useCodevalancheStudioStartScreenRail,
  type PendingWorkspaceNavigation,
} from "./codevalancheStudioShellActions"
import type { CodevalancheStudioSettingsDialogSection } from "@/app/studio/_components/CodevalancheStudioSettingsDialog"
import { sendCodevalancheDesktopUpdateCommand } from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
} from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { dispatchCodevalancheStudioNewChatRequested } from "@/app/studio/_components/codevalancheStudioNewChatEvent"
import { useCodevalancheStudioPanes } from "./useCodevalancheStudioPanes"
import { useCodevalancheStudioResponsiveSidebar } from "./useCodevalancheStudioResponsiveSidebar"
import { useCodevalancheStudioConversationBrowserScope } from "./useCodevalancheStudioConversationBrowserScope"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import type { CodevalancheStudioDesktopMenuAction } from "./CodevalancheStudioDesktopTitleBar"
import { useCodevalancheStudioBootHold } from "./boot/CodevalancheStudioBootGate"
import { CodevalancheStudioShellEmptyState } from "./CodevalancheStudioShellEmptyState"
import { CodevalancheStudioShellWorkspaceView } from "./CodevalancheStudioShellWorkspaceView"
import { buildCodevalancheStudioShellChrome } from "./CodevalancheStudioShellChrome"
import { projectCodevalancheStudioShellConversation, projectCodevalancheStudioShellSelection } from "./codevalancheStudioShellPresentation"
import type {
  CodevalancheStudioShellProps,
  CodevalancheStudioResolvedWorkspaceFiles,
  CodevalancheStudioResolvedWorkspacePanels,
  CodevalancheStudioCreatedWorkspaceResponse,
  CodevalancheStudioDesktopMenuWindowBridge,
} from "./codevalancheStudioShellProps"
import { useCodevalancheStudioAutomationPowerActivity } from "./useCodevalancheStudioAutomationPowerActivity"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"
import { seedCodevalancheStudioFirstRunComposerDraft } from "./codevalancheStudioFirstRunPromptSeed"
import { subscribeCodevalancheStudioDesktopMenuActions } from "./codevalancheStudioDesktopMenuSubscription"
import { useCodevalancheDesktopMenuKeyboard, useCodevalancheWheelZoom } from "./useCodevalancheDesktopMenuKeyboard"
import { selectCodevalancheStudioStartHarness } from "./codevalancheStudioStartHarnessModel"
import { ensureCodevalancheStudioTasksHomeWorkspaceId } from "./codevalancheStudioTasksHome"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { CODEVALANCHE_STUDIO_SIDEBAR_COLLAPSED_STORAGE_KEY, CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH, useCodevalancheStudioSidebarResize } from "./useCodevalancheStudioSidebarResize"
import { requestCodevalancheRoute, codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  readRenamedWebStorageValue,
  resolveCodevalancheWindowWebStorage,
} from "@/lib/ui/codevalancheRenamedWebStorage.ts"
import { CodevalancheStudioSessionAutosave, createCodevalancheStudioSessionAutosaveView } from "@/app/studio/_components/CodevalancheStudioSessionAutosave"
import { useCodevalancheSessionRecovery } from "@/app/studio/_components/containers/useCodevalancheSessionRecovery"
import { resolveCodevalancheSessionWriterId } from "@/lib/codevalanche/recovery/sessionWriterIdentity"
import { useCodevalancheStudioSideChat } from "@/app/studio/_components/containers/useCodevalancheStudioSideChat"
import {
  useCodevalancheStudioShellDesktopMode,
  useCodevalancheStudioShellNavigationState,
  useCodevalancheStudioShellPaneEffects,
  useCodevalancheStudioShellSettingsOpener,
  useCodevalancheStudioShellSettingsRequests,
  useCodevalancheStudioTerminalConversationQueue,
} from "./useCodevalancheStudioShellEffects"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"



export function CodevalancheStudioShell({
  homeDirectory,
  renderSettingsDialog,
  browserRemote = false,
  panelsRevision,
  panelsScope,
  composerDraftStorageSubject,
  selected: initialSelected,
  missingIdentity,
  workspaces,
  initialTab,
  initialTabRequested,
  initialProjectScopedDraft = false,
  projectContext,
  routePending = false, arrivalNotice = null,
}: CodevalancheStudioShellProps) {
  /**
   * The shell's half of the boot gate (owner, 2026-09-11).
   *
   * The gate is up from the window's first frame; this is the surface that
   * tells it the Studio itself is ready to be looked at. Released once the
   * durable UI-state read has answered — the sidebar's collapsed/expanded
   * width comes from it, and lifting the cover before it lands puts the snap
   * back on screen — and then only on a painted frame.
   */
  // DEFERRED: this read decides the sidebar's WIDTH, and nothing else about
  // the first frame. It answered in 1 137 ms in Playwright dev on `80319ccec`,
  // and for all 1 137 of them the composer was mounted, enabled and `inert`.
  // The cover still waits for it — the picture arrives at once, as the owner
  // asked — but a keystroke no longer does.
  const releaseBootGate = useCodevalancheStudioBootHold("studio-shell", "deferred")
  const router = useRouter()
  // The browser-remote Studio mounts this shell without `StudioLayoutChrome`,
  // so it holds the boot's request budget here as well, as it renders. Under
  // the chrome this is the moment the bound starts if the session has not.
  useState(() => {
    holdCodevalancheStudioBootBackgroundReads()
    return true
  })
  const [error, setError] = useState<CodevalancheStudioDisplayMessage | null>(null)
  const [filesRevision, setFilesRevision] = useState(0)
  useEffect(() => subscribeCodevalancheStudioWorkspaceFilesChanged(() => {
    setFilesRevision((current) => current + 1)
  }), [])
  const filesRetryAfterFailureRef = useRef<StudioFilesRetryAfterFailure>(null)
  useEffect(() => {
    if (!filesRetryAfterFailureRef.current) return
    filesRetryAfterFailureRef.current = null
    setFilesRevision((current) => current + 1)
  }, [initialSelected])
  const [resolvedFiles, setResolvedFiles] = useState<CodevalancheStudioResolvedWorkspaceFiles>(null)
  const filesRequestRef = useRef<ReturnType<typeof buildStudioWorkspaceFilesRequest>>(null)
  const filesAgentCopyConversation = useCodevalancheStudioAgentCopyConversation(initialSelected?.workspace.id ?? "")
  const filesRequest = useMemo(() => {
    const next = buildStudioWorkspaceFilesRequest(initialSelected, filesRevision, filesAgentCopyConversation)
    if (next && filesRequestRef.current?.identity === next.identity) return filesRequestRef.current
    filesRequestRef.current = next
    return next
  }, [initialSelected, filesRevision, filesAgentCopyConversation])
  useEffect(() => {
    if (!filesRequest) return
    const reconnect = () => {
      const failed = filesRetryAfterFailureRef.current
      if (!failed?.offline || failed.identity !== filesRequest.identity) return
      filesRetryAfterFailureRef.current = null
      setFilesRevision(current => current + 1)
    }
    window.addEventListener("online", reconnect)
    return () => window.removeEventListener("online", reconnect)
  }, [filesRequest])
  const [resolvedPanels, setResolvedPanels] = useState<CodevalancheStudioResolvedWorkspacePanels>(null)
  const panelsRequest = useMemo(() => {
    return buildStudioWorkspacePanelsRequest(initialSelected, panelsRevision, panelsScope)
  }, [initialSelected, panelsRevision, panelsScope])
  const serverSelected = useMemo(() => projectStudioWorkspaceFilesSelection({
    initialSelected, resolvedFiles, filesRequest, resolvedPanels, panelsRequest,
  }), [initialSelected, resolvedFiles, filesRequest, resolvedPanels, panelsRequest])
  const {
    selected, conversationHistoryLoad,
    pendingConversationNavigation, setPendingConversationNavigation, pendingDraftNavigation,
    openConversation, hasRememberedConversation,
  } = useStudioConversationResourceOwner({ initialSelected, serverSelected, composerDraftStorageSubject, router })
  const filesLoading = Boolean(filesRequest && resolvedFiles?.identity !== filesRequest.identity
    && !(resolvedFiles?.details && resolvedFiles.requestUrl === filesRequest.url))
  // Keep the payload reads after the conversation owner. Their request state
  // and the Files revision listeners above still run before that owner.
  useStudioWorkspaceFilesRead({
    filesRequest, resolvedFiles, filesRetryAfterFailureRef, setResolvedFiles, setError,
    getFetch: () => codevalancheRouteFetch,
  })
  const recovery = useStudioWorkspacePanelsRead({
    panelsRequest, resolvedPanels, setResolvedPanels,
    getFetch: () => codevalancheRouteFetch,
  })

  useCodevalancheLocalization()
  const runtimeInventory = useCodevalancheStudioRuntimeInventory()

  const [isOpeningLocalWorkspaceFolder, setIsOpeningLocalWorkspaceFolder] = useState(false)
  const [isImportingGithubProject, setIsImportingGithubProject] = useState(false)
  const { showDesktopTitleBar, isNativeWindow, placeCodevalancheIdentityInSidebar } = useCodevalancheStudioShellDesktopMode()
  const [conversationTransientStates, setConversationTransientStates] =
    useState<Record<string, StudioConversationTransientState>>({})
  const [manualSidebarCollapsed, setManualSidebarCollapsed] = useState(false)
  const [isConversationSidebarPresent, setIsConversationSidebarPresent] = useState(true)
  const sidebarCollapse = useCodevalancheStudioSidebarCollapseIntent({
    collapsed: manualSidebarCollapsed,
    onCollapsedChange: setManualSidebarCollapsed,
    onExpanded: () => setIsConversationSidebarPresent(true),
    storage: () => window.localStorage,
    storageKey: CODEVALANCHE_STUDIO_SIDEBAR_COLLAPSED_STORAGE_KEY,
    persist: saveStudioAppSidebarCollapsed,
  })
  const {
    sidebarWidth, isResizingSidebar, getSidebarMaxWidth,
    handleSidebarResizePointerDown, handleSidebarResizePointerMove, handleSidebarResizePointerEnd,
  } = useCodevalancheStudioSidebarResize()
  const [isPinnedSummaryActive, setIsPinnedSummaryActive] = useState(false)
  // Owner, 12 Oct 2026: the Browser pane shows the conversation on screen's own tabs.
  const { browserTabsScope, browserTabsOf } = useCodevalancheStudioConversationBrowserScope({
    workspaceId: selected?.workspace.id ?? null,
    conversationId: selected?.selectedConversationId || DRAFT_WORKSPACE_CONVERSATION_ID,
    conversations: selected?.conversationSummaries,
  })
  const composerHostRef = useRef<HTMLElement | null>(null)
  const [isEditingConversationTitle, setIsEditingConversationTitle] = useState(false)
  const [conversationTitleDraft, setConversationTitleDraft] = useState("")
  const [isSavingConversationTitle, setIsSavingConversationTitle] = useState(false)
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const [voiceModelSelection, setVoiceModelSelection] = useState<{ workspaceId: string; conversationId: string; modelId: string | null } | null>(null)
  const settingsReturnFocusRef = useRef<HTMLElement | null>(null)
  const [isActivityAutomationsOpen, setIsActivityAutomationsOpen, automationsReturnFocusRef] = useCodevalancheStudioDialogOpenState()
  const [isCommandPaletteOpen, setIsCommandPaletteOpen, paletteReturnFocusRef] = useCodevalancheStudioDialogOpenState()
  const studioKeymap = useCodevalancheKeymap()
  const [settingsSection, setSettingsSection] = useState<CodevalancheStudioSettingsDialogSection>("general")
  const handleSettingsOpenChange = useCallback((open: boolean) => {
    setIsSettingsOpen(open)
  }, [])
  const [pendingWorkspaceNavigation, setPendingWorkspaceNavigation] = useState<PendingWorkspaceNavigation>(null)
  const conversationTitleInputRef = useRef<HTMLInputElement | null>(null)
  const [startScreenInUse, setStartScreenInUse] = useState(false)
  const selectedWorkspace = selected?.workspace || null
  const {
    rememberedTasksHomeWorkspaceId,
    setRememberedTasksHomeWorkspaceId,
    startRailWorkspace,
    startRailConversations,
  } = useCodevalancheStudioStartScreenRail({ selectedWorkspace, workspaces })
  const tasksHomeSeedAttemptedRef = useRef(false)
  const { settingsWorkspace, selectedPath, filesPanelSelectedPath, selectedConversationId,
    conversationSummaries, selectedConversationArchived } = projectCodevalancheStudioShellSelection({
    selected, selectedWorkspace, startRailWorkspace, workspaces,
  })
  const {
    sidebarConversationTransientStates, visibleConversationTransientStates, activePendingWorkspaceNavigation,
    activePendingConversationNavigation, effectiveSelectedConversationId,
  } = useCodevalancheStudioShellNavigationState({
    subject: composerDraftStorageSubject, selectedWorkspace, selectedConversationId, conversationSummaries, conversationTransientStates,
    setConversationTransientStates, pendingWorkspaceNavigation, setPendingWorkspaceNavigation,
    pendingConversationNavigation, setPendingConversationNavigation, routePending, arrivalNotice, setError,
  })
  const [codevalancheSessionWriterId] = useState(resolveCodevalancheSessionWriterId)
  const sessionRecovery = useCodevalancheSessionRecovery({ enabled: !browserRemote })
  const [sessionAutosaveView] = useState(createCodevalancheStudioSessionAutosaveView)
  // The same place in both returns below, so the writer outlives a change of project.
  const sessionAutosave = <CodevalancheStudioSessionAutosave view={sessionAutosaveView} source={{
    subject: composerDraftStorageSubject, workspaceId: selectedWorkspace?.id || null,
    workspaceLabel: selectedWorkspace?.name || null, workspaceRoot: selectedWorkspace?.rootDir || null,
    conversationId: effectiveSelectedConversationId || null,
    modelAuthorityIdentity: selectedWorkspace ? JSON.stringify([composerDraftStorageSubject.tenantId, composerDraftStorageSubject.userId, selectedWorkspace.id]) : "",
    recoveredRun: sessionRecovery.recoveredRun, recoveryDisposition: sessionRecovery.disposition,
  }} save={{ writerId: codevalancheSessionWriterId, recoveredSnapshot: sessionRecovery.state.snapshot, enabled: !browserRemote && sessionRecovery.hasRead }} />
  const { isDraftConversation, selectedConversation, selectedConversationTitle, taskTabConversationTitle,
    isOpeningConversation, isOpeningWorkspace, conversationDetailBlendStyle, unofferedKinds } = projectCodevalancheStudioShellConversation({
    activePendingConversationNavigation: pendingDraftNavigation ?? activePendingConversationNavigation,
    activePendingWorkspaceNavigation,
    effectiveSelectedConversationId, conversationSummaries, selectedConversationId, routePending,
    selectedWorkspace, workspaces, rememberedTasksHomeWorkspaceId,
  })
  useAppIconBadgeCurrentConversation(
    isOpeningWorkspace || isOpeningConversation ? null : selectedWorkspace?.id ?? null,
    isOpeningWorkspace || isOpeningConversation ? null : selectedConversationId,
  )
  const previewController = usePreviewController({
    workspaceId: selectedWorkspace?.id || null,
    selectedPreviewSession: selected?.previewSession || null,
    setError,
  })
  const fileEditorController = useFileEditorController({
    selectedWorkspace,
    conversationId: effectiveSelectedConversationId || null,
    selectedPath: filesPanelSelectedPath, selectedFileContent: selected?.selectedFileContent ?? null,
    agentCopy: { conversationId: filesAgentCopyConversation, shown: selected?.agentCopy ?? null },
    selectedFileUnsupported: selected?.selectedFileUnsupported || null,
    setError,
  })
  useCodevalancheStudioAutomationPowerActivity(workspaces.map((workspace) => ({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir })))
  const panes = useCodevalancheStudioPanes({
    workspaceId: selectedWorkspace?.id || null,
    conversationId: selectedConversationId,
    conversations: selected?.conversationSummaries,
    composerHostRef,
    confirmClose: async (kinds) => !kinds.includes("files") || fileEditorController.confirmDiscardChanges(),
    unofferedKinds,
  })
  const { board: homeBoard } = useCodevalancheStudioHomeBoards()
  const responsiveSidebar = useCodevalancheStudioResponsiveSidebar(Boolean(selectedWorkspace && panes.anyOpen && !homeBoard), manualSidebarCollapsed, sidebarCollapse.toggle)
  const isConversationSidebarCollapsed = responsiveSidebar.collapsed
  const sideChat = useCodevalancheStudioSideChat({
    workspaceId: selectedWorkspace?.id || null,
    isActive: panes.openKinds.includes("chat"),
    activeTabId: panes.layout.activeTabs.chat ?? null,
    onActiveTabChange: (conversationId) => panes.setActiveTab("chat", conversationId),
    conversationId: selectedConversationId, conversations: selected?.conversationSummaries,
  })
  const { sideChatAttention, changedFileCount, durabilitySnapshotRestore } = useCodevalancheStudioShellPaneEffects({
    subject: composerDraftStorageSubject, selectedWorkspace, selectedConversationId, selectedServerConversationId: selected?.selectedConversationId, sideChat,
    initialTab, initialTabRequested, initialSelectedConversationId: initialSelected?.selectedConversationId,
    panes, isConversationSidebarCollapsed, isConversationSidebarPresent, setIsConversationSidebarPresent,
    conversationTransientStates, setConversationTransientStates, setIsSettingsOpen, setError, browserTabsOf, router,
    selectedConversation, selectedConversationTitle, isEditingConversationTitle, setConversationTitleDraft,
    setIsEditingConversationTitle, conversationTitleInputRef,
  })
  const studioStateRef = useRef({ selectedWorkspace, selectedConversationId, conversationSummaries, workspaces })
  useEffect(() => { studioStateRef.current = { selectedWorkspace, selectedConversationId, conversationSummaries, workspaces } })

  const [isStartingStandaloneTask, setIsStartingStandaloneTask] = useState(false)

  /**
   * Create a workspace WITHOUT asking for a folder.
   *
   * `rootDir` is optional on the create route, and omitting it leaves the
   * workspace in Codevalanche's own managed storage. That is what makes a standalone
   * task possible without weakening anything: the engine still receives the
   * `workspaceId` its run contract requires, and the person asking the question
   * is simply never made to choose a directory first.
   */
  async function createManagedWorkspace(name: string): Promise<string> {
    const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        templateId: "general_code_project",
        fidelityMode: "close",
        primarySource: "src_prompt",
        brief: "",
      }),
    })
    const payload = (await response.json().catch(() => ({}))) as CodevalancheStudioCreatedWorkspaceResponse
    if (!response.ok || !payload.workspace?.id) {
      throw createCodevalancheStudioRequestError(payload, studioT("studio.shell.createWorkspaceFailed"))
    }
    return payload.workspace.id
  }

  /**
   * Opens the draft conversation of a workspace.
   *
   * The URL carries IDS ONLY. It used to append `&initialPrompt=` with the
   * user's text, which nothing on `/studio` ever read — the first sentence a
   * new user wrote was dropped, and a copy of it was left in the location bar
   * and in history on the way. The prompt now travels through the composer
   * draft store, which is where the composer already looks.
   */
  function openDraftConversation(workspaceId: string, workspaceName: string) {
    setPendingWorkspaceNavigation({
      workspaceId,
      workspaceName,
      conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
      conversationTitle: studioT("studio.core.newConversation"),
    })
    router.push(
      `/studio?workspaceId=${encodeURIComponent(workspaceId)}`
        + `&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`,
    )
    router.refresh()
  }

  /**
   * The first request from the start screen, run without a project behind it.
   *
   * The prompt is seeded into the composer draft of the new workspace's draft
   * conversation BEFORE navigating, and the seed is verified rather than
   * assumed: draft persistence is best-effort by design, and navigating away
   * from text that was never written is exactly how the first prompt used to
   * disappear. A refused seed keeps the user on the start screen with their
   * words still in front of them.
   */
  async function handleStartStandaloneTask(prompt: string) {
    if (isStartingStandaloneTask) return
    setError(null)
    setIsStartingStandaloneTask(true)
    try {
      const workspaceId = await createManagedWorkspace("Task")
      const seeded = seedCodevalancheStudioFirstRunComposerDraft({
        subject: composerDraftStorageSubject,
        workspaceId,
        conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
        prompt,
        // The person pressed Send once; the composer sends it (R3 F7).
        sendOnOpen: true,
      })
      if (!seeded.ok) {
        setError(createCodevalancheStudioMessage(seeded.reason === "empty_prompt"
          ? "studio.start.typeSomething"
          : "studio.start.draftNotKept"))
        return
      }
      openDraftConversation(workspaceId, "Task")
    } catch (cause) {
      setError(presentCodevalancheStudioFailure(cause, studioT("studio.start.couldNotStartTask")))
    } finally {
      setIsStartingStandaloneTask(false)
    }
  }

  // R3-14 (lane B4): the start screen's "New project" used to create a
  // folder-less project literally named "New project", while the sidebar's
  // "New project" opened the folder picker. Every "New project" now opens the
  // folder picker (`handleOpenFolderFromMenu`), where a folder can also be
  // created, so the label means one thing wherever it appears.

  const shellActions = createCodevalancheStudioShellActions({
    isOpeningLocalWorkspaceFolder, setIsOpeningLocalWorkspaceFolder,
    isImportingGithubProject, setIsImportingGithubProject, setError,
    studioStateRef, setPendingWorkspaceNavigation, setPendingConversationNavigation,
    router, selectedWorkspace, selectedConversation, isSavingConversationTitle,
    conversationTitleDraft, setConversationTitleDraft, setIsEditingConversationTitle,
    setIsSavingConversationTitle,
  })
  async function handleOpenFolderFromMenu() {
    return shellActions.handleOpenFolderFromMenu()
  }

  async function handleGithubProjectImport(source: string) {
    return shellActions.handleGithubProjectImport(source)
  }

  function navigateConversation(direction: "prev" | "next") {
    shellActions.navigateConversation(direction)
  }

  function toggleConversationSidebar() {
    if (canToggleConversationSidebar) responsiveSidebar.toggle()
  }

  const { openSettings, openSettingsRef } = useCodevalancheStudioShellSettingsOpener(
    settingsReturnFocusRef, setSettingsSection, setIsSettingsOpen,
  )

  function handleCodevalancheDesktopMenuAction(action: CodevalancheStudioDesktopMenuAction | string) {
    const currentWorkspace = studioStateRef.current.selectedWorkspace
    // Terminal, Files, Browser and side-panel commands; they first close a board that would hide the pane.
    if (runCodevalancheStudioPaneMenuAction(action, panes, !!homeBoard, closeCodevalancheStudioHomeBoard)) return
    switch (action) {
      case "new-chat":
        if (currentWorkspace) {
          closeCodevalancheStudioHomeBoard()
          clearStudioComposerDraftState(
            composerDraftStorageSubject,
            currentWorkspace.id,
            DRAFT_WORKSPACE_CONVERSATION_ID,
          )
          dispatchCodevalancheStudioNewChatRequested(currentWorkspace.id)
          router.push(`/studio?workspaceId=${encodeURIComponent(currentWorkspace.id)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
        }
        break
      case "open-folder":
        void handleOpenFolderFromMenu()
        break
      case "shortcuts":
        openSettings("shortcuts")
        break
      case "settings":
        openSettings("general")
        break
      case "provide-feedback":
        openSettings("feedback")
        break
      case "check-for-updates":
        openSettings("about")
        void sendCodevalancheDesktopUpdateCommand("check")
        break
      case "toggle-sidebar":
        toggleConversationSidebar()
        break
      case "reload-browser-page":
        window.dispatchEvent(new CustomEvent("codevalanche-studio-browser-reload"))
        break
      case "find": // a collapsed classic sidebar is brought back and opens Search when it mounts
        if (requestCodevalancheStudioSearch()) break
        if (!navigationRail && isConversationSidebarCollapsed && canToggleConversationSidebar) toggleConversationSidebar()
        else dropCodevalancheStudioSearchRequest()
        break
      case "previous-chat":
        navigateConversation("prev")
        break
      case "next-chat":
        navigateConversation("next")
        break
      case "back":
        router.back()
        break
      case "forward":
        router.forward()
        break
    }
  }

  useEffect(() => publishCodevalancheKeyboardSurfaceContext(document, {
    sidePanelOpen: panes.anyOpen, paletteOpen: isCommandPaletteOpen,
  }), [panes.anyOpen, isCommandPaletteOpen])

  useCodevalancheStudioKeyboard({
    keymap: studioKeymap,
    sidePanelOpen: panes.anyOpen,
    paletteOpen: isCommandPaletteOpen,
    onCommand(command) {
      if (revealCodevalancheStudioPaneShortcutOverBoard(command, panes, !!homeBoard, closeCodevalancheStudioHomeBoard) || panes.handleKeyboardCommand(command)) return true
      if (command === "open-shortcuts") {
        openSettings("shortcuts")
        return true
      }
      if (command === "command-palette") {
        setIsCommandPaletteOpen((current) => !current)
        return true
      }
      if (command === "next-waiting-conversation") {
        return requestCodevalancheStudioNextWaitingConversation()
      }
      if (command === "browser-annotate") return requestCodevalancheStudioBrowserAnnotate()
      return false
    },
  })

  /**
   * The native menu must act on the CURRENT app, not the one that mounted.
   *
   * The subscription below registers ONCE (it is a real IPC listener, not a
   * DOM one), so it used to keep calling the first render's handler forever:
   * "Open terminal" ignored every later terminal preference, "Open folder"
   * read a busy flag frozen at `false`, and "Toggle side panel" toggled from
   * a stale snapshot. This ref is refreshed on every render, so one
   * registration reaches the live handler.
   */
  const desktopMenuActionRef = useRef(handleCodevalancheDesktopMenuAction)
  useEffect(() => {
    desktopMenuActionRef.current = handleCodevalancheDesktopMenuAction
  })
  useEffect(() => {
    const desktopBridge = (window as typeof window & CodevalancheStudioDesktopMenuWindowBridge).codevalancheDesktop

    return subscribeCodevalancheStudioDesktopMenuActions({
      bridge: desktopBridge,
      handlerRef: desktopMenuActionRef,
    })
  }, [])
  const terminalQueueRef = useCodevalancheStudioTerminalConversationQueue({
    composerDraftStorageSubject,
    setError,
    router,
  })
  function handleCodevalancheDesktopShellInboxMessage(message: CodevalancheDesktopShellInboxMessage) {
    if (message.kind === "terminal-conversation") {
      terminalQueueRef.current?.enqueue(message)
      return
    }
    if (message.kind === "open") {
      router.push(message.href)
      // The link shows its question also when its conversation is already on screen (no new page, no hash event).
      followCodevalancheStudioRequestLink(message.href)
      return
    }
    if (message.kind === "new-conversation") {
      handleCodevalancheDesktopMenuAction("new-chat")
      return
    }
    const { selectedWorkspace: currentWorkspace, selectedConversationId: currentConversationId } = studioStateRef.current
    if (!currentWorkspace) {
      void handleStartStandaloneTask(message.text)
      return
    }
    if (currentConversationId === DRAFT_WORKSPACE_CONVERSATION_ID) {
      const outcome = dispatchCodevalancheStudioQuickAskComposer({
        workspaceId: currentWorkspace.id,
        conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
        prompt: message.text,
      })
      if (outcome) return
    }
    const waiting = readStoredComposerDraftState(
      composerDraftStorageSubject,
      currentWorkspace.id,
      DRAFT_WORKSPACE_CONVERSATION_ID,
      "",
    )?.body ?? ""
    const keepsUnsentWords = waiting.trim().length > 0
    const seeded = seedCodevalancheStudioFirstRunComposerDraft({
      subject: composerDraftStorageSubject,
      workspaceId: currentWorkspace.id,
      conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
      prompt: keepsUnsentWords ? `${waiting.trimEnd()}\n\n${message.text}` : message.text,
      sendOnOpen: !keepsUnsentWords,
    })
    if (!seeded.ok) {
      setError(createCodevalancheStudioMessage("studio.start.draftNotKept"))
      return
    }
    setPendingConversationNavigation({
      workspaceId: currentWorkspace.id,
      conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
      title: studioT("studio.core.newConversation"),
    })
    router.push(`/studio?workspaceId=${encodeURIComponent(currentWorkspace.id)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
  }
  const desktopShellInboxRef = useRef(handleCodevalancheDesktopShellInboxMessage)
  useEffect(() => {
    desktopShellInboxRef.current = handleCodevalancheDesktopShellInboxMessage
  })
  useCodevalancheDesktopShellInbox(desktopShellInboxRef)
  // Where no native menu is built (Windows), the "Desktop app" shortcut rows
  // are answered here, through the same handler the native menu reaches.
  useCodevalancheDesktopMenuKeyboard({
    keymap: studioKeymap,
    sidePanelOpen: panes.anyOpen,
    paletteOpen: isCommandPaletteOpen,
    menuActionRef: desktopMenuActionRef,
  })
  useCodevalancheWheelZoom()

  useCodevalancheStudioShellSettingsRequests(openSettingsRef, isSettingsOpen)

  useEffect(() => {
    // Pre-`ea39fa1a9` this was `creator-studio:sidebar-collapsed`. A user who
    // collapsed the sidebar before the rename had it spring open again on the
    // first launch after the upgrade.
    const stored = readRenamedWebStorageValue({
      storage: resolveCodevalancheWindowWebStorage(),
      key: CODEVALANCHE_STUDIO_SIDEBAR_COLLAPSED_STORAGE_KEY,
      validate: (raw) => (raw === "1" || raw === "0" ? raw : null),
    })
    sidebarCollapse.seedCached(stored)
    // The boot gate comes down on a frame the durable width has already been
    // committed to. Two frames, not one: the first is the one React commits
    // the state in, the second is the one the compositor has painted it in, so
    // the cover never starts fading over a sidebar that is still snapping.
    const settleBootGate = () => {
      if (typeof window.requestAnimationFrame !== "function") {
        releaseBootGate()
        return
      }
      window.requestAnimationFrame(() => window.requestAnimationFrame(releaseBootGate))
    }
    // Nothing stored after a restart is not "the user never collapsed it": the
    // new loopback origin brought an empty store. Ask the durable copy, and
    // apply it only while the user has not touched the control themselves.
    if (stored === null) {
      // The sidebar's collapsed flag decides a layout the user is looking at,
      // not whether a prompt is admissible, and after a restart the loopback
      // origin is always new — so this read happens on EVERY boot and was
      // measured at 1 137 ms. It waits for admissibility; the deferred
      // `studio-shell` hold it settles is already released by the gate's
      // picture-only grace on every measured boot, so the reveal does not move.
      const applySidebarHydration = sidebarCollapse.captureHydration()
      void runAfterCodevalancheStudioBootAdmission(() => fetchStudioAppUiState())
        .then((durable) => applySidebarHydration(durable?.sidebarCollapsed))
        .finally(settleBootGate)
    } else {
      settleBootGate()
    }

    function handleSidebarCollapse(event: Event) {
      const customEvent = event as CustomEvent<{ collapsed?: boolean }>
      sidebarCollapse.acceptExternalIntent(customEvent.detail?.collapsed === true)
    }

    window.addEventListener("codevalanche-studio-sidebar-collapse", handleSidebarCollapse)
    return () => window.removeEventListener("codevalanche-studio-sidebar-collapse", handleSidebarCollapse)
  }, [])

  const newBarEnabled = useCodevalancheStudioNewBarEnabled()
  const startHarness = selectCodevalancheStudioStartHarness(runtimeInventory)

  useEffect(() => {
    if (selectedWorkspace || missingIdentity || startRailWorkspace) return
    if (tasksHomeSeedAttemptedRef.current) return
    tasksHomeSeedAttemptedRef.current = true
    void (async () => {
      try {
        const workspaceId = await ensureCodevalancheStudioTasksHomeWorkspaceId({
          workspaces,
          rememberedWorkspaceId: rememberedTasksHomeWorkspaceId,
        })
        setRememberedTasksHomeWorkspaceId(workspaceId)
        router.refresh()
      } catch (error) {
        void error
        setError(createCodevalancheStudioMessage("studio.start.tasksSpaceNotReady"))
      }
    })()
  }, [missingIdentity, rememberedTasksHomeWorkspaceId, router, selectedWorkspace, startRailWorkspace, workspaces])

  useEffect(() => {
    // The reserved Tasks home is the canonical no-project execution context.
    // Move into its draft route so the first screen and every later New task
    // use the exact same AgentChatContainer composer and submit path.
    if (selectedWorkspace || missingIdentity || !startRailWorkspace) return
    // ...but never out from under someone typing on the start screen (R3 F7).
    if (startScreenInUse) return
    router.replace(
      `/studio?workspaceId=${encodeURIComponent(startRailWorkspace.id)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`,
    )
  }, [missingIdentity, router, selectedWorkspace, startRailWorkspace, startScreenInUse])

  const { desktopTitleBar, projectTabBar, newProjectHost, sidebarPresence,
    navigationRail, canToggleConversationSidebar } = buildCodevalancheStudioShellChrome({
    showDesktopTitleBar, newBarEnabled, boardOpen: !!homeBoard,
    isConversationSidebarCollapsed, isConversationSidebarPresent, isNativeWindow,
    pendingWorkspace: activePendingWorkspaceNavigation, selectedWorkspaceId: selectedWorkspace?.id ?? null,
    selectedConversationId, taskTabConversationTitle, workspaces, composerDraftStorageSubject,
    setPendingWorkspaceNavigation, router, handleCodevalancheDesktopMenuAction, toggleConversationSidebar,
  })
  if (!selectedWorkspace) {
    return (
      <>{sessionAutosave}{projectTabBar}{newProjectHost}<CodevalancheStudioShellEmptyState {...{
        renderSettingsDialog, selectedWorkspace: null, missingIdentity, startRailWorkspace, startScreenInUse, routePending,
        desktopTitleBar, isSettingsOpen, handleSettingsOpenChange, settingsReturnFocusRef, settingsSection,
        workspaces, settingsWorkspace, startRailConversations, projectContext, isOpeningLocalWorkspaceFolder,
        isImportingGithubProject, isStartingStandaloneTask, error, handleOpenFolderFromMenu, handleStartStandaloneTask,
        handleGithubProjectImport, startHarness, openSettings, setStartScreenInUse, isConversationSidebarCollapsed,
        isConversationSidebarPresent, sidebarWidth, pendingWorkspaceNavigation, composerDraftStorageSubject,
        placeCodevalancheIdentityInSidebar, getSidebarMaxWidth, isResizingSidebar, handleSidebarResizePointerDown,
        handleSidebarResizePointerMove, handleSidebarResizePointerEnd, setPendingWorkspaceNavigation, setError,
        effectiveSelectedConversationId, sidebarMinWidth: CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH,
        openRunConversation: (target) => router.push(buildStudioConversationHref(target.workspaceId, target.conversationId)),
      }} />{isCommandPaletteOpen ? <CodevalancheStudioPanelBoundary name="command-palette"><CodevalancheStudioCommandPalette returnFocusRef={paletteReturnFocusRef} open onOpenChange={setIsCommandPaletteOpen}
        onSelectAction={handleCodevalancheDesktopMenuAction} hiddenActions={resolveCodevalancheStudioStartScreenPaletteHiddenActions(!!startRailWorkspace)} /></CodevalancheStudioPanelBoundary> : null}</>
    )
  }
  const openCodeReview = (path: string | null) => {
    const nextPath = path || selectedPath
    const nextPathParam = nextPath ? `&path=${encodeURIComponent(nextPath)}` : ""
    panes.open("files")
    router.push(
      `/studio?workspaceId=${encodeURIComponent(selectedWorkspace.id)}&conversationId=${encodeURIComponent(selectedConversationId)}${nextPathParam}&tab=code`,
    )
  }

  async function saveConversationTitle(nextTitleRaw?: string) {
    return shellActions.saveConversationTitle(nextTitleRaw)
  }

  /** Files and Changes are two panes (owner, 14 Oct 2026); the activity summary's links open them. */
  function openFilesSurface(mode: "files" | "changes") {
    panes.open(mode)
    setIsPinnedSummaryActive(false)
  }

  return <>{sessionAutosave}{projectTabBar}{newProjectHost}<CodevalancheStudioShellWorkspaceView {...{
      homeDirectory,
      renderSettingsDialog,
      browserRemote,
      composerDraftStorageSubject, workspaces, projectContext, initialProjectScopedDraft, router,
      selected, selectedWorkspace, selectedPath, filesPanelSelectedPath,
      selectedConversationId, conversationSummaries, selectedConversationArchived, selectedConversation, selectedConversationTitle,
      isDraftConversation, isOpeningConversation, isOpeningWorkspace, effectiveSelectedConversationId, activePendingWorkspaceNavigation,
      sidebarConversationTransientStates, visibleConversationTransientStates, setConversationTransientStates,
      conversationHistoryLoad, setPendingConversationNavigation, openConversation, hasRememberedConversation, setPendingWorkspaceNavigation, desktopTitleBar,
      conversationDetailBlendStyle, sidebarWidth, sidebarMinWidth: CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH, isResizingSidebar, isConversationSidebarCollapsed,
      placeCodevalancheIdentityInSidebar, sidebarPresence, browserTabsScope, navigationRail,
      panes, sideChatAttention, changedFileCount, composerHostRef,
      automationsReturnFocusRef,paletteReturnFocusRef,
      sessionRecovery,
      sessionAutosaveView, previewController, fileEditorController, sideChat,
      durabilitySnapshotRestore, recovery, filesLoading,
      filesUnavailable: Boolean(filesRequest && resolvedFiles?.identity === filesRequest.identity && !resolvedFiles.details),
      onRetryFiles: () => setFilesRevision(current => current + 1),
      error, setError, voiceModelSelection,
      setVoiceModelSelection, isSettingsOpen, handleSettingsOpenChange, settingsReturnFocusRef, settingsSection,
      setSettingsSection, setIsSettingsOpen, isActivityAutomationsOpen, setIsActivityAutomationsOpen, isCommandPaletteOpen,
      setIsCommandPaletteOpen, isPinnedSummaryActive, setIsPinnedSummaryActive, isEditingConversationTitle, setIsEditingConversationTitle,
      isSavingConversationTitle, conversationTitleDraft, setConversationTitleDraft, conversationTitleInputRef, getSidebarMaxWidth,
      handleSidebarResizePointerDown, handleSidebarResizePointerMove, handleSidebarResizePointerEnd, openSettings, handleOpenFolderFromMenu,
      openCodeReview, openFilesSurface,
      saveConversationTitle, handleCodevalancheDesktopMenuAction,
  }} /></>
}
