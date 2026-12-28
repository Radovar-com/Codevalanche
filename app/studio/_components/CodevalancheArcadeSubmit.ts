import type { ArcadeAdmission, ArcadeNativeGameRequest } from "@/lib/contracts/arcade/hostContract.ts"
import type { CodevalancheComposerFastModeSubmission } from "@/app/studio/_components/codevalancheComposerFastModeBinding.ts"
import type { StudioChatSubmissionContext } from "@/app/studio/_components/codevalancheStudioChatPanelProps"
import { resolveCodevalancheComposerFastModeSubmissionForModel } from "@/app/studio/_components/codevalancheComposerFastModeBinding.ts"
import { hasCurrentCodevalancheStudioNativePermission } from "@/app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import { isCodevalancheDesktopAgentRunLiveStatus } from "@/app/studio/_components/containers/codevalancheDesktopAgentRunStorage"
import { buildAgentChatSubmitDraftPlan } from "@/app/studio/_components/containers/agentChatSubmitDraftPlan"
import { buildStudioChatPromptDraftId } from "@/app/studio/_components/containers/studioComposerDraftStorage"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { openPageTurn } from "@/lib/desktop/codevalancheOpenPage.ts"
import { hasComposerSecret } from "@/app/studio/_components/composerSecretText.ts"

type SubmitPorts = Parameters<typeof import("@/app/studio/_components/containers/agentChatSubmitEntryActions").createAgentChatSubmitEntryActions>[0]

// A separate typed game draft. Never steer or enqueue it, never copy other
// composer material, and preserve the selected model and native permissions.
export async function submitArcadeGame(
  ports: SubmitPorts,
  request: ArcadeNativeGameRequest,
  fastMode: CodevalancheComposerFastModeSubmission | null,
  executionContext: StudioChatSubmissionContext["executionContext"],
): Promise<ArcadeAdmission> {
  const {
    input, activeConversationKey, chat, agentChatRunActivity, composerDraftRef,
    annotationChips, materializingDraftsRef, isSubmittingRef, isEditingQueuedPrompt,
    readQueuedPrompts, pendingSteerAttemptRef, desktopAgentProjection, nativePermission, selectedHarnessId,
    permissionDiscovery, captureCurrentModelAuthorityTicket, isModelAuthorityTicketCurrent,
    resolveChatModelSelectionForSubmit, getActiveComposerDraftWorkspaceRevision, submitDraftAfterPermission,
  } = ports
  if (!request.isCurrent()) return "refused"
  if (!input.selectedWorkspace || request.workspaceId !== input.selectedWorkspace.id ||
      request.conversationId !== input.conversationId || input.readOnlyReason ||
      !request.prompt.trim() || request.prompt.length > 32768 || hasComposerSecret(request.prompt) ||
      (ports.activeConversationKeyRef?.current ?? activeConversationKey) !== activeConversationKey) return "refused"
  const current = ports.getConversationChatState?.(activeConversationKey) ?? chat
  if (agentChatRunActivity.isRunning || current.isRunningAgent || current.agentPrompt || current.pendingPrompt ||
      current.pendingChatAttachments.length || current.composerReferences.length ||
      composerDraftRef.current?.body || composerDraftRef.current?.pendingAdmissionKey ||
      annotationChips.chips.length || materializingDraftsRef.current.get(activeConversationKey) ||
      isSubmittingRef.current.has(activeConversationKey) || isEditingQueuedPrompt?.() ||
      ports.hasPendingInitialStart?.() || readQueuedPrompts().length ||
      pendingSteerAttemptRef.current.has(activeConversationKey) ||
      isCodevalancheDesktopAgentRunLiveStatus(desktopAgentProjection?.nativeRunStatus ?? desktopAgentProjection?.status) ||
      ports.readFigmaContext?.() || openPageTurn(input.selectedWorkspace.id, input.conversationId)) return "busy"

  const permission = structuredClone(ports.readNativePermissionForSubmit
    ? ports.readNativePermissionForSubmit() : nativePermission)
  const isPermissionPolicyCurrent = () => hasCurrentCodevalancheStudioNativePermission({
    harnessId: selectedHarnessId, permission, policyReady: permissionDiscovery.isPolicyCurrent(),
  })
  if (!isPermissionPolicyCurrent()) return "refused"
  const modelAuthorityTicket = captureCurrentModelAuthorityTicket()
  if (!modelAuthorityTicket || modelAuthorityTicket.conversationKey !== activeConversationKey) return "refused"
  const selection = resolveChatModelSelectionForSubmit()
  const plan = buildAgentChatSubmitDraftPlan({
    executionContext, activeWorkspaceRevision: getActiveComposerDraftWorkspaceRevision(),
    buildDraftId: buildStudioChatPromptDraftId, now: () => new Date().toISOString(),
    chat: { ...selection.chat, agentPrompt: request.prompt }, conversationId: input.conversationId,
    desktopModeEnabled: readCodevalancheDesktopModeFromGlobal().enabled,
    selectedChatModel: selection.selectedChatModel, selectedModelChoice: selection.selectedModelChoice,
    selectedChatModelIntelligence: selection.selectedChatModelIntelligence, nativePermission: permission,
  })
  if (plan.kind !== "ready" || plan.draft.attachments.length ||
      !isModelAuthorityTicketCurrent(modelAuthorityTicket) || !isPermissionPolicyCurrent()) return "refused"
  const nativeParameter = resolveCodevalancheComposerFastModeSubmissionForModel(plan.submittedModel, fastMode)
  const started = await submitDraftAfterPermission({
    isPermissionPolicyCurrent, modelAuthorityTicket,
    onConversationMaterialized: request.onConversationMaterialized,
    draft: nativeParameter ? { ...plan.draft, nativeParameter } : plan.draft,
    ...(plan.submittedModelId !== undefined ? { submittedModelId: plan.submittedModelId } : {}),
    submittedModel: plan.submittedModel,
  })
  return started ? "accepted" : "refused"
}
