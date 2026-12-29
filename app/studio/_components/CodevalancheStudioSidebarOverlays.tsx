"use client"
import { limitTypedWorkspaceName } from "../../../lib/codevalanche/workspace/workspaceTextLimits.ts"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { ErrorState } from "@/components/ui/screen-states"
import { beginCodevalancheStepSearchReveal, captureCodevalancheStepSearchReturnPoint } from "./transcript/codevalancheStepSearchReveal.ts"
import { CodevalancheConversationSearchSnippet } from "./CodevalancheConversationSearchSnippet"
import { CodevalancheStudioSidebarSearchEmptyState } from "./CodevalancheStudioSidebarSearchEmptyState"

import dynamic from "next/dynamic"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useLayoutEffect, useMemo, useRef, type Dispatch, type KeyboardEvent, type SetStateAction } from "react"
import { Folder, X } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT, formatCodevalancheStudioNumber, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioDisplayMessageText } from "./CodevalancheStudioFailureText" // #191
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { SearchField } from "@/components/ui/search-field"
import { cn } from "@/lib/utils"
import { isCodevalancheKeyboardCompositionActive } from "@/lib/ui/keyboard-surface-context.ts"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { CodevalancheLogoutConfirmDialog } from "./CodevalancheLogoutConfirmDialog"
import { buildStudioConversationHref, CODEVALANCHE_CONVERSATION_SEARCH_QUERY_MAX_LENGTH, formatConversationUpdatedAt } from "./codevalancheStudioConversationData"
import { buildSidebarConversationSearchResults } from "./codevalancheStudioSidebarSearchModel"
import { describeCodevalancheStudioWorkspaceName } from "./codevalancheStudioProjectlessTask"
import { useListWindow } from "@/hooks/useListWindow"
import { hasVisibleCodevalancheWorkspaceName } from "@/lib/codevalanche/workspace/workspaceNamePolicy.ts"
import type { CodevalancheStudioSidebarConversationEntry } from "./codevalancheStudioSidebarOrganizerModel"
import type { CodevalancheStudioConversationSidebar } from "./CodevalancheStudioConversationSidebar"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay"
import { resolveCodevalancheStudioPageConversation } from "./codevalancheStudioPagesBoardModel.ts"
import { requestCodevalancheStudioPageOpen } from "./codevalancheStudioPageOpenRequest.ts"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import { bindArcadeStudio } from "./codevalancheArcadeEntry.ts"
import { CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT } from "./CodevalancheStudioNewProjectHost"
import { CODEVALANCHE_STUDIO_BOARD_SLOT_ID, closeCodevalancheStudioHomeBoard, revealCodevalancheStudioSearchResult } from "./codevalancheStudioHomeBoardsStore.ts"

const CodevalancheStudioAutomationsDialog = dynamic(
  () => import("./CodevalancheStudioAutomationsDialog")
    .then((module) => module.CodevalancheStudioAutomationsDialog),
  { ssr: false },
)

const CodevalancheStudioAutomationsBoard = dynamic(
  () => import("./CodevalancheStudioAutomationsDialog")
    .then((module) => module.CodevalancheStudioAutomationsBoard),
  { ssr: false },
)

const CodevalancheStudioPagesBoard = dynamic(
  () => import("./CodevalancheStudioPagesBoard").then((module) => module.CodevalancheStudioPagesBoard),
  { ssr: false },
)

type SidebarInput = Parameters<typeof CodevalancheStudioConversationSidebar>[0]
type SearchResult = ReturnType<typeof buildSidebarConversationSearchResults>[number]

