"use client"

import { createContext, Fragment, memo, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useState, type ComponentProps, type MouseEvent as ReactMouseEvent, type ReactNode } from "react"
import Link from "next/link"
import { CodevalancheStudioAssistantMessageSurface, CodevalancheStudioAssistantParagraph } from "./CodevalancheStudioChatMessageView"
import { FileText, Quote } from "@/components/ui/icons"
import { remarkCodevalancheAssistantProse } from "./chatMessageMarkdownRemark.ts"
import { rehypeCodevalancheAssistantFootnoteLabel, remarkCodevalancheAssistantStructure } from "./chatMessageMarkdownStructure.ts"
import { splitCodevalancheAssistantMarkdownPieces } from "./chatMessageMarkdownSegments.ts"
import ReactMarkdown, { defaultUrlTransform } from "react-markdown"
import { isStudioAssistantAbsoluteFileHref, isStudioAssistantAppHref, resolveStudioAssistantAbsoluteFilePath } from "./codevalancheStudioAssistantFileLinks.ts"
import { Button } from "@/components/ui/button"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { studioArtifactTarget } from "./codevalancheStudioArtifactTargets.ts"

// GFM (tables/task-lists/strikethrough) is lazy-loaded so remark-gfm stays out
// of the /studio first-load chunk. Module-level cache means only the very first
// assistant message can render a frame without GFM before the plugin resolves.
type StudioRemarkPlugins = ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
let cachedGfmRemarkPlugins: StudioRemarkPlugins | null = null
/** Module-level so the pre-GFM value is one identity for every message, not one per mount. */
const NO_REMARK_PLUGINS: StudioRemarkPlugins = []
import {
  projectAssistantMessageBodyForDisplay,
  resolveFinishedAssistantSerializedDocumentLanguage,
} from "@/app/studio/_components/chatMessageMarkdown"
import {
  type CodevalancheStudioChatMessageStatusPresentation,
} from "@/app/studio/_components/chatTimelineModel"
import { useCodevalancheStudioSmoothStreamedText } from "@/app/studio/_components/useCodevalancheStudioSmoothStreamedText"
import {
  buildStudioComposerQuoteReference,
  isStudioComposerQuoteStillAccurate,
  resolveStudioComposerQuoteSelectionOffsets,
} from "./codevalancheStudioComposerQuoteModel"
import type { StudioComposerQuoteReference } from "./codevalancheStudioComposerReferenceModel"
import { formatAttachmentSize } from "./codevalancheStudioChatTimelineFormat"
// Owner, 13 Oct 2026: images, video cards and live visuals in answers.
import { isCodevalancheStudioAssistantDataImageUrl } from "./codevalancheStudioAssistantMarkdownImage"
import { CodevalancheStudioAssistantMarkdownImage } from "./CodevalancheStudioAssistantMarkdownMedia"
// Owner, 14 Oct 2026: a video named in an answer plays where it stands, and an
// external link really opens the system browser from the desktop shell.
import { resolveCodevalancheStudioVideoLink } from "./codevalancheStudioAssistantVideoSources"
import { CodevalancheStudioAssistantVideoEmbedCard } from "./CodevalancheStudioAssistantVideoEmbedCard"
import { CodevalancheStudioAssistantVideoFilePlayer } from "./CodevalancheStudioAssistantVideoFilePlayer"
import { CodevalancheStudioAssistantAudioPlayer } from "./CodevalancheStudioAssistantAudioPlayer"
import { codevalancheStudioMediaPositionKey } from "./codevalancheStudioMediaPositionStore"
import { CodevalancheStudioImageCompare, parseCompareBlock } from "./CodevalancheStudioImageCompare"
import { buildProducedChatAttachmentPreviewUrl } from "./codevalancheStudioChatPanelModel"
import { studioConversationMediaCopy } from "@/lib/localization/codevalancheStudioConversationMediaCopy"
import { handleCodevalancheStudioExternalLinkClick } from "./codevalancheStudioExternalLinkOpen"
import { createCodevalancheStudioAssistantMarkdownComponents, extractTextFromReactNode } from "./codevalancheStudioAssistantMarkdownComponents"
import { remarkCodevalancheAssistantFenceCompletion } from "./codevalancheStudioAssistantVisualFence"
// Owner, 13 Oct 2026: answers drawn like the Claude and Codex apps -- code
// frames, math, callouts, anchors, tables and link glyphs.
import { CodevalancheStudioAssistantCodeFrame } from "./CodevalancheStudioAssistantCodeFrame"
import { createCodevalancheCodeHighlighter, hasCodevalancheAnsiEscapes, stripCodevalancheAnsiEscapes, type CodevalancheCodeHighlighter } from "./codevalancheStudioAssistantCodeHighlight"
import { CodevalancheStudioAssistantLinkGlyph, resolveAssistantLinkLine } from "./CodevalancheStudioAssistantLinkDecor"
import { prepareCodevalancheAssistantMath, remarkCodevalancheAssistantMathRestore, useCodevalancheAssistantMathPlugins } from "./codevalancheStudioAssistantMath"
import { ChatMessageStatusRow, UserMessageAttachmentImageCard } from "./CodevalancheStudioAssistantBlocks"
import { isAssistantDocumentLink } from "./CodevalancheStudioChangedFilesCard"
import {
  finishCodevalancheTranscriptRenderTiming,
  measureCodevalancheTranscriptRender,
  startCodevalancheTranscriptRenderTiming,
} from "./transcript/renderTiming.ts"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute"
import { readCodevalancheConversationLinkHref } from "../../../lib/codevalanche/workspace/codevalancheConversationLink.ts"
import { readArtifactLink } from "../../../lib/codevalanche/workspace/codevalanchePageLink.ts"
import { CodevalancheStudioPageLink } from "./CodevalancheStudioPageLink.tsx"
import { isCodevalancheStudioLocalHttpLink } from "./codevalancheStudioBrowserOpenRequest"
import { resolveCodevalancheDesktopExternalHost } from "../../../lib/desktop/codevalancheDesktopHostContract"
import { openCodevalancheStudioLocalLink } from "./codevalancheStudioLocalLinkOpen"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
// Lot G — G1 (UI-05): an attachment's Open / Preview name, Quote selection and
// the code block's Copy / Copied say their words in the reader's language
// (`studio.message.*`).
import {
  INLINE_CHIP_ICON_CLASS,
  INLINE_CHIP_STRIP_CLASS,
  INLINE_CHIP_STRIP_FLUSH_CLASS,
  INLINE_PROSE_LINK_CLASS,
  INLINE_PROSE_LINK_ICON_CLASS,
  inlineChipClassName,
} from "@/lib/ui/inline-chip-styles"
import { InlineChipContent, InlineProseLinkContent } from "./InlineChip"
import { CodevalancheStudioChatAttachmentChip } from "./CodevalancheStudioChatAttachmentChip"
import type { StudioAttachmentDelivery } from "./codevalancheStudioAttachmentDelivery"

