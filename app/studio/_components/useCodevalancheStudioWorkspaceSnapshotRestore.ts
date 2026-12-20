"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useRef, useState } from "react"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import {
  CodevalancheWorkspaceSnapshotConflictAuthoritySchema,
  type CodevalancheWorkspaceSnapshotConflictAuthority,
} from "@/lib/codevalanche/workspace/schemas/history.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export type SnapshotRestoreFailure = {
  key: "studio.snapshot.filesChanged" | "studio.snapshot.restoreLatestFailed"
  refusal?: { code?: string; errorCode?: string; error?: string }
}

export type CodevalancheStudioSnapshotRestoreReview = {
  workspaceId: string
  workspaceName: string
  snapshotId: string
  authority: CodevalancheWorkspaceSnapshotConflictAuthority
  owner: object
}

export function useCodevalancheStudioWorkspaceSnapshotRestore(input: {
  workspaceId: string | null
  workspaceName?: string
  setError: (message: string | null) => void
  onRestored: () => void
}) {
  const [view, setView] = useState<{
    owner: object
    phase: "idle" | "restoring"
    review: CodevalancheStudioSnapshotRestoreReview | null
    error: SnapshotRestoreFailure | null
  } | null>(null)
  const workspaceRef = useRef({ workspaceId: input.workspaceId })
  const activeRequestRef = useRef<object | null>(null)
  if (workspaceRef.current.workspaceId !== input.workspaceId) {
    workspaceRef.current = { workspaceId: input.workspaceId }
    activeRequestRef.current = null
  }
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const currentView = view?.owner === workspaceRef.current ? view : null
  const review = currentView?.review ?? null

  async function restoreSnapshot(snapshotId: string, authority?: CodevalancheWorkspaceSnapshotConflictAuthority) {
    if (!input.workspaceId || activeRequestRef.current || workspaceRef.current.workspaceId !== input.workspaceId) return
    const owner = workspaceRef.current
    const request = {}
    activeRequestRef.current = request
    const isCurrent = () => mountedRef.current && workspaceRef.current === owner && activeRequestRef.current === request
    input.setError(null)
    setView(previous => ({
      owner,
      phase: "restoring",
      review: previous?.owner === owner ? previous.review : null,
      error: null,
    }))
    try {
      const response = await requestRouteWithin(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/snapshots/:param", input.workspaceId, snapshotId),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restore", ...(authority ? { reviewedConflictAuthority: authority } : {}) }),
        },
      )
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        code?: string
        errorCode?: string
        error?: string
        conflict?: { code?: string; reviewedConflictAuthority?: unknown }
      }
      if (!isCurrent()) return
      if (response.status === 409 && (
        payload.conflict?.code === "snapshot_restore_conflicts_unreviewed" ||
        payload.conflict?.code === "snapshot_restore_conflict_authority_stale"
      )) {
        const parsed = CodevalancheWorkspaceSnapshotConflictAuthoritySchema.safeParse(payload.conflict.reviewedConflictAuthority)
        if (parsed.success && parsed.data.workspaceId === input.workspaceId && parsed.data.snapshotId === snapshotId) {
          setView({
            owner,
            phase: "idle",
            review: {
              workspaceId: input.workspaceId,
              workspaceName: input.workspaceName || input.workspaceId,
              snapshotId,
              authority: parsed.data,
              owner,
            },
            error: authority ? { key: "studio.snapshot.filesChanged" } : null,
          })
          return
        }
      }
      if (!response.ok || payload.ok !== true) {
        const key = "studio.snapshot.restoreLatestFailed"
        if (authority) {
          // Keep the refusal separate from the conflict list so changing the
          // language never replays a restore or replaces its reviewed files.
          const refusal = { code: payload?.code, errorCode: payload?.errorCode, error: payload?.error }
          setView(previous => previous?.owner === owner ? { ...previous, error: { key, refusal } } : previous)
        } else input.setError(createCodevalancheStudioRequestError(payload, studioT(key)).message)
        return
      }
      setView(null)
      input.onRestored()
    } catch {
      if (!isCurrent()) return
      const key = "studio.snapshot.restoreLatestFailed"
      if (authority) setView(previous => previous?.owner === owner ? { ...previous, error: { key } } : previous)
      else input.setError(studioT(key))
    } finally {
      if (isCurrent()) {
        activeRequestRef.current = null
        setView(previous => previous?.owner === owner && previous.phase === "restoring" ? { ...previous, phase: "idle" } : previous)
      }
    }
  }

  return {
    isRestoring: currentView?.phase === "restoring",
    review,
    reviewError: currentView?.error ?? null,
    restoreLatestSnapshot: (snapshotId: string) => restoreSnapshot(snapshotId),
    confirmRestore: () => {
      if (!review || review.owner !== workspaceRef.current) return Promise.resolve()
      return restoreSnapshot(review.snapshotId, review.authority)
    },
    dismissReview: () => {
      if (activeRequestRef.current) return
      setView(null)
    },
  }
}
