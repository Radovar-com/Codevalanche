"use client"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Textarea } from "@/components/ui/textarea"
import { X } from "@/components/ui/icons"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { limitTypedScalars } from "../../../lib/limitUnicodeScalars.ts"
import { PAGE_COMMENT_MAX_LENGTH } from "@/lib/desktop/codevalanchePageCommentTurn.ts"
import type { PagePick } from "@/lib/desktop/codevalanchePageFrameMessages"

export function CodevalancheStudioPageCommentComposer({ pick, lost, agent, text, canSend, composeOnly, busy, setText, cancel, add, children }: {
  /** The place the draft is about is not on the version now on screen. */
  lost?: boolean
  /** The thread whose agent receives it, when its name is known. */
  agent?: string | null
  pick?: PagePick; children?: ReactNode; text: string; canSend: boolean; composeOnly: boolean; busy: boolean
  setText: (text: string) => void; cancel?: () => void; add: (send: boolean) => void
}) {
  const box = useRef<HTMLTextAreaElement>(null)
  const [recipient, setRecipient] = useState<"page" | "agent">("page")
  const send = recipient === "agent"
  const [mentionAt, setMentionAt] = useState<{ start: number; end: number } | null>(null)
  const restoreCaret = useRef<number | null>(null)
  // Restore before the next input can change the selection.
  useLayoutEffect(() => {
    const caret = restoreCaret.current
    if (caret === null) return
    restoreCaret.current = null
    box.current?.focus()
    box.current?.setSelectionRange(caret, caret)
  }, [text])
  const agentMention = t("studio.artifacts.mentionAgent")
  const label = [t(composeOnly ? "studio.artifacts.agentDraft" : "studio.artifacts.sendToAgent"), agent].filter(Boolean).join(" · ")
  const target = pick?.html.startsWith("<!--cv-region ")
    ? t("studio.artifacts.area") + " · " + pick.rect.width + " × " + pick.rect.height : pick?.quote ?? pick?.elementText
  const placeholder = t(pick ? "studio.artifacts.commentPlaceholder" : "studio.artifacts.reply")
  function submit() {
    if (busy || !text.trim()) return
    add(canSend && send)
  }
  function mention() {
    if (mentionAt === null) return
    const { start, end } = mentionAt
    restoreCaret.current = start
    setText(text.slice(0, start) + text.slice(end))
    setRecipient("agent")
    setMentionAt(null)
  }
  return <div data-testid={pick ? "page-comment-box" : "page-reply-box"} className={pick ? "flex flex-col gap-2 p-3 text-platform-caption" : "flex flex-col gap-2 text-platform-caption"}>
    {pick && <div className="flex items-center justify-between gap-2">
      <span className="truncate font-medium text-[var(--ui-text-muted)]" title={target || undefined}>{target || t("studio.artifacts.comment")}</span>
      <Button variant="unstyled" size="unstyled" className="ui-hover-surface grid size-6 shrink-0 place-items-center rounded-cv-control text-[var(--ui-text-muted)]" aria-label={t("studio.core.cancel")} onClick={cancel}><X className="size-4" /></Button>
    </div>}
    {lost && <p role="status" className="text-[var(--ui-text-muted)]">{t("studio.artifacts.commentsLost")}</p>}
    <div className="flex items-center gap-1">
      <Textarea ref={box} autoFocus={!!pick} readOnly={busy} onPointerDown={() => setMentionAt(null)} aria-label={placeholder} placeholder={placeholder}
        rows={pick ? 2 : 1} className={pick ? "max-h-40 min-h-14 resize-none text-platform-body [field-sizing:content]" : "max-h-32 min-h-9 resize-none [field-sizing:content]"}
        value={text} onChange={event => {
          const value = limitTypedScalars(event.target, PAGE_COMMENT_MAX_LENGTH)
          const { selectionStart } = event.target
          setText(value)
          const match = /(?:^|\s)(@[\p{L}\p{M}]*)$/iu.exec(value.slice(0, selectionStart))
          const prefix = match?.[1].normalize().toLowerCase()
          const matchesAgent = prefix && (agentMention.normalize().toLowerCase().startsWith(prefix) || "@agent".startsWith(prefix))
          setMentionAt(canSend && match && matchesAgent ? { start: selectionStart - match[1].length, end: selectionStart } : null)
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (mentionAt !== null && canSend && (event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
            event.preventDefault(); mention(); return
          }
          if (["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","Escape"].includes(event.key)) setMentionAt(null)
          if (!busy && event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit() }
        }}/>
      {children}
    </div>
    {!busy && canSend && mentionAt !== null && <Button data-testid="page-mention-agent" variant="unstyled" size="unstyled"
      className="flex items-center gap-2 rounded-cv-control bg-[var(--ui-bg-muted)] p-2 text-start" onPointerDown={event => event.preventDefault()} onClick={mention}>
      <strong dir="auto">{agentMention}</strong><span className="text-[var(--ui-text-muted)]">{label}</span>
    </Button>}
    {busy ? <span role="status" className="text-[var(--ui-text-muted)]">{t("studio.artifacts.loading")}</span> : (pick || text.trim() || send) && <div className="flex flex-wrap items-center justify-between gap-2">
      {canSend && <label title={t("studio.artifacts.mentionHint")} className="flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 text-[var(--ui-text-muted)]">
        <Checkbox checked={send} onChange={event => setRecipient(event.target.checked ? "agent" : "page")} aria-label={label} data-testid="page-send-on-add" />
        <span aria-hidden className="font-semibold text-[var(--ui-brand-accent)]">@</span><span className="truncate" title={agent ?? undefined}>{label}</span>
      </label>}
      {text.trim() && <Button variant="unstyled" size="unstyled" onClick={submit}
        className="ms-auto h-7 rounded-cv-panel bg-[var(--ui-text-primary)] px-2.5 font-medium text-[var(--ui-bg-surface)] hover:opacity-85">
        {t(pick ? "studio.artifacts.addComment" : "studio.artifacts.reply")}
      </Button>}
    </div>}
  </div>
}
