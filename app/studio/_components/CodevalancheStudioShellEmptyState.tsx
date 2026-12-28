"use client"

import dynamic from "next/dynamic"
import { createContext, useContext, useEffect, useState, type ComponentProps, type RefObject, type ReactNode } from "react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { PLATFORM_DIALOG_WINDOW_SIZE_CLASS } from "@/lib/ui/dialog-styles"
import { Spinner } from "@/app/_components/Spinner"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheStudioSettingsDialogProps, CodevalancheStudioSettingsDialogSection } from "./CodevalancheStudioSettingsDialog"
import { useCodevalancheStudioTabContextMenu } from "./codevalancheStudioTabContextMenu.ts"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheStudioConversationSidebar } from "./CodevalancheStudioConversationSidebar"
import { CodevalancheStudioMissingWorkspace } from "./CodevalancheStudioMissingWorkspace"
import { CodevalancheStudioRunningWorkNotice } from "./CodevalancheStudioRunningWorkNotice"
import { CodevalancheStudioShellLayoutFrame } from "./CodevalancheStudioShellLayoutFrame"
import { useCodevalancheStudioNewBarEnabled } from "./CodevalancheStudioProjectTabBar"
import { CodevalancheStudioSidebarResizeHandle } from "./CodevalancheStudioSidebarResizeHandle"
import { CODEVALANCHE_STUDIO_PANEL_MOTION_CLASS, getCodevalancheStudioPanelPresence } from "./codevalancheStudioPanelMotion"
import { resolveTasksHomeWorkspace } from "./codevalancheStudioSidebarOrganizerModel"
import type { CodevalancheStudioShellProps as ShellProps } from "./codevalancheStudioShellProps"
import { CodevalancheStudioBoardSlot } from "./CodevalancheStudioBoardFrame"
import { useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore"
import { openCodevalancheStudioNewProject } from "./codevalancheStudioNewProjectDoor"

const SettingsLoadingOpenContext = createContext<Pick<CodevalancheStudioSettingsDialogProps, "open" | "onOpenChange" | "returnFocusRef"> | null>(null)

function SettingsDialogLoading() {
  const input = useContext(SettingsLoadingOpenContext)
  if (!input) return null
  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent aria-describedby={undefined} showCloseButton={false}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          input.returnFocusRef.current?.focus()
        }}
        className={`flex ${PLATFORM_DIALOG_WINDOW_SIZE_CLASS} flex-col gap-0 overflow-hidden rounded-2xl p-0`}>
        <DialogTitle className="sr-only">{studioT("studio.core.loading")}</DialogTitle>
        <div role="status" aria-busy="true" className="grid h-full min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,40%)_minmax(0,1fr)] bg-[var(--cv-surface)] sm:grid-cols-[224px_minmax(0,1fr)] sm:grid-rows-1">
          <div className="min-h-0 border-b border-[color-mix(in_srgb,var(--cv-border-subtle)_70%,transparent)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_55%,var(--cv-surface))] px-3 py-3 sm:border-b-0 sm:border-r">
            <div className="h-8 rounded-lg bg-[var(--cv-surface-hover)]" />
          </div>
          <div className="flex flex-1 items-center justify-center"><Spinner className="size-[var(--cv-icon)]" /></div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

const CodevalancheStudioDesktopSettingsDialog = dynamic<CodevalancheStudioSettingsDialogProps>(
  () => import("./CodevalancheStudioSettingsDialog").then((module) => module.CodevalancheStudioSettingsDialog),
  { ssr: false, loading: SettingsDialogLoading },
)

export function CodevalancheStudioSettingsDialog({ renderSettingsDialog, ...props }: CodevalancheStudioSettingsDialogProps & {
  renderSettingsDialog?: ShellProps["renderSettingsDialog"]
}) {
  const [wasOpened, setWasOpened] = useState(props.open)
  useEffect(() => {
    if (props.open) setWasOpened(true)
  }, [props.open])
  if (renderSettingsDialog) return renderSettingsDialog(props)
  // Retain the dialog after first use so closing animations and focus return finish.
  if (!props.open && !wasOpened) return null
  return (
    <SettingsLoadingOpenContext.Provider value={props}>
      <CodevalancheStudioDesktopSettingsDialog {...props} />
    </SettingsLoadingOpenContext.Provider>
  )
}

