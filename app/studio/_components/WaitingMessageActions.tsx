"use client"

import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { formatStudioChatPromptForDisplay } from "./previewAnnotationDisplay"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioQueuedPrompt } from "./codevalancheStudioChatPanelShared"
import type { WaitingMessageChange } from "./containers/agentChatQueueClientModel"

type Draft = { text: string; suffix: string; revision: number }

export function WaitingMessageActions({ row, change, warn }: {
  row: CodevalancheStudioQueuedPrompt
  change: (command: WaitingMessageChange) => Promise<boolean>
  warn: () => void
}) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const { queueRowId: rowId, queueRowRevision: revision } = row
  if (!rowId || !revision) return null

  const stale = draft && (!row.queueEditing || revision !== draft.revision)
  const act = async (kind: WaitingMessageChange["kind"]) => {
    if (pending.current || stale) return
    pending.current = true
    setBusy(true)
    try {
      const target = { rowId, expectedRowRevision: revision }
      const confirmed = await change(kind === "save_edit"
        ? { ...target, kind, payload: draft!.text.trim() + draft!.suffix }
        : { ...target, kind })
      if (!confirmed) return warn()
      if (kind === "begin_edit") {
        const shown = row.displayBody ?? row.body
        const message = formatStudioChatPromptForDisplay(shown)
        const text = shown.startsWith(message) ? message : shown
        setDraft({ text, suffix: shown.slice(text.length), revision: revision + 1 })
      } else {
        setDraft(null)
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const action = (label: string, press: () => void) => (
    <Button variant="native" size="unstyled" type="button" className="ui-hover-surface [--cv-surface-hover:transparent] underline underline-offset-2" onClick={press}>
      {label}
    </Button>
  )
  return <>
    {row.queueEditing ? <span>{studioT("studio.queue.editing")}</span> : null}
    {draft ? (
      <Textarea autoFocus aria-label={studioT("studio.midRun.edit")} className="my-1 basis-full text-start"
        readOnly={busy || Boolean(stale)} value={draft.text}
        onKeyDown={event => event.stopPropagation()}
        onChange={event => setDraft({ ...draft, text: event.target.value })} />
    ) : null}
    {busy ? <span>{studioT("studio.remaining.checking")}</span> : stale ? <>
      <span role="alert">{studioT("studio.queue.changeUnconfirmed")}</span>
      {action(studioT("studio.core.cancel"), () => setDraft(null))}
    </> : draft ? <>
      {draft.text.trim() ? action(studioT("studio.core.save"), () => void act("save_edit")) : null}
      {action(studioT("studio.core.cancel"), () => void act("cancel_edit"))}
    </> : <>
      {action(studioT("studio.midRun.edit"), () => void act("begin_edit"))}
      {action(studioT("studio.queue.withdraw"), () => void act("remove"))}
    </>}
  </>
}
