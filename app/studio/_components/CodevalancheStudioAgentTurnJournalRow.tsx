"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { History } from "@/components/ui/icons"
import { subscribeToCodevalancheVisibility } from "@/lib/ui/codevalancheWakeSignal.ts"
import { CHAT_META_CLASS, CHAT_META_NAME_CLASS } from "@/lib/ui/conversation-styles"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { dispatchCodevalancheStudioWorkspaceFilesChanged, subscribeCodevalancheStudioWorkspaceFilesChanged, subscribeToPersistedTurns } from "./codevalancheStudioWorkspaceFilesEvent.ts"
import { CodevalancheStudioTurnUndoSelection } from "./CodevalancheStudioTurnUndoSelection"
import { CodevalancheStudioTurnRecheckLine } from "./CodevalancheStudioTurnRecheckLine"
import { AgentTurnJournalNotReady, changeAgentTurnJournal, readAgentTurnJournal, summarizeTurn, type TurnSummary, type UndoSelection } from "./agentTurnJournalClient.ts"

const NO_UNDO_COPY = { copy_late: "studio.turnJournal.copyLate", copy_none: "studio.turnJournal.copyNone", copy_pending: "studio.turnJournal.copyPending", copy_waiting: null, lost: "studio.turnJournal.lost" } as const

