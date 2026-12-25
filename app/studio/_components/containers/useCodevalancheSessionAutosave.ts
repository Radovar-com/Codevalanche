"use client"

import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS,
  createCodevalancheSessionAutosaveCoordinator,
  sameCodevalancheSessionAutosaveStatus,
  type CodevalancheSessionAutosaveContent,
  type CodevalancheSessionAutosaveRemoteOutcome,
  type CodevalancheSessionAutosaveStatus,
} from "@/lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import type { CodevalancheSessionSnapshotSave, CodevalancheSessionSnapshotStore, CodevalancheSessionTakeOver } from "@/lib/codevalanche/recovery/sessionSnapshotStore.ts"
import { decideCodevalancheSessionOwnership, observeSessionWriter, type SessionWriterLease } from "@/lib/codevalanche/recovery/sessionWriterIdentity.ts"
import type { CodevalancheSessionSnapshot } from "@/lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

const SNAPSHOT_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/session-recovery/snapshot")

/** How many times one save asks again after this window's own record turned out to be ahead. */
const STALE_SAVE_RETRIES = 3

/**
 * Autosaves the open session through the durable endpoint.
 *
 * The renderer cannot write the file itself, so the coordinator is given a
 * store whose `save` is an HTTP call. Everything else -- the revision counter,
 * the coalescing window, the four states -- is the same tested coordinator the
 * crash suite kills processes against.
 *
 * The status the user sees never advances to "saved" on hope: the coordinator
 * is reconciled with the server's answer, so a rejected or unreachable write
 * reads as "Not saved" with the last time one really landed. The flush on
 * pagehide uses keepalive so a closing window does not drop the last sentence
 * typed into it.
 */