type MissingWorkspaceProps = ComponentProps<typeof CodevalancheStudioMissingWorkspace>
type SidebarProps = ComponentProps<typeof CodevalancheStudioConversationSidebar>
type ResizeProps = ComponentProps<typeof CodevalancheStudioSidebarResizeHandle>

type Props = {
  renderSettingsDialog?: ShellProps["renderSettingsDialog"]
  selectedWorkspace: null
  missingIdentity: ShellProps["missingIdentity"]
  startRailWorkspace: ReturnType<typeof resolveTasksHomeWorkspace>
  startScreenInUse: boolean
  routePending?: boolean
  desktopTitleBar: ReactNode
  isSettingsOpen: boolean
  handleSettingsOpenChange: (open: boolean) => void
  settingsReturnFocusRef: RefObject<HTMLElement | null>
  settingsSection: CodevalancheStudioSettingsDialogSection
  workspaces: ShellProps["workspaces"]
  settingsWorkspace: CodevalancheStudioSettingsDialogProps["selectedWorkspace"]
  startRailConversations: CodevalancheWorkspaceConversationSummary[]
  projectContext: ShellProps["projectContext"]
  isOpeningLocalWorkspaceFolder: boolean
  isImportingGithubProject: boolean
  isStartingStandaloneTask: boolean
  error: CodevalancheStudioDisplayMessage | null
  handleOpenFolderFromMenu: () => Promise<void>
  handleStartStandaloneTask: MissingWorkspaceProps["onStartTask"]
  handleGithubProjectImport: MissingWorkspaceProps["onImportGithub"]
  startHarness: MissingWorkspaceProps["harness"]
  openSettings: NonNullable<SidebarProps["onOpenSettingsSection"]>
  setStartScreenInUse: NonNullable<MissingWorkspaceProps["onInUseChange"]>
  isConversationSidebarCollapsed: boolean
  isConversationSidebarPresent: boolean
  sidebarWidth: number
  pendingWorkspaceNavigation: { workspaceId: string } | null
  composerDraftStorageSubject: ShellProps["composerDraftStorageSubject"]
  placeCodevalancheIdentityInSidebar: boolean
  getSidebarMaxWidth: () => number
  isResizingSidebar: boolean
  handleSidebarResizePointerDown: ResizeProps["onPointerDown"]
  handleSidebarResizePointerMove: ResizeProps["onPointerMove"]
  handleSidebarResizePointerEnd: ResizeProps["onPointerEnd"]
  setPendingWorkspaceNavigation: NonNullable<SidebarProps["onNavigateWorkspace"]>
  setError: SidebarProps["setError"]
  effectiveSelectedConversationId: string
  /** "Runs waiting for you" ▸ Open: the conversation of the run that waits. */
  openRunConversation: (target: { workspaceId: string; conversationId: string }) => void
  sidebarMinWidth: number
}