/** The journal is the authority for this row; a diff is never evidence of a saved snapshot. */
export function CodevalancheStudioAgentTurnJournalRow(input: {
  workspaceId: string
  conversationId?: string | null
  runId: string
  running?: boolean
  /** Coordinator messages retain recovery actions without repeating saved-turn metadata. */
  compact?: boolean
  children?: (hasJournal: boolean, turn: TurnSummary | null) => ReactNode
}) {
  const { t, translator } = useCodevalancheStudioLocalization()
  // undefined while checking, null only after a read confirmed no snapshot.
  const [turn, setTurn] = useState<TurnSummary | null>()
  const [unavailable, setUnavailable] = useState(false)
  const [conflicts, setConflicts] = useState<string[] | null>(null)
  const [failed, setFailed] = useState<"failed" | "agentWorking" | null>(null)
  const [busy, setBusy] = useState(false)
  // Restore can end with nothing given back: the row still says which files it left.
  const [restored, setRestored] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [undoConfirmation, setUndoConfirmation] = useState<string | null>(null)
  const pending = useRef(false)
  const applyLatest = useRef(apply)
  applyLatest.current = apply
  const identity = JSON.stringify([input.workspaceId, input.runId])
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity

  useEffect(() => {
    let current: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    setTurn(undefined); setUnavailable(false); setConflicts(null); setFailed(null); setBusy(false); setRestored(null)
    pending.current = false
    if (!input.workspaceId || !input.runId) return
    // A read that fails is asked again quietly. While the turn runs the journal is
    // often busy saving a large folder (409 after 10 s), which is not a failure the
    // person can act on (Maintainer, 3 Nov 2026: a "Turn history unavailable" card under a
    // reply that had only started). Only a finished turn that still cannot be read
    // after a few tries says so, in plain words.
    let misses = 0
    function pause() {
      clearTimeout(timer)
      current?.abort()
      current = undefined
    }
    function onVisibility() {
      if (document.visibilityState === "hidden") pause()
      else if (!current) void load()
    }
    async function load() {
      if (document.visibilityState === "hidden") return
      const controller = new AbortController()
      current = controller
      try {
        const journal = await readAgentTurnJournal(input.workspaceId, input.runId, undefined, controller.signal, "summary")
        if (controller.signal.aborted) return
        misses = 0
        setTurn(journal && summarizeTurn(journal)); setUnavailable(false)
        // The app closed in the middle of an Undo or Redo the person had already asked for: end it now.
        if (journal?.needsRestore && journal.status !== "active") void applyLatest.current("restore")
        if ((journal?.status === "active" && !journal.needsRestore) || (!journal && input.running)) timer = setTimeout(load, 5000)
        else unsubscribe()
      } catch (error) {
        if (controller.signal.aborted) return
        misses += 1
        // A journal not ready yet (after a restart its host binds late) is asked again for about two
        // minutes before the row says so.
        const notReady = error instanceof AgentTurnJournalNotReady
        if (input.running) timer = setTimeout(load, 5000)
        // 28 Nov 2026: a read that failed is asked again no sooner than every 5 s (it was 2 s,
        // 4 s, 6 s); the row still says so after the same three quiet tries.
        else if (misses < 4) timer = setTimeout(load, 5000)
        else if (notReady && misses < 14) timer = setTimeout(load, 10_000)
        else {
          unsubscribe()
          setUnavailable(true)
        }
      }
    }
    const unsubscribe = subscribeToCodevalancheVisibility(onVisibility)
    void load()
    return () => { unsubscribe(); pause() }
  }, [input.workspaceId, input.runId, input.running, refresh])

  // Starting another turn can seal a crashed turn without restoring its files.
  // Ask the journal again when Studio reports that work, before offering Undo.
  useEffect(() => {
    if (turn?.status !== "active" || !turn.needsRestore) return
    return subscribeCodevalancheStudioWorkspaceFilesChanged(workspaceId => {
      if (!pending.current && (!workspaceId || workspaceId === input.workspaceId)) setRefresh(value => value + 1)
    })
  }, [input.workspaceId, turn?.status, turn?.needsRestore])

  // A later answer may arrive during the initial GET. Only re-read if that
  // answer came back showing an interrupted turn, never a completed Undo.
  const changedDuringRead = useRef<string | null>(null)
  useEffect(() => {
    if (!input.conversationId) return
    if (turn !== undefined) {
      const missed = changedDuringRead.current === identity
      changedDuringRead.current = null
      if (turn?.status !== "active" || !turn.needsRestore) return
      if (missed && !pending.current) setRefresh(value => value + 1)
    }
    return subscribeToPersistedTurns(next => {
      if (pending.current || next.workspaceId !== input.workspaceId ||
          next.conversationId !== input.conversationId || next.runId === input.runId) return
      if (turn === undefined) changedDuringRead.current = identity
      else setRefresh(value => value + 1)
    })
  }, [identity, input.workspaceId, input.conversationId, input.runId, turn])

  async function apply(action: "undo" | "redo" | "restore" | UndoSelection) {
    if (pending.current || currentIdentity.current !== identity) return
    pending.current = true; setBusy(true); setConflicts(null); setFailed(null)
    try {
      const result = await changeAgentTurnJournal(input.workspaceId, input.runId, action)
      if (identity !== currentIdentity.current) return
      if (result.ok) {
        setTurn({ ...summarizeTurn(result.turn), canSelect: turn?.canSelect })
        setRestored(action === "restore" ? identity : null)
        // Undone, except what the person saved while it ran: that stays, and the row names it.
        if (result.conflicts) setConflicts(result.conflicts)
        dispatchCodevalancheStudioWorkspaceFilesChanged(input.workspaceId)
      }
      else if (result.conflicts.length) setConflicts(result.conflicts)
      else setFailed(result.agentWorking ? "agentWorking" : "failed")
    } catch {
      if (identity === currentIdentity.current) setFailed("failed")
    } finally {
      if (identity === currentIdentity.current) { pending.current = false; setBusy(false) }
    }
  }
  if (turn?.undoBlockedByOverlap) return <>
    <p role="status" className={CHAT_META_CLASS}>{t("studio.turnJournal.overlap")}</p>
    {input.children?.(true, turn)}
  </>
  // The files a tool named keep their own card. Its Undo stays only while there may be a copy to put back.
  if (turn?.undoUnavailable || turn?.commandsWithoutUndo) {
    const why = turn.undoUnavailable ? NO_UNDO_COPY[turn.undoUnavailable] : "studio.turnJournal.commands"
    return <>
      {why ? <p role="status" className={CHAT_META_CLASS}>{t(why)}</p> : null}
      {input.children?.(Boolean(turn.undoUnavailable), turn)}
    </>
  }

  // A turn that stopped before it finished keeps its files until the person asks to restore them.
  const action = turn?.needsRestore ? "restore" : turn?.status === "undone" ? "redo" : turn?.status === "complete" ? "undo" : null
  const number = new Intl.NumberFormat(translator.formattingLocale)
  const counts = turn?.counts ?? { created: 0, modified: 0, deleted: 0, renamed: 0 }

  // Only a turn that changed files has something to undo: a turn that changed
  // nothing shows no row at all (owner, 30 Oct 2026: "Turn changes · Saved"
  // under every spoken answer said nothing he could use).
  const waiting = Boolean(input.workspaceId && input.runId && !unavailable && (turn === undefined || (!turn && input.running)))
  const kept = turn?.status === "undone" || restored === identity ? turn?.kept : undefined
  const shown = unavailable || Boolean(kept) || Boolean(turn?.total) || Boolean(turn?.needsRestore) || Boolean(conflicts) || Boolean(failed)

  // 16 Nov 2026: a note about the turn, in the conversation's small voice, with its one action after it;
  // it used to be a second kind of card glued under the answer, with a 14 px action in a 12 px line.
  const facts = [
    unavailable ? t("studio.turnJournal.unavailable") : turn && !turn.needsRestore ? t(turn.partial ? "studio.turnJournal.partial" : `studio.turnJournal.${turn.status}`) : null,
    turn ? (Object.keys(counts) as Array<keyof typeof counts>).filter(kind => counts[kind] > 0).map(kind => `${t(`studio.turnJournal.${kind}`)}: ${number.format(counts[kind])}`).join(" · ") : null,
  ].filter(Boolean)
  const controls = <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {!input.compact ? <>
          <History aria-hidden className="size-[var(--cv-chat-icon-sm)] shrink-0" />
          {turn?.canSelect && turn.total > 1 && action === "undo" && !busy
            ? <CodevalancheStudioTurnUndoSelection key={identity} workspaceId={input.workspaceId} runId={input.runId} onConfirm={selection => void apply(selection)} />
            : <span className={CHAT_META_NAME_CLASS}>{t("studio.turnJournal.title")}</span>}
          {facts.length ? <span role="status" aria-live="polite">{facts.join(" · ")}</span> : null}
          </> : unavailable ? <span role="status">{t("studio.turnJournal.unavailable")}</span> : null}
          {busy ? <span role="status">{t("studio.turnJournal.busy")}</span> : unavailable ? <Button variant="outline" size="xs" onClick={() => setRefresh(value => value + 1)}>{t("studio.turnJournal.retry")}</Button> : action && (turn?.total || action === "restore") ? <Button variant="outline" size="xs" data-testid={action === "undo" ? "codevalanche-changed-files-undo" : undefined} onClick={() => {
            if (action === "undo" && (turn?.total ?? 0) > 3) setUndoConfirmation(identity)
            else void apply(action)
          }}>{t(`studio.turnJournal.${action}`)}</Button> : null}
        </div>

  return <>
    {turn?.tests && turn.status === "complete" ? <CodevalancheStudioTurnRecheckLine key={identity} workspaceId={input.workspaceId} runId={input.runId} /> : null}
    {shown ? <div data-testid="agent-turn-journal" className={`mt-[var(--cv-chat-gap-block)] space-y-1 ${CHAT_META_CLASS}`}>
      {controls}
      {kept ? <div role="status"><p>{t("studio.turnJournal.kept")}</p><ul>
        {kept.files.map(file => <li key={file}><bdi>{file}</bdi></li>)}
        {kept.total > kept.files.length ? <li>+{number.format(kept.total - kept.files.length)}</li> : null}
      </ul></div> : null}
      {conflicts ? <div role="alert"><p>{t("studio.turnJournal.conflict")}</p><ul>{conflicts.map(file => <li key={file}><bdi>{file}</bdi></li>)}</ul></div> : failed ? <p role="alert">{t(`studio.turnJournal.${failed}`)}</p> : null}
    </div> : null}
    <ConfirmDialog open={undoConfirmation === identity} onOpenChange={open => { if (!open) setUndoConfirmation(null) }}
      title={t("studio.remaining.undoConfirmTitle", { count: turn?.total ?? 0 })}
      description={t("studio.remaining.undoConfirmBody")} cancelLabel={t("studio.remaining.undoConfirmKeep")}
      confirmLabel={t("studio.remaining.undoConfirmAction")} isPending={busy}
      testId="codevalanche-changed-files-undo-confirm"
      onConfirm={() => { if (undoConfirmation !== identity) return; setUndoConfirmation(null); void apply("undo") }} />
    {input.children?.(waiting || Boolean(turn && ["active", "complete", "undone", "interrupted"].includes(turn.status)), turn ?? null)}
  </>
}
