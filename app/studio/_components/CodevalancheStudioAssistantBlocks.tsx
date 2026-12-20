"use client"

import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Check, Info, Lightbulb, MessageSquareWarning, Warning, type IconComponent as LucideIcon } from "@/components/ui/icons"
import { StatusPill, type StatusTone } from "@/components/ui/status"

import type { CodevalancheStudioChatMessageStatusPresentation } from "@/app/studio/_components/chatTimelineModel"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CODEVALANCHE_ASSISTANT_ALERT_TYPES, type CodevalancheAssistantAlertType } from "./chatMessageMarkdownStructure.ts"

/**
 * The quiet blocks of an answer that are more than a tag: a GitHub alert's
 * callout, a heading that a table of contents can land on, and a task
 * list's box. Their marks come from `chatMessageMarkdownStructure.ts`; the
 * look lives in `app/studio-presentation.css` (`.cv-agent-response`).
 */

const ALERT_ICONS: Record<CodevalancheAssistantAlertType, LucideIcon> = {
  note: Info,
  tip: Lightbulb,
  important: MessageSquareWarning,
  warning: Warning,
  caution: Warning,
}

function isAlertType(value: unknown): value is CodevalancheAssistantAlertType {
  return typeof value === "string" && (CODEVALANCHE_ASSISTANT_ALERT_TYPES as readonly string[]).includes(value)
}

/**
 * A quote, or -- `> [!NOTE]` and its four siblings -- a calm card titled in
 * the reader's language, with the type's colour on its icon.
 */
export function AssistantCallout({ alert, children }: { alert?: unknown; children?: ReactNode }) {
  if (!isAlertType(alert)) {
    return <blockquote dir="auto" className="cv-agent-quote">{children}</blockquote>
  }
  const Icon = ALERT_ICONS[alert]
  return (
    <blockquote dir="auto" className="cv-agent-quote" data-cv-alert={alert}>
      <p className="cv-agent-alert-title">
        <Icon aria-hidden="true" />
        {studioT(`studio.message.alert.${alert}`)}
      </p>
      {children}
    </blockquote>
  )
}

type HeadingTag = "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
type HeadingProps = { children?: ReactNode; id?: string; className?: string; "data-cv-anchor"?: string }

/**
 * A heading at its own level. `id` is unique to the message; `data-cv-anchor`
 * is the plain slug a table of contents in the same answer links to. The
 * footnotes' label keeps the visually-hidden class it arrives with.
 */
export function assistantHeading(Tag: HeadingTag) {
  function AssistantHeading(props: HeadingProps) {
    return (
      <Tag dir="auto" id={props.id} data-cv-anchor={props["data-cv-anchor"]} className={props.className}>
        {props.children}
      </Tag>
    )
  }
  AssistantHeading.displayName = `AssistantHeading(${Tag})`
  return AssistantHeading
}

/**
 * A task list's box: read-only and neutral -- a gray outline, filled with
 * the text colour and a tick when done. Drawn rather than native, because the
 * platform's box has no contrast on a dark surface; the item's text says what
 * it is, so the box itself is decoration.
 */
export function AssistantTaskCheckbox({ checked }: { checked: boolean }) {
  // The mark sits in a slot one text line tall, so it is centred on the first line at any text size.
  return (
    <span aria-hidden="true" className="inline-flex h-[1lh] shrink-0 items-center">
      <span
        data-task-checked={checked ? "true" : "false"}
        className={checked
          ? "inline-flex size-[var(--cv-icon)] shrink-0 items-center justify-center rounded-full border border-[var(--cv-fg-secondary)] bg-[var(--cv-fg-secondary)] text-[var(--cv-surface)]"
          : "inline-flex size-[var(--cv-icon)] shrink-0 items-center justify-center rounded-full border border-[var(--cv-border-strong)] bg-transparent"}
      >
        {checked ? <Check data-glyph="" className="size-[calc(var(--cv-icon)*0.625)]" /> : null}
      </span>
    </span>
  )
}

export function UserMessageAttachmentImageCard(input: {
  fileName: string
  previewUrl: string
  title: string
  className: string
  onPreview?: () => void
  onError: () => void
}) {
  if (input.onPreview) {
    return (
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        onClick={input.onPreview}
        className={input.className}
        title={input.title}
        aria-label={studioT("studio.message.attachmentPreview", { name: input.fileName })}
      >
        <img
          src={input.previewUrl}
          alt={input.fileName}
          onError={input.onError}
          className="h-full w-full object-cover"
        />
      </Button>
    )
  }

  return (
    <a
      href={input.previewUrl}
      target="_blank"
      rel="noreferrer"
      className={input.className}
      title={input.title}
      aria-label={studioT("studio.message.attachmentOpen", { name: input.fileName })}
    >
      <img
        src={input.previewUrl}
        alt={input.fileName}
        onError={input.onError}
        className="h-full w-full object-cover"
      />
    </a>
  )
}

export function ChatMessageStatusRow({ presentation }: { presentation: CodevalancheStudioChatMessageStatusPresentation }) {
  if (!presentation.status || presentation.status === "done") return null
  return (
    <div className="mb-1 flex h-[1lh] items-center">
      <ChatMessageStatusPill presentation={presentation} />
    </div>
  )
}

const STATUS_PILL_TONE: Record<NonNullable<CodevalancheStudioChatMessageStatusPresentation["status"]>, StatusTone> = {
  thinking: "neutral",
  responding: "neutral",
  running_tool: "neutral",
  awaiting_approval: "warning",
  done: "success",
  error: "danger",
}

/** The message's state, in the library's one pill (the same pill a tab or a card shows). */
function ChatMessageStatusPill({ presentation }: { presentation: CodevalancheStudioChatMessageStatusPresentation }) {
  if (!presentation.status) return null
  return (
    <StatusPill
      tone={STATUS_PILL_TONE[presentation.status]}
      title={presentation.description}
      data-testid={`studio-chat-state-${presentation.status}`}
    >
      {presentation.label}
    </StatusPill>
  )
}
