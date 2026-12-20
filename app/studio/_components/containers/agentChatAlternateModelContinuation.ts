import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import type { CodevalancheNativePermission } from "../../../../lib/ai/codevalancheNativePermission.ts"
import type { CodevalancheGoalRecord } from "../../../../lib/agent/codevalancheAgentRuntimeContracts.ts"

export type AlternateModelOffer = {
  id: string
  runId: string
  workspaceId: string
  conversationId: string
  failedModelId: string
  draft: StudioChatPromptDraft
  activeGoal?: CodevalancheGoalRecord | null
  failureCode?: string
  quotaReset?: string | null
}

export type AlternateModelSubmission = {
  draft: StudioChatPromptDraft
  submittedModelId: string
  submittedModel: CodevalancheChatModelOption
  isPermissionPolicyCurrent: () => boolean
  activeGoalOverride?: CodevalancheGoalRecord | null
}

export function resolveAlternateModelContinuationGoal(
  draft: Pick<StudioChatPromptDraft, "id">,
  override: CodevalancheGoalRecord | null | undefined,
  resolve: (goal?: CodevalancheGoalRecord | null) => CodevalancheGoalRecord | null,
): CodevalancheGoalRecord | null {
  return draft.id.startsWith("usage-limit-continuation-") && override === null ? null : resolve(override)
}

type ContinuationPorts = {
  isCurrent: (offer: AlternateModelOffer) => boolean
  isCandidateCurrent: (candidate: CodevalancheChatModelOption) => boolean
  cancel: (offer: AlternateModelOffer) => Promise<{ ok: boolean; status: string; queuePaused: boolean }>
  select: (candidate: CodevalancheChatModelOption) => void
  awaitPermission: (candidate: CodevalancheChatModelOption) => Promise<{
    permission: CodevalancheNativePermission | null
    isCurrent: () => boolean
  } | null>
  submit: (input: AlternateModelSubmission) => Promise<boolean>
  newId: () => string
  now: () => string
}

export function createAlternateModelContinuationController() {
  const stopped = new Set<string>()
  const consumed = new Set<string>()
  const attempts = new Map<string, { id: string; createdAt: string }>()
  let pending = false
  return {
    async continue(offer: AlternateModelOffer, candidate: CodevalancheChatModelOption, ports: ContinuationPorts): Promise<boolean> {
      const current = () => ports.isCurrent(offer) && ports.isCandidateCurrent(candidate)
      if (pending || consumed.has(offer.id) || !candidate.modelChoice || !current()) return false
      pending = true
      try {
        if (!stopped.has(offer.id)) {
          const outcome = await ports.cancel(offer)
          const ended = outcome.status === "cancelled"
            || (outcome.status === "failed" && isAlternateModelUsageFailure(offer.failureCode))
          if (!outcome.ok || !ended || !outcome.queuePaused) return false
          stopped.add(offer.id)
        }
        if (!current()) return false
        ports.select(candidate)
        const permission = await ports.awaitPermission(candidate)
        if (!permission || !permission.isCurrent() || !current()) return false
        const harness = candidate.modelChoice.harnessId
        if (["codex", "claude-code", "zcode"].includes(harness ?? "") && permission.permission?.contractId !== harness) return false
        if (permission.permission && permission.permission.contractId !== harness) return false
        const draft = structuredClone(offer.draft)
        const attemptKey = JSON.stringify([offer.id, candidate.modelChoice])
        let attempt = attempts.get(attemptKey)
        if (!attempt) {
          attempt = { id: `usage-limit-continuation-${ports.newId()}`, createdAt: ports.now() }
          attempts.set(attemptKey, attempt)
        }
        draft.id = attempt.id
        draft.createdAt = attempt.createdAt
        draft.modelId = candidate.id
        draft.modelChoice = structuredClone(candidate.modelChoice)
        draft.reasoningEffort = candidate.defaultReasoningEffort ?? null
        draft.nativePermission = permission.permission ? structuredClone(permission.permission) : null
        delete draft.nativeParameter
        delete draft.nativeParameterBindingKey
        delete draft.replaceRunId
        delete draft.retryOfRunId
        delete draft.queueDelivery
        const accepted = await ports.submit({
          draft, submittedModelId: candidate.id, submittedModel: candidate,
          activeGoalOverride: structuredClone(offer.activeGoal ?? null),
          isPermissionPolicyCurrent: () => current() && permission.isCurrent(),
        })
        if (accepted) consumed.add(offer.id)
        return accepted
      } catch {
        return false
      } finally {
        pending = false
      }
    },
  }
}

type OfferListener = (offer: AlternateModelOffer) => void
const listeners = new Set<OfferListener>()
const usageFailureCodes = new Set(["codex_cli_usage_limit_reached", "claude_cli_rate_limited", "subscription_quota_exhausted"])

export function isAlternateModelUsageFailure(code: string | null | undefined): boolean {
  return typeof code === "string" && usageFailureCodes.has(code)
}

type OfferSource = {
  draft: StudioChatPromptDraft
  activeGoal?: CodevalancheGoalRecord | null
  runId: string | null | undefined
  runContext: { workspaceId: string; conversationId: string }
}

function publishOffer(input: OfferSource, failureCode?: string, quotaReset?: string | null): void {
  if (!input.runId) return
  const offer: AlternateModelOffer = {
    id: input.runId, runId: input.runId, ...input.runContext,
    ...(quotaReset !== undefined ? { quotaReset } : {}),
    failedModelId: input.draft.modelId, draft: structuredClone(input.draft),
    activeGoal: structuredClone(input.activeGoal ?? null), ...(failureCode ? { failureCode } : {}),
  }
  for (const listener of [...listeners]) {
    try { listener(offer) } catch { /* Offer presentation cannot alter the source run. */ }
  }
}

export function announceAlternateModelQuotaPause(input: OfferSource & {
  checkpoint: { status: string; resetAt?: string | null } | null | undefined
}): void {
  if (input.checkpoint?.status !== "paused_quota" || !input.runId) return
  publishOffer(input, undefined, input.checkpoint.resetAt ?? null)
}

export function announceAlternateModelUsageFailure(input: OfferSource & { failedReason: string | null | undefined; status: string }): void {
  if (input.status !== "failed" || !isAlternateModelUsageFailure(input.failedReason)) return
  publishOffer(input, input.failedReason!)
}

export function subscribeAlternateModelQuotaPause(listener: OfferListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