export type CodevalancheStudioChatMessageAttachment = {
  origin?: "user" | "agent" | null
  sourcePath?: string | null
  id?: string | null
  localId?: string | null
  batchId?: string | null
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
  delivery?: StudioAttachmentDelivery
  previewUrl?: string | null
  /** #200: an image the model generated, kept by the app under this id. */
  generatedImageId?: string | null
}

/**
 * The transcript echo of what the composer showed while the message was being
 * typed (P11). The strip is INLINE FLOW, not `flex flex-wrap`: a flex item is
 * blockified, so mounting the chip in a flex row makes its `display: inline`
 * base a no-op and the line-box contract is pinned but never exercised. This
 * strip was `flex flex-wrap justify-end gap-2` and had exactly that defect —
 * the same one the composer's two strips had to be moved out of. `text-right`
 * replaces `justify-end`; the chip's own `text-left` keeps its label from
 * inheriting the alignment.
 */
/**
 * The OUTBOUND half of the exchange: files the agent produced during this
 * turn, offered with the same chip, the same preview dialog and the same
 * download the user's own attachments get. Left-aligned, because it belongs to
 * the assistant's side of the transcript, not the user's.
 *
 * The strip renders nothing when the turn produced no previewable file, so a
 * pure code change looks exactly as it did before.
 */
export function ProducedMessageAttachments(input: {
  attachments: CodevalancheStudioChatMessageAttachment[]
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
  /** #200: the turn already draws each image whole; here it is named, as a chip. */
  imagesAsChips?: boolean
}) {
  if (input.attachments.length === 0) return null
  return (
    <div className={`mt-2 text-left ${INLINE_CHIP_STRIP_CLASS} ${INLINE_CHIP_STRIP_FLUSH_CLASS}`} data-testid="produced-attachments">
      {input.attachments.map((attachment, index) => (
        <UserMessageAttachmentPreview
          key={attachment.id || attachment.localId || `${attachment.fileName}-${index}`}
          attachment={attachment}
          onPreviewAttachment={input.onPreviewAttachment}
          imageAsChip={input.imagesAsChips}
        />
      ))}
    </div>
  )
}

export function UserMessageAttachments(input: {
  attachments: CodevalancheStudioChatMessageAttachment[]
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
}) {
  return (
    <div className={`mb-2 justify-end text-right ${INLINE_CHIP_STRIP_CLASS} ${INLINE_CHIP_STRIP_FLUSH_CLASS}`}>
      {input.attachments.map((attachment, index) => {
        const key = attachment.id || attachment.localId || `${attachment.fileName}-${index}`
        const preview = <UserMessageAttachmentPreview
          attachment={attachment}
          onPreviewAttachment={input.onPreviewAttachment}
        />
        if (!attachment.delivery) return <Fragment key={key}>{preview}</Fragment>
        const label = studioT(attachment.delivery === "confirmed"
          ? "studio.runCard.elicitation.resultSent" : "studio.midRun.notConfirmed")
        return (
          <div key={key} role="group" aria-label={`${attachment.fileName} · ${label}`}
            className="inline-flex max-w-full flex-col items-end align-top">
            {preview}
            <span data-testid="studio-attachment-delivery" className="px-1 text-platform-caption text-[var(--cv-fg-muted)]">{label}</span>
          </div>
        )
      })}
    </div>
  )
}