type Props = {
  workspaces: SidebarInput["workspaces"]
  selectedWorkspace: SidebarInput["selectedWorkspace"]
  selectedConversationId: SidebarInput["selectedConversationId"]
  onNewProject: SidebarInput["onNewProject"]
  setError: SidebarInput["setError"]
  router: ReturnType<typeof useRouter>
  searchOpen: boolean
  /** Search reads this project's conversations only. */
  searchInProject: boolean
  searchInTasks?: boolean
  /** The new bar is on: an opened search result also gives the sidebar to its project. */
  newBarEnabled?: boolean
  automationsBoardOpen: boolean
  pagesBoardOpen: boolean
  archivedProjects: Readonly<Record<string, unknown>>
  navigateToProjectLanding: (workspaceId: string) => Promise<void>
  canonicalConversationsForWorkspace: (workspaceId: string) => CodevalancheWorkspaceConversationSummary[] | null
  automationsOpen: boolean
  retrySearch: () => void
  searchQuery: string
  searchResultsQuery?: string
  setSearchQuery: Dispatch<SetStateAction<string>>
  searchResultsWindow: ReturnType<typeof useListWindow<SearchResult>>
  conversationSearchResults: SearchResult[]
  projectWorkspaces: CodevalancheWorkspaceSummary[]
  isSearchLoading: boolean
  isBodySearchLoading: boolean
  isSearchCoverageComplete?: boolean
  isSearchIncomplete?: boolean
  isSearchLimited?: boolean
  searchLoadError: CodevalancheStudioDisplayMessage | null
  closeStudioOverlay: (kind?: "search") => void
  setSimpleOverlayOpen: (kind: "search" | "automations", open: boolean) => void
  projectPendingRename: CodevalancheWorkspaceSummary | null
  setProjectPendingRename: Dispatch<SetStateAction<CodevalancheWorkspaceSummary | null>>
  projectRenameValue: string
  setProjectRenameValue: Dispatch<SetStateAction<string>>
  isRenamingProject: boolean
  handleRenameProject: () => Promise<void>
  archivedPendingDelete: CodevalancheStudioSidebarConversationEntry | null
  setArchivedPendingDelete: Dispatch<SetStateAction<CodevalancheStudioSidebarConversationEntry | null>>
  isDeletingArchivedConversation: boolean
  handleDeleteArchivedConversation: () => Promise<void>
  projectPendingRemoval: CodevalancheWorkspaceSummary | null
  setProjectPendingRemoval: (workspace: CodevalancheWorkspaceSummary | null) => void
  isRemovingProject: boolean
  handleRemoveProject: () => Promise<boolean | void>
  projectPendingArchive: CodevalancheWorkspaceSummary | null
  setProjectPendingArchive: (workspace: CodevalancheWorkspaceSummary | null) => void
  isArchivingProjectChats: boolean
  handleArchiveProjectChats: () => Promise<void>
  projectActionError: string | null
  setProjectActionError: Dispatch<SetStateAction<string | null>>
  isLogoutConfirmOpen: boolean
  setIsLogoutConfirmOpen: Dispatch<SetStateAction<boolean>>
}

/** Enter in the field opens the first result; the arrows walk the results and come back to the field. */
function handleSearchKeyDown(event: KeyboardEvent<HTMLElement>, resultsMatchField: boolean) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || isCodevalancheKeyboardCompositionActive(event)) return
  const field = event.currentTarget.querySelector<HTMLElement>("input")
  const links = [...event.currentTarget.querySelectorAll<HTMLElement>("a[data-search-result]")]
  const index = links.indexOf(event.target as HTMLElement)
  if (index < 0 && event.target !== field) return
  if (event.key === "Enter" && index < 0) {
    event.preventDefault()
    if (resultsMatchField) links.find((link) => link.dataset.searchResult === "0")?.click()
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault()
    if (event.key === "ArrowDown") links[index + 1]?.focus()
    else if (index >= 0) (links[index - 1] ?? field)?.focus()
  }
}