export function useCodevalancheSessionAutosave(input: {
  writerId: string
  content: CodevalancheSessionAutosaveContent | null
  enabled?: boolean
  recoveredSnapshot?: Pick<CodevalancheSessionSnapshot, "writerId" | "revision"> | null
}) {
  const [writer, setWriter] = useState<SessionWriterLease | null>(null)
  useEffect(() => observeSessionWriter(window, input.writerId, setWriter), [input.writerId])
  const enabled = (input.enabled ?? true) && writer !== null
  const writerId = writer?.id ?? input.writerId
  const [status, setStatusState] = useState<CodevalancheSessionAutosaveStatus | null>(null)
  // Every keystroke marks the same "dirty" state again. Keeping the previous
  // object when nothing in it changed spares the shell that owns this hook a
  // second full render per keystroke (performance audit, 7 Nov 2026).
  // A functional updater that returns the previous object still re-runs the
  // owner, so the comparison happens before React is asked at all.
  const statusRef = useRef<CodevalancheSessionAutosaveStatus | null>(null)
  const setStatus = useCallback((next: CodevalancheSessionAutosaveStatus) => {
    if (sameCodevalancheSessionAutosaveStatus(statusRef.current, next)) return
    statusRef.current = next
    setStatusState(next)
  }, [])
  const pendingRef = useRef<{ snapshot: CodevalancheSessionSnapshot; takeOver?: CodevalancheSessionTakeOver } | null>(null)

  const coordinator = useMemo(() => {
    // A store facade over the endpoint. It only hands the built snapshot to
    // `transmit`; its "saved" is a placeholder, because the real answer is a
    // network round trip away. `reconcile` replaces it with what the server
    // actually did, which is what the user ends up seeing.
    const store: CodevalancheSessionSnapshotStore = {
      save: (snapshot, takeOver) => {
        pendingRef.current = { snapshot, takeOver }
        return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt }
      },
      load: () => ({ state: "empty" }),
      clear: () => {},
      paths: { directory: "", current: "", previous: "", lock: "" },
    }
    return createCodevalancheSessionAutosaveCoordinator({
      store,
      writerId,
      nowMs: () => Date.now(),
      remote: true,
    })
  }, [writerId])

  const lastRequestRef = useRef(0)
  const transmit = useCallback(async (keepalive: boolean): Promise<{ outcome: CodevalancheSessionSnapshotSave; requestRevision: number } | null> => {
    const pending = pendingRef.current
    if (!pending) return null
    const { snapshot, takeOver } = pending
    pendingRef.current = null
    lastRequestRef.current = snapshot.revision
    try {
      const response = await requestRouteWithin(SNAPSHOT_ENDPOINT, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...snapshot, takeOver }),
        keepalive,
      })
      const body = await response.json()
      if (body?.ok && body.state === "saved") writer?.saved()
      return {
        outcome: body?.ok ? body as CodevalancheSessionSnapshotSave : { state: "failed", reason: String(body?.error ?? "save_failed") },
        requestRevision: snapshot.revision,
      }
    } catch (error) {
      return { outcome: { state: "failed", reason: error instanceof Error ? error.message : String(error) }, requestRevision: snapshot.revision }
    }
  }, [writer])

  /** One save. Answers the revision it asked for when this window's own record was already past it. */
  const saveOnce = useCallback(
    async (options: { force?: boolean; keepalive?: boolean }): Promise<number | null> => {
      const local = options.force ? coordinator.flush() : coordinator.flushIfDue()
      if (local.state === "clean" || local.state === "deferred") {
        setStatus(coordinator.status())
        return null
      }
      const remote = await transmit(options.keepalive ?? false)
      if (!remote) {
        setStatus(coordinator.status())
        return null
      }
      // The coordinator is told what the server actually did, so the revision
      // counter and the displayed state both track what landed. Patching the
      // status object here instead would leave the counter drifting ahead of
      // the record, and every later save would be refused as stale.
      const reconciled = coordinator.reconcile(toRemoteOutcome(remote.outcome), remote.requestRevision)

      // A recent crash can leave a fresh record. Conversely, an idle open
      // window can own a very old one. First-launch migration applies only
      // to the exact record read at startup. The endpoint checks it again.
      if (remote.outcome.state === "conflict") {
        const { writerId: previous, savedAt } = remote.outcome.stored
        const age = decideCodevalancheSessionOwnership({ storedSavedAt: savedAt, nowMs: Date.now() })
        const recoveredExactRecord = input.recoveredSnapshot?.writerId === previous
          && input.recoveredSnapshot.revision === remote.outcome.stored.revision
        const earlierRun = remote.outcome.earlierRun === true
        if ((earlierRun || age.reason !== "clock_unusable") && await writer?.released(previous, recoveredExactRecord, earlierRun)
          && lastRequestRef.current === remote.requestRevision
          && coordinator.status().conflictingWriterId === previous
          && coordinator.takeOverConflict().state === "saved") {
          const adopted = await transmit(options.keepalive ?? false)
          setStatus(adopted ? coordinator.reconcile(toRemoteOutcome(adopted.outcome), adopted.requestRevision) : coordinator.status())
          return adopted?.outcome.state === "stale" ? adopted.requestRevision : null
        }
      }
      setStatus(reconciled)
      return remote.outcome.state === "stale" && remote.requestRevision === lastRequestRef.current ? remote.requestRevision : null
    },
    [coordinator, input.recoveredSnapshot, setStatus, transmit, writer],
  )

  const flush = useCallback(
    async (options: { force?: boolean; keepalive?: boolean } = {}) => {
      // A late save of this window's own previous page (sent as it reloaded) can
      // put the record ahead of the revision this page read. The coordinator has
      // adopted the newer revision, but nothing else would send the held work
      // before the next edit, so it goes again now, with whatever is newest. A
      // record that stays ahead is said, with Try again, never left silent.
      let behind = await saveOnce(options)
      for (let retry = 0; behind !== null && retry < STALE_SAVE_RETRIES; retry += 1) {
        behind = await saveOnce({ ...options, force: true })
      }
      if (behind !== null) setStatus(coordinator.reconcile({ state: "failed", reason: "session_record_ahead" }, behind))
    },
    [coordinator, saveOnce, setStatus],
  )

  const selectionRef = useRef<{ coordinator: typeof coordinator; key: string } | null>(null)
  useEffect(() => {
    if (!enabled || !input.content) return
    if (input.recoveredSnapshot) coordinator.seedRevision(input.recoveredSnapshot)
    const key = JSON.stringify([input.content.project?.workspaceId ?? null, input.content.conversationId])
    const selectionChanged = selectionRef.current?.coordinator !== coordinator || selectionRef.current.key !== key
    selectionRef.current = { coordinator, key }
    coordinator.markDirty(input.content)
    setStatus(coordinator.status())
    // Navigation has no next keystroke to save it. Persist its pointer now;
    // only edits within the same conversation share the typing window.
    if (selectionChanged) { void flush({ force: true }); return }
    const timer = setTimeout(() => void flush(), CODEVALANCHE_SESSION_AUTOSAVE_COALESCE_MS)
    return () => clearTimeout(timer)
  }, [coordinator, enabled, flush, input.content, input.recoveredSnapshot, setStatus])

  useEffect(() => {
    if (!enabled) return
    // `pagehide` rather than `beforeunload`: it fires on the paths a desktop
    // window actually takes when it closes, and keepalive lets the request
    // outlive the document.
    const onHide = () => void flush({ force: true, keepalive: true })
    window.addEventListener("pagehide", onHide)
    return () => window.removeEventListener("pagehide", onHide)
  }, [enabled, flush])

  const retry = useCallback(() => void flush({ force: true }), [flush])

  const takeOver = useCallback(async () => {
    const result = coordinator.takeOverConflict()
    if (result.state !== "saved") {
      setStatus(coordinator.status())
      return
    }
    const remote = await transmit(false)
    setStatus(remote ? coordinator.reconcile(toRemoteOutcome(remote.outcome), remote.requestRevision) : coordinator.status())
    // An earlier claim whose answer was lost had already landed: the record is ours, save onto it.
    if (remote?.outcome.state === "stale") await flush({ force: true })
  }, [coordinator, flush, setStatus, transmit])

  return { status: status ?? coordinator.status(), flush, retry, takeOver }
}

/** Maps the endpoint's answer onto what the coordinator understands. */
function toRemoteOutcome(save: CodevalancheSessionSnapshotSave): CodevalancheSessionAutosaveRemoteOutcome {
  if (save.state === "saved") return { state: "saved", revision: save.revision, savedAt: save.savedAt }
  if (save.state === "conflict") {
    return { state: "conflict", storedRevision: save.stored.revision, storedWriterId: save.stored.writerId }
  }
  if (save.state === "stale") return { state: "stale", storedRevision: save.stored.revision }
  return { state: "failed", reason: save.reason }
}
