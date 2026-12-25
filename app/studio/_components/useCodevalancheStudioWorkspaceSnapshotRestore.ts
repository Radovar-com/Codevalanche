"use client"

import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useRef, useState } from "react"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import {
  CodevalancheWorkspaceSnapshotConflictAuthoritySchema,
  type CodevalancheWorkspaceSnapshotConflictAuthority,
} from "@/lib/codevalanche/workspace/schemas/history.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export type SnapshotRestoreFailure = {
  key: "studio.snapshot.filesChanged" | "studio.snapshot.restoreLatestFailed"
  refusal?: { code?: string; errorCode?: string; error?: string }
  fileChecks?: Array<{ path: string; verified: boolean }>
}

type SnapshotResult = {
  recoveryReport?: {
    operation?: string
    result?: string
    completedIntendedScope?: boolean
    surfaces?: Array<{ surface?: string; state?: string }>
  }
  fileChecks?: SnapshotRestoreFailure["fileChecks"]
}

function verifiedRestore(result?: SnapshotResult) {
  const report = result?.recoveryReport
  const filesystem = Array.isArray(report?.surfaces)
    ? report.surfaces.filter(surface => surface?.surface === "filesystem") : []
  return report?.operation === "snapshot-restore" && report.result === "full"
    && report.completedIntendedScope === true && filesystem.length === 1 && filesystem[0].state === "verified"
    && (result?.fileChecks === undefined || (Array.isArray(result.fileChecks)
      && result.fileChecks.every(file => file?.verified === true)))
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
  onIncomplete?: () => void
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
      const response = await requestCodevalancheRoute(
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
        result?: SnapshotResult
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
      if ((response.ok && payload?.ok === true && !verifiedRestore(payload.result))
          || (payload?.result && (!response.ok || payload.ok !== true))) {
        const key = "studio.snapshot.restoreLatestFailed"
        const checks = payload.result?.fileChecks
        const fileChecks = Array.isArray(checks)
          ? checks.filter(file => typeof file?.path === "string" && typeof file.verified === "boolean") : []
        if (authority) {
          setView(previous => previous?.owner === owner ? { ...previous, error: { key, fileChecks } } : previous)
        } else {
          input.setError([studioT(key), ...fileChecks.map(file =>
            studioT(file.verified ? "studio.controls.changes.statusVerified" : "studio.controls.changes.statusNeedsReview")
            + " · " + file.path)].join("\n"))
        }
        input.onIncomplete?.()
        return
      }
      if (!response.ok || payload?.ok !== true) {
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
