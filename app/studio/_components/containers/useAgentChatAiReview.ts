"use client"

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { startTransition, useEffect, useRef, useState } from "react"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { showStudioFeedbackToast } from "@/app/_components/studioFeedbackToast"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
import { CodevalancheStudioServerRefusalError, formatCodevalancheStudioFailure, readCodevalancheStudioServerReason } from "../codevalancheStudioFailureMessage"
import {
  applyCodevalancheStudioHunkChoices, buildAiReviewDecisionKey, buildAiReviewHunkDecisionKey,
  loadCodevalancheStudioAiReviewLedger, mergeCodevalancheStudioAiReviewDecisionState,
  persistCodevalancheStudioAiReviewComment, persistCodevalancheStudioAiReviewCommentDelete,
  persistCodevalancheStudioAiReviewCommentEdit, persistCodevalancheStudioAiReviewDecision,
  rollbackCodevalancheStudioAiReviewDecision,
  type CodevalancheStudioAiReviewCommentState, type CodevalancheStudioAiReviewCommentSaveResult,
  type CodevalancheStudioAiReviewCommentEditResult, type CodevalancheStudioAiReviewDecision,
  type CodevalancheStudioHunkChoice,
} from "./agentChatAiReviewDecisions"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"

/** Owns the optimistic review state, ledger reads, and review write actions for one mounted chat. */
export function useAgentChatAiReviewState() {
  const [aiReviewDecisions, setAiReviewDecisions] = useState<Record<string, "accepted" | "rejected">>({})
  const aiReviewDecisionsRef = useRef(aiReviewDecisions)
  const aiReviewConfirmedDecisionsRef = useRef(aiReviewDecisions)
  const aiReviewDecisionGenerationRef = useRef(0)
  const [aiReviewComments, setAiReviewComments] = useState<CodevalancheStudioAiReviewCommentState>({})
  const aiReviewCommentGenerationRef = useRef(0)
  const pendingAiReviewCommentsRef = useRef(new Set<string>())
  const aiReviewDecisionRequestVersionRef = useRef(new Map<string, number>())
  const aiReviewDecisionWriteTailRef = useRef(new Map<string, Promise<void>>())
  return { aiReviewDecisions, setAiReviewDecisions, aiReviewDecisionsRef, aiReviewConfirmedDecisionsRef,
    aiReviewDecisionGenerationRef, aiReviewComments, setAiReviewComments, aiReviewCommentGenerationRef,
    pendingAiReviewCommentsRef, aiReviewDecisionRequestVersionRef, aiReviewDecisionWriteTailRef }
}

type ReviewState = ReturnType<typeof useAgentChatAiReviewState>
type ReviewInput = {
  selectedWorkspace: { id: string }
  conversationId: string
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}

function showPartialReviewNotice() {
  showStudioFeedbackToast({ kind: "notice", message: studioT("studio.review.invalid.decisionsResponse") })
}

