"use client"
import { useMemo, useRef, type ClipboardEvent, type FormEvent, type RefObject } from "react"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"
import { ShieldAlert } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { hasComposerSecret, removeComposerSecrets } from "./composerSecretText.ts"

type Composer = Pick<CodevalancheStudioChatPanelProps, "agentPrompt" | "chatInputRef" | "onChangeAgentPrompt" | "onComposerValidationError">

function sensitivePaste(event: ClipboardEvent<HTMLFormElement>) {
  return hasComposerSecret(event.clipboardData.getData("text/plain"))
}

export function useComposerSecretWarning(input: Composer, form: RefObject<HTMLFormElement | null>) {
  const present = useMemo(() => hasComposerSecret(input.agentPrompt), [input.agentPrompt])
  const approving = useRef<HTMLFormElement | null>(null)
  function guard(event: FormEvent<HTMLFormElement>) {
    const confirmed = approving.current === event.currentTarget
    approving.current = null
    try {
      const current = input.chatInputRef.current?.value ?? input.agentPrompt
      if ((confirmed && current === input.agentPrompt) || !hasComposerSecret(current)) return
      event.preventDefault()
      event.stopPropagation()
      if (current !== input.agentPrompt) input.onChangeAgentPrompt(current)
    } catch {
      event.preventDefault()
      event.stopPropagation()
      input.onComposerValidationError(studioT("studio.componentCopy.routeFailed"))
    }
  }
  function remove() {
    const field = input.chatInputRef.current
    if (!field || field.disabled || field.readOnly) return
    const next = removeComposerSecrets(field.value)
    field.value = next
    input.onChangeAgentPrompt(next)
    field.focus()
  }
  function send() {
    const element = form.current, field = input.chatInputRef.current
    if (!element || !field || field.form !== element || field.disabled || field.readOnly || field.value !== input.agentPrompt) return
    // requestSubmit dispatches synchronously. A blocked or invalid submission
    // must not grant approval to a future click, a different draft or a retry.
    approving.current = element
    try { element.requestSubmit() } finally { approving.current = null }
  }
  const notice = present ? <SecretWarning remove={remove} send={send} column /> : null
  return { notice, guard, sensitivePaste }
}

export function SecretWarning({ remove, send, disabled, busy, column, testId = "secret-warning" }: {
  remove: () => void; send: () => void; disabled?: boolean; busy?: boolean; column?: boolean; testId?: string
}) {
  return <div data-testid={testId} role="alert"
    className={`${column ? CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS : "w-full"} mb-2 flex min-w-0 flex-wrap items-center justify-end gap-2 rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption`}>
    <span dir="auto" className="me-auto flex items-center gap-2 font-semibold">
      <ShieldAlert className="size-[var(--cv-icon)] shrink-0" aria-hidden />
      {studioT("studio.composer.secretWarning")}
    </span>
    <div className="flex items-center gap-2">
      <Button data-testid="secret-remove" type="button" size="sm" disabled={busy} onClick={remove}>{studioT("studio.composer.secretRemove")}</Button>
      <Button data-testid="secret-send" type="button" size="sm" variant="outline" disabled={disabled || busy} onClick={send}>{studioT("studio.composer.secretSend")}</Button>
    </div>
  </div>
}
