"use client"

import { useEffect, useRef, useState } from "react"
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
  const [cancelledRun, setCancelledRun] = useState<string | null>(null)
  const pause = currentQuotaPause(input)
  const quotaPause = pause?.runId === cancelledRun ? undefined : pause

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
    & { toolCallId?: string }, current: () => boolean, reason: string) {
    const { getCodevalancheAgentRunEvents, requestCodevalancheAgentRunCancel } =
      await import("../../../../lib/agent/codevalancheAgentProtocolClient.ts")
    const { readCodevalancheAgentSubscriptionQuotaDetails } =
      await import("../../../../lib/agent/codevalancheAgentSubscriptionQuotaContract.ts")
    if (!current()) return { ok: false, status: "unknown", queuePaused: false }
    const before = await getCodevalancheAgentRunEvents(source.runId)
    const state = before.state
    const lastCall = state?.toolCalls.at(-1)
    const failedQuota = state?.status === "failed" && isAlternateModelUsageFailure(source.failureCode)
      && state.failedReason === source.failureCode
    const previouslyStopped = state?.status === "cancelled" && confirmedStops.current.has(source.runId)
    const pausedQuota = !source.failureCode && state?.status === "running" && lastCall?.status === "resolved"
      && !state.cancelRequested && (!source.toolCallId || lastCall.toolCallId === source.toolCallId)
      && Boolean(readCodevalancheAgentSubscriptionQuotaDetails(lastCall.output))
      && !state.toolCalls.some(call => call.status === "requested" || call.status === "running")
      && state.pendingApprovalIds.length === 0
    if (!current() || !before.ok || before.runId !== source.runId
      || state?.workspace?.id !== source.workspaceId || state.workspace.conversationId !== source.conversationId
      || (!pausedQuota && !failedQuota && !previouslyStopped)) {
      return { ok: false, status: "unknown", queuePaused: false }
    }
    const stopped = await requestCodevalancheAgentRunCancel({ runId: source.runId, reason, autoCancelIfSafe: true })
    const queuePause = "queuePause" in stopped ? stopped.queuePause as { paused?: boolean } | null : null
    if (failedQuota) return { ok: stopped.runId === source.runId, status: "failed", queuePaused: queuePause?.paused === true }
    if (previouslyStopped) return { ok: stopped.runId === source.runId, status: "cancelled", queuePaused: queuePause?.paused === true }
    if (stopped.ok && stopped.runId === source.runId && stopped.state?.status === "cancelled") confirmedStops.current.add(source.runId)
    return { ok: stopped.ok && stopped.runId === source.runId,
      status: stopped.state?.status ?? "unknown", queuePaused: queuePause?.paused === true }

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
      const result = await cancelSource(source, current, "user")
      if (!result.ok || result.status !== "cancelled" || !result.queuePaused) return false
      if (alive.current) setCancelledRun(source.runId)
      if (current()) {
        activeOffer.current = null
        setOffer(null)
      }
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
  return { offer: stalePause ? null : offer, quotaPause, busy, onContinue, onCancelResume }
}