function SidebarSearch(input: Props) {
  const { searchOpen, searchInProject, searchInTasks, searchQuery, setSearchQuery, setSimpleOverlayOpen } = input
  // The field can run ahead of the displayed results. Only retry a broken
  // projection when the deferred query reaches the list.
  const resultKey = searchOpen ? JSON.stringify([input.selectedWorkspace.id, input.searchResultsQuery ?? searchQuery]) : null
  return (
    <>
      {/* Q31: a light-dismiss palette. A click on the sidebar behind it (e.g.
          "Automations") closes Search AND does what it was aimed at; with a
          modal overlay it only closed Search and the click was thrown away. */}
      <Dialog modal={false} open={searchOpen} onOpenChange={(open) => setSimpleOverlayOpen("search", open)}>
        <DialogContent onKeyDown={(event) => handleSearchKeyDown(event, (input.searchResultsQuery ?? searchQuery) === searchQuery)}
          showCloseButton={false} lightDismiss className="gap-0 overflow-hidden p-0 sm:max-w-[var(--cv-size-dialog-roomy)]">
          <DialogHeader className="flex min-h-12 flex-row items-center justify-between gap-3 px-4 pt-3 pb-2">
            <div className="min-w-0">
              <DialogTitle className="text-platform-caption font-semibold text-[var(--cv-fg)]">
                {studioT("studio.core.searchChats")}
              </DialogTitle>
              <DialogDescription className="sr-only">
                {studioT(searchInTasks ? "studio.boards.searchConversations" : searchInProject ? "studio.boards.searchProject" : "studio.core.searchConversationsAndMessagesAcrossAllProjects")}
              </DialogDescription>
            </div>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={studioT("studio.core.close")}
                title={studioT("studio.core.close")}
                className="shrink-0"
              >
                <X className="size-[var(--cv-icon)]" />
              </Button>
            </DialogClose>
          </DialogHeader>
          <div className="border-b border-[var(--cv-border-subtle)] px-4 pb-4">
            <SearchField
              value={searchQuery}
              onValueChange={setSearchQuery}
              clearLabel={studioT("studio.core.clear")}
              aria-label={studioT(searchInTasks ? "studio.boards.searchConversations" : searchInProject ? "studio.boards.searchProject" : "studio.core.searchChatsAcrossProjects")}
              placeholder={studioT(searchInTasks ? "studio.boards.searchConversations" : searchInProject ? "studio.boards.searchProject" : "studio.core.searchAcrossAllProjects")}
              maxLength={CODEVALANCHE_CONVERSATION_SEARCH_QUERY_MAX_LENGTH}
              inputClassName="text-platform-body-lg"
              autoFocus
            />
          </div>
          <CodevalancheStudioPanelBoundary name="search-results" resetKey={resultKey}>
            <SidebarSearchResults {...input} />
          </CodevalancheStudioPanelBoundary>
        </DialogContent>
      </Dialog>
    </>
  )
}