function UserMessageAttachmentPreview(input: {
  attachment: CodevalancheStudioChatMessageAttachment
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
  imageAsChip?: boolean
}) {
  const attachment = input.attachment
  const [previewFailed, setPreviewFailed] = useState(false)
  const artifacts = useStudioArtifacts()
  if (artifacts && attachment.origin === "agent" && attachment.sourcePath) {
    const target = studioArtifactTarget(attachment.sourcePath, artifacts)
    if (target) return <Button variant="unstyled" size="unstyled" aria-pressed={artifacts.isOpen(target)} data-artifact-path={target} className={inlineChipClassName({ fill: "soft", tone: "neutral", standalone: true, className: artifacts.isOpen(target) ? "bg-[var(--cv-surface-selected)]" : "" })} onClick={() => artifacts.open(target)}><InlineChipContent icon={<FileText aria-hidden className={INLINE_CHIP_ICON_CLASS} />} label={attachment.fileName} /></Button>
  }
  const title = `${attachment.fileName} (${formatAttachmentSize(attachment.sizeBytes)})`
  // #200: a picture the turn already draws whole is named here, as a chip.
  const imageChip = Boolean(input.imageAsChip) && attachment.kind === "image"
  if (!imageChip && attachment.kind === "image" && attachment.previewUrl && !previewFailed) {
    // An image preview is a thumbnail, not a token, so it keeps its own card geometry without blockifying sibling chips.
    const className = "m-1 inline-flex h-32 w-48 max-w-full items-center justify-center overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-chat-surface)] p-0 align-middle leading-none transition hover:border-[var(--cv-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30"
    return (
      <UserMessageAttachmentImageCard
        fileName={attachment.fileName}
        previewUrl={attachment.previewUrl}
        title={title}
        className={className}
        onPreview={input.onPreviewAttachment ? () => input.onPreviewAttachment?.(attachment) : undefined}
        onError={() => setPreviewFailed(true)}
      />
    )
  }

  // #200: the image chip opens the preview dialog, as its picture does.
  const canPreview = imageChip || ["application/pdf", "image/svg+xml", "application/svg+xml"].includes(attachment.mimeType)
  return <CodevalancheStudioChatAttachmentChip fileName={attachment.fileName} title={title}
    imageChip={imageChip} previewUrl={attachment.previewUrl}
    onPreview={canPreview && input.onPreviewAttachment ? () => input.onPreviewAttachment?.(attachment) : undefined} />
}

