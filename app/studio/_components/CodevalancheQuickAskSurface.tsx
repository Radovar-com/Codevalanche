"use client"

import { useId, useState, type KeyboardEvent, type Ref } from "react"

import { Textarea } from "@/components/ui/textarea"
import { buildCodevalancheQuickAskSendHref, CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS } from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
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

function QuickAskField({ as: Container = "div", className, fieldRef, onSubmit, onDismiss, text, setText }:
  QuickAskProps & { text: string; setText: (text: string) => void }) {
  const fieldId = useId()

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === "Escape") {
      event.preventDefault()
      onDismiss()
      return
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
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
        maxLength={CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.quickAsk.hint")}</p>
    </Container>
  )
}
