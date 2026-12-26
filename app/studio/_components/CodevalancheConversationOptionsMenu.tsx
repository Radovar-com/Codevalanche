"use client"

import { downloadConversationMarkdown, downloadConversationTransfer, translateConversationTransfer } from "./CodevalancheConversationTransfer"

import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b), #191
import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT, translateCodevalancheStudioDisplayMessage, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { showToast } from "@/components/ui/toast"
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react"
import { useRouter } from "next/navigation"
import { AlarmClock, Archive, CircleCheck, FileDiff, FolderOpen, SquareCheck, GitBranch, Link2, Mail, MailOpen, Ellipsis as MoreHorizontal, Pencil, Pin, PinOff, RefreshCw, RotateCcw, SquarePen, Star, Trash2, Image, Download, FileText } from "@/components/ui/icons"
import * as ContextMenu from "@/components/ui/context-menu"
import { CodevalancheConversationLabelsContextSub, CodevalancheConversationLabelsDropdownSub, type CodevalancheConversationLabelToggle } from "./CodevalancheStudioConversationLabelsMenu.tsx"
import { copyTextToClipboard } from "./containers/agentChatContainerHelpers"
import { formatCodevalancheConversationMarkdownLink } from "@/lib/codevalanche/workspace/codevalancheConversationLink.ts"
import { Button } from "@/components/ui/button"
import { CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE } from "@/lib/ui/codevalancheStudioSecondWindow"
import {
  DropdownMenu,
  DropdownMenuContent,
  dropdownMenuPlacementAtPoint,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import { forgetDeletedConversationComposerDrafts } from "./containers/studioComposerDraftStorage.ts"
import {
  PLATFORM_FOCUS_RING_INSET_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
import {
  PLATFORM_OVERLAY_CONTENT_CLASS,
  PLATFORM_OVERLAY_ITEM_CLASS,
  PLATFORM_OVERLAY_SEPARATOR_CLASS,
} from "@/lib/ui/overlay-styles"
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
  isWorkspaceConversationUnread,
  type CodevalancheWorkspaceConversationSummary,
} from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import {
  buildStudioConversationHref,
  buildWorkspaceConversationApiPath,
  mutateConversation,
} from "@/app/studio/_components/codevalancheStudioConversationData"
import {
  buildConversationImportMenuItem,
} from "./codevalancheConversationImportSyncModel.ts"
import { useCodevalancheConversationImportSync } from "./useCodevalancheConversationImportSync.ts"
import { CodevalancheStudioOpenInEditorMenu } from "./CodevalancheStudioOpenInEditorMenu"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { CodevalancheConversationOptionsOverlays } from "./CodevalancheConversationOptionsOverlays"
import {
  forkConversationWithFeedback,
  renameConversationWithFeedback,
  revealConversationWorkspaceFolder,
  syncConversationFromSource,
  toggleConversationPinWithFeedback,
  toggleConversationReadWithFeedback,
} from "./codevalancheConversationMenuMutations"

/**
 * The context-menu variant is mounted for every row in the sidebar, so its
 * provenance read cannot happen in the component body. Its content lives inside
 * `ContextMenu.Portal`, which mounts only while the menu is open, so this
 * zero-render probe placed inside the content fires exactly when the user opens
 * it - the same moment the dropdown variant's `onOpenChange(true)` fires.
 */
function ConversationImportProvenanceProbe(props: { onOpen: () => void }) {
  const { onOpen } = props
  useEffect(() => {
    onOpen()
  }, [onOpen])
  return null
}

/**
 * Whether a conversation's row menu belongs to the conversation open right now.
 * Read from the live route after the request, so an intervening navigation wins.
 */
function isConversationOpenInRoute(conversationId: string, workspaceId: string, isActive: boolean | undefined, requestHref: string): boolean {
  const currentUrl = new URL(window.location.href)
  const routeConversationId = currentUrl.searchParams.get("conversationId")
  const routeWorkspaceId = currentUrl.searchParams.get("workspaceId")
  return currentUrl.pathname === "/studio" && (
    routeConversationId
      ? routeConversationId === conversationId &&
        (routeWorkspaceId === workspaceId || (!routeWorkspaceId && Boolean(isActive) && currentUrl.href === requestHref))
      : Boolean(isActive) && currentUrl.href === requestHref
  )
}

/**
 * Everything a conversation row can do from its menu: rename, pin, mark read,
 * archive, delete, fork, open elsewhere and sync from its source. Shared by the
 * "..." menu and the right-click menu, which up to 1.1.36 each carried their
 * own identical 178-line copy.
 */
/** Callbacks for the board catalog's sample conversation. Only its in-memory row is updated. */
type ConversationMenuPreview = {
  onRename: (title: string) => void
  onArchive: () => void
  onDelete: () => void
}

type ConversationActionsInput = {
  workspaceId: string
  workspace: CodevalancheWorkspaceSummary
  conversations: CodevalancheWorkspaceConversationSummary[]
  conversation: CodevalancheWorkspaceConversationSummary
  isActive?: boolean
  onPinnedChange?: (pinned: boolean) => void
  onPinRequest?: (pinned: boolean) => Promise<void>
  onReadAtChange?: (readAt: string | null) => void
  project?: CodevalancheConversationMenuProject
  preview?: ConversationMenuPreview
}
function useConversationActions(input: ConversationActionsInput) {
  const router = useRouter()
  const [editingConversation, setEditingConversation] =
    useState<CodevalancheWorkspaceConversationSummary | null>(null)
  const [archiveConversation, setArchiveConversation] =
    useState<CodevalancheWorkspaceConversationSummary | null>(null)
  const [deleteConversation, setDeleteConversation] =
    useState<CodevalancheWorkspaceConversationSummary | null>(null)
  const [draftTitle, setDraftTitle] = useState("")
  const [optimisticPinned, setOptimisticPinned] = useState<boolean | null>(null)
  const [optimisticReadAt, setOptimisticReadAt] = useState<string | null | undefined>(undefined)
  const [isMutating, setIsMutating] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // #208: a failed rename is said inside its dialog. MENIURI-24n (M5): a failed pin, read mark, fork or
  // folder open is the app's error toast; under a 24 px row button (or a tab's hidden anchor) it was cramped or unseen.
  const [renameError, setRenameError] = useState<CodevalancheStudioDisplayMessage | null>(null)
  const setActionError = (message: CodevalancheStudioDisplayMessage | null) => {
    if (message) showToast({ kind: "error", message: translateCodevalancheStudioDisplayMessage(message) })
  }
  const importSync = useCodevalancheConversationImportSync({
    workspaceId: input.workspaceId,
    conversationId: input.conversation.id,
    // The menu renders an "(N new)" count, so it pays for the upstream peek.
    checkUpstream: true,
  })
  const importMenuItem = buildConversationImportMenuItem(importSync.provenance)
  const isPinned = optimisticPinned ?? input.conversation.pinned
  const readAt = optimisticReadAt !== undefined ? optimisticReadAt : input.conversation.readAt
  const canToggleRead = Boolean(input.conversation.lastActivityId)
  const isUnread = isWorkspaceConversationUnread(input.conversation, readAt)
  const conversationHref = buildStudioConversationHref(input.workspaceId, input.conversation.id)

  useEffect(() => {
    setOptimisticPinned(null)
  }, [input.conversation.id, input.conversation.pinned])

  useEffect(() => {
    setOptimisticReadAt(undefined)
  }, [input.conversation.id, input.conversation.lastActivityId, input.conversation.readAt])

  function openRename() {
    setRenameError(null)
    setEditingConversation(input.conversation)
    setDraftTitle(input.conversation.title)
  }

  function handleRenameConversation() {
    return renameConversationWithFeedback({
      workspaceId: input.workspaceId, editingConversation, draftTitle,
      previewOnRename: input.preview?.onRename, projectOnRenamed: input.project?.onRenamed,
      setIsMutating, setRenameError, setEditingConversation, router,
    })
  }

  function handleTogglePin() {
    return toggleConversationPinWithFeedback({
      workspaceId: input.workspaceId, conversation: input.conversation, isPinned, isPreview: Boolean(input.preview),
      onPinRequest: input.onPinRequest, onPinnedChange: input.onPinnedChange, setOptimisticPinned, setActionError, router,
    })
  }

  function handleToggleRead() {
    return toggleConversationReadWithFeedback({
      workspaceId: input.workspaceId, conversation: input.conversation, canToggleRead, isUnread, isPreview: Boolean(input.preview),
      onReadAtChange: input.onReadAtChange, setOptimisticReadAt, setActionError, router,
    })
  }

  async function handleArchiveConversation() {
    if (!archiveConversation) return
    if (input.preview) {
      input.preview.onArchive()
      setArchiveConversation(null)
      return
    }
    const archiveHref = window.location.href
    setIsMutating(true)
    setArchiveError(null)
    try {
      await mutateConversation({
        workspaceId: input.workspaceId,
        conversationId: archiveConversation.id,
        body: { archived: true },
      })
      // MENIURI-24n (M6): never onto another archived, deleted or Coordinator chat.
      const nextConversation = input.conversations.find((conversation) =>
        conversation.id !== archiveConversation.id && !conversation.archived && !conversation.deletedAt && !conversation.coordinatorIntent,
      )
      // Same check as delete: archiving a row that is not the open conversation leaves the person where they are.
      const archivedTaskIsSelected = isConversationOpenInRoute(archiveConversation.id, input.workspaceId, input.isActive, archiveHref)
      setArchiveConversation(null)
      if (archivedTaskIsSelected) {
        router.push(buildStudioConversationHref(
          input.workspaceId,
          // No conversation left: the project's empty state, never a "General".
          nextConversation?.id || DRAFT_WORKSPACE_CONVERSATION_ID,
        ))
      }
      router.refresh()
    } catch {
      setArchiveError(studioT("studio.controls.confirm.chatArchiveFailed"))
    } finally {
      setIsMutating(false)
    }
  }

  async function handleDeleteConversation() {
    if (!deleteConversation) return
    if (input.preview) {
      input.preview.onDelete()
      setDeleteConversation(null)
      return
    }
    const deletionHref = window.location.href
    setIsMutating(true)
    setDeleteError(null)
    try {
      const response = await requestCodevalancheRoute(buildWorkspaceConversationApiPath(input.workspaceId, deleteConversation.id), {
        method: "DELETE",
      })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!response.ok || payload.ok === false) {
        throw createCodevalancheStudioRequestError(payload, studioT("studio.controls.confirm.chatDeleteFailed"))
      }
      forgetDeletedConversationComposerDrafts(input.workspaceId, deleteConversation.id)
      window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
        detail: { conversation: { ...deleteConversation, workspaceId: input.workspaceId, deletedAt: new Date().toISOString() } },
      }))
      // The context menu belongs to its row, not necessarily the open task.
      // Read the live route after the request so an intervening navigation wins.
      const deletedTaskIsSelected = isConversationOpenInRoute(deleteConversation.id, input.workspaceId, input.isActive, deletionHref)
      setDeleteConversation(null)
      if (deletedTaskIsSelected) {
        router.push(buildStudioConversationHref(input.workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID))
      }
      router.refresh()
    } catch {
      setDeleteError(studioT("studio.controls.confirm.chatDeleteFailed"))
    } finally {
      setIsMutating(false)
    }
  }

  async function handleOpenConversationInExplorer() {
    setActionError(null)
    setActionError(await revealConversationWorkspaceFolder(input.workspace))
  }

  async function handleCopyLink() {
    setActionError(null)
    const link = formatCodevalancheConversationMarkdownLink({ conversationId: input.conversation.id, title: input.conversation.title })
    if (!await copyTextToClipboard(link)) setActionError(createCodevalancheStudioMessage("studio.remaining.couldNotCopyLink"))
  }

  function handleForkConversation() {
    return forkConversationWithFeedback({
      workspaceId: input.workspaceId, conversation: input.conversation, setIsMutating, setActionError, router,
    })
  }

  function handleSyncFromSource() {
    return syncConversationFromSource({ workspaceId: input.workspaceId, sync: importSync.sync, router })
  }

  function handleOpenConversationInNewWindow() {
    window.open(conversationHref, "_blank", "noopener,noreferrer")
  }

  return {
    router,
    editingConversation,
    setEditingConversation,
    archiveConversation,
    setArchiveConversation,
    deleteConversation,
    setDeleteConversation,
    draftTitle,
    setDraftTitle,
    optimisticPinned,
    setOptimisticPinned,
    optimisticReadAt,
    setOptimisticReadAt,
    isMutating,
    setIsMutating,
    archiveError,
    setArchiveError,
    deleteError,
    setDeleteError,
    renameError,
    setRenameError,
    setActionError,
    importSync,
    importMenuItem,
    isPinned,
    readAt,
    canToggleRead,
    isUnread,
    conversationHref,
    openRename,
    handleRenameConversation,
    handleTogglePin,
    handleToggleRead,
    handleArchiveConversation,
    handleDeleteConversation,
    handleOpenConversationInExplorer,
    handleCopyLink,
    handleForkConversation,
    handleSyncFromSource,
    handleOpenConversationInNewWindow,
  }
}