export type CodevalancheStudioAssistantMessageBodyProps = {
  literalText?: boolean
  messageId: string
  body: string
  workspaceId: string
  workspaceRoot?: string | null
  /**
   * The conversation this message is being read in. Every file link the body
   * linkifies carries it, so opening a path never switches conversations.
   */
  conversationId: string | null
  requestPrompt?: string | null
  /**
   * Still being written. Items 3/14: the message no longer carries its own
   * "Receiving response · <elapsed>" marker; the run's ONE live status line
   * sits under the whole transcript (`CodevalancheResponseTimeline`), so it
   * stays at the bottom even when steered messages follow this text.
   */
  isStreaming?: boolean
  hasRuntimeGeneratedNormalSuccessReceipt?: boolean
  /**
   * The transcript entry this body came from carries the runId that wrote it,
   * so its final section is the runtime's own status receipt. Only then may the
   * renderer re-render a retired status SENTENCE — see
   * `codevalancheStudioLegacyRunStatusCopy.ts`.
   */
  runtimeWrittenTranscript?: boolean
  /** When the row was written (live register #23: retired sections are only hidden in older rows). */
  writtenAt?: string | null
  statusPresentation: CodevalancheStudioChatMessageStatusPresentation
  /**
   * Receives a typed quote reference for the current text selection. A raw
   * paste would lose which message and which characters it came from, which is
   * exactly what makes a quote re-checkable later.
   */
  onQuoteSelection?: (reference: StudioComposerQuoteReference) => void
}
export function AssistantMessageBody(input: CodevalancheStudioAssistantMessageBodyProps) {
  if (input.literalText) return <CodevalancheStudioAssistantMessageSurface aria-busy={Boolean(input.isStreaming)} data-codevalanche-untrusted="agent-output">
    <CodevalancheStudioAssistantParagraph>{input.body}</CodevalancheStudioAssistantParagraph>
  </CodevalancheStudioAssistantMessageSurface>
  return <RichAssistantMessageBody {...input} />
}
function RichAssistantMessageBody(input: CodevalancheStudioAssistantMessageBodyProps) {
  const [pendingQuote, setPendingQuote] = useState<StudioComposerQuoteReference | null>(null)
  // A held quote is re-read against the body on every render. While a message
  // is still streaming its text keeps changing under the selection, and a
  // "Quote" button that stayed armed would hand the composer characters the
  // message no longer contains.
  const pendingQuoteIsAccurate = pendingQuote !== null && isStudioComposerQuoteStillAccurate(pendingQuote, {
    messageId: input.messageId,
    role: "assistant",
    text: input.body,
  })

  function captureQuoteSelection() {
    if (!input.onQuoteSelection) return
    const selection = typeof window === "undefined" ? null : window.getSelection()
    const selectedText = selection ? selection.toString() : ""
    if (!selectedText.trim()) {
      setPendingQuote(null)
      return
    }
    const offsets = resolveStudioComposerQuoteSelectionOffsets(input.body, selectedText, {
      hintIndex: selection?.anchorOffset,
    })
    if (!offsets) {
      // Fail-closed: text we cannot locate in the source body would produce a
      // quote that re-validates against the wrong characters.
      setPendingQuote(null)
      return
    }
    const built = buildStudioComposerQuoteReference(
      { messageId: input.messageId, role: "assistant", text: input.body },
      offsets,
    )
    setPendingQuote(built.ok ? built.reference : null)
  }
  // Render every received snapshot immediately. React may coalesce expensive
  // markdown work under input pressure, but there is no artificial reveal queue.
  const streamedBody = useCodevalancheStudioSmoothStreamedText({
    text: input.body,
    isStreaming: input.isStreaming,
    resetKey: input.messageId,
  })
  const deferredBody = useDeferredValue(streamedBody)
  // A terminal message bypasses BOTH the cadence and the deferral in the same
  // render it arrives. useDeferredValue can hand back the previous render's
  // value for one pass, which would show a completed or failed message with its
  // last few characters still missing — so the terminal path never reads it.
  //
  // While streaming, the deferred value is still only usable if it is a prefix
  // of the current body: that value belongs to whatever body was rendered when
  // it was captured, which is a different message if this slot was reused.
  const safeBody = input.isStreaming
    ? (input.body.startsWith(deferredBody) ? deferredBody : streamedBody)
    : input.body
  const displayBody = useMemo(
    () => projectAssistantMessageBodyForDisplay(safeBody, {
      streaming: input.isStreaming,
      hasRuntimeGeneratedNormalSuccessReceipt: input.hasRuntimeGeneratedNormalSuccessReceipt,
      runtimeWrittenTranscript: input.runtimeWrittenTranscript,
      writtenAt: input.writtenAt,
    }),
    [safeBody, input.hasRuntimeGeneratedNormalSuccessReceipt, input.isStreaming, input.runtimeWrittenTranscript, input.writtenAt],
  )
  const serializedDocumentLanguage = useMemo(
    () => resolveFinishedAssistantSerializedDocumentLanguage({
      body: displayBody,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      streaming: input.isStreaming,
    }),
    [displayBody, input.workspaceId, input.conversationId, input.messageId, input.isStreaming],
  )
  // The prose plugin runs in ReactMarkdown's existing parse, after its syntax
  // plugins. The original body reaches that parser and every code-copy node.
  const proseOptions = useMemo(() => ({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    runtimeWrittenTranscript: input.runtimeWrittenTranscript,
  }), [input.workspaceId, input.conversationId, input.runtimeWrittenTranscript])
  // Where a workspace-relative link in this body opens. Read by `AssistantLink`
  // through context because the markdown component map is module-level, and
  // memoised so the provider does not invalidate every consumer per render.
  const linkRoute = useMemo<AssistantLinkRoute>(
    () => ({ workspaceId: input.workspaceId, conversationId: input.conversationId, workspaceRoot: input.workspaceRoot, messageId: input.messageId }),
    [input.workspaceId, input.conversationId, input.workspaceRoot, input.messageId],
  )
  const [remarkPlugins, setRemarkPlugins] = useState<StudioRemarkPlugins>(cachedGfmRemarkPlugins ?? NO_REMARK_PLUGINS)
  useEffect(() => {
    if (cachedGfmRemarkPlugins) return
    let active = true
    void import("remark-gfm").then((mod) => {
      cachedGfmRemarkPlugins = [mod.default]
      if (active) {
        setRemarkPlugins(cachedGfmRemarkPlugins)
      }
    })
    return () => {
      active = false
    }
  }, [])
  if (input.isStreaming && input.body.trim().length === 0) return null
  // Same silence while the buffer has content but the reveal has not produced a
  // character yet, so the cadence cannot flash an empty bubble.
  if (input.isStreaming && safeBody.trim().length === 0) return null

  return (
    <CodevalancheStudioAssistantMessageSurface
      aria-live="polite"
      aria-busy={Boolean(input.isStreaming)}
      onMouseUp={input.onQuoteSelection ? captureQuoteSelection : undefined}
      onKeyUp={input.onQuoteSelection ? captureQuoteSelection : undefined}
    >
      {!input.isStreaming ? <ChatMessageStatusRow presentation={input.statusPresentation} /> : null}
      {serializedDocumentLanguage ? (
        <pre
          dir="ltr"
          className="max-w-full overflow-x-auto whitespace-pre rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-3 font-mono text-platform-caption leading-[1.5] text-foreground"
          data-testid="studio-assistant-serialized-document"
          data-language={serializedDocumentLanguage}
        >
          <code>{displayBody}</code>
        </pre>
      ) : (
        <AssistantLinkRouteContext.Provider value={linkRoute}>
          {/* Maintainer, 5 Dec 2026: an answer is its words, like Claude Code and Codex -- no Full/Summary toggle, no Export menu. */}
          <AssistantMarkdown markdown={displayBody} remarkPlugins={remarkPlugins} proseOptions={proseOptions} streaming={Boolean(input.isStreaming)}
            anchorPrefix={`cv-${input.messageId.replace(/[^\w-]/gu, "")}-`} />
        </AssistantLinkRouteContext.Provider>
      )}
      {input.onQuoteSelection && pendingQuote && pendingQuoteIsAccurate ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="studio-assistant-quote-selection"
          onClick={() => {
            input.onQuoteSelection?.(pendingQuote)
            setPendingQuote(null)
          }}
          className="mt-2 inline-flex h-6 items-center gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-medium text-[var(--codevalanche-neutral-600)] shadow-sm transition ui-hover-surface"
          title={studioT("studio.message.quoteSelectionTitle")}
        >
          <Quote className="size-[var(--cv-icon)]" />
          {studioT("studio.message.quoteSelection")}
        </Button>
      ) : null}
    </CodevalancheStudioAssistantMessageSurface>
  )
}

