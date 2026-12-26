"use client"

import { useCallback, useEffect, useState } from "react"
import { showStudioFeedbackToast } from "@/app/_components/studioFeedbackToast"
import {
  translateCodevalancheStudio as studioT,
  translateCodevalancheStudioDisplayMessage,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheReadableError, presentCodevalancheFailure } from "@/lib/agent/codevalancheUserFacingFailure.ts"
import { delayWithAbort } from "@/lib/ai/abort.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS, requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { studioRequest, type StudioRequestResult } from "@/lib/client-runtime/studioRequest.ts"
import { observeStateWithQuietFallback } from "@/lib/desktop/notifications/observeStateWithQuietFallback"
import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"
import { createCodevalancheStudioRequestError, displayCodevalancheStudioFailure } from "../codevalancheStudioFailureMessage.ts" // #155 (b), #191
import { localizeCodevalancheStudioComposerQueueNotice } from "../codevalancheStudioComposerFollowUpNoticeModel.ts"
import type {
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceRunningReview,
  CodevalancheWorkspaceRunningReviewSummary,
  CodevalancheWorkspaceSnapshotConflictAuthority,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import {
  buildSnapshotConflictReviewAction,
  type SnapshotRestoreConflictPayload,
} from "./snapshotConflictReview"
import {
  CODEVALANCHE_STUDIO_UNDO_OTHER_OPERATION,
  isCodevalancheStudioUndoResponseForSelection,
  planCodevalancheStudioUndoRequest,
  readCodevalancheStudioUndoFiles,
  type CodevalancheStudioReviewedUndoSelection,
  type CodevalancheStudioUndoCardIdentity,
  type CodevalancheStudioUndoPlanPayload,
  type CodevalancheStudioUndoRecovery,
} from "./agentChatUndoSelection"

export type StudioFeedbackToastState = {
  kind: "success" | "error"
  message: string
  redoSnapshotId?: string | null
  actionLabel?: string
  action?: {
    label: string
    onClick: () => void
  }
  /** See `StudioFeedbackToastInput.presentation`: `announcement` is said, never drawn. */
  presentation?: "toast" | "announcement"
}

type UseAgentChatRunningReviewInput = {
  workspaceId: string
  baselineSnapshotId: string | null
  isRunningAgent: boolean
  pendingPromptId: string | null
  latestReviewCompare: CodevalancheWorkspaceCompareResult | null
  selectedPath: string | null
  onOpenCodeReview?: (path: string | null) => void
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  refresh: () => void
}

const RUNNING_REVIEW_QUIET_READ_MS = 5_000
const RUNNING_REVIEW_CONNECTED_QUIET_READ_MS = 30_000
const RUNNING_REVIEW_MIN_READ_GAP_MS = 1_000

export function useAgentChatRunningReview(input: UseAgentChatRunningReviewInput) {
  const { workspaceId, baselineSnapshotId, isRunningAgent, pendingPromptId } = input
  const reviewScope = isRunningAgent && pendingPromptId && baselineSnapshotId
    ? JSON.stringify([workspaceId, pendingPromptId, baselineSnapshotId])
    : null
  const [review, setReview] = useState<{ scope: string; compare: CodevalancheWorkspaceRunningReview } | null>(null)
  const runningReviewCompare = review && review.scope === reviewScope ? review.compare : null
  const [runningReviewHasAcceptedWrite, setRunningReviewHasAcceptedWrite] = useState(false)

  useEffect(() => {
    setReview(null)
    if (!reviewScope || !baselineSnapshotId) return
    let nextReadAt = 0
    let lastReadSucceeded = false
    // #170: the compare is kept server-side while the tree holds, so an
    // unchanged answer re-renders nothing.
    let lastAnswer: string | null = null
    const compareRoute = codevalancheRoutePath("/api/codevalanche/workspaces/:param/compare", workspaceId)
    const compareUrl = `${compareRoute}?snapshotId=${encodeURIComponent(baselineSnapshotId)}&view=running-review`
    const visible = () => document.visibilityState !== "hidden"
    const observation = observeStateWithQuietFallback("files", async (signal) => {
      if (!visible()) return
      // The source covers all workspaces. Bound the number of compares even
      // when a burst lands just as the current request completes.
      const wait = nextReadAt - performance.now()
      if (wait > 0) await delayWithAbort(Math.ceil(wait), signal)
      if (signal.aborted || !visible()) return
      nextReadAt = performance.now() + RUNNING_REVIEW_MIN_READ_GAP_MS
      lastReadSucceeded = false
      // The observer already limits the read, including the response body.
      const response = await requestCodevalancheRoute(compareUrl, { cache: "no-store", signal, timeoutMs: null })
      if (!response.ok) return
      const answer = await response.text()
      if (signal.aborted) return
      if (answer === lastAnswer) {
        lastReadSucceeded = true
        return
      }
      const payload = JSON.parse(answer) as {
        ok?: boolean
        runningReview?: CodevalancheWorkspaceRunningReviewSummary
        compare?: CodevalancheWorkspaceCompareResult
      }
      // Engines that predate the view still return a full comparison.
      const compare = payload.runningReview ?? payload.compare
      if (payload.ok && compare) {
        lastReadSucceeded = true
        lastAnswer = answer
        setReview({ scope: reviewScope, compare })
      }
    }, RUNNING_REVIEW_QUIET_READ_MS, undefined, {
      visibility: document,
      // The file signal can miss writes under dist/ or to Cargo.lock.
      get delayWhenReadyMs() {
        return lastReadSucceeded ? RUNNING_REVIEW_CONNECTED_QUIET_READ_MS : RUNNING_REVIEW_QUIET_READ_MS
      },
    })
    observation.refresh()
    return observation.release
  }, [baselineSnapshotId, reviewScope, workspaceId])

  const handleOpenRunningReviewChanges = useCallback(() => {
    const livePath = runningReviewCompare && "firstChangedPath" in runningReviewCompare
      ? runningReviewCompare.firstChangedPath
      : runningReviewCompare?.files.find((file) => file.status !== "unchanged")?.path
    const changedPath =
      livePath
      || input.latestReviewCompare?.files.find((file) => file.status !== "unchanged")?.path
      || input.selectedPath
      || null
    input.onOpenCodeReview?.(changedPath)
  }, [input.latestReviewCompare, input.onOpenCodeReview, input.selectedPath, runningReviewCompare])

  /**
   * H44 (mandate 20.2): the card the user pressed IS the subject of the undo.
   *
   * The plan is read once, the reviewed identity is captured with it, and that
   * tuple is what the POST carries. Without it the route rebuilt "the latest
   * operation" at POST time, so an operation another conversation finished in
   * between became the thing that got undone — under a success toast.
   */
  async function handleUndoChangedFiles(card?: CodevalancheStudioUndoCardIdentity) {
    try {
      const route = codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-undo", input.workspaceId)
      const runQuery = card?.runId ? `?runId=${encodeURIComponent(card.runId)}` : ""
      const planResponse = await studioRequest<{ ok?: boolean; plan?: CodevalancheStudioUndoPlanPayload } | null>(`${route}${runQuery}`, {
        cache: "no-store",
        timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
      })
      // A refusal or unreadable plan gives the renderer no authority to restore a snapshot.
      if (!planResponse.ok || planResponse.body?.ok !== true || !isUndoPlan(planResponse.body.plan)) {
        throw codevalancheUndoRequestError(planResponse, studioT("studio.undo.failed"))
      }
      const attempt = planCodevalancheStudioUndoRequest({
        card: card ?? null,
        currentWorkspaceId: input.workspaceId,
        fallbackSnapshotId: input.baselineSnapshotId,
        plan: planResponse.body.plan,
      })
      if (attempt.kind === "unavailable") {
        // A key is Codevalanche's own reason; text is the server's or an English
        // constant, so it goes behind Details under the sentence (#191).
        throw typeof attempt.reason === "string"
          ? new CodevalancheReadableError(studioT("studio.undo.failed"), attempt.reason)
          : new CodevalancheReadableError(translateCodevalancheStudioDisplayMessage(attempt.reason))
      }
      await submitUndoChangedFiles(
        attempt.body,
        attempt.kind === "operation" ? attempt.selection : null,
      )
    } catch (undoError) {
      reportFailure(presentCodevalancheFailure(undoError, studioT("studio.undo.failed")))
    }
  }

  /** The persistent error bar keeps the Details; the toast, which cannot fold, says the sentence. */
  function reportFailure(failure: ReturnType<typeof presentCodevalancheFailure>) {
    input.setError(displayCodevalancheStudioFailure(failure))
    setStudioFeedbackToast({ kind: "error", message: failure.sentence })
  }

  async function submitUndoChangedFiles(
    requestBody: {
      fallbackSnapshotId?: string
      reviewedSelection?: CodevalancheStudioReviewedUndoSelection
      reviewedConflictAuthority?: CodevalancheWorkspaceSnapshotConflictAuthority
    },
    reviewedSelection: CodevalancheStudioReviewedUndoSelection | null = null,
  ) {
    try {
      const result = await postUndoChange(input.workspaceId, requestBody)
      if (!result.ok && result.failure === "http") {
        // Only a snapshot restore can ask for a conflict review; a reviewed
        // operation is refused with its own reason, which the user reads.
        const conflict = reviewedSelection ? null : readSnapshotRestoreConflict(result.body)
        if (conflict) {
          presentSnapshotConflictReview(
            conflict,
            (reviewedConflictAuthority) => submitUndoChangedFiles({
              ...requestBody,
              reviewedConflictAuthority,
            }, reviewedSelection),
          )
          return
        }
      }
      const accepted = result.ok ? confirmedUndoBody(result.body) : null
      // A failure after the files changed still answers with what they hold.
      const confirmation = accepted ?? (result.ok ? null : changedUndoBody(result))
      if (!confirmation) {
        // An answer that never came says nothing about the files: read them again.
        input.refresh()
        throw codevalancheUndoRequestError(result, studioT("studio.undo.failed"))
      }
      if (!isCodevalancheStudioUndoResponseForSelection(reviewedSelection, confirmation.selection)) {
        throw new CodevalancheReadableError(studioT("studio.undo.failed"), CODEVALANCHE_STUDIO_UNDO_OTHER_OPERATION)
      }
      reportChangedFiles(confirmation, Boolean(accepted), "studio.undo.changesReverted")
    } catch (undoError) {
      reportFailure(presentCodevalancheFailure(undoError, studioT("studio.undo.failed")))
    }
  }

  /** The files changed: say what they hold now, read them again and keep the way back. */
  function reportChangedFiles(
    body: AgentUndoReply,
    accepted: boolean,
    done: "studio.undo.changesReverted" | "studio.undo.changesReapplied",
  ) {
    const restored = readCodevalancheStudioUndoFiles(accepted, body.result) === "restored"
    const message = studioT(restored ? done : "studio.undo.unconfirmed")
    input.setError(restored ? null : message)
    setStudioFeedbackToast({
      kind: restored ? "success" : "error",
      message,
      redoSnapshotId: body.redoSnapshotId || null,
      actionLabel: body.redoSnapshotId ? studioT("studio.undo.reapplyAction") : undefined,
    })
    input.refresh()
  }

  function presentSnapshotConflictReview(
    conflict: SnapshotRestoreConflictPayload,
    retry: (authority: CodevalancheWorkspaceSnapshotConflictAuthority) => Promise<void>,
  ) {
    const review = buildSnapshotConflictReviewAction({ conflict, retry })
    input.setError(review.message)
    setStudioFeedbackToast({
      kind: "error",
      message: review.message,
      action: {
        label: review.actionLabel,
        onClick: () => void review.onConfirm(),
      },
    })
  }

  function setStudioFeedbackToast(
    next:
      | StudioFeedbackToastState
      | null
      | ((current: StudioFeedbackToastState | null) => StudioFeedbackToastState | null),
  ) {
    if (typeof next === "function" || next === null) return
    showStudioFeedbackToast({
      kind: next.kind,
      // The queue's English sentences, in the reader's language.
      message: localizeCodevalancheStudioComposerQueueNotice(next.message),
      ...(next.presentation ? { presentation: next.presentation } : {}),
      action: next.action || (next.redoSnapshotId
        ? {
            label: next.actionLabel || studioT("studio.undo.reapplyAction"),
            onClick: () => void handleReapplyUndoneChanges(next.redoSnapshotId!),
          }
        : undefined),
    })
  }

  async function handleReapplyUndoneChanges(
    snapshotId: string,
    reviewedConflictAuthority?: CodevalancheWorkspaceSnapshotConflictAuthority,
  ) {
    try {
      const result = await postUndoChange(input.workspaceId, { restoreSnapshotId: snapshotId, reviewedConflictAuthority })
      if (!result.ok && result.failure === "http") {
        const conflict = readSnapshotRestoreConflict(result.body)
        if (conflict) {
          presentSnapshotConflictReview(
            conflict,
            (nextAuthority) => handleReapplyUndoneChanges(snapshotId, nextAuthority),
          )
          return
        }
      }
      const confirmation = result.ok ? confirmedUndoBody(result.body) : null
      if (!confirmation) {
        input.refresh()
        throw codevalancheUndoRequestError(result, studioT("studio.undo.reapplyFailed"))
      }
      reportChangedFiles(confirmation, true, "studio.undo.changesReapplied")
    } catch (reapplyError) {
      reportFailure(presentCodevalancheFailure(reapplyError, studioT("studio.undo.reapplyFailed")))
    }
  }

  return {
    runningReviewCompare,
    runningReviewHasAcceptedWrite,
    setRunningReviewHasAcceptedWrite,
    resetRunningReviewCompare: () => setReview(null),
    handleOpenRunningReviewChanges,
    handleUndoChangedFiles,
    setStudioFeedbackToast,
  }
}

type AgentUndoReply = {
  error?: string
  redoSnapshotId?: string | null
  result?: CodevalancheStudioUndoRecovery | null
  /** The reviewed identity the server acted on, echoed back for the card. */
  selection?: {
    workspaceId?: string
    operationRunId?: string
    operationRevision?: string
  }
  conflict?: SnapshotRestoreConflictPayload
}

function confirmedUndoBody(payload: AgentUndoReply | null): AgentUndoReply | null {
  return payload && typeof payload === "object" && "ok" in payload && payload.ok === true ? payload : null
}

function changedUndoBody(result: StudioRequestResult<AgentUndoReply | null>): AgentUndoReply | null {
  const body = result.body as AgentUndoReply | null
  return body && typeof body === "object" && readCodevalancheStudioUndoFiles(false, body.result) !== "unchanged" ? body : null
}

function isUndoPlan(plan: CodevalancheStudioUndoPlanPayload | undefined): plan is CodevalancheStudioUndoPlanPayload {
  if (plan?.mode === "none" || plan?.mode === "refused") return true
  return plan?.mode === "operation" && typeof plan.operationRunId === "string" && Boolean(plan.operationRunId) &&
    typeof plan.operationRevision === "string" && Boolean(plan.operationRevision) &&
    Array.isArray(plan.affectedPaths) && plan.affectedPaths.length > 0 && plan.affectedPaths.every(path => typeof path === "string")
}

function postUndoChange(workspaceId: string, json: object) {
  return studioRequest<AgentUndoReply | null>(codevalancheRoutePath("/api/codevalanche/workspaces/:param/agent-undo", workspaceId), {
    method: "POST",
    json,
    timeoutMs: CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS,
  })
}

function codevalancheUndoRequestError(result: StudioRequestResult<unknown>, fallback: string) {
  return !result.ok && result.failure === "timeout"
    ? new CodevalancheReadableError(studioT("studio.failure.appBusy"))
    : createCodevalancheStudioRequestError(result.body, fallback)
}

function readSnapshotRestoreConflict(payload: unknown): SnapshotRestoreConflictPayload | null {
  if (!payload || typeof payload !== "object") return null
  const conflict = (payload as AgentUndoReply).conflict
  if (
    !conflict ||
    (
      conflict.code !== "snapshot_restore_conflicts_unreviewed" &&
      conflict.code !== "snapshot_restore_conflict_authority_stale"
    ) ||
    typeof conflict.reason !== "string" ||
    !conflict.reviewedConflictAuthority ||
    !Array.isArray(conflict.reviewedConflictAuthority.conflicts)
  ) {
    return null
  }
  return conflict
}