export function useAgentChatAiReviewLedger(input: ReviewInput, state: ReviewState) {
  const { aiReviewDecisionsRef, aiReviewConfirmedDecisionsRef, aiReviewDecisionGenerationRef,
    aiReviewCommentGenerationRef, aiReviewDecisionRequestVersionRef, setAiReviewDecisions, setAiReviewComments } = state
  useEffect(() => {
    let cancelled = false
    const workspaceId = input.selectedWorkspace.id
    aiReviewDecisionsRef.current = {}
    aiReviewConfirmedDecisionsRef.current = {}
    aiReviewDecisionGenerationRef.current = 0
    aiReviewCommentGenerationRef.current = 0
    aiReviewDecisionRequestVersionRef.current.clear()
    setAiReviewDecisions({})
    setAiReviewComments({})
    const loadReviewLedger = (retryOnStale: boolean) => {
      const startedGeneration = aiReviewDecisionGenerationRef.current
      const startedCommentGeneration = aiReviewCommentGenerationRef.current
      void loadCodevalancheStudioAiReviewLedger({ workspaceId })
      .then((loaded) => {
        if (cancelled) return
        const currentGeneration = aiReviewDecisionGenerationRef.current
        if (
          startedGeneration !== currentGeneration ||
          startedCommentGeneration !== aiReviewCommentGenerationRef.current
        ) {
          if (retryOnStale) loadReviewLedger(false)
          return
        }
        const next = mergeCodevalancheStudioAiReviewDecisionState(
          loaded.decisions, aiReviewDecisionsRef.current, startedGeneration, currentGeneration,
        )
        aiReviewConfirmedDecisionsRef.current = { ...loaded.decisions }
        aiReviewDecisionsRef.current = next
        setAiReviewDecisions(next)
        setAiReviewComments(loaded.comments)
        if (loaded.invalidRows?.length) showPartialReviewNotice()
      })
      .catch(() => {
        // Review annotations are optional UI state. A malformed or unavailable
        // ledger fails closed to no active decisions and never blocks chat.
      })
    }
    loadReviewLedger(true)
    return () => {
      cancelled = true
    }
  }, [input.selectedWorkspace.id])
}

type ReviewActionPorts = {
  input: ReviewInput
  state: ReviewState
  workspaceRevisionWorkspaceIdRef: { current: string }
  setStudioFeedbackToast: (next: StudioFeedbackToastState) => void
  router: { refresh: () => void }
}