/** The workspace and conversation a transcript's file links open in. */
export type AssistantLinkRoute = {
  workspaceId: string
  conversationId: string | null
  workspaceRoot?: string | null
  /** The message the link is in: a film or sound it plays is remembered per message (COR-M2). */
  messageId?: string
}

/**
 * `null` outside a message body. A link rendered with no route cannot open a
 * workspace file, and says so by refusing to navigate rather than by guessing.
 */
const AssistantLinkRouteContext = createContext<AssistantLinkRoute | null>(null)

/**
 * The workspace path an assistant href names, or `null` when it names
 * something else.
 *
 * THE DEFECT THIS EXISTS FOR. The markdown pre-pass rewrites the paths it
 * recognises into `/studio?…&path=` routes, and anything it did not recognise
 * — an extension outside its list, a reference-style link, a title in the
 * parentheses — reached the renderer as a bare relative href. Rendered as a
 * plain `<a>`, that resolves against the Studio's own URL, and in the desktop
 * shell the click navigates the ONE window that holds the whole application:
 * Studio hard-reloads mid-run, React cleanup never runs, and a native browser
 * tab (a child webview, not a DOM node) is left frozen on screen. A relative
 * href therefore never reaches an `<a>` again; it is a workspace path or it
 * is nothing.
 *
 * Absolute hrefs are not this function's business: `/`-rooted ones are
 * in-app routes, anything with a scheme (`https:`, `mailto:`, a Windows drive
 * letter) is not a workspace-relative path, and `//host` is not either. A
 * same-document `#fragment` stays a fragment.
 */
export function resolveAssistantWorkspaceLinkPath(href: string | undefined): string | null {
  if (!href) return null
  const trimmed = href.trim()
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("#")) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
  const withoutAnchor = trimmed
    .replace(/[?#].*$/, "")
    .replace(/(?::\d+){1,2}$/, "")
    .replace(/^(?:\.\/)+/, "")
  return withoutAnchor.length > 0 ? withoutAnchor : null
}

const STUDIO_ASSISTANT_MARKDOWN_COMPONENTS = createCodevalancheStudioAssistantMarkdownComponents({
  AssistantLink,
  AssistantMarkdownImage,
  AssistantCompareBlock,
  AssistantCodeBlock,
})

/**
 * The markdown parse, behind a memo boundary.
 *
 * `ReactMarkdown` parses its `children` on every render it is given, and the
 * transcript re-renders for reasons that have nothing to do with any message's
 * text: a run event arriving for another conversation, the composer, a status
 * tick. Every one of those re-parsed the ENTIRE transcript -- measured on this
 * worktree, 2026-09-06: 13 rendered rows x 120 unrelated parent renders = 1560
 * parses of markdown that had not changed, and 732 of the 825 parses during one
 * message's stream belonged to the twelve messages that were already finished.
 *
 * The memo takes only values that are stable while the text is: the original
 * display string, the syntax-plugin array, and memoized prose options. The
 * components map is closed over rather than passed, so it cannot be the thing
 * that breaks the comparison. The prose transformer runs inside this same
 * parse; it does not run again for unrelated parent updates.
 */
const AssistantMarkdown = memo(function AssistantMarkdown({
  markdown,
  remarkPlugins,
  proseOptions,
  streaming,
  anchorPrefix,
}: {
  markdown: string
  remarkPlugins: StudioRemarkPlugins
  proseOptions: Parameters<typeof remarkCodevalancheAssistantProse>[0]
  streaming: boolean
  /** Makes heading and footnote ids unique to this message. */
  anchorPrefix: string
}) {
  const { translator } = useCodevalancheStudioLocalization()
  // Math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) loads its parser and KaTeX only
  // when an answer has some; until then the text renders as it was written.
  const math = useMemo(() => prepareCodevalancheAssistantMath(markdown), [markdown])
  const mathPlugins = useCodevalancheAssistantMathPlugins(math.hasMath)
  const withMath = math.hasMath && mathPlugins !== null
  // Not the text nor the fence flag: `AssistantMarkdownPiece` adds both.
  const prosePlugins = useMemo<StudioRemarkPlugins>(() => [
    ...(remarkPlugins ?? []),
    ...(withMath ? mathPlugins.remark : []),
    [remarkCodevalancheAssistantStructure, { anchorPrefix }],
    [remarkCodevalancheAssistantProse, proseOptions],
  ], [remarkPlugins, withMath, mathPlugins, anchorPrefix, proseOptions])
  const rehypePlugins = useMemo<StudioRemarkPlugins>(() => [
    [rehypeCodevalancheAssistantFootnoteLabel, { anchorPrefix }],
    ...(withMath ? mathPlugins.rehype : []),
  ], [anchorPrefix, withMath, mathPlugins])
  const remarkRehypeOptions = useMemo(() => ({
    clobberPrefix: anchorPrefix,
    footnoteLabel: translator.t("studio.message.footnote.label"),
    footnoteBackLabel: (referenceIndex: number) => translator.t("studio.message.footnote.back", { number: referenceIndex + 1 }),
  }), [anchorPrefix, translator.locale, translator.pseudo])
  // Opened in the render body and closed from a layout effect, which React runs
  // after this subtree has rendered AND committed. That span is the Markdown
  // parse plus its DOM -- the cost the plan asks to be split out. It contains
  // the highlighter nested in it, and the summary subtracts that back out.
  const renderStartedAt = startCodevalancheTranscriptRenderTiming()
  useLayoutEffect(() => {
    finishCodevalancheTranscriptRenderTiming("markdownRender", renderStartedAt)
  }, [renderStartedAt])
  // A new chunk re-renders only the last piece (`chatMessageMarkdownSegments.ts`);
  // math and run-written transcripts read the whole source, so they stay one.
  // Gate on `math.hasMath` (synchronous), never on async `withMath`, so loading
  // math plugins does not collapse N pieces to 1 and unmount an active <video>.
  const source = withMath ? math.markdown : markdown
  const pieces = useMemo(() => math.hasMath || proseOptions.runtimeWrittenTranscript ? [source] : splitCodevalancheAssistantMarkdownPieces(source),
    [source, math.hasMath, proseOptions.runtimeWrittenTranscript])
  // "\n": what ReactMarkdown itself puts between two top-level blocks.
  return <>{pieces.map((piece, index) => <Fragment key={index}>{index > 0 ? "\n" : null}
    <AssistantMarkdownPiece markdown={piece} prosePlugins={prosePlugins} mathSource={withMath ? markdown : null}
      streaming={streaming && index === pieces.length - 1} rehypePlugins={rehypePlugins} remarkRehypeOptions={remarkRehypeOptions} />
  </Fragment>)}</>
})

function transformAssistantMarkdownUrl(url: string, key: string) {
  return (key === "href" && (isStudioAssistantAbsoluteFileHref(url) || readCodevalancheConversationLinkHref(url) !== null || readArtifactLink(url) !== null))
    || (key === "src" && isCodevalancheStudioAssistantDataImageUrl(url)) ? url : defaultUrlTransform(url)
}

/** One piece of an answer. A fence in an earlier piece has text after it, so it is settled there. */
const AssistantMarkdownPiece = memo(function AssistantMarkdownPiece({
  markdown,
  prosePlugins,
  mathSource,
  streaming,
  rehypePlugins,
  remarkRehypeOptions,
}: {
  markdown: string
  prosePlugins: StudioRemarkPlugins
  /** The answer as written, before math was masked; only when it has math (then it is one piece). */
  mathSource: string | null
  streaming: boolean
  rehypePlugins: StudioRemarkPlugins
  remarkRehypeOptions: ComponentProps<typeof ReactMarkdown>["remarkRehypeOptions"]
}) {
  const remarkPlugins = useMemo<StudioRemarkPlugins>(() => {
    const mathRestore: StudioRemarkPlugins = mathSource !== null ? [[remarkCodevalancheAssistantMathRestore, { source: mathSource }]] : []
    return [
      ...(prosePlugins ?? []),
      [remarkCodevalancheAssistantFenceCompletion, { streaming }],
      ...(mathRestore ?? []),
    ]
  }, [prosePlugins, streaming, mathSource])
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins}
      remarkRehypeOptions={remarkRehypeOptions} components={STUDIO_ASSISTANT_MARKDOWN_COMPONENTS}
      urlTransform={transformAssistantMarkdownUrl}>
      {markdown}
    </ReactMarkdown>
  )
})

