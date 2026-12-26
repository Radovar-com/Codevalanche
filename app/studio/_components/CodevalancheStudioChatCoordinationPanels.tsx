"use client"
import { MenuSurface } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import {
  CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS,
  STUDIO_ROUND_ICON_BUTTON_CLASS,
  type CodevalancheStudioQueuedPrompt,
} from "./codevalancheStudioChatPanelShared"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  ArrowUp,
  CornerDownRight,
  Ellipsis as MoreHorizontal,
  Pencil,
  CirclePlus as PlusCircle,
  RotateCcw,
  Trash2,
  X,
} from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { DecisionButton } from "@/components/ui/decision-surface"
import { STUDIO_CHAT_QUEUED_PROMPT_LIMIT } from "./containers/agentChatQueuedPromptOperations"
import {
  cancelAllStudioComposerFollowUps,
  describeStudioComposerFollowUpQueue,
  selectStudioComposerFollowUpListedRows,
} from "./codevalancheStudioComposerFollowUpQueueModel"
import {
  followCodevalancheStudioFloatingMenuTrigger,
  resolveCodevalancheStudioFloatingMenuPosition,
  type CodevalancheStudioFloatingMenuPosition,
} from "./codevalancheStudioFloatingMenuGeometry"
import { formatStudioChatPromptForDisplay } from "./previewAnnotationDisplay"
import { describeCodevalancheStudioQueuePausedLine } from "./codevalancheStudioMidRunMessageModel"

export { COMPOSER_SURFACE_BOTTOM_RADIUS_CLASS, COMPOSER_SURFACE_RADIUS_CLASS } from "./CodevalancheStudioComposerSurface"

/**
 * THE FUSED RAIL — the one chrome three panels share.
 *
 * The composer panel audit measured the six panels
 * drawn in and around the composer and returned DO-NOT-UNIFY: not one of
 * fifteen dimensions agrees across all six, and one of them is not even at the
 * composer. This constant is the strict subset that audit DID authorise:
 * `mode-unavailable`, `pending-approval` and `queued-follow-ups` agree on
 * EVERY shell-chrome dimension — 680px rail, 20px top radius, square bottom
 * with its border dropped, no shadow, `--ui-bg-surface` — and were carrying
 * that agreement as three copies of one literal.
 *
 * WHAT IS DELIBERATELY NOT HERE:
 *
 *   - Rows. The queue floors at 56px, the approval options at 40px, and
 *     mode-unavailable has no rows at all. This is a FRAME, not a panel: nobody
 *     gives up a row height for it. Per-panel padding and overflow arrive
 *     through `className`.
 *   - The run-plan HUD (an absolutely-positioned popover), the goal card (a
 *     detached card with its own shadow and full rounding) and the changed-files
 *     card (a transcript surface that scrolls away). They do not adopt this and
 *     the audit records why, with file:line numbers, in §3.
 */
/**
 * The horizontal rail every panel stacked above the composer sits on.
 *
 * It exists because the goal card was measured in density gutters
 * (`--codevalanche-density-chat-gutter-x`) while the queue was measured in a
 * flat `px-3`, so two cards meant to read as one column started and ended at
 * different x positions. One constant, so they cannot drift again.
 *
 * #158 (owner, 12 Oct 2026): it is the COMPOSER'S OWN COLUMN plus an inner
 * inset, never a second width formula. It used to be its own 680px rail
 * (`w-full max-w-[680px]`), which is the composer's width only while the chat
 * column is at least 680px plus both gutters: with a side panel open, or at
 * another density, a card on it was wider than the composer it sits on.
 */
export const COMPOSER_RAIL_COLUMN_CLASS = `${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} px-3`

/**
 * A panel above the composer is a card that slides BEHIND it.
 *
 * `pb-5 -mb-5` is the whole trick: the card grows five units of empty padding
 * at the bottom, and the negative margin pulls the composer up over exactly
 * that much. Net layout is unchanged, but the card's bottom border and its two
 * bottom corners end up underneath the composer, so what the reader sees is one
 * surface tucked under another rather than two cards stacked with a seam
 * between them. Rounding stays on all four corners precisely because the bottom
 * two are never seen — the day the composer moves, the card is still a card.
 */
