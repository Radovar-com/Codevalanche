"use client"

import { useContext, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { formatStudioChatPromptForDisplay } from "./previewAnnotationDisplay"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { UnreadMessageButtons, UnreadMessageContext } from "./UnreadMessageActions"
import type { CodevalancheStudioQueuedPrompt } from "./codevalancheStudioChatPanelShared"
import type { WaitingMessageChange } from "./containers/agentChatQueueClientModel"
import { STUDIO_UI_STATE_MAX_DRAFT_BODY_CHARS } from "../../../lib/codevalanche/studio/studioUiStateDocument"
import { editorIdentity, editPlace, forgetEdit, keepEdit, moveEdit, resumeEdit, confirmedAtReservation, chooseEdit,
  type ConfirmedEdit, type EditPlace, type WaitingEditOwner } from "./containers/waitingEditDraft"

type Draft = { text: string; suffix: string; revision: number; place: EditPlace | null; dirty: boolean; conflict?: ConfirmedEdit }

export function WaitingMessageActions({ row, change, warn, owner }: {
  owner?: WaitingEditOwner
  row: CodevalancheStudioQueuedPrompt
  change: (command: WaitingMessageChange) => Promise<boolean>
  warn: () => void
}) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [rejectedLength, setRejectedLength] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const { queueRowId: rowId, queueRowRevision: revision } = row
  const mounted = useRef(false)
  const unread = useContext(UnreadMessageContext)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (!rowId || !revision) return null

  // A held message has Delete in its menu.
  const held = row.queueDelivery?.state === "paused" || row.queueDelivery?.state === "failed"
  const stale = draft && (!row.queueEditing || revision !== draft.revision)
  const act = async (kind: WaitingMessageChange["kind"], selection?: string) => {
    if (pending.current || stale) return
    pending.current = true
    setBusy(true)
    try {
      let place: EditPlace | null = null
      let resuming: string | null = null
      let choiceVersion: string | null = null
      if (selection !== undefined && (!owner || !row.queueEditing || !draft?.conflict)) return warn()
      if (kind === "begin_edit" && owner) {
        const identity = editorIdentity(owner, rowId, row.id, row.body, row.displayBody)
        if (!identity) return warn()
        try {
          place = await editPlace(owner, identity, revision + 1)
          // Only an explicit Resume may read this reservation, even in a second window.
          if (selection !== undefined && draft?.conflict) {
            const current = await editPlace(owner, identity, revision)
            if (current.digest !== draft.conflict.place.digest) return warn()
            choiceVersion = await chooseEdit(draft.conflict, selection)
            if (!choiceVersion) {
              if (mounted.current) warn()
              return
            }
            resuming = identity
          } else if (row.queueEditing) {
            const copy = await resumeEdit(owner, identity, revision)
            if (copy !== "cleared") {
              // Advancing now would put the older alternative out of reach
              // after an interruption. Neither key changes while choosing.
              if (copy?.alternate !== undefined) {
                if (mounted.current) {
                  setRejectedLength(null)
                  setDraft({ text: copy.text, suffix: "", revision, place: copy.place, dirty: true, conflict: copy })
                }
                return
              }
              resuming = identity
            }
          }
        } catch {
          if (mounted.current) warn()
          return
        }
        if (!mounted.current) return
        if (choiceVersion) setDraft(null)
      }
      const target = { rowId, expectedRowRevision: revision }
      const confirmed = await change(kind === "save_edit"
        ? { ...target, kind, payload: draft!.text.trim() + draft!.suffix }
        : { ...target, kind })
      if (!confirmed) return warn()
      if (kind === "begin_edit") {
        const shown = row.displayBody ?? row.body
        const message = formatStudioChatPromptForDisplay(shown)
        const text = shown.startsWith(message) ? message : shown
        // The authority confirmed editing=true at exactly revision + 1.
        let previous: ConfirmedEdit | null = null
        if (resuming && owner && place) {
          try {
            previous = await confirmedAtReservation(owner, resuming, revision)
            if (choiceVersion && (previous?.version !== choiceVersion || previous.text !== selection)) {
              if (mounted.current) warn()
              return
            }
            if (previous) {
              const moved = await moveEdit(previous, place)
              if (!moved) {
                if (mounted.current) warn()
                return
              }
              previous = moved
            }
          } catch {
            if (mounted.current) warn()
            return
          }
        }
        if (mounted.current) setRejectedLength(null)
        if (mounted.current) setDraft({ text: previous?.text ?? text, suffix: shown.slice(text.length), revision: revision + 1, place, dirty: previous !== null,
          conflict: previous?.alternate !== undefined ? previous : undefined })
      } else {
        if (draft) forgetEdit(draft.place)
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
    {draft?.dirty && owner ? <span role="status">{studioT("studio.artifacts.pendingEdits")}</span> : null}
    {draft && rejectedLength !== null ? <span role="alert">
      {studioT("studio.coordinator.why.limit")} · {rejectedLength} / {STUDIO_UI_STATE_MAX_DRAFT_BODY_CHARS}
    </span> : null}
    {draft ? (
      <Textarea autoFocus aria-label={studioT("studio.midRun.edit")} className="my-1 basis-full text-start"
        readOnly={busy || Boolean(stale) || Boolean(draft.conflict)} value={draft.text}
        onKeyDown={event => event.stopPropagation()}
        onChange={event => {
          if (pending.current || stale || draft.conflict) return
          const text = event.target.value
          if (draft.place && !keepEdit(draft.place, text)) {
            setRejectedLength(text.trim() ? text.length : text.length + 1)
            return
          }
          setRejectedLength(null)
          setDraft({ ...draft, text, dirty: true })
        }} />
    ) : null}
    {busy ? <span>{studioT("studio.remaining.checking")}</span> : stale ? <>
      <span role="alert">{studioT("studio.queue.changeUnconfirmed")}</span>
      {action(studioT("studio.core.cancel"), () => setDraft(null))}
    </> : draft?.conflict ? <>
      <div role="alert" className="basis-full">{studioT("studio.queue.chooseEditEffect")}</div>
      {action(studioT("studio.artifacts.chooseFrame") + " 1", () => void act("begin_edit", draft.text))}
      <pre className="max-h-48 basis-full overflow-auto whitespace-pre-wrap break-words">{draft.conflict.alternate}</pre>
      {action(studioT("studio.artifacts.chooseFrame") + " 2", () => void act("begin_edit", draft.conflict!.alternate!))}
      {action(studioT("studio.core.cancel"), () => setDraft(null))}
    </> : draft ? <>
      {draft.text.trim() ? action(studioT("studio.core.save"), () => void act("save_edit")) : null}
      {action(studioT("studio.core.cancel"), () => void act("cancel_edit"))}
    </> : unread && !held && !row.queueEditing ? (
      // A row without words still waits for the end of the turn.
      <UnreadMessageButtons sendNow={unread.liveRunId && row.body.trim() ? () => unread.sendRowNow(row) : undefined}
        takeBack={async () => { if (!await unread.takeRowBack(row)) await act("begin_edit") }} />
    ) : <>
      {action(owner && row.queueEditing ? studioT("studio.controls.goal.resume") : studioT("studio.midRun.edit"),
        () => void act("begin_edit"))}
      {held && !row.queueEditing ? null : action(studioT("studio.queue.withdraw"), () => void act("remove"))}
    </>}
  </>
}
