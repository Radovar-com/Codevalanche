"use client"

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Ellipsis as MoreHorizontal } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { ChatMessage } from "./CodevalancheStudioChatTimeline"
import { buildChatMessageAttachments } from "./codevalancheStudioChatPanelModel"
import { STUDIO_ROUND_ICON_BUTTON_CLASS, type CodevalancheStudioQueuedPrompt } from "./codevalancheStudioChatPanelShared"
import { selectStudioQueuedRowsNotYetInConversation } from "./codevalancheStudioComposerFollowUpQueueModel"
import {
  followCodevalancheStudioFloatingMenuTrigger,
  resolveCodevalancheStudioFloatingMenuPosition,
  type CodevalancheStudioFloatingMenuPosition,
} from "./codevalancheStudioFloatingMenuGeometry"
import {
  discardAgentChatLostFollowUp,
  readAgentChatLostFollowUps,
  sendAgentChatLostFollowUpAgain,
  subscribeAgentChatLostFollowUps,
} from "./containers/agentChatLostFollowUps"
import {
  joinCodevalancheStudioMidRunGroupWords,
  presentCodevalancheStudioMidRunLost,
  presentCodevalancheStudioMidRunQueuedRow,
  type CodevalancheStudioMidRunMessagePresentation,
} from "./codevalancheStudioMidRunMessageModel"
import { projectCodevalancheStudioQueuedAppPromptPresentation } from "./codevalancheStudioPeerMessagePresentation"
import { useCodevalancheSessionSelector } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { requestCodevalancheAccountEntry } from "@/lib/codevalanche/session/codevalancheAccountEntryClient"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatTimeline"

const META_ACTION_CLASS = "underline underline-offset-2 hover:text-[var(--cv-fg)]"
const MENU_ACTION_CLASS = "flex min-h-[var(--cv-control-md)] w-full items-center justify-start gap-2 rounded-[var(--cv-radius-control)] px-2 text-left text-platform-caption font-medium leading-[1.5] text-[var(--codevalanche-neutral-700)] ui-hover-surface"

export type CodevalancheStudioMidRunMenuItem = { readonly id: string; readonly label: string; readonly run: () => void }

/**
 * Hands-free voice mode runs in this conversation. A message waiting for the
 * agent then shows no "It will read this at the next step" and no Edit: the
 * person is talking, not typing, and the line read as a strange receipt under
 * every phrase (owner, 30 Oct 2026). The "⋯" stays for Delete.
 */
export const CodevalancheStudioMidRunQuietContext = createContext(false)

/**
 * A message the person sent while the agent worked: the conversation's own
 * user bubble (`children`, the same ChatMessage as every message), faded
 * until the agent reads it, and one quiet line under it -- "Read by the
 * agent", "It will read this at the next step", "Checking…" -- with at most
 * one text action, Edit, and a "⋯" for the rest (owner mockup, 24 Oct 2026).
 */