const COMPOSER_FUSED_RAIL_CHROME =
  "border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] rounded-[var(--cv-radius-panel)] pb-4 -mb-4"

/**
 * The fused-rail shell for one panel.
 *
 * `connectedAbove` is not computed here. It comes from
 * `buildCodevalancheStudioComposerBannerStack`, which already owns which panels
 * exist, what order they stack in, and whether each one has another fused panel
 * directly above it — Codevalanche has had the stacked-panel SEQUENCER all along and
 * was missing only the FRAME. A panel with something fused above it suppresses
 * its top radius so the two read as one surface; a panel at the top of the
 * stack keeps it. Re-deriving that here would be a second sequencer, so this
 * function only consumes the bit.
 */
export function composerFusedRailChromeClass(input: {
  connectedAbove: boolean
  /** Per-panel additions — padding, overflow. Never chrome. */
  className?: string
}): string {
  return [
    COMPOSER_FUSED_RAIL_CHROME,
    input.className || "",
  ].filter(Boolean).join(" ")
}

const COORDINATION_MENU_ACTION_CLASS = "flex w-full items-center justify-start gap-2 rounded-[var(--cv-radius-control)] px-2 py-2 text-left text-platform-caption font-medium text-[var(--codevalanche-neutral-700)] ui-hover-surface"

type QueuedPromptState = NonNullable<CodevalancheStudioQueuedPrompt["queueDelivery"]>["state"]

/** A row without a projected state is a legacy pending row. */
function readQueuedPromptState(prompt: CodevalancheStudioQueuedPrompt): QueuedPromptState {
  return prompt.queueDelivery?.state ?? "queued"
}

/** Still waiting to be sent: the user may edit, move, remove or retry it. */
function isPendingQueuedPrompt(prompt: CodevalancheStudioQueuedPrompt): boolean {
  const state = readQueuedPromptState(prompt)
  return state === "queued" || state === "failed" || state === "paused"
}

function describeQueuedPromptState(state: QueuedPromptState, prompt?: CodevalancheStudioQueuedPrompt): string {
  switch (state) {
    case "paused": return describeCodevalancheStudioQueuePausedLine(prompt?.queueDelivery?.state === "paused" ? prompt.queueDelivery.pauseReason : null)
    case "sending": return studioT("studio.core.queuedFollowUpStateSending")
    case "sent": return studioT("studio.core.queuedFollowUpStateSent")
    case "failed": return studioT("studio.core.queuedFollowUpStateFailed")
    case "blocked": return studioT("studio.terminal.status.blocked")
    case "delivery_unknown": return studioT("studio.core.queuedFollowUpStateDeliveryUnknown")
    case "queued": return studioT("studio.core.queuedFollowUpStateQueued")
  }
}

