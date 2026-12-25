"use client"

import { useEffect, useRef, useState } from "react"
import { markLocalFallback } from "../../../../lib/client-runtime/codevalancheLocalFallback.ts"
import type { QuotaPause } from "../../../../lib/agent/codevalancheQuotaPause.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import type { CodevalancheNativePermission } from "../../../../lib/ai/codevalancheNativePermission.ts"
import { isCodevalancheAlternateModelCandidate } from "../codevalancheStudioContinueAlternateModel.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import { createAlternateModelContinuationController, isAlternateModelUsageFailure, subscribeAlternateModelQuotaPause,
  type AlternateModelOffer, type AlternateModelSubmission } from "./agentChatAlternateModelContinuation.ts"

type Input = {
  workspaceId: string
  conversationId: string
  authorityIdentity: string
  selectedModelId: string
  currentRun?: { runId: string | null; quotaPause?: QuotaPause } | null
  options: readonly CodevalancheChatModelOption[]
  limitFlags: Readonly<Record<string, { severity: "reached" }>>
  isCurrent: () => boolean
  selectModel: (id: string) => boolean
  nativePermission: CodevalancheNativePermission | null
  nativePermissionAdmission: { read: () => "admitted" | "checking" | "unavailable" }
  submit: (input: AlternateModelSubmission) => Promise<boolean>
}

export type AlternateModelContinuationHandle = {
  quotaPause?: QuotaPause
  offer: AlternateModelOffer | null
  busy: boolean
  stopNotice?: "studio.core.agentBackgroundWorkStoppedUnconfirmed" | "studio.core.queueRetryUnconfirmed"
    | "studio.runRefusal.queuePauseFailed"
  onCancelResume?: () => Promise<boolean>
  onContinue: (model: CodevalancheChatModelOption) => Promise<boolean>
}

function currentQuotaPause(input: Input) {
  const pause = input.currentRun?.quotaPause
  return pause && pause.runId === input.currentRun?.runId && pause.workspaceId === input.workspaceId
    && pause.conversationId === input.conversationId ? pause : undefined
}

