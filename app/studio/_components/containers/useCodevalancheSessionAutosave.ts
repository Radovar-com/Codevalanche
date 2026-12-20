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
import type { CodevalancheSessionSnapshotSave, CodevalancheSessionSnapshotStore } from "@/lib/codevalanche/recovery/sessionSnapshotStore.ts"
import { decideCodevalancheSessionOwnership } from "@/lib/codevalanche/recovery/sessionWriterIdentity.ts"
import type { CodevalancheSessionSnapshot } from "@/lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

const SNAPSHOT_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/session-recovery/snapshot")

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
  const enabled = input.enabled ?? true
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
  const pendingRef = useRef<CodevalancheSessionSnapshot | null>(null)

  const coordinator = useMemo(() => {
    // A store facade over the endpoint. It only hands the built snapshot to
    // `transmit`; its "saved" is a placeholder, because the real answer is a
    // network round trip away. `reconcile` replaces it with what the server
    // actually did, which is what the user ends up seeing.
    const store: CodevalancheSessionSnapshotStore = {
      save: (snapshot) => {
        pendingRef.current = snapshot
        return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt }
      },
      load: () => ({ state: "empty" }),
      clear: () => {},
      paths: { directory: "", current: "", previous: "", lock: "" },
    }
    return createCodevalancheSessionAutosaveCoordinator({
      store,
      writerId: input.writerId,
      nowMs: () => Date.now(),
      remote: true,
    })
  }, [input.writerId])

  const claimedOnceRef = useRef(false)
  const transmit = useCallback(async (keepalive: boolean): Promise<{ outcome: CodevalancheSessionSnapshotSave; requestRevision: number } | null> => {
    const snapshot = pendingRef.current
    if (!snapshot) return null
    pendingRef.current = null
    try {
      const response = await requestRouteWithin(SNAPSHOT_ENDPOINT, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(snapshot),
        keepalive,
      })
      const body = await response.json()
      return {
        outcome: body?.ok ? body as CodevalancheSessionSnapshotSave : { state: "failed", reason: String(body?.error ?? "save_failed") },
        requestRevision: snapshot.revision,
      }
    } catch (error) {
      return { outcome: { state: "failed", reason: error instanceof Error ? error.message : String(error) }, requestRevision: snapshot.revision }
    }
  }, [])

  const flush = useCallback(
    async (options: { force?: boolean; keepalive?: boolean } = {}) => {
      const local = options.force ? coordinator.flush() : coordinator.flushIfDue()
      if (local.state === "clean" || local.state === "deferred") {
        setStatus(coordinator.status())
        return
      }
      const remote = await transmit(options.keepalive ?? false)
      if (!remote) {
        setStatus(coordinator.status())
        return
      }
      // The coordinator is told what the server actually did, so the revision
      // counter and the displayed state both track what landed. Patching the
      // status object here instead would leave the counter drifting ahead of
      // the record, and every later save would be refused as stale.
      const reconciled = coordinator.reconcile(toRemoteOutcome(remote.outcome), remote.requestRevision)

      // A conflict against a writer that has not touched the record in well
      // over a minute is this window's own crashed predecessor. Adopting it is
      // what stops recovery from becoming the reason saving never resumes; a
      // genuinely active writer keeps its conflict and the user decides.
      if (remote.outcome.state === "conflict") {
        const ownership = decideCodevalancheSessionOwnership({
          storedSavedAt: remote.outcome.stored.savedAt,
          nowMs: Date.now(),
        })
        // A window's FIRST conflict is claimed regardless of age. The desktop
        // app has one studio window; a record held by another writer at this
        // window's first save is its crashed predecessor (owner, 2026-09-02:
        // "Another window has this session" after a render failure forced a
        // restart), and the seconds-old timestamp that predecessor left behind
        // must not turn every restart into a banner. A second window that is
        // really alive gets its own one-time claim and the banner from then on.
        const firstClaim = !claimedOnceRef.current
        if ((ownership.decision === "adopt" || firstClaim) && coordinator.takeOverConflict().state === "saved") {
          claimedOnceRef.current = true
          const adopted = await transmit(options.keepalive ?? false)
          setStatus(adopted ? coordinator.reconcile(toRemoteOutcome(adopted.outcome), adopted.requestRevision) : coordinator.status())
          return
        }
      }
      setStatus(reconciled)
    },
    [coordinator, setStatus, transmit],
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
  }, [coordinator, setStatus, transmit])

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