/** `viewChanges`: only on an agent's card; opens its conversation with the Changes pane. */
export type CodevalancheConversationMenuProject = { onSelectCard(): void; viewChanges?(): void
  /** An agent's card: the coordinator hears about a rename or a delete (SPEC-SINCRONIZARE). */
  onRenamed?(title: string): void }

export function CodevalancheConversationOptionsMenu(input: {
  keyboardActionsRef?: Ref<(action: "rename" | "archive") => void>
  workspaceId: string
  workspace: CodevalancheWorkspaceSummary
  conversations: CodevalancheWorkspaceConversationSummary[]
  conversation: CodevalancheWorkspaceConversationSummary
  isActive?: boolean
  triggerClassName?: string
  triggerIconClassName?: string
  triggerLabel?: string
  /**
   * The trigger's place in the tab sequence, supplied by a list that owns a
   * roving tabindex. The sidebar hands every row's menu the SAME value its
   * row link gets, so an unroved row contributes no tab stop at all and the
   * roved row still lets a keyboard user reach its own menu with one Tab.
   * Absent everywhere else, where the trigger is an ordinary tab stop.
   */
  triggerTabIndex?: number
  align?: "start" | "center" | "end"
  onPinnedChange?: (pinned: boolean) => void
  onPinRequest?: (pinned: boolean) => Promise<void>
  /** A task of no project under the new bar: the same flag, shown as a favorite on Home. */
  favoriteMode?: boolean
  onReadAtChange?: (readAt: string | null) => void
  onOpenChange?: (open: boolean) => void
  /** 31 Oct 2026: "Mark as done" / "Reopen"; absent where the sidebar has no Done tab. */
  closedToggle?: { closed: boolean; onToggle(): void; onSnooze?(): void }
  /** f47 labels: "Label >" next to Snooze; absent outside the sidebar. */
  labels?: CodevalancheConversationLabelToggle
  /** Running, queued or waiting for an approval: deleting it stops it, and the confirmation says so. */
  stillWorking?: boolean
  /**
   * The same menu for a goal's Lead conversation: its own words for pin, rename
   * and link, the Lead's commands in the middle, and nothing a goal cannot do
   * (fork, read marks, archive and delete belong to the engine's lifecycle).
   */
  goal?: { items: ReactNode
    /**
     * The coordinator's card in a project (SPEC-BARA-STANGA "Menus"): exactly Pin,
     * Mark as unread, Coordinator settings, Open in Explorer, Copy link and Turn off.
     */
    coordinator?: { settings: ReactNode; stop: ReactNode } }
  /**
   * A card in a project's left bar (SPEC-BARA-STANGA "Menus"): "Select" comes
   * first, and only what the spec lists is there (no second window, no import sync).
   */
  project?: CodevalancheConversationMenuProject
  preview?: ConversationMenuPreview
  /** Opens the menu from outside, e.g. a right-click on a goal card. */
  open?: boolean
  /** Where a right-click opened it: the menu shows at the mouse (SPEC-BARA-STANGA "Menus"). */
  openAt?: { x: number; y: number } | null
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  // Measured after the commit, so the trigger's box and direction are the ones on screen.
  const [placementAt, setPlacementAt] = useState<ReturnType<typeof dropdownMenuPlacementAtPoint>>(null)
  useLayoutEffect(() => { setPlacementAt(dropdownMenuPlacementAtPoint(triggerRef.current, input.openAt)) }, [input.openAt])
  const [visualOpen, setVisualOpen] = useState(false)
  const keyboardRenameOpener = useRef<HTMLElement | null>(null)
  const {
    editingConversation,
    setEditingConversation,
    archiveConversation,
    setArchiveConversation,
    deleteConversation,
    setDeleteConversation,
    draftTitle,
    setDraftTitle,
    isMutating,
    archiveError,
    setArchiveError,
    deleteError,
    setDeleteError,
    renameError,
    importSync,
    importMenuItem,
    isPinned,
    canToggleRead,
    isUnread,
    openRename,
    handleRenameConversation,
    handleTogglePin,
    handleToggleRead,
    handleArchiveConversation,
    handleDeleteConversation,
    handleOpenConversationInExplorer,
    handleCopyLink,
    handleForkConversation,
    handleSyncFromSource,
    handleOpenConversationInNewWindow,
  } = useConversationActions(input)

  const closedInProject = !!input.project && !!input.closedToggle?.closed
  useImperativeHandle(input.keyboardActionsRef, () => (action) => {
    if (action === "rename") {
      keyboardRenameOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      openRename()
    } else {
      setArchiveError(null)
      setArchiveConversation(input.conversation)
    }
  })

  return (
    <>
      <DropdownMenu
        open={input.open ?? menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open)
          // Lazy on purpose: the sidebar mounts hundreds of these menus, and a
          // read on mount would be one request per row on every render pass.
          if (open && !input.goal && !input.preview) importSync.load()
          input.onOpenChange?.(open)
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            ref={triggerRef}
            tabIndex={input.triggerTabIndex}
            onClick={(event) => {
              // Board cards stop pointer-down in capture; Radix never sees it there.
              if (event.detail > 0 && input.open === undefined && event.currentTarget.closest('[data-testid="board-conversation"]')) {
                const open = !menuOpen
                setMenuOpen(open)
                if (open && !input.goal && !input.preview) importSync.load()
                input.onOpenChange?.(open)
              }
            }}
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface",
              PLATFORM_TRANSITION_COLORS_CLASS,
              PLATFORM_FOCUS_RING_INSET_CLASS,
              input.triggerClassName,
            )}
            aria-label={input.triggerLabel || studioT("studio.conversation.optionsFor", { title: input.conversation.title })}
            title={studioT("studio.remaining.conversationOptions")}
          >
            <MoreHorizontal className={cn("size-[var(--cv-icon)]", input.triggerIconClassName)} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent {...(placementAt ?? { align: input.align || "end" })} className="w-max min-w-[calc(var(--cv-u)*224)] max-w-[calc(100vw-32px)]">
          {input.goal?.coordinator ? <>
            <DropdownMenuItem onSelect={handleTogglePin}>
              {isPinned ? <PinOff className="size-[var(--cv-icon)]" /> : <Pin className="size-[var(--cv-icon)]" />}
              {studioT(isPinned ? "studio.coordinator.sidebar.unpinGoal" : "studio.coordinator.sidebar.pinGoal")}
            </DropdownMenuItem>
            {canToggleRead ? <DropdownMenuItem onSelect={handleToggleRead}>
              {isUnread ? <MailOpen className="size-[var(--cv-icon)]" /> : <Mail className="size-[var(--cv-icon)]" />}
              {isUnread ? studioT("studio.remaining.markAsRead") : studioT("studio.remaining.markAsUnread")}
            </DropdownMenuItem> : null}
            {input.goal.coordinator.settings}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void handleOpenConversationInExplorer()}>
              <FolderOpen className="size-[var(--cv-icon)]" />{studioT("studio.remaining.openInExplorer")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void handleCopyLink()}>
              <Link2 className="size-[var(--cv-icon)]" />{studioT("studio.peerMessage.copyLink")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {input.goal.coordinator.stop}
          </> : closedInProject && input.closedToggle ? <>
            {/* SPEC-BARA-STANGA "Layout" 5: a closed card's menu is only Reopen, Pin, Rename, Copy link. */}
            <DropdownMenuItem data-testid="conversation-menu-closed-toggle" onSelect={input.closedToggle.onToggle}>
              <RotateCcw className="size-[var(--cv-icon)]" />{studioT("studio.coordinator.sidebar.reopen")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={handleTogglePin}>
              {input.favoriteMode ? <Star className="size-[var(--cv-icon)]" fill={isPinned ? "currentColor" : "none"} /> : isPinned ? <PinOff className="size-[var(--cv-icon)]" /> : <Pin className="size-[var(--cv-icon)]" />}
              {studioT(input.favoriteMode ? isPinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite" : isPinned ? "studio.remaining.unpinChat" : "studio.remaining.pinChat")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={openRename}><Pencil className="size-[var(--cv-icon)]" />{studioT("studio.remaining.renameChat")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void handleCopyLink()}>
              <Link2 className="size-[var(--cv-icon)]" />{studioT("studio.peerMessage.copyLink")}</DropdownMenuItem>
          </> : <>
          {input.project ? <DropdownMenuItem data-testid="conversation-menu-select" onSelect={input.project.onSelectCard}>
            <SquareCheck className="size-[var(--cv-icon)]" />{studioT("studio.projectSettings.window.barSelect")}
            <DropdownMenuShortcut>{studioT("studio.projectSettings.window.barSelectHint")}</DropdownMenuShortcut>
          </DropdownMenuItem> : null}
          {!input.conversation.archived ? <DropdownMenuItem onSelect={handleTogglePin}>
            {input.favoriteMode ? <Star className="size-[var(--cv-icon)]" fill={isPinned ? "currentColor" : "none"} /> : isPinned ? <PinOff className="size-[var(--cv-icon)]" /> : <Pin className="size-[var(--cv-icon)]" />}
            {input.favoriteMode ? studioT(isPinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")
              : input.goal ? studioT(isPinned ? "studio.coordinator.sidebar.unpinGoal" : "studio.coordinator.sidebar.pinGoal")
              : isPinned ? studioT("studio.remaining.unpinChat") : studioT("studio.remaining.pinChat")}
          </DropdownMenuItem> : null}
          <DropdownMenuItem onSelect={openRename}>
            <Pencil className="size-[var(--cv-icon)]" />
            {input.goal ? studioT("studio.coordinator.sidebar.renameGoal") : studioT("studio.remaining.renameChat")}
          </DropdownMenuItem>
          {input.goal ? input.goal.items : input.project && !canToggleRead ? null : <DropdownMenuItem disabled={!canToggleRead} onSelect={handleToggleRead}>
            {isUnread ? <MailOpen className="size-[var(--cv-icon)]" /> : <Mail className="size-[var(--cv-icon)]" />}
            {isUnread ? studioT("studio.remaining.markAsRead") : studioT("studio.remaining.markAsUnread")}
          </DropdownMenuItem>}
          {!input.goal && !input.preview ? <DropdownMenuItem onSelect={() => setVisualOpen(true)}><Image className="size-[var(--cv-icon)]" />{studioT("studio.visual.conversationBackground")}</DropdownMenuItem> : null}
          {input.project?.viewChanges ? <DropdownMenuItem data-testid="conversation-menu-view-changes" onSelect={input.project.viewChanges}>
            <FileDiff className="size-[var(--cv-icon)]" />{studioT("studio.coordinator.viewChanges")}</DropdownMenuItem> : null}
          {!input.preview ? <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void handleOpenConversationInExplorer()}>
            <FolderOpen className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.openInExplorer")}
          </DropdownMenuItem>
          <CodevalancheStudioOpenInEditorMenu rootDir={input.workspace.rootDir} testIdPrefix="conversation-menu" />
          <DropdownMenuSeparator />
          {!input.goal ? <DropdownMenuItem onSelect={() => void handleForkConversation()} disabled={isMutating}>
            <GitBranch className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.forkChat")}
          </DropdownMenuItem> : null}
          {/* Paste it into any chat: the agent there can message or read this one (30 Oct 2026). */}
          <DropdownMenuItem onSelect={() => void handleCopyLink()}>
            <Link2 className="size-[var(--cv-icon)]" />
            {input.goal ? studioT("studio.coordinator.sidebar.copyGoalLink") : studioT("studio.peerMessage.copyLink")}
          </DropdownMenuItem>
          {!input.goal ? (
            <>
              <DropdownMenuItem onSelect={() => void downloadConversationTransfer(input.workspaceId, input.conversation.id)}>
                <Download className="size-[var(--cv-icon)]" />{translateConversationTransfer("studio.transfer.export")}
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="conversation-menu-export-markdown" onSelect={() => void downloadConversationMarkdown(input.workspaceId, input.conversation.id, input.conversation.title)}>
                <FileText className="size-[var(--cv-icon)]" />{translateConversationTransfer("studio.transfer.exportMarkdown")}
              </DropdownMenuItem>
            </>
          ) : null}
          {/* Q86 (lot D · D2): no second window opens yet, so the row waits for one. */}
          {CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE && !input.project ? (
            <DropdownMenuItem onSelect={handleOpenConversationInNewWindow}>
              <SquarePen className="size-[var(--cv-icon)]" />
              {studioT("studio.remaining.openInNewWindow")}
            </DropdownMenuItem>
          ) : null}
          {importMenuItem && !input.goal && !input.project ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={importMenuItem.disabled || importSync.isSyncing}
                title={importMenuItem.disabledReason ?? undefined}
                onSelect={() => void handleSyncFromSource()}
              >
                <RefreshCw className="size-[var(--cv-icon)]" />
                {/* A disabled Radix item is `pointer-events-none`, which would
                    swallow the very tooltip that explains why it is dead. */}
                <span className="pointer-events-auto" title={importMenuItem.disabledReason ?? undefined}>
                  {importMenuItem.label}
                </span>
              </DropdownMenuItem>
            </>
          ) : null}
          </> : null}
          <DropdownMenuSeparator />
          {input.closedToggle ? <DropdownMenuItem data-testid="conversation-menu-closed-toggle" onSelect={input.closedToggle.onToggle}>
            {input.closedToggle.closed ? <RotateCcw className="size-[var(--cv-icon)]" /> : <CircleCheck className="size-[var(--cv-icon)]" />}
            {studioT(input.closedToggle.closed ? "studio.coordinator.sidebar.reopen" : "studio.coordinator.sidebar.markDone")}
          </DropdownMenuItem> : null}
          {input.closedToggle?.onSnooze ? <DropdownMenuItem data-testid="conversation-menu-snooze" onSelect={input.closedToggle.onSnooze}>
            <AlarmClock className="size-[var(--cv-icon)]" />
            {studioT("studio.sidebar.snoozeUntilTomorrow")}
          </DropdownMenuItem> : null}
          {input.labels ? <CodevalancheConversationLabelsDropdownSub labels={input.labels} /> : null}
          {!input.goal ? <>
          <DropdownMenuItem onSelect={() => setArchiveConversation(input.conversation)}>
            <Archive className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.archiveChat")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => setDeleteConversation(input.conversation)}
            variant="destructive"
          >
            <Trash2 className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.deleteChat")}
          </DropdownMenuItem>
          </> : null}
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
      <CodevalancheConversationOptionsOverlays
        workspaceId={input.workspaceId} workspace={input.workspace} conversationId={input.conversation.id}
        importSyncMessage={importSync.message} visualOpen={visualOpen} setVisualOpen={setVisualOpen}
        onRenameCloseAutoFocus={(event) => {
          const opener = keyboardRenameOpener.current
          if (!opener) return
          event.preventDefault()
          keyboardRenameOpener.current = null
          if (opener.isConnected) opener.focus({ preventScroll: true })
        }}
        editingConversation={editingConversation} setEditingConversation={setEditingConversation}
        draftTitle={draftTitle} setDraftTitle={setDraftTitle} renameError={renameError}
        archiveConversation={archiveConversation} setArchiveConversation={setArchiveConversation}
        archiveError={archiveError} setArchiveError={setArchiveError}
        deleteConversation={deleteConversation} setDeleteConversation={setDeleteConversation}
        deleteError={deleteError} setDeleteError={setDeleteError} isMutating={isMutating}
        onRename={() => void handleRenameConversation()} onArchive={() => void handleArchiveConversation()}
        onDelete={() => void handleDeleteConversation()} stillWorking={input.stillWorking}
      />
    </>
  )
}

export function CodevalancheConversationOptionsContextMenu(input: {
  workspaceId: string
  workspace: CodevalancheWorkspaceSummary
  conversations: CodevalancheWorkspaceConversationSummary[]
  conversation: CodevalancheWorkspaceConversationSummary
  isActive?: boolean
  onPinnedChange?: (pinned: boolean) => void
  onPinRequest?: (pinned: boolean) => Promise<void>
  favoriteMode?: boolean
  onReadAtChange?: (readAt: string | null) => void
  closedToggle?: { closed: boolean; onToggle(): void; onSnooze?(): void }
  /** f47 labels: "Label >" next to Snooze; absent outside the sidebar. */
  labels?: CodevalancheConversationLabelToggle
  /** Running, queued or waiting for an approval: deleting it stops it, and the confirmation says so. */
  stillWorking?: boolean
  project?: CodevalancheConversationMenuProject
  preview?: ConversationMenuPreview
}) {
  const {
    editingConversation,
    setEditingConversation,
    archiveConversation,
    setArchiveConversation,
    deleteConversation,
    setDeleteConversation,
    draftTitle,
    setDraftTitle,
    isMutating,
    archiveError,
    setArchiveError,
    deleteError,
    setDeleteError,
    renameError,
    importSync,
    importMenuItem,
    isPinned,
    canToggleRead,
    isUnread,
    openRename,
    handleRenameConversation,
    handleTogglePin,
    handleToggleRead,
    handleArchiveConversation,
    handleDeleteConversation,
    handleOpenConversationInExplorer,
    handleCopyLink,
    handleForkConversation,
    handleSyncFromSource,
    handleOpenConversationInNewWindow,
  } = useConversationActions(input)
  const [visualOpen, setVisualOpen] = useState(false)
  const itemClass = cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")
  const closedInProject = !!input.project && !!input.closedToggle?.closed

  return (
    <>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className={cn(
            PLATFORM_OVERLAY_CONTENT_CLASS,
            "z-[140] min-w-[calc(var(--cv-u)*224)] origin-[var(--radix-context-menu-content-transform-origin)] p-1 shadow-2xl",
          )}
        >
        {!input.preview ? <ConversationImportProvenanceProbe onOpen={importSync.load} /> : null}
        {closedInProject && input.closedToggle ? <>
          <ContextMenu.Item data-testid="conversation-context-reopen" onSelect={input.closedToggle.onToggle} className={itemClass}>
            <RotateCcw className="size-[var(--cv-icon)]" />{studioT("studio.coordinator.sidebar.reopen")}</ContextMenu.Item>
          <ContextMenu.Item onSelect={handleTogglePin} className={itemClass}>
            {input.favoriteMode ? <Star className="size-[var(--cv-icon)]" fill={isPinned ? "currentColor" : "none"} /> : isPinned ? <PinOff className="size-[var(--cv-icon)]" /> : <Pin className="size-[var(--cv-icon)]" />}
            {studioT(input.favoriteMode ? isPinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite" : isPinned ? "studio.remaining.unpinChat" : "studio.remaining.pinChat")}</ContextMenu.Item>
          <ContextMenu.Item onSelect={openRename} className={itemClass}><Pencil className="size-[var(--cv-icon)]" />{studioT("studio.remaining.renameChat")}</ContextMenu.Item>
          <ContextMenu.Item onSelect={() => void handleCopyLink()} className={itemClass}>
            <Link2 className="size-[var(--cv-icon)]" />{studioT("studio.peerMessage.copyLink")}</ContextMenu.Item>
        </> : <>
        {input.project ? <ContextMenu.Item data-testid="conversation-context-select" onSelect={input.project.onSelectCard}
          className={cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")}>
          <SquareCheck className="size-[var(--cv-icon)]" />{studioT("studio.projectSettings.window.barSelect")}
          <span className="ms-auto ps-3 text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.projectSettings.window.barSelectHint")}</span>
        </ContextMenu.Item> : null}
        {!input.conversation.archived ? <ContextMenu.Item
          onSelect={handleTogglePin}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]",
          )}
        >
          {input.favoriteMode ? <Star className="size-[var(--cv-icon)]" fill={isPinned ? "currentColor" : "none"} /> : isPinned ? <PinOff className="size-[var(--cv-icon)]" /> : <Pin className="size-[var(--cv-icon)]" />}
          {input.favoriteMode ? studioT(isPinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")
            : isPinned ? studioT("studio.remaining.unpinChat") : studioT("studio.remaining.pinChat")}
        </ContextMenu.Item> : null}
        <ContextMenu.Item
          onSelect={openRename}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]",
          )}
        >
          <Pencil className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.renameChat")}
        </ContextMenu.Item>
        {input.project && !canToggleRead ? null : <ContextMenu.Item
          disabled={!canToggleRead}
          onSelect={handleToggleRead}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
          )}
        >
          {isUnread ? <MailOpen className="size-[var(--cv-icon)]" /> : <Mail className="size-[var(--cv-icon)]" />}
          {isUnread ? studioT("studio.remaining.markAsRead") : studioT("studio.remaining.markAsUnread")}
        </ContextMenu.Item>}
        {!input.preview ? <ContextMenu.Item data-testid="conversation-context-background" onSelect={() => setVisualOpen(true)} className={itemClass}>
          <Image className="size-[var(--cv-icon)]" />{studioT("studio.visual.conversationBackground")}</ContextMenu.Item> : null}
        {input.project?.viewChanges ? <ContextMenu.Item data-testid="conversation-context-view-changes" onSelect={input.project.viewChanges}
          className={cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")}>
          <FileDiff className="size-[var(--cv-icon)]" />{studioT("studio.coordinator.viewChanges")}
        </ContextMenu.Item> : null}
        {!input.preview ? <>
        <ContextMenu.Separator className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, "-mx-1 my-1")} />
        <ContextMenu.Item
          onSelect={() => void handleOpenConversationInExplorer()}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]",
          )}
        >
          <FolderOpen className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.openInExplorer")}
        </ContextMenu.Item>
        <CodevalancheStudioOpenInEditorMenu kind="context" rootDir={input.workspace.rootDir} testIdPrefix="conversation-context" />
        <ContextMenu.Separator className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, "-mx-1 my-1")} />
        <ContextMenu.Item
          disabled={isMutating}
          onSelect={() => void handleForkConversation()}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
          )}
        >
          <GitBranch className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.forkChat")}
        </ContextMenu.Item>
        <ContextMenu.Item
          onSelect={() => void handleCopyLink()}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]",
          )}
        >
          <Link2 className="size-[var(--cv-icon)]" />
          {studioT("studio.peerMessage.copyLink")}
        </ContextMenu.Item>
        <ContextMenu.Item
          onSelect={() => void downloadConversationTransfer(input.workspaceId, input.conversation.id)}
          className={cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")}
        >
          <Download className="size-[var(--cv-icon)]" />{translateConversationTransfer("studio.transfer.export")}
        </ContextMenu.Item>
        <ContextMenu.Item
          onSelect={() => void downloadConversationMarkdown(input.workspaceId, input.conversation.id, input.conversation.title)}
          className={cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")}
        >
          <FileText className="size-[var(--cv-icon)]" />{translateConversationTransfer("studio.transfer.exportMarkdown")}
        </ContextMenu.Item>
        {/* Q86 (lot D · D2): no second window opens yet, so the row waits for one. */}
        {CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE && !input.project ? (
          <ContextMenu.Item
            onSelect={handleOpenConversationInNewWindow}
            className={cn(
              PLATFORM_OVERLAY_ITEM_CLASS,
              "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]",
            )}
          >
            <SquarePen className="size-[var(--cv-icon)]" />
            {studioT("studio.remaining.openInNewWindow")}
          </ContextMenu.Item>
        ) : null}
        {importMenuItem && !input.project ? (
          <>
            <ContextMenu.Separator className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, "-mx-1 my-1")} />
            <ContextMenu.Item
              disabled={importMenuItem.disabled || importSync.isSyncing}
              title={importMenuItem.disabledReason ?? undefined}
              onSelect={() => void handleSyncFromSource()}
              className={cn(
                PLATFORM_OVERLAY_ITEM_CLASS,
                "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
              )}
            >
              <RefreshCw className="size-[var(--cv-icon)]" />
              {/* A disabled Radix item is `pointer-events-none`, which would
                  swallow the very tooltip that explains why it is dead. */}
              <span className="pointer-events-auto" title={importMenuItem.disabledReason ?? undefined}>
                {importMenuItem.label}
              </span>
            </ContextMenu.Item>
          </>
        ) : null}
        </> : null}
        <ContextMenu.Separator className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, "-mx-1 my-1")} />
        {input.closedToggle ? <ContextMenu.Item
          onSelect={input.closedToggle.onToggle}
          className={cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")}
        >
          {input.closedToggle.closed ? <RotateCcw className="size-[var(--cv-icon)]" /> : <CircleCheck className="size-[var(--cv-icon)]" />}
          {studioT(input.closedToggle.closed ? "studio.coordinator.sidebar.reopen" : "studio.coordinator.sidebar.markDone")}
        </ContextMenu.Item> : null}
        {input.closedToggle?.onSnooze ? <ContextMenu.Item
          data-testid="conversation-context-snooze"
          onSelect={input.closedToggle.onSnooze}
          className={cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")}
        >
          <AlarmClock className="size-[var(--cv-icon)]" />
          {studioT("studio.sidebar.snoozeUntilTomorrow")}
        </ContextMenu.Item> : null}
        {input.labels ? <CodevalancheConversationLabelsContextSub labels={input.labels} /> : null}
        <ContextMenu.Item
          onSelect={() => setArchiveConversation(input.conversation)}
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
          )}
        >
          <Archive className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.archiveChat")}
        </ContextMenu.Item>
        <ContextMenu.Item
          onSelect={() => setDeleteConversation(input.conversation)}
          variant="destructive"
          className={cn(
            PLATFORM_OVERLAY_ITEM_CLASS,
            "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
          )}
        >
          <Trash2 className="size-[var(--cv-icon)]" />
          {studioT("studio.remaining.deleteChat")}
        </ContextMenu.Item>
        </>}
        </ContextMenu.Content>
      </ContextMenu.Portal>
      <CodevalancheConversationOptionsOverlays
        workspaceId={input.workspaceId} workspace={input.workspace} conversationId={input.conversation.id}
        importSyncMessage={importSync.message} visualOpen={visualOpen} setVisualOpen={setVisualOpen}
        editingConversation={editingConversation} setEditingConversation={setEditingConversation}
        draftTitle={draftTitle} setDraftTitle={setDraftTitle} renameError={renameError}
        archiveConversation={archiveConversation} setArchiveConversation={setArchiveConversation}
        archiveError={archiveError} setArchiveError={setArchiveError}
        deleteConversation={deleteConversation} setDeleteConversation={setDeleteConversation}
        deleteError={deleteError} setDeleteError={setDeleteError} isMutating={isMutating}
        onRename={() => void handleRenameConversation()} onArchive={() => void handleArchiveConversation()}
        onDelete={() => void handleDeleteConversation()} stillWorking={input.stillWorking}
      />
    </>
  )
}