export function QueuedFollowUpPanel({
  queuedPrompts,
  connectedAbove,
  onRemoveQueuedPrompt,
  onMoveQueuedPrompt,
  onMakeQueuedPromptNext,
  onResendQueuedSteer,
  onDiscardQueuedSteer,
  onEditQueuedPrompt,
  onClearQueuedPrompts,
  onRetryQueuedPrompt,
  queueMigrationConflict,
  onResolveQueueMigrationConflict,
  onOpenQueuedPromptInSideChat,
  listRows = true,
}: {
  queuedPrompts: CodevalancheStudioQueuedPrompt[]
  connectedAbove: boolean
  onRemoveQueuedPrompt: (promptId: string) => void
  onMoveQueuedPrompt: (promptId: string, directionOrIndex: "up" | "down" | number) => void
  /** Reorder only; still reachable from the row's overflow menu as "Make next". */
  onMakeQueuedPromptNext: (promptId: string) => void
  /**
   * The two ways out of a Steer delivery nobody can confirm any more
   * (`delivery_unknown`). The row is NEVER put back in the queue by itself --
   * that would be a second send of the same words -- so the decision is the
   * user's: send it again under a fresh delivery identity, or drop it. Omitted
   * where the list is read-only; the row then just says the delivery is
   * unknown (mandate 12.2).
   */
  onResendQueuedSteer?: (promptId: string) => void
  onDiscardQueuedSteer?: (promptId: string) => void
  onEditQueuedPrompt: (promptId: string) => void
  onClearQueuedPrompts: () => void
  /** Retry a row that refused to start after the whole drain budget. Omitted where the list is read-only. */
  onRetryQueuedPrompt?: (promptId: string) => void
  queueMigrationConflict?: boolean
  onResolveQueueMigrationConflict?: (choice: "keep_server" | "enqueue_legacy") => void
  /** Opens a queued follow-up in the side chat. Omitted where there is no side chat. */
  onOpenQueuedPromptInSideChat?: (promptId: string) => void
  /**
   * False where the conversation shows the waiting messages itself, as faded
   * bubbles (owner mockup, 24 Oct 2026): the panel then only asks about an
   * old local queue. RETIRED HERE with it: the row's own "Steer" button --
   * the Studio decides by itself whether a message goes into the live run.
   */
  listRows?: boolean
}) {
  // #159 (owner, 12 Oct 2026): a message the harness has picked up (`sending`,
  // `sent`) is the conversation's, not the queue's: it is not listed, so the
  // running message is never shown twice and the header counts exactly the
  // rows drawn. Of the listed rows, only those still waiting reorder or
  // discard: the server refuses every mutation of a held row.
  const listedPrompts = listRows ? selectStudioComposerFollowUpListedRows(queuedPrompts) : []
  const pendingPrompts = listedPrompts.filter((prompt) => isPendingQueuedPrompt(prompt))
  // The badge and the discard count come from the follow-up queue model, not
  // from arithmetic spelled out here: the cap and the wording then cannot drift
  // away from the policy that decides what the queue does.
  const followUpQueue = describeStudioComposerFollowUpQueue(listedPrompts, {
    limit: STUDIO_CHAT_QUEUED_PROMPT_LIMIT,
  })
  const discardableFollowUps = cancelAllStudioComposerFollowUps(pendingPrompts).cancelled
  // ONE Retry, on the held row that goes first. Retry un-pauses the queue by
  // moving ITS row to the front, so a Retry on every held row let a press on
  // the newest message run it ahead of the ones sent before it — while the
  // composer says "Press Retry to send them in order" (lane L2-A).
  const firstHeldPromptId = listedPrompts.find((prompt) => {
    const state = readQueuedPromptState(prompt)
    return state === "failed" || state === "paused"
  })?.id ?? null
  // #206: Clear all throws the waiting messages away for good, so with two or
  // more it asks first, in the rail. One message goes without a question.
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const confirmingClear = clearConfirmOpen && discardableFollowUps.length >= 2
  useEffect(() => {
    if (discardableFollowUps.length < 2) setClearConfirmOpen(false)
  }, [discardableFollowUps.length])
  function requestClearQueuedPrompts() {
    if (discardableFollowUps.length >= 2) setClearConfirmOpen(true)
    else onClearQueuedPrompts()
  }
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [menuTriggerBounds, setMenuTriggerBounds] = useState<{
    left: number
    right: number
    top: number
    bottom: number
  } | null>(null)
  const [menuPosition, setMenuPosition] = useState<CodevalancheStudioFloatingMenuPosition | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const menuTriggerRef = useRef<HTMLElement | null>(null)

  function closeMenu() {
    menuTriggerRef.current = null
    setOpenMenuId(null)
    setMenuTriggerBounds(null)
    setMenuPosition(null)
  }

  useLayoutEffect(() => {
    if (!openMenuId || !menuTriggerBounds || !menuRef.current) return
    const menuBounds = menuRef.current.getBoundingClientRect()
    setMenuPosition(resolveCodevalancheStudioFloatingMenuPosition({
      trigger: menuTriggerBounds,
      menu: { width: menuBounds.width, height: menuBounds.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    }))
  }, [menuTriggerBounds, openMenuId])

  useEffect(() => {
    if (!openMenuId) return
    const closeForViewportMovement = () => closeMenu()
    // A scroll under the open menu (the transcript following new text while the agent works, or the person
    // scrolling) moves the menu with its trigger; it closes only once the trigger is out of sight. Closing on
    // every scroll made the menu vanish before it could be used (same fault as the conversation's queued rows).
    const followTrigger = (event: Event) => {
      const element = menuTriggerRef.current
      const scroller = event.target instanceof Element && element && event.target.contains(element) ? event.target.getBoundingClientRect() : null
      const next = followCodevalancheStudioFloatingMenuTrigger({
        trigger: element?.isConnected ? element.getBoundingClientRect() : null,
        scroller,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      })
      if (!next) return closeMenu()
      setMenuTriggerBounds((current) => current && current.left === next.left && current.right === next.right && current.top === next.top && current.bottom === next.bottom ? current : next)
    }
    window.addEventListener("resize", closeForViewportMovement)
    window.addEventListener("scroll", followTrigger, true)
    return () => {
      window.removeEventListener("resize", closeForViewportMovement)
      window.removeEventListener("scroll", followTrigger, true)
    }
  }, [openMenuId])

  if (queueMigrationConflict && listedPrompts.length === 0) {
    return (
      <div className={`relative mb-2 shrink-0 ${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS}`}>
        <Banner
          tone="warning"
          role="alert"
          data-testid="studio-queue-migration-conflict"
          className="items-center"
          actionPlacement="end"
          action={
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <DecisionButton
                variant="default"
                data-testid="studio-queue-conflict-keep-server"
                onClick={() => onResolveQueueMigrationConflict?.("keep_server")}
              >
                {studioT("studio.core.keepServerQueue")}
              </DecisionButton>
              <DecisionButton
                variant="outline"
                data-testid="studio-queue-conflict-enqueue-legacy"
                onClick={() => onResolveQueueMigrationConflict?.("enqueue_legacy")}
              >
                {studioT("studio.core.appendLocalRows")}
              </DecisionButton>
            </div>
          }
        >
          {studioT("studio.core.thisDeviceHoldsAnOlderLocalQueueAndTheServerQueueAlreadyHasRowsChooseHowToResolveNothingIsMergedSilently")}
        </Banner>
      </div>
    )
  }

  // #158: the wrapper is the composer's own column, so the visible frame is the
  // composer's width minus its inset on each side (`.cv-studio-queued-follow-up-frame`)
  // at every window width, chat width and density.
  return (
    <div className={`relative z-10 shrink-0 pt-0 ${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS}`}>
      <div
        data-testid="studio-queue-frame"
        className={`${composerFusedRailChromeClass({ connectedAbove, className: "min-w-0 overflow-hidden cv-studio-queued-follow-up-frame" })}`}
      >
        {queueMigrationConflict ? (
          <div
            data-testid="studio-queue-migration-conflict"
            role="alert"
            className="flex flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-4 py-2 text-platform-caption text-[var(--codevalanche-neutral-700)]"
          >
            <span className="min-w-[min(100%,calc(var(--cv-u)*240))] flex-1">
              {studioT("studio.core.thisDeviceHoldsAnOlderLocalQueueAndTheServerQueueAlreadyHasRowsChooseHowToResolveNothingIsMergedSilently")}
            </span>
            <DecisionButton
              variant="default"
              data-testid="studio-queue-conflict-keep-server"
              onClick={() => onResolveQueueMigrationConflict?.("keep_server")}
            >
              {studioT("studio.core.keepServerQueue")}
            </DecisionButton>
            <DecisionButton
              variant="outline"
              data-testid="studio-queue-conflict-enqueue-legacy"
              onClick={() => onResolveQueueMigrationConflict?.("enqueue_legacy")}
            >
              {studioT("studio.core.appendLocalRows")}
            </DecisionButton>
          </div>
        ) : null}
        {listedPrompts.length > 0 ? (
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2">
            <p className="min-w-0 flex-1 text-platform-caption font-semibold text-[var(--codevalanche-neutral-600)]">
              {followUpQueue.label}
              {followUpQueue.isFull ? studioT("studio.componentCopy.queueFull", { count: followUpQueue.count, limit: STUDIO_CHAT_QUEUED_PROMPT_LIMIT }) : ""}
            </p>
            <Button
              variant="unstyled"
              size="unstyled"
              type="button"
              onClick={requestClearQueuedPrompts}
              aria-label={studioT("studio.queue.discardCount", { count: discardableFollowUps.length })}
              className="min-h-6 shrink-0 px-1 text-platform-caption font-medium text-[var(--cv-fg-muted)] transition hover:text-[var(--codevalanche-neutral-800)]"
            >
              {discardableFollowUps.length > 0
                ? studioT("studio.queue.clearAllCount", { count: discardableFollowUps.length })
                : studioT("studio.core.clearAll")}
            </Button>
          </div>
        ) : null}
        {confirmingClear ? (
          <div
            role="group"
            aria-label={studioT("studio.queue.discardConfirmTitle", { count: discardableFollowUps.length })}
            data-testid="studio-queue-clear-confirm"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.stopPropagation()
              setClearConfirmOpen(false)
            }}
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption text-[var(--codevalanche-neutral-700)]"
          >
            <p className="min-w-0 flex-1">
              <span className="font-medium">{studioT("studio.queue.discardConfirmTitle", { count: discardableFollowUps.length })}</span>
              {" "}
              <span className="text-[var(--cv-fg-muted)]">{studioT("studio.queue.discardConfirmBody")}</span>
            </p>
            <div className="flex shrink-0 items-center gap-2">
              {/* Focus lands on the safe choice. */}
              <Button
                variant="unstyled"
                size="unstyled"
                type="button"
                autoFocus
                onClick={() => setClearConfirmOpen(false)}
                className="min-h-6 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption ui-hover-surface"
              >
                {studioT("studio.core.cancel")}
              </Button>
              <Button
                variant="unstyled"
                size="unstyled"
                type="button"
                data-testid="studio-queue-clear-confirm-go"
                onClick={() => {
                  setClearConfirmOpen(false)
                  onClearQueuedPrompts()
                }}
                className="min-h-6 rounded-[var(--cv-radius-control)] border border-[var(--cv-danger)] px-2 py-1 text-platform-caption text-[var(--cv-danger)] ui-hover-surface"
              >
                {studioT("studio.queue.discardConfirmAction")}
              </Button>
            </div>
          </div>
        ) : null}
        <div className="max-h-[8.75rem] divide-y divide-[var(--cv-border-subtle)] overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
          {listedPrompts.map((queuedPrompt) => {
            // Lot E — E2 (D-8): read like the sent turn — a queued annotation shows its words and element labels.
            const promptPreview = formatQueuedPromptPreview(formatStudioChatPromptForDisplay(queuedPrompt.body))
            const isMenuOpen = openMenuId === queuedPrompt.id
            const queueState = readQueuedPromptState(queuedPrompt)
            const isPending = isPendingQueuedPrompt(queuedPrompt)
            // Positions are counted among the rows still waiting: the server's
            // `move` indexes the pending subsequence, and a row another session
            // holds is neither "next" nor a drop target.
            const index = pendingPrompts.findIndex((prompt) => prompt.id === queuedPrompt.id)
            const isNextPrompt = isPending && index === 0
            const canReorder = isPending && pendingPrompts.length > 1
            const canMoveQueuedPromptBack = isNextPrompt && pendingPrompts.length > 1
            const attachmentCount = queuedPrompt.attachments?.length || 0
            const canOpenRowMenu = isPending || (
              queueState === "delivery_unknown" && Boolean(onResendQueuedSteer || onDiscardQueuedSteer)
            )
            return (
              <div
                key={queuedPrompt.id}
                data-testid="studio-queued-follow-up-row"
                data-queue-state={queueState}
                draggable={canReorder}
                onDragStart={(event) => {
                  event.dataTransfer.setData("text/plain", queuedPrompt.id)
                  event.dataTransfer.effectAllowed = "move"
                }}
                onDragOver={(event) => {
                  if (canReorder) event.preventDefault()
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (!isPending) return
                  const draggedId = event.dataTransfer.getData("text/plain")
                  if (!draggedId || draggedId === queuedPrompt.id) return
                  const draggedIndex = pendingPrompts.findIndex((prompt) => prompt.id === draggedId)
                  if (draggedIndex < 0) return
                  onMoveQueuedPrompt(draggedId, index)
                }}
                className="group/queued relative flex min-h-[var(--cv-control-md)] min-w-0 items-center gap-2 px-2 py-1"
              >
                <p
                  className="min-w-0 flex-1 truncate text-platform-caption font-medium text-[var(--codevalanche-neutral-700)]"
                  title={promptPreview}
                >
                  {promptPreview}
                </p>
                {/* Delivery state stays announced, while the visible row keeps
                    its width for the prompt and its direct actions. */}
                <span
                  data-testid="studio-queued-follow-up-state"
                  aria-live="polite"
                  aria-atomic="true"
                  className="sr-only"
                >
                  {describeQueuedPromptState(queueState, queuedPrompt)}
                </span>
                {queuedPrompt.queueDelivery?.state === "blocked" ? (
                  <span data-testid="studio-queued-follow-up-blocked-reason" className="text-platform-caption text-[var(--cv-fg-muted)]">{queuedPrompt.queueDelivery.reason}</span>
                ) : null}
                {attachmentCount > 0 ? (
                  <span data-testid="studio-queued-follow-up-attachment-count" className="sr-only">
                    {studioT("studio.count.attachments", { count: attachmentCount })}
                  </span>
                ) : null}
                {/* Retry is an action, not a label: a paused queue looks like a
                    waiting one, so the composer's "Press Retry" notice needs the
                    button on the row it names, not behind More. */}
                {queuedPrompt.id === firstHeldPromptId && onRetryQueuedPrompt ? (
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    type="button"
                    data-testid="studio-queued-follow-up-retry"
                    onClick={() => onRetryQueuedPrompt(queuedPrompt.id)}
                    className="inline-flex shrink-0 items-center gap-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition hover:text-[var(--codevalanche-neutral-900)]"
                    aria-label={studioT("studio.core.retryQueuedFollowUp")}
                    title={studioT("studio.core.retryQueuedFollowUp")}
                  >
                    <RotateCcw className="size-[var(--cv-icon)]" />
                    {studioT("studio.core.retry")}
                  </Button>
                ) : null}
                <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  disabled={!isPending && queueState !== "blocked"}
                  onClick={() => onRemoveQueuedPrompt(queuedPrompt.id)}
                  className={`size-[var(--cv-control-sm)] shrink-0 text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--cv-danger)] ${STUDIO_ROUND_ICON_BUTTON_CLASS}`}
                  aria-label={studioT("studio.core.removeQueuedFollowUp")}
                  title={studioT("studio.core.removeQueuedFollowUp")}
                >
                  <Trash2 className="size-[var(--cv-icon)]" />
                </Button>
                <div className="relative">
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    type="button"
                    disabled={!canOpenRowMenu}
                    onClick={(event) => {
                      if (isMenuOpen) {
                        closeMenu()
                        return
                      }
                      const bounds = event.currentTarget.getBoundingClientRect()
                      menuTriggerRef.current = event.currentTarget
                      setMenuTriggerBounds({
                        left: bounds.left,
                        right: bounds.right,
                        top: bounds.top,
                        bottom: bounds.bottom,
                      })
                      setMenuPosition(null)
                      setOpenMenuId(queuedPrompt.id)
                    }}
                    className={`size-[var(--cv-control-sm)] shrink-0 text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--codevalanche-neutral-800)] ${STUDIO_ROUND_ICON_BUTTON_CLASS}`}
                    data-testid="queued-follow-up-menu-trigger"
                    aria-haspopup="menu"
                    aria-expanded={isMenuOpen}
                    aria-label={studioT("studio.core.moreQueuedFollowUpActions")}
                    title={studioT("studio.core.moreTitlecase")}
                  >
                    <MoreHorizontal className="size-[var(--cv-icon)]" />
                  </Button>
                  {isMenuOpen && menuTriggerBounds && typeof document !== "undefined" ? createPortal(
                    <MenuSurface aria-label={studioT("studio.core.moreQueuedFollowUpActions")} onClose={closeMenu}><div
                      ref={menuRef}
                      data-codevalanche-floating-layer="menu"
                      className="fixed z-50 w-48 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-1 shadow-[var(--shadow-lg)]"
                      data-placement={menuPosition?.placement}
                      style={{
                        left: menuPosition?.left ?? 0,
                        top: menuPosition?.top ?? 0,
                        visibility: menuPosition ? "visible" : "hidden",
                      }}
                    >
                      {queueState === "delivery_unknown" && onResendQueuedSteer ? (
                        <Button
                          variant="unstyled"
                          size="unstyled"
                          type="button"
                          data-testid="studio-queued-follow-up-resend"
                          onClick={() => {
                            closeMenu()
                            onResendQueuedSteer(queuedPrompt.id)
                          }}
                          className={COORDINATION_MENU_ACTION_CLASS}
                          aria-label={studioT("studio.core.sendQueuedFollowUpAgain")}
                          title={studioT("studio.core.sendQueuedFollowUpAgain")}
                        >
                          <RotateCcw className="size-[var(--cv-icon)]" />
                          {studioT("studio.core.sendQueuedFollowUpAgain")}
                        </Button>
                      ) : null}
                      {queueState === "delivery_unknown" && onDiscardQueuedSteer ? (
                        <Button
                          variant="unstyled"
                          size="unstyled"
                          type="button"
                          data-testid="studio-queued-follow-up-discard"
                          onClick={() => {
                            closeMenu()
                            onDiscardQueuedSteer(queuedPrompt.id)
                          }}
                          className={COORDINATION_MENU_ACTION_CLASS}
                          aria-label={studioT("studio.core.discardQueuedFollowUpDelivery")}
                          title={studioT("studio.core.discardQueuedFollowUpDelivery")}
                        >
                          <Trash2 className="size-[var(--cv-icon)]" />
                          {studioT("studio.core.discardQueuedFollowUpDelivery")}
                        </Button>
                      ) : null}
                      {!isNextPrompt ? (
                        <Button
                          variant="unstyled"
                          size="unstyled"
                          type="button"
                          onClick={() => {
                            closeMenu()
                            onMakeQueuedPromptNext(queuedPrompt.id)
                          }}
                          className={COORDINATION_MENU_ACTION_CLASS}
                        >
                          <ArrowUp className="size-[var(--cv-icon)]" />
                          {studioT("studio.core.makeNext")}
                        </Button>
                      ) : null}
                      {canMoveQueuedPromptBack ? (
                        <Button
                          variant="unstyled"
                          size="unstyled"
                          type="button"
                          onClick={() => {
                            closeMenu()
                            onMoveQueuedPrompt(queuedPrompt.id, "down")
                          }}
                          className={COORDINATION_MENU_ACTION_CLASS}
                        >
                          <CornerDownRight className="size-[var(--cv-icon)]" />
                          {studioT("studio.core.moveLater")}
                        </Button>
                      ) : null}
                      <Button
                        variant="unstyled"
                        size="unstyled"
                        type="button"
                        onClick={() => {
                          closeMenu()
                          onEditQueuedPrompt(queuedPrompt.id)
                        }}
                        className={COORDINATION_MENU_ACTION_CLASS}
                      >
                        <Pencil className="size-[var(--cv-icon)] shrink-0" />
                        {studioT("studio.core.editMessage")}
                      </Button>
                      {onOpenQueuedPromptInSideChat ? (
                        <Button
                          variant="unstyled"
                          size="unstyled"
                          type="button"
                          onClick={() => {
                            closeMenu()
                            onOpenQueuedPromptInSideChat(queuedPrompt.id)
                          }}
                          className={COORDINATION_MENU_ACTION_CLASS}
                        >
                          <PlusCircle className="size-[var(--cv-icon)] shrink-0" />
                          {studioT("studio.core.openInSideChat")}
                        </Button>
                      ) : null}
                      <Button
                        variant="unstyled"
                        size="unstyled"
                        type="button"
                        onClick={() => {
                          closeMenu()
                          requestClearQueuedPrompts()
                        }}
                        className={COORDINATION_MENU_ACTION_CLASS}
                      >
                        <X className="size-[var(--cv-icon)]" />
                        {studioT("studio.core.turnOffQueueing")}
                      </Button>
                    </div></MenuSurface>,
                    document.body,
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function formatQueuedPromptPreview(body: string) {
  return body.replace(/\s+/g, " ").trim()
}