export function CodevalancheStudioShellEmptyState(input: Props) {
  const tabContextRequest = useCodevalancheStudioTabContextMenu()
  const framed = useCodevalancheStudioNewBarEnabled()
  const {
    selectedWorkspace, missingIdentity, startRailWorkspace, startScreenInUse, desktopTitleBar,
    isSettingsOpen, handleSettingsOpenChange, settingsReturnFocusRef, settingsSection, workspaces,
    settingsWorkspace, startRailConversations, projectContext, isOpeningLocalWorkspaceFolder,
    isImportingGithubProject, isStartingStandaloneTask, error, handleOpenFolderFromMenu,
    handleStartStandaloneTask, handleGithubProjectImport, startHarness, openSettings,
    setStartScreenInUse, isConversationSidebarCollapsed, isConversationSidebarPresent, sidebarWidth,
    pendingWorkspaceNavigation, composerDraftStorageSubject, placeCodevalancheIdentityInSidebar,
    getSidebarMaxWidth, isResizingSidebar, handleSidebarResizePointerDown,
    handleSidebarResizePointerMove, handleSidebarResizePointerEnd, setPendingWorkspaceNavigation,
    setError, effectiveSelectedConversationId, openRunConversation, sidebarMinWidth,
  } = input
  const contextRailWorkspace = tabContextRequest ? workspaces.find(workspace => workspace.id === tabContextRequest.workspaceId && workspace.ownerId === tabContextRequest.ownerId && workspace.tenantId === tabContextRequest.tenantId) ?? null : null
  const { board: homeBoard } = useCodevalancheStudioHomeBoards()
  const folderMissing = missingIdentity?.kind === "workspace" && !!missingIdentity.folderProblem
  const mountedRailWorkspace = startRailWorkspace ?? contextRailWorkspace
  if (!selectedWorkspace) {
    const settingsDialog = (
      <CodevalancheStudioPanelBoundary name="settings" resetKey={isSettingsOpen ? settingsSection : null}>
        <CodevalancheStudioSettingsDialog
          renderSettingsDialog={input.renderSettingsDialog}
          selectedChatModelId={null}
          open={isSettingsOpen}
          onOpenChange={handleSettingsOpenChange}
          returnFocusRef={settingsReturnFocusRef}
          initialSection={settingsSection}
          workspaces={workspaces}
          selectedWorkspace={settingsWorkspace}
          projectId={projectContext?.projectId ?? null}
          boundProjectId={settingsWorkspace?.projectContextId ?? null}
        />
      </CodevalancheStudioPanelBoundary>
    )
    if (!missingIdentity && startRailWorkspace && !startScreenInUse) {
      return (
        <div className="flex h-full min-h-0 items-center justify-center bg-[var(--codevalanche-studio-app-bg)]">
          <div className="flex items-center gap-2 text-sm text-[var(--cv-fg-muted)]" role="status" aria-live="polite">
            <Spinner className="size-[var(--cv-icon)]" />
            {studioT("studio.core.preparingYourNewTaskComposer")}
          </div>
          {/*
            Settings is mounted HERE too, and for the same reason it is mounted
            on the start screen: a request can arrive while this branch is on
            screen. The recovery screen parks a section in sessionStorage and
            the shell consumes it on mount - if this branch owned no dialog,
            the parked request was read, deleted, and answered with nothing.
          */}
          {settingsDialog}
        </div>
      )
    }
    const startScreen = (
      <CodevalancheStudioMissingWorkspace
        missingIdentity={missingIdentity}
        missingProject={folderMissing ? workspaces.find(workspace => workspace.id === missingIdentity?.id) : null}
        routePending={input.routePending}
        isOpeningFolder={isOpeningLocalWorkspaceFolder}
        isImportingGithub={isImportingGithubProject}
        isStartingTask={isStartingStandaloneTask}
        openFolderError={error}
        onNewProject={() => openCodevalancheStudioNewProject(() => void handleOpenFolderFromMenu())}
        onStartTask={handleStartStandaloneTask}
        onImportGithub={handleGithubProjectImport}
        harness={startHarness}
        onConnectHarness={() => openSettings("providers")}
        onInUseChange={setStartScreenInUse}
      />
    )
    // A deep link to something that no longer exists is not the start screen;
    // it gets the plain "could not be found" plate, with no rail implying a
    // project is open. A project whose folder was moved still exists, and the
    // others stay one click away while it waits for its folder.
    const showStartRail = Boolean(startRailWorkspace)
      && (!missingIdentity || folderMissing)
      && !isConversationSidebarCollapsed
    const startRailPresence = getCodevalancheStudioPanelPresence(
      "sidebar",
      showStartRail,
      isConversationSidebarPresent,
    )

    // The boards are drawn from the sidebar's data, as over a conversation. They
    // also open over the plain start screen, where a profile with no project
    // yet meets the sidebar's "Projects" for the first time.
    const boardsAllowed = !missingIdentity || folderMissing
    const boardCoversStart = boardsAllowed && framed && !!homeBoard && !!mountedRailWorkspace

    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--codevalanche-studio-app-bg)]">
        <CodevalancheStudioPanelBoundary name="title-bar" resetKey={mountedRailWorkspace?.id}>{desktopTitleBar}</CodevalancheStudioPanelBoundary>
        {/* Headless activity tracking; attention stays in Tasks and chats. */}
        <CodevalancheStudioPanelBoundary name="running-work"><CodevalancheStudioRunningWorkNotice
          currentWorkspaceId={null}
          currentConversationId={effectiveSelectedConversationId || null}
          onOpenRun={openRunConversation}
        /></CodevalancheStudioPanelBoundary>
        <CodevalancheStudioShellLayoutFrame
          collapsed={!showStartRail}
          sidebarWidth={sidebarWidth}
          isResizing={isResizingSidebar}
          frame={framed}
        >
          {mountedRailWorkspace ? (
            <div
              data-cv-frame-zone={framed ? "side" : undefined}
              data-state={startRailPresence.dataState}
              aria-hidden={startRailPresence.ariaHidden}
              inert={startRailPresence.inert}
              className={`relative min-h-0 min-w-0 overflow-hidden ${CODEVALANCHE_STUDIO_PANEL_MOTION_CLASS} ${startRailPresence.className}`}
            >
              {startRailPresence.shouldRender || boardCoversStart || tabContextRequest ? (
                <CodevalancheStudioPanelBoundary name="sidebar" resetKey={mountedRailWorkspace.id}>
                <CodevalancheStudioConversationSidebar tabContextRequest={tabContextRequest}
                  composerDraftStorageSubject={composerDraftStorageSubject}
                  showCodevalancheIdentity={placeCodevalancheIdentityInSidebar}
                  workspaces={workspaces}
                  selectedWorkspace={mountedRailWorkspace}
                  conversations={mountedRailWorkspace.id === startRailWorkspace?.id ? startRailConversations : []}
                  selectedConversationId={DRAFT_WORKSPACE_CONVERSATION_ID}
                  settledConversationId={DRAFT_WORKSPACE_CONVERSATION_ID}
                  pendingWorkspaceId={pendingWorkspaceNavigation?.workspaceId || null}
                  projectId={projectContext?.projectId ?? null}
                  onOpenSettingsSection={openSettings}
                  onNewProject={() => openCodevalancheStudioNewProject(() => void handleOpenFolderFromMenu())}
                  onNavigateWorkspace={(navigation) => {
                    setPendingWorkspaceNavigation(navigation)
                  }}
                  setError={setError}
                />
                <CodevalancheStudioSidebarResizeHandle
                  minWidth={sidebarMinWidth}
                  maxWidth={getSidebarMaxWidth()}
                  width={sidebarWidth}
                  isResizing={isResizingSidebar}
                  onPointerDown={handleSidebarResizePointerDown}
                  onPointerMove={handleSidebarResizePointerMove}
                  onPointerEnd={handleSidebarResizePointerEnd}
                />
                </CodevalancheStudioPanelBoundary>
              ) : null}
            </div>
          ) : <div className="relative min-h-0 min-w-0 overflow-hidden" />}
          {/* The start screen paints --codevalanche-studio-app-bg, which IS the
              sidebar fill, so with the rail beside it the two surfaces are
              1.00:1 and the rail has no edge at all. BRAND-SPEC section 8 asks
              for a 1px separator at 3:1 against both; --ui-border-strong is
              that separator, measured by the site-palette section 8 scan. */}
          <div
            data-cv-frame-zone={framed ? "lead" : undefined}
            className={[
              "min-h-0 min-w-0",
              boardsAllowed ? "relative" : "",
              framed ? "cv-frame-start-screen" : "",
              showStartRail ? framed ? "border-s border-[var(--codevalanche-studio-frame-hairline)]" : "border-s border-[var(--cv-border-strong)]" : "",
            ].join(" ").trim()}
          >
            {boardsAllowed ? <CodevalancheStudioBoardSlot open={boardCoversStart} /> : null}
            {/* Hidden, not removed: words typed on the start screen are still there when the board closes. */}
            {boardCoversStart && folderMissing ? null : <div className="h-full min-h-0" hidden={boardCoversStart}>
              <CodevalancheStudioPanelBoundary name="start" resetKey={missingIdentity ? `${missingIdentity.kind}:${missingIdentity.id}` : startRailWorkspace?.id}>
                {startScreen}
              </CodevalancheStudioPanelBoundary>
            </div>}
          </div>
        </CodevalancheStudioShellLayoutFrame>
        {settingsDialog}
      </div>
    )
  }

  return null
}