export function createAgentChatAiReviewHandlers(ports: ReviewActionPorts) {
  const { input, state, workspaceRevisionWorkspaceIdRef, setStudioFeedbackToast, router } = ports
  const { aiReviewDecisionsRef, aiReviewConfirmedDecisionsRef, aiReviewDecisionGenerationRef,
    aiReviewCommentGenerationRef, pendingAiReviewCommentsRef, aiReviewDecisionRequestVersionRef,
    aiReviewDecisionWriteTailRef, setAiReviewDecisions, setAiReviewComments } = state
  async function handleReviewFileDecision(inputDecision: {
    runId: string
    path: string
    decision: CodevalancheStudioAiReviewDecision
    scope?: "file" | "hunk"
    hunkId?: string | null
    diffSha256?: string | null
    operationId?: string | null
  }) {
    const workspaceId = input.selectedWorkspace.id
    const key = inputDecision.scope === "hunk"
      ? buildAiReviewHunkDecisionKey(
          inputDecision.runId,
          inputDecision.path,
          inputDecision.diffSha256 || "",
          inputDecision.hunkId || "",
        )
      : buildAiReviewDecisionKey(
          inputDecision.runId,
          inputDecision.path,
          inputDecision.diffSha256,
          inputDecision.operationId,
        )
    const previous = aiReviewDecisionsRef.current[key]
    const requestVersion = (aiReviewDecisionRequestVersionRef.current.get(key) || 0) + 1
    aiReviewDecisionRequestVersionRef.current.set(key, requestVersion)
    const optimistic = { ...aiReviewDecisionsRef.current, [key]: inputDecision.decision }
    aiReviewDecisionsRef.current = optimistic
    setAiReviewDecisions(optimistic)
    const precedingWrite = aiReviewDecisionWriteTailRef.current.get(key)
    const pendingWrite = (async () => {
      if (precedingWrite) await precedingWrite.catch(() => {})
      await persistCodevalancheStudioAiReviewDecision({
        workspaceId,
        runId: inputDecision.runId,
        path: inputDecision.path,
        decision: inputDecision.decision,
        scope: inputDecision.scope,
        hunkId: inputDecision.hunkId,
        diffSha256: inputDecision.diffSha256,
        operationId: inputDecision.operationId,
      })
    })()
    aiReviewDecisionWriteTailRef.current.set(key, pendingWrite)
    try {
      await pendingWrite
      if (workspaceRevisionWorkspaceIdRef.current === workspaceId) {
        aiReviewConfirmedDecisionsRef.current = {
          ...aiReviewConfirmedDecisionsRef.current,
          [key]: inputDecision.decision,
        }
        aiReviewDecisionGenerationRef.current++
        if (aiReviewDecisionRequestVersionRef.current.get(key) === requestVersion) {
          const committed = { ...aiReviewDecisionsRef.current, [key]: inputDecision.decision }
          aiReviewDecisionsRef.current = committed
          setAiReviewDecisions(committed)
        }
      }
    } catch (error) {
      if (
        workspaceRevisionWorkspaceIdRef.current === workspaceId &&
        aiReviewDecisionRequestVersionRef.current.get(key) === requestVersion
      ) {
        const rolledBack = rollbackCodevalancheStudioAiReviewDecision(
          aiReviewDecisionsRef.current,
          key,
          inputDecision.decision,
          previous,
          aiReviewConfirmedDecisionsRef.current[key] ?? null,
        )
        aiReviewDecisionsRef.current = rolledBack
        setAiReviewDecisions(rolledBack)
      }
      input.setError(formatCodevalancheStudioFailure("studio.controls.review.decisionFailed", readCodevalancheStudioServerReason(error))) // Lot G — G1 (UI-14 part 2)
    } finally {
      if (aiReviewDecisionWriteTailRef.current.get(key) === pendingWrite) {
        aiReviewDecisionWriteTailRef.current.delete(key)
      }
    }
  }
  async function handleReviewHunkComment(inputComment: {
    runId: string
    path: string
    hunkId: string
    diffSha256: string
    comment: string
  }): Promise<CodevalancheStudioAiReviewCommentSaveResult> {
    const workspaceId = input.selectedWorkspace.id
    const key = buildAiReviewHunkDecisionKey(inputComment.runId, inputComment.path, inputComment.diffSha256, inputComment.hunkId)
    if (pendingAiReviewCommentsRef.current.has(key)) return { status: "busy" }
    pendingAiReviewCommentsRef.current.add(key)
    input.setError(null)
    try {
      const decision = await persistCodevalancheStudioAiReviewComment({
        workspaceId,
        ...inputComment,
      })
      if (workspaceRevisionWorkspaceIdRef.current === workspaceId) {
        aiReviewCommentGenerationRef.current++
        setAiReviewComments((current) => ({ ...current, [key]: [...(current[key] || []), decision] }))
      }
      // The POST response is the confirmation. A failed ledger refresh cannot
      // turn it into a failed save or cause another POST.
      const refresh = () => {
        const startedGeneration = aiReviewCommentGenerationRef.current
        return loadCodevalancheStudioAiReviewLedger({ workspaceId }).then((loaded) => {
          if (
            workspaceRevisionWorkspaceIdRef.current === workspaceId &&
            aiReviewCommentGenerationRef.current === startedGeneration
          ) {
            setAiReviewComments(loaded.comments)
            if (loaded.invalidRows?.length) showPartialReviewNotice()
          }
        })
      }
      void refresh().catch(() => { void refresh().catch(() => {}) })
      return { status: "committed", decision }
    } catch (error) {
      if (error instanceof CodevalancheStudioServerRefusalError) {
        const message = formatCodevalancheStudioFailure("studio.controls.review.commentFailed", readCodevalancheStudioServerReason(error))
        input.setError(message)
        return { status: "refused", message }
      }
      const message = studioT("studio.componentCopy.saveUnconfirmed")
      input.setError(message)
      return { status: "unconfirmed", message }
    } finally {
      pendingAiReviewCommentsRef.current.delete(key)
    }
  }
  async function handleReviewHunkCommentEdit(inputEdit: {
    commentId: string
    expectedRevision: number
    comment: string
  }): Promise<CodevalancheStudioAiReviewCommentEditResult> {
    const workspaceId = input.selectedWorkspace.id
    const key = `edit:${inputEdit.commentId}`
    if (pendingAiReviewCommentsRef.current.has(key)) return { status: "busy" }
    pendingAiReviewCommentsRef.current.add(key)
    input.setError(null)
    try {
      const decision = await persistCodevalancheStudioAiReviewCommentEdit({ workspaceId, ...inputEdit })
      if (workspaceRevisionWorkspaceIdRef.current === workspaceId) {
        aiReviewCommentGenerationRef.current++
        setAiReviewComments((current) => Object.fromEntries(
          Object.entries(current).map(([hunkKey, comments]) => [
            hunkKey,
            comments.map((comment) => comment.id === decision.id ? decision : comment),
          ]),
        ))
      }
      const refresh = () => {
        const startedGeneration = aiReviewCommentGenerationRef.current
        return loadCodevalancheStudioAiReviewLedger({ workspaceId }).then((loaded) => {
          if (
            workspaceRevisionWorkspaceIdRef.current === workspaceId &&
            aiReviewCommentGenerationRef.current === startedGeneration
          ) {
            setAiReviewComments(loaded.comments)
            if (loaded.invalidRows?.length) showPartialReviewNotice()
          }
        })
      }
      void refresh().catch(() => { void refresh().catch(() => {}) })
      return { status: "committed", decision }
    } catch (error) {
      if (error instanceof CodevalancheStudioServerRefusalError) {
        const message = formatCodevalancheStudioFailure("studio.controls.review.commentEditFailed", readCodevalancheStudioServerReason(error))
        input.setError(message)
        return { status: "refused", message }
      }
      const message = studioT("studio.componentCopy.saveUnconfirmed")
      input.setError(message)
      return { status: "unconfirmed", message }
    } finally {
      pendingAiReviewCommentsRef.current.delete(key)
    }
  }
  async function handleReviewHunkCommentDelete(inputDelete: {
    commentId: string
    expectedRevision: number
  }) {
    const workspaceId = input.selectedWorkspace.id
    input.setError(null)
    try {
      await persistCodevalancheStudioAiReviewCommentDelete({ workspaceId, ...inputDelete })
      if (workspaceRevisionWorkspaceIdRef.current === workspaceId) aiReviewCommentGenerationRef.current++
      const startedGeneration = aiReviewCommentGenerationRef.current
      const loaded = await loadCodevalancheStudioAiReviewLedger({ workspaceId })
      if (
        workspaceRevisionWorkspaceIdRef.current === workspaceId &&
        aiReviewCommentGenerationRef.current === startedGeneration
      ) {
        setAiReviewComments(loaded.comments)
        if (loaded.invalidRows?.length) showPartialReviewNotice()
      }
    } catch (error) {
      input.setError(formatCodevalancheStudioFailure("studio.controls.review.commentDeleteFailed", readCodevalancheStudioServerReason(error))) // Lot G — G1 (UI-14 part 2)
    }
  }
  async function handleApplyHunkChoices(inputApply: {
    runId: string
    snapshotId: string
    path: string
    diffSha256: string
    choices: readonly CodevalancheStudioHunkChoice[]
  }) {
    input.setError(null)
    try {
      const completion = await applyCodevalancheStudioHunkChoices({
        workspaceId: input.selectedWorkspace.id,
        conversationId: input.conversationId || "default",
        ...inputApply,
      })
      setStudioFeedbackToast({
        kind: "success",
        message: completion?.selfSha256
          ? studioT("studio.review.appliedHunksChain", { path: inputApply.path, chain: completion.selfSha256.slice(0, 12) })
          : studioT("studio.review.appliedHunks", { path: inputApply.path }),
      })
      startTransition(() => { dispatchCodevalancheStudioWorkspaceFilesChanged(); router.refresh() })
    } catch (error) {
      input.setError(formatCodevalancheStudioFailure("studio.controls.review.hunkChoicesFailed", readCodevalancheStudioServerReason(error))) // Lot G — G1 (UI-14 part 2)
    }
  }
  return { handleReviewFileDecision, handleReviewHunkComment, handleReviewHunkCommentEdit,
    handleReviewHunkCommentDelete, handleApplyHunkChoices }
}
