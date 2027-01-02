"use client"
import { SecretWarning } from "./useComposerSecretWarning"
import { hasComposerSecret, removeComposerSecrets } from "./composerSecretText"

import { createContext, useContext, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Pencil } from "@/components/ui/icons"
import { Textarea } from "@/components/ui/textarea"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatMessageBody"
import { sentEditFiles, type SentEditCut, type SentEditTurn } from "./containers/sentMessageEdit"

type SentEditMode = "retry" | "branch"
type EditServices = {
  cuts: Map<string, SentEditCut>
  selection: string
  available: (cut: SentEditCut, signal: AbortSignal) => Promise<SentEditMode | null>
  changes: (cut: SentEditCut, signal: AbortSignal) => Promise<SentEditTurn[]>
  send: (cut: SentEditCut, body: string, files: NonNullable<ReturnType<typeof sentEditFiles>>, turns: SentEditTurn[], mode: SentEditMode) => Promise<boolean>
}

export const SentEditContext = createContext<EditServices | null>(null)

/** Check the preceding answer only for a message that the person points at
 * or tabs to. Never read every full run when a long conversation opens. */
export function useSentMessageEdit(id: string | null, body: string, files: CodevalancheStudioChatMessageAttachment[]) {
  const services = useContext(SentEditContext)
  const cut = id && services ? services.cuts.get(id) : null
  const key = cut && services ? JSON.stringify([services.selection, cut.scope.workspaceId, cut.scope.conversationId, id, cut.previous?.id, cut.retryCandidate]) : null
  const [wanted, setWanted] = useState<string | null>(null)
  const [verified, setVerified] = useState<{key:string; mode:SentEditMode} | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const check = !!(cut?.previous || cut?.retryCandidate)
  // Only the last message can be one the agent never got: that one is checked at once, to offer Retry.
  const asked = cut?.retryCandidate ? key : wanted
  const inspect = key && check && asked !== key ? () => setWanted(key) : undefined
  useEffect(() => {
    if (!key || asked !== key || verified?.key === key || !check || !cut || !services) return
    const controller = new AbortController()
    void services.available(cut, controller.signal).then(mode => {
      if (!controller.signal.aborted && mode) setVerified({key, mode})
    }).catch(() => { if (!controller.signal.aborted) setWanted(null) })
    return () => controller.abort()
  }, [key, asked, verified, services, cut, check])
  const attachments = cut && sentEditFiles(files, cut.scope.workspaceId)
  const mode = !check ? "branch" : verified?.key === key ? verified.mode : null
  const allowed = !!(key && services && cut && attachments && mode)
  const open = !!(key && editing === key)
  return {
    inspect,
    // Words that look like a key go through Edit, which warns first.
    retry: allowed && !open && mode === "retry" && !hasComposerSecret(body)
      ? <RetrySentMessage key={key} send={() => services.send(cut, body, attachments, [], mode)} /> : null,
    action: allowed && !open ? <Button ref={button} variant="ghost" size="icon-xs" type="button" className="text-[var(--cv-fg-muted)]"
      aria-label={t("studio.remaining.edit")} title={t("studio.remaining.edit")} onClick={() => setEditing(key)}>
      <Pencil aria-hidden className="size-[var(--cv-space-3)]" />
    </Button> : null,
    editor: allowed && open ? <SentMessageEditor key={key} initial={body} cut={cut} services={services} files={attachments} mode={mode}
      cancel={() => { setEditing(null); requestAnimationFrame(() => button.current?.focus()) }} /> : null,
  }
}