function SidebarSearchResults(input: Props) {
  const {
    selectedWorkspace, selectedConversationId, retrySearch, searchInProject, searchQuery,
    searchResultsWindow, conversationSearchResults, projectWorkspaces, isSearchLoading, isBodySearchLoading,
    searchLoadError, isSearchCoverageComplete = true, isSearchIncomplete = false, isSearchLimited = false, closeStudioOverlay,
  } = input
  return (
    <div
      className="max-h-[var(--cv-size-sidebar-overlays-max-h)] overflow-y-auto px-2 pb-3 pt-2"
      {...searchResultsWindow.viewportProps}
    >
      <div role="status" aria-live="polite" aria-atomic="true" aria-busy={isSearchLoading || isBodySearchLoading}
        className="sr-only">
        {isSearchLoading || isBodySearchLoading ? studioT("studio.core.loading")
          : `${studioT("studio.core.searchResults")}: ${formatCodevalancheStudioNumber(conversationSearchResults.length)}`}
      </div>
      <div className="flex items-center gap-2 px-3 pb-2 pt-1 text-platform-body text-[var(--cv-fg-muted)]">
        <span>{searchQuery.trim() ? studioT("studio.core.searchResults") : studioT("studio.core.recentChats")}</span>
        {/* R3-14 (lane B4): counts the projects the sidebar lists. It
            counted every workspace, including the ones that hold
            projectless tasks, so it read "2 projects" beside a sidebar
            that said "No projects yet." */}
        {projectWorkspaces.length > 1 && !searchInProject ? (
          <span
            data-testid="sidebar-search-project-count"
            className="rounded-cv-control bg-[var(--codevalanche-neutral-200)] px-2 py-0 text-platform-caption font-medium text-[var(--codevalanche-neutral-600)]"
          >
            {studioT("studio.sidebar.projectCount", { count: projectWorkspaces.length })}
          </span>
        ) : null}

      </div>
      {searchLoadError ? (
        <ErrorState message={<CodevalancheStudioDisplayMessageText message={searchLoadError} />} retryLabel={studioT("studio.core.retry")} onRetry={retrySearch} />
      ) : isSearchLimited ? (
        <p className="px-3 pb-2 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="sidebar-search-limited">{studioT("studio.search.truncatedTotal")}</p>
      ) : null}
      <div
        className="space-y-1"
        {...searchResultsWindow.contentProps}
        data-testid="sidebar-search-results"
        aria-busy={isSearchLoading || isBodySearchLoading}
        data-windowed={searchResultsWindow.window.windowed ? "true" : "false"}
      >
        {conversationSearchResults.length === 0 ? (
          <CodevalancheStudioSidebarSearchEmptyState
            onRetry={retrySearch}
            onClear={() => closeStudioOverlay("search")}
            query={searchQuery}
            loading={isSearchLoading || isBodySearchLoading}
            incomplete={isSearchIncomplete}
            complete={isSearchCoverageComplete}
            inProject={searchInProject}
          />
        ) : (
          searchResultsWindow.rows.map(({ item: result, index, key }) => {
            const isFromOtherProject = result.workspace.id !== selectedWorkspace.id
            const href = buildStudioConversationHref(result.workspace.id, result.conversation.id, result.matchedEntryId)
            // Read from the FULL list, not the window: the group header
            // depends on the previous result, which may not be mounted.
            const previousResult = index > 0 ? conversationSearchResults[index - 1] : null
            const showProjectHeader = searchQuery.trim() && !searchInProject
              && (!previousResult || previousResult.workspace.id !== result.workspace.id)
            return (
              <div key={key} ref={searchResultsWindow.measureRow(index)}>
                {showProjectHeader ? (
                  <div className="mt-2 flex min-w-0 items-center gap-2 px-3 pb-1 pt-2 first:mt-0">
                    <Folder className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)]" />
                    <span className="truncate text-platform-caption font-medium text-[var(--cv-fg-muted)]">
                      {describeCodevalancheStudioWorkspaceName(result.workspace)}
                    </span>
                  </div>
                ) : null}
                <Link
                  data-search-result={index}
                  href={href}
                  scroll={result.matchedEntryId ? false : undefined}
                  onClick={event => {
                    const elsewhere = isFromOtherProject || result.conversation.id !== selectedConversationId
                    if (elsewhere && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) && !mayLeaveStudioConversation()) {
                      event.preventDefault()
                      closeStudioOverlay("search")
                      return
                    }
                    // COR-S: a match inside a folded step opens that step; Escape comes back here.
                    if (result.matchedStep) {
                      beginCodevalancheStepSearchReveal({
                        workspaceId: result.workspace.id, conversationId: result.conversation.id,
                        ...result.matchedStep, query: searchQuery, returnTo: captureCodevalancheStepSearchReturnPoint(),
                      })
                    }
                    closeStudioOverlay("search")
                    revealCodevalancheStudioSearchResult(projectWorkspaces.some(workspace => workspace.id === result.workspace.id) ? result.workspace.id : null, !!input.newBarEnabled)
                  }}
                  onNavigate={(event) => {
                    if (!result.matchedEntryId || isFromOtherProject || result.conversation.archived) return
                    event.preventDefault()
                    window.history.pushState(null, "", href)
                  }}
                  className={cn(
                    "flex min-w-0 items-center gap-3 rounded-cv-control px-3 py-2 text-start",
                    PLATFORM_TRANSITION_COLORS_CLASS,
                    PLATFORM_FOCUS_RING_INSET_CLASS,
                    result.conversation.id === selectedConversationId && !isFromOtherProject
                      ? "bg-[var(--cv-surface-hover)]"
                      : "ui-hover-surface",
                  )}
                >
                  <span className={cn(
                    "mt-[calc((1lh-var(--cv-space-2))/2)] size-2 shrink-0 rounded-full border",
                    isFromOtherProject
                      ? "border-[var(--codevalanche-neutral-400)] bg-[var(--codevalanche-neutral-200)]"
                      : "border-[var(--codevalanche-neutral-500)]",
                  )} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="block truncate text-platform-body font-medium text-[var(--codevalanche-neutral-900)]">
                        {displayCodevalancheStudioConversationTitle(result.conversation.title)}
                      </span>
                      {isFromOtherProject && !searchQuery.trim() ? (
                        <span className="shrink-0 truncate rounded-cv-control bg-[var(--codevalanche-neutral-100)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
                          {describeCodevalancheStudioWorkspaceName(result.workspace)}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 block truncate text-platform-caption text-[var(--cv-fg-muted)]">
                      <CodevalancheConversationSearchSnippet result={result} />
                    </span>
                  </span>
                  <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">
                    {formatConversationUpdatedAt(result.conversation.updatedAt)}
                  </span>
                </Link>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

/** Lends Arcade this window's projects and conversations. It reads them only when a person makes a game. */
function ArcadeStudioPort({ workspaces, archivedProjects, projectWorkspaces, selectedWorkspace, selectedConversationId, router, canonicalConversationsForWorkspace, newBarEnabled }: Props) {
  const latest = useRef({ router, canonicalConversationsForWorkspace })
  useLayoutEffect(() => { latest.current = { router, canonicalConversationsForWorkspace } })
  const workspaceId = selectedWorkspace.id
  useLayoutEffect(() => bindArcadeStudio({
    projects: projectWorkspaces,
    archived: () => workspaces.filter(workspace => workspace.id in archivedProjects),
    selected: { workspaceId, conversationId: selectedConversationId },
    conversations: id => latest.current.canonicalConversationsForWorkspace(id),
    mayOpen: (id, conversationId) => (id === workspaceId && conversationId === selectedConversationId) || mayLeaveStudioConversation(),
    projectMade: () => {
      window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT))
      latest.current.router.refresh()
    },
    reveal: (id, conversationId, created) => {
      if (created) window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT))
      revealCodevalancheStudioSearchResult(created || projectWorkspaces.some(workspace => workspace.id === id) ? id : null, !!newBarEnabled)
      if (id !== workspaceId || conversationId !== selectedConversationId) latest.current.router.push(buildStudioConversationHref(id, conversationId))
      if (created) latest.current.router.refresh()
    },
  }), [workspaces, archivedProjects, projectWorkspaces, workspaceId, selectedConversationId, newBarEnabled])
  return null
}

/** Pages from every project and task on this computer; an archived project's stay out, as on Projects. */
function PagesBoard({ workspaces, archivedProjects, projectWorkspaces, selectedWorkspace, selectedConversationId, router, navigateToProjectLanding, canonicalConversationsForWorkspace, newBarEnabled }: Props) {
  const projects = useMemo(() => workspaces.filter((workspace) => !(workspace.id in archivedProjects))
    .map(w => ({ id: w.id, tenantId: w.tenantId, ownerId: w.ownerId, createdAt: w.createdAt, rootDir: w.rootDir, name: describeCodevalancheStudioWorkspaceName(w) })), [workspaces, archivedProjects])
  const mayOpen = (workspaceId: string, conversationId?: string) =>
    (workspaceId === selectedWorkspace.id && conversationId === selectedConversationId) || mayLeaveStudioConversation()
  const reveal = (workspaceId: string, conversationId: string | null) => {
    revealCodevalancheStudioSearchResult(projectWorkspaces.some(workspace => workspace.id === workspaceId) ? workspaceId : null, !!newBarEnabled)
    if (conversationId) {
      if (workspaceId !== selectedWorkspace.id || conversationId !== selectedConversationId) router.push(buildStudioConversationHref(workspaceId, conversationId))
    } else if (workspaceId !== selectedWorkspace.id) void navigateToProjectLanding(workspaceId)
  }
  return <CodevalancheStudioPagesBoard projects={projects} conversationsForWorkspace={canonicalConversationsForWorkspace}
    mayOpenConversation={mayOpen} onOpenConversation={(workspaceId, conversationId) => { if (mayOpen(workspaceId, conversationId)) reveal(workspaceId, conversationId) }}
    onOpen={(item) => {
    if (item.kind === "damagedBoard" || item.kind === "damagedPage") return
    const { workspaceId } = item
    const conversationId = resolveCodevalancheStudioPageConversation(item.conversationId, canonicalConversationsForWorkspace(workspaceId))
    // Without its conversation, a page of the project on screen opens beside the one that is there.
    if (conversationId ? !mayOpen(workspaceId, conversationId) : workspaceId !== selectedWorkspace.id && !mayLeaveStudioConversation()) return
    const target = "file" in item ? {file:item.file} : item.kind === "board" ? {boardId:item.board.boardId} : {pageId:item.page.pageId}
    requestCodevalancheStudioPageOpen({ workspaceId, conversationId, target })
    reveal(workspaceId, conversationId)
  }} />
}

export function CodevalancheStudioSidebarOverlays(input: Props) {
  const {
    workspaces, selectedWorkspace, onNewProject, setError, router,
    searchOpen, automationsBoardOpen, pagesBoardOpen, automationsOpen, setSimpleOverlayOpen, projectPendingRename,
    setProjectPendingRename, projectRenameValue, setProjectRenameValue, isRenamingProject,
    handleRenameProject, archivedPendingDelete, setArchivedPendingDelete,
    isDeletingArchivedConversation, handleDeleteArchivedConversation, projectPendingRemoval,
    setProjectPendingRemoval, isRemovingProject, handleRemoveProject, projectPendingArchive,
    setProjectPendingArchive, isArchivingProjectChats, handleArchiveProjectChats,
    projectActionError, setProjectActionError, isLogoutConfirmOpen, setIsLogoutConfirmOpen,
  } = input
  function openAutomationConversation({ workspaceId, conversationId }: { workspaceId: string; conversationId: string }) {
    if ((workspaceId !== selectedWorkspace.id || conversationId !== input.selectedConversationId) && !mayLeaveStudioConversation()) {
      setSimpleOverlayOpen("automations", false)
      return
    }
    router.push(buildStudioConversationHref(workspaceId, conversationId))
  }
  return (
    <>
      <ArcadeStudioPort {...input} />
      <CodevalancheStudioPanelBoundary name="search" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID}
        resetKey={searchOpen ? selectedWorkspace.id : null}>
        <SidebarSearch {...input} />
      </CodevalancheStudioPanelBoundary>
      {pagesBoardOpen ? (
        <CodevalancheStudioPanelBoundary name="board-pages" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID}>
          <PagesBoard {...input} />
        </CodevalancheStudioPanelBoundary>
      ) : null}
      {automationsBoardOpen ? (
        <CodevalancheStudioPanelBoundary name="automations-board" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={selectedWorkspace.id}>
          <CodevalancheStudioAutomationsBoard
            onClose={closeCodevalancheStudioHomeBoard}
            onOpenProject={(id) => {
              if (id !== selectedWorkspace.id && !mayLeaveStudioConversation()) return
              revealCodevalancheStudioSearchResult(input.projectWorkspaces.some(workspace => workspace.id === id) ? id : null, !!input.newBarEnabled)
              void input.navigateToProjectLanding(id)
            }}
            workspaces={workspaces}
            selectedWorkspaceId={selectedWorkspace.id}
            onOpenConversation={openAutomationConversation}
            onOpenFolder={onNewProject}
            setError={setError}
          />
        </CodevalancheStudioPanelBoundary>
      ) : null}
      {automationsOpen ? (
        <CodevalancheStudioPanelBoundary name="automations-dialog" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={selectedWorkspace.id}>
          <CodevalancheStudioAutomationsDialog
            open={automationsOpen}
            onOpenChange={(open) => setSimpleOverlayOpen("automations", open)}
            workspaces={workspaces}
            selectedWorkspaceId={selectedWorkspace.id}
            onOpenConversation={openAutomationConversation}
            onOpenFolder={onNewProject}
            setError={setError}
          />
        </CodevalancheStudioPanelBoundary>
      ) : null}
      <CodevalancheStudioPanelBoundary name="rename-project" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={projectPendingRename?.id}>
        <Dialog
          open={projectPendingRename !== null}
          onOpenChange={(open) => {
            if (!open && !isRenamingProject) {
              setProjectPendingRename(null)
              setProjectActionError(null)
            }
          }}
        >
          <DialogContent closeLabel={studioT("studio.core.close")} className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{studioT("studio.core.renameProject")}</DialogTitle>
              <DialogDescription>{studioT("studio.core.changeTheNameShownInCodevalanche")}</DialogDescription>
            </DialogHeader>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault()
                void handleRenameProject()
              }}
            >
              <Input
                autoFocus
                aria-label={studioT("studio.core.projectName")}
                aria-invalid={projectActionError ? true : undefined}
                value={projectRenameValue}
                onChange={(event) => setProjectRenameValue(limitTypedWorkspaceName(event.target))}
              />
              {projectActionError ? (
                <p role="alert" data-testid="rename-project-error" className="text-platform-caption text-[var(--cv-danger)]">
                  {projectActionError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={isRenamingProject}
                  onClick={() => {
                    setProjectPendingRename(null)
                    setProjectActionError(null)
                  }}
                >
                  {studioT("studio.core.cancel")}
                </Button>
                <Button
                  type="submit"
                  disabled={
                    isRenamingProject
                    || !hasVisibleCodevalancheWorkspaceName(projectRenameValue)
                    || projectRenameValue.trim() === projectPendingRename?.name
                  }
                >
                  {isRenamingProject ? studioT("studio.sidebar.saving") : studioT("studio.core.save")}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      </CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="archived-delete-conversation" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={archivedPendingDelete?.conversation.id}>
        <ConfirmDialog
          open={archivedPendingDelete !== null}
          onOpenChange={(open) => {
            if (!open && !isDeletingArchivedConversation) { setArchivedPendingDelete(null); setProjectActionError(null) }
          }}
          // Lot G — G1 (Remove dialog): the reader's words, not lib/ui/copy's English.
          title={studioT("studio.controls.confirm.deleteChatTitle")}
          objectName={archivedPendingDelete?.conversation.title}
          description={studioT("studio.controls.confirm.deleteChatDescription")}
          confirmLabel={studioT("studio.core.delete")}
          pendingLabel={studioT("studio.files.deleting")}
          cancelLabel={studioT("studio.core.cancel")}
          isPending={isDeletingArchivedConversation}
          // MENIURI-24n (M5): a refused delete is said in its dialog, like Remove and Archive chats.
          error={projectActionError}
          onConfirm={() => void handleDeleteArchivedConversation()}
          testId="archived-delete-conversation-confirm-dialog"
        />
      </CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="remove-project" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={projectPendingRemoval?.id}>
        <ConfirmDialog
          open={projectPendingRemoval !== null}
          onOpenChange={(open) => {
            if (!open && !isRemovingProject) { setProjectPendingRemoval(null); setProjectActionError(null) }
          }}
          // Lot G — G1 (Remove dialog): the reader's words, not lib/ui/copy's English.
          title={studioT("studio.controls.confirm.removeProjectTitle")}
          objectName={projectPendingRemoval?.name}
          description={studioT("studio.controls.confirm.removeProjectDescription")}
          confirmLabel={studioT("studio.controls.projectMenu.remove")}
          pendingLabel={studioT("studio.controls.confirm.removing")}
          cancelLabel={studioT("studio.core.cancel")}
          isPending={isRemovingProject}
          error={projectActionError}
          onConfirm={() => void handleRemoveProject()}
          testId="remove-project-confirm-dialog"
        />
      </CodevalancheStudioPanelBoundary>
      {/* Lot G — G1 (UI-11 🟡): "Archive chats" asks first, as Remove does. */}
      <CodevalancheStudioPanelBoundary name="archive-project-chats" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={projectPendingArchive?.id}>
        <ConfirmDialog
          open={projectPendingArchive !== null}
          onOpenChange={(open) => {
            if (!open && !isArchivingProjectChats) {
              setProjectPendingArchive(null)
              setProjectActionError(null)
            }
          }}
          title={studioT("studio.controls.projectMenu.archiveConfirmTitle")}
          objectName={projectPendingArchive?.name}
          description={studioT("studio.controls.projectMenu.archiveConfirmDescription")}
          confirmLabel={studioT("studio.controls.projectMenu.archiveConfirm")}
          pendingLabel={studioT("studio.controls.projectMenu.archiving")}
          cancelLabel={studioT("studio.core.cancel")}
          destructive={false}
          isPending={isArchivingProjectChats}
          error={projectActionError}
          onConfirm={() => void handleArchiveProjectChats()}
          testId="archive-project-chats-confirm-dialog"
        />
      </CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="logout" fallbackSlotId={CODEVALANCHE_STUDIO_BOARD_SLOT_ID} resetKey={isLogoutConfirmOpen}>
        <CodevalancheLogoutConfirmDialog
          open={isLogoutConfirmOpen}
          onOpenChange={setIsLogoutConfirmOpen}
        />
      </CodevalancheStudioPanelBoundary>
    </>
  )
}