export function CodevalancheStudioMidRunMessageFrame(props: {
  presentation: CodevalancheStudioMidRunMessagePresentation
  children: ReactNode
  testId: string
  transcriptMessageId?: string | null
  onAction?: () => void
  waitingActions?: ReactNode
  menu?: readonly CodevalancheStudioMidRunMenuItem[]
  /** COR-V: the row "See what followed" leads to, stamped for the Windows probe to compare with the row it lands on. */
  continuationTargetId?: string | null
}) {
  const { presentation } = props
  const quiet = useContext(CodevalancheStudioMidRunQuietContext) && presentation.phase === "waiting"
  const actionLabel = presentation.action === "retry" ? studioT("studio.core.retry")
    : presentation.action === "send" ? studioT("studio.runCard.elicitation.send")
    : presentation.action === "send_again" ? studioT("studio.composer.steer.sendAgain")
    : presentation.action === "sign_in" ? studioT("studio.core.signIn") : null
  const metaRef = useRef<HTMLDivElement | null>(null)
  // The message's own hover bar (time, Copy, Edit) shares this line: it stops where the line under the message begins.
  useLayoutEffect(() => {
    const meta = metaRef.current, frame = meta?.parentElement
    if (!meta || !frame) return
    const measure = () => frame.style.setProperty("--cv-mid-run-meta", `${meta.offsetWidth}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(meta)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      data-testid={props.testId}
      data-mid-run-phase={presentation.phase}
      data-transcript-message-id={props.transcriptMessageId ?? undefined}
      data-continuation-target-id={props.continuationTargetId ?? undefined}
      className="flex flex-col gap-1"
    >
      <div className={presentation.faded ? "opacity-60" : undefined}>{props.children}</div>
      <div
        ref={metaRef}
        data-testid="codevalanche-mid-run-message-meta"
        aria-live="polite"
        className={`relative z-10 flex w-fit max-w-full flex-wrap items-center justify-end gap-x-2 self-end text-right text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)] ${presentation.phase === "held" ? "min-h-[var(--cv-control-md)]" : ""}`}
      >
        {quiet || !presentation.line ? null : <span>{presentation.line}</span>}
        {actionLabel && props.onAction ? (
          <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-mid-run-message-action" className={META_ACTION_CLASS} onClick={props.onAction}>
            {actionLabel}
          </Button>
        ) : null}
        {props.waitingActions}
        {props.menu && props.menu.length > 0 ? <MidRunMessageMenu items={props.menu} /> : null}
      </div>
    </div>
  )
}

/** The bubble's "⋯": a hand-rolled portal menu, placed by the shared floating-menu geometry. */
function MidRunMessageMenu({ items }: { items: readonly CodevalancheStudioMidRunMenuItem[] }) {
  const [trigger, setTrigger] = useState<{ left: number; right: number; top: number; bottom: number } | null>(null)
  const [position, setPosition] = useState<CodevalancheStudioFloatingMenuPosition | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const close = () => { setTrigger(null); setPosition(null) }
  useLayoutEffect(() => {
    if (!trigger || !menuRef.current) return
    const bounds = menuRef.current.getBoundingClientRect()
    setPosition(resolveCodevalancheStudioFloatingMenuPosition({
      trigger, menu: { width: bounds.width, height: bounds.height }, viewport: { width: window.innerWidth, height: window.innerHeight },
    }))
  }, [trigger])
  useEffect(() => {
    if (!trigger) return
    // A scroll under the open menu (the transcript following new text, a reopened conversation still
    // settling, or the person scrolling) moves the menu with its trigger; it closes only once the
    // trigger is out of sight. Closing on every scroll made the menu vanish before it could be used
    // (1.1.85.2 R2 Chat, t05-stop-1: opened, gone 15 ms later).
    const follow = (event: Event) => {
      const element = triggerRef.current
      const scroller = event.target instanceof Element && element && event.target.contains(element) ? event.target.getBoundingClientRect() : null
      const next = followCodevalancheStudioFloatingMenuTrigger({
        trigger: element?.isConnected ? element.getBoundingClientRect() : null,
        scroller,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      })
      if (!next) return close()
      setTrigger((current) => current && current.left === next.left && current.right === next.right && current.top === next.top && current.bottom === next.bottom ? current : next)
    }
    window.addEventListener("resize", close)
    window.addEventListener("scroll", follow, true)
    return () => {
      window.removeEventListener("resize", close)
      window.removeEventListener("scroll", follow, true)
    }
  }, [trigger])
  return (
    <span className="relative inline-flex">
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        ref={triggerRef}
        data-testid="codevalanche-mid-run-message-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={trigger !== null}
        aria-label={studioT("studio.midRun.moreActions")}
        title={studioT("studio.midRun.moreActions")}
        onClick={(event) => {
          if (trigger) return close()
          const bounds = event.currentTarget.getBoundingClientRect()
          setTrigger({ left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom })
        }}
        className={`h-6 w-6 shrink-0 text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--codevalanche-neutral-800)] ${STUDIO_ROUND_ICON_BUTTON_CLASS}`}
      >
        <MoreHorizontal className="h-4 w-4" />
      </Button>
      {trigger && typeof document !== "undefined" ? createPortal(
        <div
          ref={menuRef}
          role="menu"
          data-testid="codevalanche-mid-run-message-menu"
          data-codevalanche-floating-layer="menu"
          className="fixed z-50 w-48 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-1 shadow-[var(--shadow-lg)]"
          data-placement={position?.placement}
          style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
          onKeyDown={(event) => { if (event.key === "Escape") close() }}
        >
          {items.map((item) => (
            <Button
              key={item.id}
              variant="unstyled"
              size="unstyled"
              type="button"
              role="menuitem"
              data-testid={`codevalanche-mid-run-message-menu-${item.id}`}
              className={MENU_ACTION_CLASS}
              onClick={() => { close(); item.run() }}
            >
              {item.label}
            </Button>
          ))}
        </div>,
        document.body,
      ) : null}
    </span>
  )
}

type QueuedRowState = NonNullable<CodevalancheStudioQueuedPrompt["queueDelivery"]>["state"]
const readState = (row: CodevalancheStudioQueuedPrompt): QueuedRowState => row.queueDelivery?.state ?? "queued"
const isWaiting = (state: QueuedRowState) => state === "queued" || state === "failed" || state === "paused"

/**
 * The queued rows as bubbles. In hands-free voice mode (`quiet`), rows waiting
 * one after another in the queue are one bubble (owner, 30 Oct 2026: three
 * fragments of one sentence read as three messages); any other row stands alone.
 */
function groupQueuedRows(rows: readonly CodevalancheStudioQueuedPrompt[], quiet: boolean): CodevalancheStudioQueuedPrompt[][] {
  const groups: CodevalancheStudioQueuedPrompt[][] = []
  for (const row of rows) {
    const last = groups[groups.length - 1]
    if (quiet && last && !row.queueEditing && !last[0]!.queueEditing && readState(row) === "queued" && readState(last[0]!) === "queued") last.push(row)
    else groups.push([row])
  }
  return groups
}

/**
 * The messages waiting for the end of the turn, at the bottom of the
 * conversation, in the order they will run: each one the conversation's own
 * user bubble, files inline, faded, "It will read this at the next step",
 * Edit (the row is changed in place), and "⋯" for Make next / Move later /
 * Delete. RETIRED HERE: the queue panel above the composer and its per-row
 * "Steer" -- the Studio decides by itself whether a message goes into the
 * live run or waits (owner mockup, 24 Oct 2026).
 */
type CodevalancheStudioQueuedMessageBubblesProps = {
  input: CodevalancheStudioChatPanelProps
  chatTranscriptSurfaceId: string
  openAttachmentPreview: (attachment: CodevalancheStudioChatMessageAttachment) => void
  /** The conversation's turns; a row is drawn until its own prompt is one of them. */
  conversationTurns?: Parameters<typeof selectStudioQueuedRowsNotYetInConversation>[1]
}

export function CodevalancheStudioQueuedMessageBubbles(props: CodevalancheStudioQueuedMessageBubblesProps) {
  // Without a session the background queue sends nothing; the rows say so (see the model).
  const signInRequired = useCodevalancheSessionSelector((snapshot) => snapshot.status === "expired" || snapshot.status === "revoked" || snapshot.status === "signed-out")
  return <CodevalancheStudioQueuedMessageBubblesView {...props}
    onSignIn={signInRequired ? () => void requestCodevalancheAccountEntry("signin") : undefined} />
}

/** Sign in for a row the queue itself paused because the session ended. */
function openSignIn() {
  void requestCodevalancheAccountEntry("signin")
}

export function CodevalancheStudioQueuedMessageBubblesView(
  props: CodevalancheStudioQueuedMessageBubblesProps & { onSignIn?: () => void },
) {
  const { input, onSignIn } = props
  const quiet = useContext(CodevalancheStudioMidRunQuietContext)
  const rows = selectStudioQueuedRowsNotYetInConversation(input.queuedPrompts, props.conversationTurns ?? [])
  if (rows.length === 0) return null
  const waiting = rows.filter((row) => isWaiting(readState(row)))
  const firstHeld = rows.find((row) => readState(row) === "failed" || readState(row) === "paused")
  const failure = firstHeld?.queueDelivery?.state === "paused" ? firstHeld.queueDelivery.previousFailure : undefined
  const workspaceId = input.selectedWorkspace?.id || input.conversation?.workspaceId || ""
  return (
    <div data-testid="codevalanche-queued-message-bubbles" className="flex flex-col gap-6">
      {firstHeld && failure ? (
        <CodevalancheStudioQueueFailureLine body={failure.body}
          onRetry={input.onRetryQueuedPrompt ? () => input.onRetryQueuedPrompt?.(firstHeld.id, failure.rowId) : undefined} />
      ) : null}
      {groupQueuedRows(rows, quiet).map((group) => {
        const row = group[0]!
        const state = readState(row)
        const presentation = presentCodevalancheStudioMidRunQueuedRow({
          state,
          firstHeld: row.id === firstHeld?.id,
          canRetry: Boolean(input.onRetryQueuedPrompt),
          blockedReason: row.queueDelivery?.state === "blocked" ? row.queueDelivery.reason : null,
          pauseReason: row.queueDelivery?.state === "paused" ? row.queueDelivery.pauseReason ?? null : null,
          signInRequired: Boolean(onSignIn),
        })
        const appPrompt = projectCodevalancheStudioQueuedAppPromptPresentation(row.body)
        const onAction = presentation.action === "send" ? () => input.onMakeQueuedPromptNext(row.id)
          : presentation.action === "retry" ? () => input.onRetryQueuedPrompt?.(row.id)
          : presentation.action === "sign_in" ? onSignIn ?? openSignIn : undefined
        if (appPrompt) {
          // The message that caused this app wake is already in the transcript.
          // Keep only a held/unknown delivery state and its existing Retry action.
          if (presentation.phase === "waiting") return null
          return (
            <CodevalancheStudioMidRunMessageFrame
              key={row.id}
              testId="codevalanche-queued-app-prompt"
              presentation={{ ...presentation, faded: false, canEdit: false }}
              onAction={onAction}
              menu={presentation.action === "send" ? [{ id: "delete", label: studioT("studio.midRun.delete"), run: () => input.onRemoveQueuedPrompt(row.id) }] : undefined}
            >
              {null}
            </CodevalancheStudioMidRunMessageFrame>
          )
        }
        let position = waiting.findIndex((candidate) => candidate.id === row.id)
        const menu: CodevalancheStudioMidRunMenuItem[] = []
        if (state === "delivery_unknown") {
          if (input.onResendQueuedSteer) menu.push({ id: "send-again", label: studioT("studio.core.sendQueuedFollowUpAgain"), run: () => input.onResendQueuedSteer?.(row.id) })
          if (input.onDiscardQueuedSteer) menu.push({ id: "discard", label: studioT("studio.core.discardQueuedFollowUpDelivery"), run: () => input.onDiscardQueuedSteer?.(row.id) })
        }
        // Only a confirmed queue row can be reserved. A live Steer never gets these controls.
        // A held row is changed in its own bubble too. RETIRED HERE: Edit on it opened the row in the
        // composer, over whatever the person was writing there, words and files.
        const waitingActions = (!quiet || row.queueEditing) && group.length === 1 && row.queueRowId && row.queueRowRevision
          && (state === "queued" || presentation.canEdit || row.queueEditing) ? input.renderWaitingMessageActions?.(row) : null
        if (presentation.phase === "waiting") position = -1
        if (position > 0 && presentation.action !== "send") menu.push({ id: "make-next", label: studioT("studio.core.makeNext"), run: () => input.onMakeQueuedPromptNext(row.id) })
        if (position >= 0 && position < waiting.length - 1) {
          menu.push({ id: "move-later", label: studioT("studio.core.moveLater"), run: () => input.onMoveQueuedPrompt(row.id, "down") })
        }
        if (position >= 0 && input.onOpenQueuedPromptInSideChat) {
          menu.push({ id: "side-chat", label: studioT("studio.core.openInSideChat"), run: () => input.onOpenQueuedPromptInSideChat?.(row.id) })
        }
        if (position >= 0 || state === "blocked") menu.push({ id: "delete", label: studioT("studio.midRun.delete"), run: () => input.onRemoveQueuedPrompt(row.id) })
        // Phrases said one after another while the agent works are ONE bubble:
        // they reach the agent as one turn, folded by the queue. Its menu deletes them all.
        if (group.length > 1) {
          menu.splice(0, menu.length, { id: "delete", label: studioT("studio.midRun.delete"), run: () => { for (const part of group) input.onRemoveQueuedPrompt(part.id) } })
        }
        return (
          <CodevalancheStudioMidRunMessageFrame
            key={row.id}
            testId="codevalanche-queued-message"
            presentation={presentation}
            waitingActions={waitingActions}
            onAction={row.queueEditing ? undefined : onAction}
            menu={row.queueEditing || (waitingActions && state === "queued") ? undefined : menu}
          >
            <MidRunUserBubble
              input={input}
              chatTranscriptSurfaceId={props.chatTranscriptSurfaceId}
              openAttachmentPreview={props.openAttachmentPreview}
              id={`queued-message-${row.id}`}
              body={joinCodevalancheStudioMidRunGroupWords(group)}
              attachments={buildChatMessageAttachments({
                attachments: group.flatMap((part) => part.attachments ?? []).filter((attachment) => attachment.status === "ready"),
                workspaceId,
              })}
              createdAt={row.createdAt}
            />
          </CodevalancheStudioMidRunMessageFrame>
        )
      })}
    </div>
  )
}

function CodevalancheStudioQueueFailureLine({ body, onRetry }: { body: string; onRetry?: () => void }) {
  const words = projectCodevalancheStudioQueuedAppPromptPresentation(body)?.body ?? body
  return (
    <div data-testid="codevalanche-queue-previous-failure" className="flex min-h-[var(--cv-control-md)] min-w-0 items-center justify-end gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
      <span role="status" className="min-w-0 truncate" title={words}>{studioT("studio.runPlan.failed")} · {words}</span>
      {onRetry ? <Button variant="native" size="unstyled" type="button" className={META_ACTION_CLASS} onClick={onRetry}>{studioT("studio.core.retry")}</Button> : null}
    </div>
  )
}

/** The conversation's own user bubble, as every mid-run message draws it. */
function MidRunUserBubble(props: {
  input: CodevalancheStudioChatPanelProps
  chatTranscriptSurfaceId: string
  openAttachmentPreview: (attachment: CodevalancheStudioChatMessageAttachment) => void
  id: string
  body: string
  attachments: CodevalancheStudioChatMessageAttachment[]
  createdAt: string
}) {
  const { input } = props
  const workspaceId = input.selectedWorkspace?.id || input.conversation?.workspaceId || ""
  return (
    <ChatMessage
      conversationId={input.conversationId}
      surfaceId={props.chatTranscriptSurfaceId}
      id={props.id}
      role="user"
      title={studioT("studio.core.you")}
      body={props.body}
      attachments={props.attachments}
      hideMessageActions
      createdAt={props.createdAt}
      workspaceId={workspaceId}
      workspaceRoot={input.selectedWorkspace?.rootDir ?? null}
      onPreviewAttachment={props.openAttachmentPreview}
      copied={false}
      onCopy={input.onCopyChatMessage}
      onBranch={input.onBranchChatMessage}
      changedPaths={[]}
      changedFiles={[]}
      changedFileDiffs={[]}
      changedFilesCollapsed={false}
      onToggleChangedFiles={input.onToggleChangedFiles}
      onUndoChangedFiles={input.onUndoChangedFiles}
      onReviewFileDecision={input.onReviewFileDecision}
      onReviewHunkDecision={input.onReviewHunkDecision}
      onApplyHunkChoices={input.onApplyHunkChoices}
      onReviewHunkComment={input.onReviewHunkComment}
      onReviewHunkCommentEdit={input.onReviewHunkCommentEdit}
      onReviewHunkCommentDelete={input.onReviewHunkCommentDelete}
      aiReviewDecisions={input.aiReviewDecisions}
      aiReviewComments={input.aiReviewComments}
    />
  )
}

const NO_LOST: never[] = []

/**
 * Messages that really did not get through (the queue said no): the person's
 * own bubbles, their words untouched, "Didn't get through." and Send again
 * (owner mockup, 24 Oct 2026, point 5). RETIRED HERE: the words put back
 * into the box with a red "not queued" toast.
 */
export function CodevalancheStudioLostMessageBubbles(props: {
  input: CodevalancheStudioChatPanelProps
  chatTranscriptSurfaceId: string
  openAttachmentPreview: (attachment: CodevalancheStudioChatMessageAttachment) => void
}) {
  const { input } = props
  const lost = useSyncExternalStore(subscribeAgentChatLostFollowUps,
    () => readAgentChatLostFollowUps(input.selectedWorkspace?.id, input.conversationId), () => NO_LOST)
  if (lost.length === 0) return null
  return (
    <div data-testid="codevalanche-lost-message-bubbles" className="flex flex-col gap-6">
      {lost.map((item) => (
        <CodevalancheStudioMidRunMessageFrame
          key={item.id}
          testId="codevalanche-lost-message"
          presentation={presentCodevalancheStudioMidRunLost(item.send.unconfirmed)}
          onAction={() => { sendAgentChatLostFollowUpAgain(item.id) }}
          menu={[{ id: "delete", label: studioT("studio.midRun.delete"), run: () => discardAgentChatLostFollowUp(item.id) }]}
        >
          <MidRunUserBubble
            input={input}
            chatTranscriptSurfaceId={props.chatTranscriptSurfaceId}
            openAttachmentPreview={props.openAttachmentPreview}
            id={item.id}
            body={item.words}
            attachments={buildChatMessageAttachments({ attachments: [...(item.send.attachments ?? [])], workspaceId: input.selectedWorkspace?.id ?? "" })}
            createdAt={item.createdAt}
          />
        </CodevalancheStudioMidRunMessageFrame>
      ))}
    </div>
  )
}