/** Sends the same message again, once: a second press finds it on its way. */
function RetrySentMessage({ send }: { send: () => Promise<boolean> }) {
  const [state, setState] = useState<"idle" | "sent" | "failed">("idle")
  const sending = useRef(false)
  async function retry() {
    if (sending.current) return
    sending.current = true
    setState("sent")
    function failed() {
      sending.current = false
      setState("failed")
    }
    try {
      if (!await send()) failed()
    } catch {
      failed()
    }
  }
  return <div className="mt-[var(--cv-space-2)] flex flex-wrap items-center justify-end gap-[var(--cv-space-2)]">
    {state === "failed" ? <p role="alert" className="text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.failure.actionFailed")}</p> : null}
    <Button type="button" variant="outline" size="sm" data-testid="sent-message-retry" disabled={state === "sent"} onClick={() => void retry()}>
      {t("studio.core.retry")}
    </Button>
  </div>
}

function SentMessageEditor({ initial, cut, services, files, cancel, mode }: {
  mode: SentEditMode
  initial: string; cut: SentEditCut; services: EditServices; files: NonNullable<ReturnType<typeof sentEditFiles>>; cancel: () => void
}) {
  const [text, setText] = useState(initial)
  const [filePolicy, setFilePolicy] = useState<"keep" | "undo">("keep")
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle")
  const [changes, setChanges] = useState<SentEditTurn[] | null>(mode === "retry" ? [] : null)
  const sending = useRef(false)
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { area.current?.focus() }, [])
  useEffect(() => {
    if (mode === "retry") return
    const controller = new AbortController()
    void services.changes(cut, controller.signal).then(result => {
      if (!controller.signal.aborted) setChanges(result)
    }).catch(() => { if (!controller.signal.aborted) setState("failed") })
    return () => controller.abort()
  }, [services, cut, mode])
  const busy = state === "sending"
  const disabled = busy || !text.trim() || !changes
  const sensitive = hasComposerSecret(text)
  async function submit(confirmed = false) {
    if (sending.current || disabled || (sensitive && !confirmed)) return
    const actual = area.current?.value
    if (actual !== text) {
      if (actual !== undefined) setText(actual)
      return
    }
    // A branch opens another conversation. The words stay here while unfinished work asks its question.
    if (mode === "branch" && !mayLeaveStudioConversation()) return
    sending.current = true
    setState("sending")
    const sent = await services.send(cut, text, files, filePolicy === "undo" ? changes : [], mode).catch(() => false)
    sending.current = false
    if (sent) cancel()
    else setState("failed")
  }
  return <div className="ms-auto w-xl max-w-full" data-testid="sent-message-editor"
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        if (!sending.current) cancel()
      }
    }}>
    <div className="rounded-[var(--cv-chat-radius)] bg-[var(--cv-chat-surface)] px-[var(--cv-chat-card-pad-x)] py-2 focus-within:ring-1 focus-within:ring-[var(--cv-border-strong)]">
      {sensitive ? <SecretWarning testId="sent-edit-secret-warning" busy={busy} disabled={disabled}
        remove={() => {
          setText(removeComposerSecrets(area.current?.value ?? text))
          area.current?.focus()
        }} send={() => void submit(true)} /> : null}
      <Textarea ref={area} variant="bare" dir="auto" rows={1} className="block min-h-6 max-h-64 w-full resize-none" value={text} readOnly={busy}
        aria-label={t("studio.remaining.edit")} onChange={event => setText(event.target.value)} />
      {state === "failed" ? <p role="alert" className="text-sm">{t("studio.sentEdit.failed")}</p> : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--cv-border-subtle)] pt-2">
        {changes?.length ? <label className="me-auto flex items-center gap-2 text-sm">
          <Checkbox checked={filePolicy === "undo"} disabled={busy} onChange={event => setFilePolicy(event.target.checked ? "undo" : "keep")} />
          {t("studio.sentEdit.undo")}
        </label> : null}
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={cancel} disabled={busy}>{t("studio.core.cancel")}</Button>
          <Button type="button" size="sm" disabled={disabled || sensitive} onClick={() => void submit()}>
            {t("studio.sentEdit.send")}
          </Button>
        </div>
      </div>
    </div>
    {mode === "branch" ? <p dir="auto" className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.sentEdit.preserved")}</p> : null}
  </div>
}
