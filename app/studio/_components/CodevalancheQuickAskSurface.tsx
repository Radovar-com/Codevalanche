"use client"

import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from "react"

import { Textarea } from "@/components/ui/textarea"
import { buildCodevalancheQuickAskSendHref, CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS, quickAskDraftFits } from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { isCodevalancheKeyboardCompositionActive } from "@/lib/ui/keyboard-surface-context.ts"
import { cn } from "@/lib/utils"

import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"

type QuickAskProps = {
  as?: "div" | "main"
  className?: string
  fieldRef?: Ref<HTMLTextAreaElement>
  onSubmit: (text: string, href: string) => void
  onDismiss: () => void
}

export function CodevalancheQuickAskSurface(props: QuickAskProps) {
  // The text belongs to this window, above the replaceable field. A retry
  // must neither clear it nor repeat Enter, even if the last edit failed.
  const [text, setText] = useState("")
  return (
    <CodevalancheStudioPanelBoundary name="quick-ask">
      <QuickAskField {...props} text={text} setText={setText} />
    </CodevalancheStudioPanelBoundary>
  )
}

type ComposedDraft = Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd" | "selectionDirection" | "scrollTop">

function insertedDraft(field: ComposedDraft, value: string) {
  // A textarea normalizes newlines and replaces the selection.
  return field.value.slice(0, field.selectionStart) + value.replace(/\r\n?/g, "\n") + field.value.slice(field.selectionEnd)
}

/** The length of a draft over the limit, or 0. Counted in characters like the limit, so an emoji is one. */
function lengthOverLimit(draft: string) {
  if (draft.length <= CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS) return 0
  let length = 0
  for (const _ of draft) length++
  return length > CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS ? length : 0
}

function QuickAskField({ as: Container = "div", className, fieldRef, onSubmit, onDismiss, text, setText }:
  QuickAskProps & { text: string; setText: (text: string) => void }) {
  const fieldId = useId()
  const [refusedLength, setRefusedLength] = useState(0)
  const composition = useRef<ComposedDraft | null>(null)

  // Refuse an edit over the limit before it reaches the field, so the draft and
  // its selection stay as they were and the refusal can be shown.
  useLayoutEffect(() => {
    const field = document.getElementById(fieldId)
    if (!(field instanceof HTMLTextAreaElement)) return
    const beforeInput = (event: InputEvent) => {
      if (event.isComposing || !event.cancelable || event.defaultPrevented) return
      const value = event.inputType === "insertLineBreak" ? "\n"
        : event.inputType === "insertText" || event.inputType === "insertFromDrop" ? event.data : null
      if (!value) return
      const length = lengthOverLimit(insertedDraft(field, value))
      if (!length) return
      event.preventDefault()
      setRefusedLength(length)
    }
    field.addEventListener("beforeinput", beforeInput)
    return () => field.removeEventListener("beforeinput", beforeInput)
  }, [fieldId])

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isCodevalancheKeyboardCompositionActive(event)) return
    if (event.key === "Escape") {
      event.preventDefault()
      onDismiss()
      return
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      if (refusedLength) return
      const href = buildCodevalancheQuickAskSendHref(text)
      if (!href) return
      setText("")
      onSubmit(text, href)
    }
  }

  return (
    <Container className={cn("flex flex-col gap-2 overflow-hidden rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-3", className)}>
      <label htmlFor={fieldId} className="text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
        {studioT("studio.quickAsk.label")}
      </label>
      <Textarea
        id={fieldId}
        ref={fieldRef}
        data-testid="codevalanche-quick-ask-field"
        className="min-h-0 flex-1 resize-none [field-sizing:fixed]"
        placeholder={studioT("studio.quickAsk.placeholder")}
        value={text}
        aria-describedby={fieldId + "-hint"}
        onCompositionStart={({ currentTarget: field }) => {
          const { value, selectionStart, selectionEnd, selectionDirection, scrollTop } = field
          composition.current = { value, selectionStart, selectionEnd, selectionDirection, scrollTop }
        }}
        onCompositionEnd={({ currentTarget: field, data }) => {
          // The candidate can be longer than the final word. Only the commit
          // tells us what was intended.
          const original = composition.current
          composition.current = null
          if (!original || !data) return
          const length = lengthOverLimit(insertedDraft(original, data))
          if (!length) return
          field.value = original.value
          field.setSelectionRange(original.selectionStart, original.selectionEnd, original.selectionDirection)
          field.scrollTop = original.scrollTop
          setText(original.value)
          setRefusedLength(length)
        }}
        onPaste={(event) => {
          const length = lengthOverLimit(insertedDraft(event.currentTarget, event.clipboardData.getData("text/plain")))
          if (!length) return
          event.preventDefault()
          setRefusedLength(length)
        }}
        // A candidate may pass the limit while it is composed; its end decides.
        onChange={(event) => { if (composition.current || quickAskDraftFits(event.target.value)) { setRefusedLength(0); setText(event.target.value) } }}
        onKeyDown={onKeyDown}
      />
      {refusedLength ? <p id={fieldId + "-hint"} role="alert" className="text-platform-caption text-[var(--cv-danger)]">
        {studioT("studio.core.limitReached")} · <bdi dir="ltr">{refusedLength} / {studioT("studio.controls.paste.charCount", { count: CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS })}</bdi>
      </p> : <p id={fieldId + "-hint"} className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.quickAsk.hint")}</p>}
    </Container>
  )
}