/**
 * The one link in the app that sits inside FLOWING TEXT.
 *
 * Every token — composer reference, composer attachment, skill, the
 * transcript's attachment echo — lives in a strip of its own. A link in an
 * answer shares a line box with the sentence around it, so it is text: the
 * shared prose-link presentation (`INLINE_PROSE_LINK_CLASS`, item 7) is
 * `inline`, carries no surface, border or width cap, and leaves selection to
 * the paragraph -- `captureQuoteSelection` above locates a selection inside
 * `input.body`, so a link that `select-none` skipped would silently make
 * "Quote selection" impossible for its whole paragraph. The container it
 * renders into is the markdown `p`, which nothing blockifies.
 */
function AssistantLink({ href, children, line }: { href?: string; children?: ReactNode; line?: unknown }) {
  const linkRoute = useContext(AssistantLinkRouteContext)
  const artifacts = useStudioArtifacts()
  const isAbsoluteFile = Boolean(href && isStudioAssistantAbsoluteFileHref(href))
  const isDocumentLink = isAbsoluteFile || isAssistantDocumentLink(href, children)
  // A file the answer names (a workspace path, an absolute path, the editor's
  // own route) wears the file glyph; a page keeps its host's.
  const namesFile = isDocumentLink || resolveAssistantWorkspaceLinkPath(href) !== null
    || Boolean(href && isStudioAssistantAppHref(href) && /[?&]path=/u.test(href))
  // Item 7 (owner, 7 Oct 2026): a file or page named in an answer is calm
  // link-blue text in the sentence -- no pill, no bordered badge, no
  // truncation -- with one text-sized glyph glued to its first letter (13 Oct:
  // a file's type badge, a page's globe or favicon, mail's envelope). Long
  // paths wrap like the words around them.
  const className = INLINE_PROSE_LINK_CLASS + " cv-agent-link"
  // The visible label is the whole text now; the title still carries it (and
  // the target when the two differ) for a pointer that pauses on the link.
  const linkText = extractTextFromReactNode(children).trim()
  // "src/app.ts (line 42)" when the link points into the file and its text does not say so.
  const lineNumber = namesFile ? (typeof line === "string" && /^\d+$/u.test(line) ? Number(line) : resolveAssistantLinkLine(href)) : null
  // The file a link names, for its type badge: an editor route carries it as `path=`.
  const filePath = !namesFile ? null : href && isStudioAssistantAppHref(href)
    ? (new URLSearchParams(href.split("?")[1] ?? "").get("path") ?? href)
    : (resolveAssistantWorkspaceLinkPath(href) ?? href ?? "")
  const showsLine = lineNumber !== null && !/(?:#L|:)\d+/u.test(linkText)
  const inner = (
    <>
      <InlineProseLinkContent
        icon={<CodevalancheStudioAssistantLinkGlyph href={href} label={linkText} className={INLINE_PROSE_LINK_ICON_CLASS}
          filePath={filePath} />}
        label={children}
      />
      {showsLine ? <span className="cv-agent-link-line">{studioT("studio.message.link.line", { line: lineNumber })}</span> : null}
    </>
  )
  // A conversation of this project, named by its copyable link: opens that chat (30 Oct 2026).
  const linkedConversationId = readCodevalancheConversationLinkHref(href)
  if (href && readArtifactLink(href)) return <CodevalancheStudioPageLink href={href} className={className}>{linkText === href ? undefined : children}</CodevalancheStudioPageLink>
  if (linkedConversationId !== null) {
    return linkRoute?.workspaceId
      ? <Link href={buildCodevalancheStudioFileRoute({ workspaceId: linkRoute.workspaceId, conversationId: linkedConversationId })} className={className} title={linkText || href}>{children}</Link>
      : <span className={className}>{children}</span>
  }
  const workspacePath = resolveAssistantWorkspaceLinkPath(href)
    ?? (isAbsoluteFile && href ? resolveStudioAssistantAbsoluteFilePath(href, linkRoute?.workspaceRoot) : null)
  if (workspacePath && linkRoute?.workspaceId) {
    const mediaUrl = buildProducedChatAttachmentPreviewUrl(linkRoute.workspaceId, workspacePath)
    const title = linkText || workspacePath
    if (mediaUrl && /\.(?:mp4|webm|mov|m4v)$/iu.test(workspacePath)) {
      return <CodevalancheStudioAssistantVideoFilePlayer key={mediaUrl} file={{ url: mediaUrl, host: "", fileName: workspacePath.split("/").at(-1) ?? workspacePath }} title={title}
        positionKey={codevalancheStudioMediaPositionKey({ ...linkRoute, url: mediaUrl })} />
    }
    if (mediaUrl && /\.(?:mp3|wav|ogg|m4a|flac)$/iu.test(workspacePath)) {
      return <CodevalancheStudioAssistantAudioPlayer url={mediaUrl} title={title}
        positionKey={codevalancheStudioMediaPositionKey({ ...linkRoute, url: mediaUrl })} />
    }
  }
  // Internal workspace links navigate client-side (no full Studio reload).
  const artifactPath = artifacts ? studioArtifactTarget(href, artifacts) : null
  if (artifacts && artifactPath) return <a href={href} className={className} aria-current={artifacts.activePath === artifactPath ? "true" : undefined} data-artifact-path={artifactPath} onClick={event => { event.preventDefault(); artifacts.open(artifactPath) }}>{inner}</a>
  if (href && isStudioAssistantAppHref(href)) {
    return (
      <Link href={href} className={className} title={linkText || href}>
        {inner}
      </Link>
    )
  }
  // A workspace-relative path opens in the file view the changed-files card
  // already uses, through the same client-side route. It must NEVER be an
  // `<a href>`: see `resolveAssistantWorkspaceLinkPath`.
  if (workspacePath !== null && linkRoute) {
    return (
      <Link
        href={buildCodevalancheStudioFileRoute({
          workspaceId: linkRoute.workspaceId,
          conversationId: linkRoute.conversationId,
          path: workspacePath,
          tab: "code",
        })}
        className={className}
        title={linkText || href}
      >
        {inner}
      </Link>
    )
  }
  // Without a route, keep file labels inert and preserve their keyboard order.
  if (workspacePath !== null || !href || isAbsoluteFile) {
    return (
      <a
        className={className}
        title={linkText || href || undefined}
        aria-disabled="true"
        tabIndex={workspacePath === null ? 0 : undefined}
        onClick={(event) => event.preventDefault()}
      >
        {inner}
      </a>
    )
  }
  const isExternal = Boolean(href && (/^https?:/i.test(href) || href.startsWith("//")))
  // Q14: an address opens where Settings ▸ Browser says, in the desktop app; a
  // local one (the project's preview) does anywhere the panel exists. A modified
  // click keeps the browser's own behaviour.
  const opensInBuiltInBrowser = isCodevalancheStudioLocalHttpLink(href)
    || isExternal && typeof window !== "undefined" && !!resolveCodevalancheDesktopExternalHost(window)
  // A video (a platform's, or a file) is drawn as a player, never as an anchor
  // around one: the card has its own "Open" action for the address.
  const video = resolveCodevalancheStudioVideoLink(href)
  if (video?.kind === "embed") {
    return <CodevalancheStudioAssistantVideoEmbedCard key={video.embed.embedUrl} embed={video.embed} title={linkText || href} />
  }
  if (video?.kind === "file") {
    return <CodevalancheStudioAssistantVideoFilePlayer key={video.file.url} file={video.file} title={linkText || video.file.fileName}
      positionKey={codevalancheStudioMediaPositionKey({ conversationId: linkRoute?.conversationId, messageId: linkRoute?.messageId, url: video.file.url })} />
  }
  if (isExternal && /\.(?:mp3|wav|ogg|m4a|flac)(?:[?#]|$)/iu.test(href)) {
    return <CodevalancheStudioAssistantAudioPlayer url={href} title={linkText || href}
      positionKey={codevalancheStudioMediaPositionKey({ conversationId: linkRoute?.conversationId, messageId: linkRoute?.messageId, url: href })} />
  }
  // In the desktop shell the window cannot open a new one, so an external
  // link hands its address to the system browser; anywhere else the anchor's
  // own `target="_blank"` stands.
  const openExternal = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    handleCodevalancheStudioExternalLinkClick(event, href)
  }
  return (
    <a
      href={href}
      className={className}
      title={linkText || href || undefined}
      rel={isExternal ? "noopener noreferrer" : undefined}
      target={isExternal ? "_blank" : undefined}
      onClick={isExternal ? (event) => {
        if (opensInBuiltInBrowser && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault()
          void openCodevalancheStudioLocalLink({ url: href!, workspaceId: linkRoute?.workspaceId ?? null })
          return
        }
        openExternal(event)
      } : undefined}
      onAuxClick={isExternal ? openExternal : undefined}
    >
      {inner}
    </a>
  )
}

/** An image in an answer. Which sources draw at all is the policy module's call. */
function AssistantCompareBlock({ code, children }: { code: string; children: ReactNode }) {
  const linkRoute = useContext(AssistantLinkRouteContext)
  const { translator, t } = useCodevalancheStudioLocalization()
  const title = studioConversationMediaCopy(translator.locale).compare
  const beforeLabel = t("studio.visualProof.before")
  const afterLabel = t("studio.visualProof.after")
  const workspaceId = linkRoute?.workspaceId ?? null
  const spec = useMemo(() => parseCompareBlock("compare", code, workspaceId, { title, beforeLabel, afterLabel }),
    [afterLabel, beforeLabel, code, title, workspaceId])
  return spec ? <CodevalancheStudioImageCompare spec={spec} /> : <>{children}</>
}

function AssistantMarkdownImage({ src, alt }: { src?: unknown; alt?: unknown }) {
  const linkRoute = useContext(AssistantLinkRouteContext)
  return <CodevalancheStudioAssistantMarkdownImage src={src} alt={alt} workspaceId={linkRoute?.workspaceId ?? null} />
}

// B6: sugar-high is lazy-loaded so it code-splits out of the /studio first-load
// chunk. The module-level cache means only the very first code block in a
// session can render one unhighlighted frame before the highlighter resolves.
type CodevalancheCodeHighlightFn = CodevalancheCodeHighlighter
let cachedCodeHighlightFn: CodevalancheCodeHighlightFn | null = null

function AssistantCodeBlock({ children, className }: { children: ReactNode; className?: string }) {
  const [highlightFn, setHighlightFn] = useState<CodevalancheCodeHighlightFn | null>(() => cachedCodeHighlightFn)
  const language = /(?:^|\s)language-(\S+)/u.exec(className || "")?.[1] || null
  const code = extractTextFromReactNode(children)
  // Terminal output keeps its colours on screen; the clipboard gets the text a reader sees.
  const visibleCode = hasCodevalancheAnsiEscapes(code) ? stripCodevalancheAnsiEscapes(code) : null

  useEffect(() => {
    if (cachedCodeHighlightFn) return
    let active = true
    void Promise.all([import("sugar-high"), import("sugar-high/presets")])
      .then(([mod, presets]) => {
        const highlight = createCodevalancheCodeHighlighter(mod, presets)
        cachedCodeHighlightFn = highlight
        if (active) setHighlightFn(() => highlight)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  // The highlighter HTML-escapes every token, so its markup is safe for
  // dangerouslySetInnerHTML; until it resolves we render the raw code text.
  const highlightedHtml = useMemo(
    () => (highlightFn ? measureCodevalancheTranscriptRender("highlight", () => highlightFn(code.replace(/\r\n/g, "\n"), language)) : null),
    [highlightFn, code, language],
  )
  // `whitespace-pre` is load-bearing: this element IS the block (the `pre`
  // renderer decides block vs inline), so without it every newline in a stack
  // trace collapses. A wide block scrolls inside itself and takes keyboard
  // focus for that, named for a screen reader.
  const codeClassName = "codevalanche-code-highlight cv-agent-code block overflow-auto whitespace-pre font-mono"
  const regionLabel = language ? studioT("studio.message.code.regionNamed", { language }) : studioT("studio.message.code.region")
  return (
    <CodevalancheStudioAssistantCodeFrame language={language} copyText={visibleCode ?? code}
      lineCount={code.replace(/\r?\n$/u, "").split("\n").length}>
      {highlightedHtml !== null ? (
        <code className={codeClassName} tabIndex={0} role="group" aria-label={regionLabel} dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
      ) : (
        <code className={codeClassName} tabIndex={0} role="group" aria-label={regionLabel}>{visibleCode ?? children}</code>
      )}
    </CodevalancheStudioAssistantCodeFrame>
  )
}
