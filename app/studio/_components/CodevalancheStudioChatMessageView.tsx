"use client"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { ClampedMessage } from "@/components/ui/clamped-message"
import { SuggestedPromptContext } from "./SuggestedPromptContext"
import { useCallback, useContext, useId, useState, type ComponentProps, type ReactNode, type Ref } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CHAT_TEXT_CLASS } from "@/lib/ui/conversation-styles"
import { CodevalancheConversationLinkedText } from "./CodevalancheConversationLinkChip"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"
import type { AgentHandoffMarker } from "./agentHandoffMarker"
import { CodevalancheStudioHandoffDivider } from "./CodevalancheStudioHandoffDivider"
import { CodevalancheStudioVisualDockPanel, StudioVisualDockProvider } from "./CodevalancheStudioVisualDock"

export function CodevalancheStudioTranscriptSurface(input: {
  isNewConversationDraft?: boolean
  scrollRef?: Ref<HTMLDivElement>
  onScroll?: ComponentProps<"div">["onScroll"]
  onWheel?: ComponentProps<"div">["onWheel"]
  children?: ReactNode
  scrollTail?: ReactNode
  overlay?: ReactNode
}) {
  return (
    <StudioVisualDockProvider>
      <div className={["relative flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row", input.isNewConversationDraft ? "hidden" : ""].join(" ")}>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div ref={input.scrollRef} onScroll={input.onScroll} onWheel={input.onWheel}
            className={["no-scrollbar flex-1 overflow-auto py-4", input.isNewConversationDraft ? "hidden" : ""].join(" ")} style={{ minHeight: 0 }}>
            <div className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} flex min-h-full flex-col gap-6`}>{input.children}</div>
            {input.scrollTail}
          </div>
          {input.overlay}
        </div>
        <CodevalancheStudioVisualDockPanel />
      </div>
    </StudioVisualDockProvider>
  )
}

export function CodevalancheStudioAssistantMessageSurface(props: ComponentProps<"div">) {
  return <div data-testid={PLAYLIST_TEST_IDS.assistantBody} className={`cv-response-body cv-agent-response ${CHAT_TEXT_CLASS}`} aria-live="polite" {...props} />
}
export function CodevalancheStudioAssistantParagraph({ children }: { children?: ReactNode }) {
  return <p dir="auto" className="cv-agent-paragraph mb-3 whitespace-pre-wrap break-words last:mb-0">{children}</p>
}
/** §5b.2 (5 Dec 2026): a pasted log must not push the answer three screens down. */
const CODEVALANCHE_USER_MESSAGE_FOLD_CHARS = 600
const CODEVALANCHE_USER_MESSAGE_FOLD_LINES = 8
function isCodevalancheLongUserMessage(body: string): boolean {
  return body.length > CODEVALANCHE_USER_MESSAGE_FOLD_CHARS || body.split("\n").length > CODEVALANCHE_USER_MESSAGE_FOLD_LINES
}
function resetFoldedPrompt(paragraph: HTMLParagraphElement | null) {
  // Chromium restores the old internal offset when overflow becomes hidden again.
  if (paragraph) paragraph.scrollTop = 0
}
export function CodevalancheStudioUserMessageText({ body, direction = "auto", children }: { body: ReactNode; direction?: "auto"; children?: ReactNode }) {
  // A long prompt folds to ~176px with "Show more"; its words stay in the page, so find-in-page still reaches them.
  const proposed = useContext(SuggestedPromptContext) && typeof body === "string"
  const foldable = !proposed && typeof body === "string" && isCodevalancheLongUserMessage(body)
  // Opened for these words: a bubble that comes to hold other words (an edited or replaced prompt) folds again.
  const [expandedBody, setExpandedBody] = useState<string | null>(null)
  const expanded = foldable && expandedBody === body
  const textId = useId()
  const folded = foldable && !expanded
  // Hugs its words (owner, 3 Nov 2026): a wider line under it, such as the Coordonator delivery note, must not stretch it.
  // 16 Nov 2026: the owner's words are the conversation's text (the size the composer types in), on the card's surface and radius.
  return <div className="cv-user-bubble ms-auto w-fit max-w-full rounded-[var(--cv-chat-radius)] bg-[var(--cv-chat-surface)] px-[var(--cv-chat-card-pad-x)] py-[var(--cv-space-2)] text-left">
    {proposed ? <ClampedMessage showAllLabel={studioT("studio.coordinator.fromBox.showAll")}
      showLessLabel={studioT("studio.coordinator.fromBox.showLess")}>{body}</ClampedMessage> : <p id={textId} dir={direction} ref={folded ? resetFoldedPrompt : undefined} data-testid={foldable ? "studio-user-message-foldable" : undefined} data-folded={foldable ? String(folded) : undefined}
      onFocus={folded ? event => {
        // Tab can scroll a clipped paragraph internally, leaving its link under
        // the fade and its first lines missing even after focus moves away.
        const link = event.target
        if (typeof body !== "string" || !link.matches(":focus-visible")) return
        const paragraph = event.currentTarget
        const bounds = paragraph.getBoundingClientRect()
        if (!paragraph.scrollTop && link.getBoundingClientRect().bottom <= bounds.top + bounds.height * 0.75) return
        setExpandedBody(body)
        requestAnimationFrame(() => {
          if (link.isConnected && document.activeElement === link) link.scrollIntoView({ block: "nearest", inline: "nearest" })
        })
      } : undefined}
      className={`whitespace-pre-wrap break-words text-start ${CHAT_TEXT_CLASS}${folded ? " max-h-[calc(var(--cv-u)*176)] overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent)]" : ""}`}>
      {typeof body === "string" ? <CodevalancheConversationLinkedText text={body} /> : body}
    </p>}
    {foldable ? <Button variant="ghost" size="xs" type="button" aria-expanded={expanded} aria-controls={textId}
      data-testid="studio-user-message-fold-toggle" className="-ms-2 mt-1 text-[var(--cv-fg)]" onClick={() => setExpandedBody(expanded || typeof body !== "string" ? null : body)}>
      {studioT(expanded ? "studio.core.showLess" : "studio.core.showMore")}
    </Button> : null}
    {children}
  </div>
}

/** Canonical EXE bubble geometry; controllers own rich content and real actions. */
export function CodevalancheStudioChatMessageView(input: {
  messageId: string
  voiceReplyId?: string | null
  role: "user" | "assistant"
  anchorId?: string
  rootRef?: Ref<HTMLElement>
  terminalVerdict?: string | null
  runStatus?: string
  /** The run that wrote this answer, for a link to that attempt. */
  runId?: string | null
  ownerInputRunId?: string | null
  forkDividerLabel?: string | null
  handoffDivider?: (AgentHandoffMarker & { label: string; stateLabel?: string | null }) | null
  literalText?: string
  streaming?: boolean
  /** The answer being written has nothing on screen yet: it takes no room (Maintainer, 23 Dec 2026). */
  awaiting?: boolean
  children?: ReactNode
}) {
  const isUser = input.role === "user"
  // A finished message skips layout and paint while it is off screen, so a word
  // the agent writes into a long open history does not lay out every earlier
  // message again (Ș5, 25-34 ms a word -> 16.8 ms). The message being written
  // stays whole, so following the end measures real heights. The skipping turns
  // on only after the message has been drawn whole once (two frames): Chromium
  // then remembers its real height, so returning to a long conversation lands
  // on the saved message instead of 151 px off over 240 px placeholders. The
  // clip margin keeps shadows and focus rings that reach past the message's
  // edge, and the hover action bar that sits in the 24px gap under it (§5b.2);
  // Chromium takes only a plain length there, not a calc() token. WebKitGTK
  // (Linux) has no clip margin and would cut that bar off, so nothing is skipped there.
  const rootRef = input.rootRef
  const streaming = Boolean(input.streaming)
  const attachRoot = useCallback((node: HTMLElement | null) => {
    if (typeof rootRef === "function") rootRef(node)
    else if (rootRef) (rootRef as { current: HTMLElement | null }).current = node
    if (!node) return
    if (streaming) { node.removeAttribute("data-cv"); return }
    requestAnimationFrame(() => requestAnimationFrame(() => { if (node.isConnected) node.setAttribute("data-cv", "on") }))
  }, [rootRef, streaming])
  return <article ref={attachRoot} id={input.anchorId} className={streaming ? "group/message scroll-mt-[calc(var(--cv-space-8)*3)]" : "group/message scroll-mt-[calc(var(--cv-space-8)*3)] [contain-intrinsic-size:auto_240px] supports-[overflow-clip-margin:28px]:[&[data-cv=on]]:[content-visibility:auto] [overflow-clip-margin:28px]"}
    data-testid={`studio-chat-message-${input.role}`} data-message-id={input.messageId} data-message-run-id={isUser ? undefined : input.runId || undefined}
    data-owner-run-id={isUser ? input.ownerInputRunId || undefined : undefined}
    data-voice-reply-id={isUser ? undefined : input.voiceReplyId ?? undefined}
    data-chat-speaker={input.role} data-chat-awaiting={input.awaiting ? "" : undefined}
    data-terminal-verdict={input.terminalVerdict ?? undefined} data-run-status={input.runStatus}>
    {input.forkDividerLabel ? <div role="separator" aria-label={input.forkDividerLabel} data-testid="studio-chat-fork-divider"
      className="mb-4 flex items-center gap-3 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
      <span aria-hidden className="h-px flex-1 bg-[var(--cv-border-subtle)]" />
      <span className="min-w-0 max-w-[70%] truncate" title={input.forkDividerLabel}>{input.forkDividerLabel}</span>
      <span aria-hidden className="h-px flex-1 bg-[var(--cv-border-subtle)]" />
    </div> : null}
    {input.handoffDivider ? <CodevalancheStudioHandoffDivider divider={input.handoffDivider} /> : null}
    <div className={["flex gap-3", isUser ? "justify-end" : "justify-start"].join(" ")}>
      <div className={isUser ? "max-w-[86%]" : "min-w-0 flex-1"}>
        {input.literalText !== undefined ? isUser
          ? <CodevalancheStudioUserMessageText body={input.literalText} direction="auto" />
          : <CodevalancheStudioAssistantMessageSurface aria-busy={Boolean(input.streaming)} data-codevalanche-untrusted="agent-output">
            <CodevalancheStudioAssistantParagraph>{input.literalText}</CodevalancheStudioAssistantParagraph>
          </CodevalancheStudioAssistantMessageSurface>
          : input.children}
      </div>
    </div>
  </article>
}
