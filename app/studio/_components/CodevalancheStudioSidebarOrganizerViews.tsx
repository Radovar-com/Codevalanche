"use client"

import { BusyIndicator, LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheStudioShowMore } from "@/lib/localization/codevalancheStudioControlLocalization" // Lot G — G1 (UI-05b)
// Lot G — G1 (UI-05b): the words a person reads here come from the Studio bundles (`studio.controls.*`).

import Link from "next/link"
import { CodevalancheSidebarScrollingTitle } from "./CodevalancheSidebarScrollingTitle"
import type { ReactNode } from "react"
import { useState } from "react"
import {
  Archive,
  ArchiveRestore,
  Check,
  CirclePlus,
  Clock,
  Folder,
  GripVertical,
  Filter,
  MessageCircle,
  Trash2,
} from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import {
  PLATFORM_FOCUS_RING_INSET_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
import { uiEmptyStateCopy } from "@/lib/ui/copy"
import {
  buildConversationOrganizerKey,
  type CodevalancheStudioSidebarConversationEntry,
  type CodevalancheStudioSidebarProjectView,
  type CodevalancheStudioSidebarSortKey,
} from "./codevalancheStudioSidebarOrganizerModel"
import { CodevalancheStudioSidebarWindowedRows, type CodevalancheStudioSidebarRowWindowContext } from "./CodevalancheStudioSidebarWindowedRows"
import { buildStudioConversationHref, formatConversationUpdatedAt } from "./codevalancheStudioConversationData"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay"

export const ORGANIZER_ICON_BUTTON_CLASS = cn(
  "flex h-6 w-6 shrink-0 select-none items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)] data-[state=open]:text-[var(--cv-fg)] disabled:cursor-not-allowed disabled:opacity-50",
  PLATFORM_TRANSITION_COLORS_CLASS,
  PLATFORM_FOCUS_RING_INSET_CLASS,
)


const ORGANIZER_SHOW_MORE_CLASS = cn(
  "flex h-[var(--codevalanche-density-row-height)] w-full min-w-0 select-none items-center gap-[var(--codevalanche-density-row-gap)] rounded-[var(--cv-radius-control)] px-2 text-left text-platform-label text-[var(--cv-fg-muted)] ui-hover-surface",
  PLATFORM_TRANSITION_COLORS_CLASS,
  PLATFORM_FOCUS_RING_INSET_CLASS,
)

/**
 * Filter & sort for the Projects header (view, order, archived chats). It
 * sits beside the header's "+" and shows on hover, like the "+" does.
 */
export function CodevalancheStudioSidebarFilterMenu(input: {
  view: CodevalancheStudioSidebarProjectView
  sortKey: CodevalancheStudioSidebarSortKey
  onViewChange: (view: CodevalancheStudioSidebarProjectView) => void
  onSortKeyChange: (sortKey: CodevalancheStudioSidebarSortKey) => void
  onToggleArchived: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="sidebar-filter-menu"
          aria-label={studioT("studio.core.filterAndSort")}
          title={studioT("studio.core.filterAndSort")}
          className={ORGANIZER_ICON_BUTTON_CLASS}
        >
          <Filter className="size-[var(--cv-icon)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent presentation="compact" align="end" className="w-52">
            <div className="px-2 pb-1 pt-2 text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.view")}</div>
            <DropdownMenuItem
              role="menuitemradio"
              aria-checked={input.view === "by-project"}
              onSelect={() => input.onViewChange("by-project")}
            >
              <Folder className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{studioT("studio.core.byProject")}</span>
              {input.view === "by-project" ? <Check className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" /> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              role="menuitemradio"
              aria-checked={input.view === "timeline"}
              onSelect={() => input.onViewChange("timeline")}
            >
              <Clock className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{studioT("studio.core.timeline")}</span>
              {input.view === "timeline" ? <Check className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" /> : null}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <div className="px-2 pb-1 pt-2 text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.sortBy")}</div>
            <DropdownMenuItem
              role="menuitemradio"
              aria-checked={input.sortKey === "updated"}
              onSelect={() => input.onSortKeyChange("updated")}
            >
              <MessageCircle className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{studioT("studio.core.updated")}</span>
              {input.sortKey === "updated" ? <Check className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" /> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              role="menuitemradio"
              aria-checked={input.sortKey === "created"}
              onSelect={() => input.onSortKeyChange("created")}
            >
              <CirclePlus className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{studioT("studio.core.created")}</span>
              {input.sortKey === "created" ? <Check className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" /> : null}
            </DropdownMenuItem>
            {/* Report 5: the user's own drag order. Dragging a folder or a conversation selects it. */}
            <DropdownMenuItem
              role="menuitemradio"
              aria-checked={input.sortKey === "manual"}
              onSelect={() => input.onSortKeyChange("manual")}
              data-testid="sidebar-sort-manual"
            >
              <GripVertical className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{studioT("studio.controls.sidebar.sortManual")}</span>
              {input.sortKey === "manual" ? <Check className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" /> : null}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              role="menuitemcheckbox"
              aria-checked="false"
              data-testid="sidebar-archived-menu-item"
              onSelect={input.onToggleArchived}
            >
              <Archive className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{studioT("studio.core.archivedChats")}</span>
            </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * A list whose READ failed. R3-13 (lane B4): the sidebar used to say "No tasks
 * yet." / "No conversations yet." when the cross-workspace read had failed,
 * which tells a returning user their work is gone. This says the read failed
 * and offers the same refresh the Archived view already had.
 */
export function CodevalancheStudioSidebarLoadFailedRow(input: {
  message: string
  onRetry: () => void
  testId?: string
}) {
  return (
    <ErrorState message={input.message} retryLabel={studioT("studio.core.retry")} onRetry={input.onRetry} testId={input.testId ?? "sidebar-list-load-failed"} />
  )
}

/**
 * A chronological list of conversation rows with the sidebar's usual
 * "Show N more" compaction. Serves as the Timeline view of the sidebar.
 */
export function CodevalancheStudioSidebarFlatConversationList(input: {
  entries: CodevalancheStudioSidebarConversationEntry[]
  renderConversationRow: (entry: CodevalancheStudioSidebarConversationEntry) => ReactNode
  emptyLabel: string
  onRefresh: () => void
  /**
   * True while the conversation read is still in flight. Empty-because-
   * unread and empty-because-there-are-none are DIFFERENT states, and the
   * list used to render both as the same line of muted text (the caller
   * swapped the word inside `emptyLabel`). Only the loading one gets bones.
   */
  loading?: boolean
  /** Set when the read FAILED: the empty list is then not an answer, and says so. */
  onRetryFailedLoad?: (() => void) | null
  initialLimit?: number
  showMoreStep?: number
  testId?: string
  /** R04: names this list in the row-window registry (unique among the sidebar's lists). */
  windowKey?: string
  /** R04: past the threshold the rows are mounted by viewport; see CodevalancheStudioSidebarWindowedRows. */
  rowWindow?: CodevalancheStudioSidebarRowWindowContext
}) {
  const initialLimit = input.initialLimit ?? 30
  const showMoreStep = input.showMoreStep ?? 100
  const [visibleLimit, setVisibleLimit] = useState(initialLimit)
  if (input.entries.length === 0) {
    if (input.onRetryFailedLoad) {
      return (
        <CodevalancheStudioSidebarLoadFailedRow
          message={studioT("studio.sidebar.conversationsLoadFailed")}
          onRetry={input.onRetryFailedLoad}
        />
      )
    }
    if (input.loading) {
      return (
        <LoadingState
          label={input.emptyLabel}
          rows={5}
          testId="sidebar-conversation-list-skeleton"
        />
      )
    }
    return (
      <EmptyState message={input.emptyLabel} actionLabel={studioT("studio.core.refresh")} onAction={input.onRefresh} />
    )
  }
  const visibleEntries = input.entries.slice(0, visibleLimit)
  const hiddenCount = input.entries.length - visibleEntries.length
  return (
    <div className="space-y-1" data-testid={input.testId}>
      <CodevalancheStudioSidebarWindowedRows
        listKey={`flat:${input.windowKey ?? "list"}`}
        items={visibleEntries}
        getKey={(entry) => buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id)}
        getRowId={(entry) => entry.conversation.id}
        rowWindow={input.rowWindow}
        className="space-y-2" // 31 Oct 2026 cards: 8px between cards, as in every other card list.
        renderRow={(entry) => (
          <div key={buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id)}>
            {input.renderConversationRow(entry)}
          </div>
        )}
      />
      {hiddenCount > 0 ? (
        <Button variant="native" size="unstyled"
          type="button"
          className={ORGANIZER_SHOW_MORE_CLASS}
          onClick={() => setVisibleLimit((current) => current + showMoreStep)}
        >
          <span className="size-[var(--cv-icon)] shrink-0" aria-hidden />
          <span className="truncate">{formatCodevalancheStudioShowMore(hiddenCount)}</span>
        </Button>
      ) : null}
    </div>
  )
}

/**
 * Archived chats across every project: open, unarchive, or delete. The rows
 * keep their project attribution so "which archive did this come from" never
 * needs a guess.
 */
export function CodevalancheStudioSidebarArchivedView(input: {
  status: "loading" | "ready" | "error"
  errorMessage: string | null
  entries: CodevalancheStudioSidebarConversationEntry[]
  resolveProjectLabel: (workspaceId: string) => string
  pendingConversationKey: string | null
  onUnarchive: (entry: CodevalancheStudioSidebarConversationEntry) => void
  onRequestDelete: (entry: CodevalancheStudioSidebarConversationEntry) => void
  onRetry: () => void
}) {
  const failure = input.status === "error" ? <ErrorState message={input.errorMessage || studioT("studio.core.couldNotLoadArchivedChats")} retryLabel={studioT("studio.core.tryAgain")} onRetry={input.onRetry} /> : null
  if (input.entries.length === 0) {
    return <div className="px-2 py-3" data-testid="sidebar-archived-view">{failure || (input.status === "loading"
      ? <LoadingState label={studioT("studio.core.loadingArchivedChats")} />
      : <EmptyState message={studioT(uiEmptyStateCopy.noArchivedChats)} actionLabel={studioT("studio.core.refresh")} onAction={input.onRetry} />)}</div>
  }

  return (
    <div className="space-y-1 py-1" data-testid="sidebar-archived-view">
      {failure}
      {input.entries.map((entry) => {
        const conversationKey = buildConversationOrganizerKey(entry.workspace.id, entry.conversation.id)
        const pending = input.pendingConversationKey === conversationKey
        return (
          <div key={conversationKey} className="min-w-0 select-none">
            <Link
              href={buildStudioConversationHref(entry.workspace.id, entry.conversation.id)}
              className={cn(
                "flex h-[var(--codevalanche-density-row-height)] min-w-0 items-center gap-[var(--codevalanche-density-row-gap)] rounded-[var(--cv-radius-control)] pl-2 pr-2 text-platform-label text-[var(--cv-fg)] ui-hover-surface",
                PLATFORM_TRANSITION_COLORS_CLASS,
                PLATFORM_FOCUS_RING_INSET_CLASS,
              )}
            >
              <CodevalancheSidebarScrollingTitle text={displayCodevalancheStudioConversationTitle(entry.conversation.title)} />
              <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">
                {formatConversationUpdatedAt(entry.conversation.updatedAt)}
              </span>
            </Link>
            <div className="flex min-w-0 items-center gap-2 pb-1 pl-2 pr-1">
              <Folder className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate text-platform-caption text-[var(--cv-fg-muted)]">
                {input.resolveProjectLabel(entry.workspace.id)}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                {pending ? (
                  <BusyIndicator label={studioT("studio.remaining.working")} className="flex h-6 w-6 justify-center text-[var(--cv-fg-muted)]" />
                ) : (
                  <>
                    <Button variant="native" size="unstyled"
                      type="button"
                      aria-label={studioT("studio.controls.sidebar.unarchiveChat", { title: entry.conversation.title })}
                      title={studioT("studio.core.unarchive")}
                      className={ORGANIZER_ICON_BUTTON_CLASS}
                      onClick={() => input.onUnarchive(entry)}
                    >
                      <ArchiveRestore className="size-[var(--cv-icon)]" />
                    </Button>
                    <Button variant="native" size="unstyled"
                      type="button"
                      aria-label={studioT("studio.controls.sidebar.deleteChat", { title: entry.conversation.title })}
                      title={studioT("studio.core.delete")}
                      className={cn(ORGANIZER_ICON_BUTTON_CLASS, "text-[var(--cv-danger)] hover:text-[var(--cv-danger)]")}
                      onClick={() => input.onRequestDelete(entry)}
                    >
                      <Trash2 className="size-[var(--cv-icon)]" />
                    </Button>
                  </>
                )}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}