export function useAlternateModelContinuation(input: Input): AlternateModelContinuationHandle {
  const [offer, setOffer] = useState<AlternateModelOffer | null>(null)
  const [busy, setBusy] = useState(false)
  const [controller] = useState(createAlternateModelContinuationController)
  const latest = useRef(input)
  const activeOffer = useRef<{ offer: AlternateModelOffer; authority: string; targetId?: string } | null>(null)
  const alive = useRef(true)
  const committing = useRef(new Set<() => void>())
  const clicking = useRef(false)
  const confirmedStops = useRef(new Set<string>())
  const retryStop = useRef<{ key: string; requestId: string; current: () => boolean } | null>(null)
  const [stopNotice, setStopNotice] = useState<{
    scope: string; message: NonNullable<AlternateModelContinuationHandle["stopNotice"]>
  } | null>(null)
  const [cancelledRun, setCancelledRun] = useState<string | null>(null)
  const pause = currentQuotaPause(input)
  const quotaPause = pause?.runId === cancelledRun ? undefined : pause
  const stopScope = JSON.stringify([input.workspaceId, input.conversationId, input.authorityIdentity,
    quotaPause?.runId ?? offer?.runId, quotaPause?.toolCallId, offer?.failureCode])

  useEffect(() => {
    latest.current = input
    const held = activeOffer.current
    if (held && (!input.isCurrent() || held.authority !== input.authorityIdentity || held.offer.workspaceId !== input.workspaceId
      || held.offer.conversationId !== input.conversationId
      || (input.currentRun?.runId && input.currentRun.runId !== held.offer.runId && !clicking.current)
      || (input.selectedModelId !== held.offer.failedModelId && input.selectedModelId !== held.targetId))) {
      activeOffer.current = null
      setOffer(null)
    }
    for (const listener of [...committing.current]) listener()
  })

  useEffect(() => {
    alive.current = true
    const unsubscribe = subscribeAlternateModelQuotaPause((next) => {
      const current = latest.current
      if (!current.isCurrent() || next.workspaceId !== current.workspaceId || next.conversationId !== current.conversationId
        || next.failedModelId !== current.selectedModelId) return
      activeOffer.current = { offer: next, authority: current.authorityIdentity }
      setOffer(next)
    })
    return () => {
      alive.current = false
      activeOffer.current = null
      unsubscribe()
      for (const listener of [...committing.current]) listener()
    }
  }, [])

  async function cancelSource(source: Pick<AlternateModelOffer, "runId" | "workspaceId" | "conversationId" | "failureCode">
    & { toolCallId?: string }, current: () => boolean, reason?: string) {
    const refused = { ok: false, status: "unknown", queuePaused: false }
    if (!current()) return refused
    setStopNotice(null)
    const [
      { createCodevalancheAgentProtocolRequestId, requestCodevalancheAgentRunCancel },
      { readCodevalancheAgentSubscriptionQuotaDetails },
      { readCodevalancheAgentStopResult },
      { stopAgentChatDesktopRun },
      { operationContracts },
    ] = await Promise.all([
      import("../../../../lib/agent/codevalancheAgentProtocolClient.ts"),
      import("../../../../lib/agent/codevalancheAgentSubscriptionQuotaContract.ts"),
      import("../../../../lib/agent/codevalancheAgentStopResult.ts"),
      import("./agentChatStopRunActions.ts"),
      import("../../../../lib/generated/contracts/agent-actions/index.ts"),
    ])
    if (!current()) return refused
    const codes = operationContracts["runs.cancel"].policy.values
    const { runId } = source
    let before: Awaited<ReturnType<typeof readCodevalancheAgentStopResult>>
    try {
      before = await readCodevalancheAgentStopResult(runId)
    } catch {
      if (current()) markLocalFallback("stop.preflight")
      return refused
    }
    const state = before?.state
    if (!current() || !state || state.workspace?.id !== source.workspaceId
      || state.workspace.conversationId !== source.conversationId
      || !Array.isArray(state.toolCalls) || !Array.isArray(state.pendingApprovalIds)) return refused
    const lastCall = state.toolCalls.at(-1)
    const failedQuota = reason !== undefined && state.status === "failed" && isAlternateModelUsageFailure(source.failureCode)
      && state.failedReason === source.failureCode
    const previouslyStopped = !source.failureCode && state.status === codes.confirmedStatus[0] && confirmedStops.current.has(stopScope)
    const pausedQuota = !source.failureCode && state.status === "running" && lastCall?.status === "resolved"
      && !state.cancelRequested && (!source.toolCallId || lastCall.toolCallId === source.toolCallId)
      && Boolean(readCodevalancheAgentSubscriptionQuotaDetails(lastCall.output))
      && !state.toolCalls.some(call => !call || call.status === "requested" || call.status === "running")
      && state.pendingApprovalIds.length === 0
    if (!pausedQuota && !failedQuota && !previouslyStopped) return refused

    const key = JSON.stringify([stopScope, reason ?? codes.defaultReason[0]])
    const previous = retryStop.current
    const requestId = previous?.key === key && previous.current()
      ? previous.requestId : createCodevalancheAgentProtocolRequestId("req_cancel")
    // The generated client rejects terminal and queue evidence from unsuccessful HTTP replies.
    const response = requestCodevalancheAgentRunCancel({ runId, requestId, reason, autoCancelIfSafe: true })
    // Only the shared Stop interpreter may reread the run after the last timeout.
    const [outcome, [delivery]] = await Promise.all([
      stopAgentChatDesktopRun({ runId, response }),
      Promise.allSettled([response]),
    ])
    if (!current()) return refused
    if (delivery.status === "rejected") markLocalFallback("stop.receipt")
    const receipt = delivery.status === "fulfilled" ? delivery.value : undefined
    retryStop.current = receipt ? null : { key, requestId, current }
    if (!failedQuota && outcome.stopped && (!receipt || receipt.runId === runId)) {
      confirmedStops.current.add(stopScope)
    }
    if (!receipt || outcome.pending) {
      // The events journal can confirm the run, never the queue pause.
      setStopNotice({ scope: stopScope, message: outcome.stopped
        ? "studio.core.queueRetryUnconfirmed" : "studio.core.agentBackgroundWorkStoppedUnconfirmed" })
      return refused
    }
    if (receipt.runId !== runId || receipt.answerKept) return refused

    const status = failedQuota ? "failed" : codes.confirmedStatus[0]
    const event = (failedQuota ? "run.failed" : "run.cancelled") satisfies
      keyof typeof import("../../../../lib/generated/contracts/agent-message/index.ts").agentMessageRunEventLabels
    const alreadyEnded = (failedQuota || previouslyStopped) && outcome.ended
      && receipt.error === codes.terminalErrorPrefix[0] + runId + ":" + event
      && (!receipt.state || receipt.state.status === status)
    const confirmed = receipt.ok && (failedQuota ? receipt.state?.status === status : outcome.stopped)
    if (!confirmed && !alreadyEnded) return refused
    if (!receipt.queuePause?.attempted || !receipt.queuePause.paused) {
      setStopNotice({ scope: stopScope, message: receipt.queuePause?.attempted
        ? "studio.runRefusal.queuePauseFailed" : "studio.core.queueRetryUnconfirmed" })
      return refused
    }
    return { ok: true, status, queuePaused: true }
  }

  async function onCancelResume(): Promise<boolean> {
    const held = activeOffer.current
    const source = quotaPause ?? (held && held.offer === offer && held.offer.quotaReset !== undefined && !held.offer.failureCode
      ? held.offer : null)
    if (!source || clicking.current || cancelledRun === source.runId) return false
    const current = () => alive.current && latest.current.isCurrent()
      && latest.current.workspaceId === source.workspaceId && latest.current.conversationId === source.conversationId
      && (!latest.current.currentRun?.runId || latest.current.currentRun.runId === source.runId)
      && (quotaPause ? currentQuotaPause(latest.current)?.toolCallId === quotaPause.toolCallId
        && latest.current.authorityIdentity === input.authorityIdentity
        : activeOffer.current === held && latest.current.authorityIdentity === held?.authority)
    clicking.current = true
    setBusy(true)
    try {
      const result = await cancelSource(source, current)
      if (!current() || !result.ok || !result.queuePaused) return false
      setCancelledRun(source.runId)
      activeOffer.current = null
      setOffer(null)
      return true
    } finally {
      clicking.current = false
      if (alive.current) setBusy(false)
    }
  }

  async function onContinue(candidate: CodevalancheChatModelOption): Promise<boolean> {
    const held = activeOffer.current
    if (!held || clicking.current) return false
    clicking.current = true
    setBusy(true)
    const scopeCurrent = () => alive.current && activeOffer.current === held && latest.current.isCurrent()
      && latest.current.workspaceId === held.offer.workspaceId && latest.current.conversationId === held.offer.conversationId
      && latest.current.authorityIdentity === held.authority
      && (!latest.current.currentRun?.runId || latest.current.currentRun.runId === held.offer.runId)
    const candidateCurrent = () => {
      const current = latest.current
      const option = current.options.find(model => model.id === candidate.id)
      return Boolean(option && JSON.stringify(option.modelChoice) === JSON.stringify(candidate.modelChoice)
        && isCodevalancheAlternateModelCandidate(option, held.offer.failedModelId, current.limitFlags))
    }
    try {
      const accepted = await controller.continue(held.offer, candidate, {
        isCurrent: scopeCurrent,
        isCandidateCurrent: candidateCurrent,
        cancel: source => cancelSource({ ...source, toolCallId: quotaPause?.toolCallId },
          () => scopeCurrent() && candidateCurrent(), "continue_with_another_model"),
        select: () => {
          held.targetId = candidate.id
          if (!latest.current.selectModel(candidate.id) && latest.current.selectedModelId !== candidate.id) {
            throw new StudioContainerError("alternate_model_selection_refused")
          }
        },
        awaitPermission: () => new Promise((resolve) => {
          let settled = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const finish = (value: { permission: CodevalancheNativePermission | null; isCurrent: () => boolean } | null) => {
            if (settled) return
            settled = true
            committing.current.delete(check)
            if (timer) clearTimeout(timer)
            resolve(value)
          }
          const check = () => {
            if (!scopeCurrent() || !candidateCurrent()) return finish(null)
            const current = latest.current
            if (current.selectedModelId !== candidate.id) return
            const admission = current.nativePermissionAdmission.read()
            if (admission === "unavailable") return finish(null)
            if (admission !== "admitted") return
            const permission = current.nativePermission
            if (permission && permission.contractId !== candidate.modelChoice?.harnessId) return
            finish({ permission, isCurrent: () => scopeCurrent() && candidateCurrent()
              && latest.current.selectedModelId === candidate.id
              && latest.current.nativePermissionAdmission.read() === "admitted"
              && JSON.stringify(latest.current.nativePermission) === JSON.stringify(permission) })
          }
          committing.current.add(check)
          timer = setTimeout(() => finish(null), 15_000)
          check()
        }),
        submit: (submission) => latest.current.submit(submission),
        newId: () => crypto.randomUUID(),
        now: () => new Date().toISOString(),
      })
      if (accepted && alive.current) setOffer(null)
      return accepted
    } finally {
      clicking.current = false
      if (alive.current) setBusy(false)
    }
  }

  const stalePause = offer?.quotaReset !== undefined && input.currentRun !== undefined && offer.runId !== quotaPause?.runId
  return { offer: stalePause ? null : offer, quotaPause, busy, onContinue, onCancelResume,
    stopNotice: stopNotice?.scope === stopScope ? stopNotice.message : undefined }
}
