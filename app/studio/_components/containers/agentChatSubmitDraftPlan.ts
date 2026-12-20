import { captureAgentChatAttachmentSnapshot } from "./agentChatAttachmentSnapshot.ts"
import type {
  ChatModelIntelligenceLevel,
  CodevalancheChatModelOption,
} from "../CodevalancheStudioModelPicker.tsx"
import type { CodevalancheRunModelChoice, CodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheAgentDefaultChoiceCodec.ts"
import { sameAgentChatNativeDefaultChoice } from "./agentChatNativeDefaultSelection.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { agentChatModelChoiceBindsSelection } from "./agentChatRunRouteSelection.ts"
import type {
  StudioChatPendingAttachment,
  StudioChatPromptDraft,
} from "../../_state/studioReducer.ts"
import type { CodevalancheNativePermission } from "../../../../lib/ai/codevalancheNativePermission.ts"
import {
  supportsStudioChatAttachmentsModel,
} from "./studioChatModelRouting.ts"
import type { CodevalancheStudioMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"

type AgentChatSubmitDraftPlanChatState = {
  agentPrompt: string
  attachmentBatchId: string
  chatModelOptions: CodevalancheChatModelOption[]
  isRunningAgent: boolean
  pendingChatAttachments: StudioChatPendingAttachment[]
  selectedChatModelId?: string
  selectedChatRunChoice?: CodevalancheAgentDefaultChoice
}
export type AgentChatSubmitDraftPlanInput = {
  executionContext?: StudioChatPromptDraft["executionContext"]
  activeWorkspaceRevision?: string
  buildDraftId: () => string
  restoredAdmissionKey?: string
  restoredAdmissionCreatedAt?: string
  /** The words the person sees in the composer when the transport body carries hidden context (Figma). */
  displayPrompt?: string
  chat: AgentChatSubmitDraftPlanChatState
  conversationId?: string
  desktopModeEnabled: boolean
  now: () => string
  nativePermission?: CodevalancheNativePermission | null
  selectedChatModel: CodevalancheChatModelOption | null
  /** Exact selection-time identity retained even if discovery no longer lists the harness. */
  selectedModelChoice?: CodevalancheRunModelChoice
  selectedChatModelIntelligence: ChatModelIntelligenceLevel | null
}

export type AgentChatSubmitDraftPlan =
  | { kind: "queue" }
  // R3-8/R3-15 (lane B4): the refusal is Codevalanche's own copy, so it stays a
  // key until the composer renders it. These sentences were English literals
  // and reached a Romanian composer untranslated.
  | { kind: "error"; message: CodevalancheStudioMessage }
  | {
    kind: "ready"
    draft: StudioChatPromptDraft
    submittedModel: CodevalancheChatModelOption | null
    submittedModelId: string
  }
  | { kind: "ready"; draft: Exclude<StudioChatRunPromptDraft, StudioChatPromptDraft>; submittedModel: null; submittedModelId?: never }

/**
 * The refusal for a message that still shows files that could not be uploaded,
 * or null when it shows none.
 *
 * A send used to take only the `ready` files and skip the rest without a word:
 * the words went, the red chips stayed in the composer, and the agent never
 * saw those files (owner, 9 Oct 2026: 2 of 4 images). The message now waits,
 * with its words and every file still in the composer, until the person
 * removes the failed files or attaches them again -- the same shape as waiting
 * for an upload (`studio.composer.submit.waitForUploads`).
 */
export function buildAgentChatFailedAttachmentsRefusal(
  attachments: readonly Pick<StudioChatPendingAttachment, "status">[],
): CodevalancheStudioMessage | null {
  const count = attachments.filter((attachment) => attachment.status === "error").length
  return count > 0 ? { key: "studio.composer.submit.attachmentsFailed", values: { count } } : null
}

export function buildAgentChatSubmitDraftPlan(input: AgentChatSubmitDraftPlanInput): AgentChatSubmitDraftPlan {
  if (input.chat.isRunningAgent) {
    return { kind: "queue" }
  }

  const readyAttachments = captureAgentChatAttachmentSnapshot(input.chat.pendingChatAttachments.filter((attachment) =>
    attachment.status === "ready" && attachment.id,
  ))
  const attachmentBatchId = input.chat.attachmentBatchId
  const failedAttachments = buildAgentChatFailedAttachmentsRefusal(input.chat.pendingChatAttachments)
  if (failedAttachments) {
    return { kind: "error", message: failedAttachments }
  }
  if (input.chat.pendingChatAttachments.some((attachment) => attachment.status === "uploading")) {
    return { kind: "error", message: { key: "studio.composer.submit.waitForUploads" } }
  }

  const submittedPrompt = input.chat.agentPrompt
  if (!submittedPrompt.trim() && readyAttachments.length === 0) {
    return { kind: "error", message: { key: "studio.composer.submit.promptRequired" } }
  }

  if (input.chat.selectedChatRunChoice) {
    const modelChoice = decodeCodevalancheAgentDefaultChoice(input.chat.selectedChatRunChoice)
    if (!modelChoice || input.selectedChatModelIntelligence !== null || Object.hasOwn(input.chat, "selectedChatModelId")
      || input.selectedModelChoice && !sameAgentChatNativeDefaultChoice(modelChoice, input.selectedModelChoice)) {
      return { kind: "error", message: { key: "studio.composer.submit.chooseModelAgain" } }
    }
    return { kind: "ready", submittedModel: null, draft: {
      ...(input.executionContext ? { executionContext: structuredClone(input.executionContext) } : {}),
      id: input.restoredAdmissionKey?.trim() || input.buildDraftId(), conversationId: input.conversationId,
      body: submittedPrompt, displayBody: input.displayPrompt ?? submittedPrompt, createdAt: (input.restoredAdmissionKey?.trim() && input.restoredAdmissionCreatedAt) || input.now(), workspaceRevision: input.activeWorkspaceRevision,
      attachments: readyAttachments, modelChoice,
      ...(input.nativePermission ? { nativePermission: input.nativePermission } : {}),
      reasoningEffort: null, mode: "write", attachmentBatchId: readyAttachments.length > 0 ? attachmentBatchId : undefined,
    } }
  }

  if (
    !input.desktopModeEnabled &&
    readyAttachments.length > 0 &&
    !supportsStudioChatAttachmentsModel(input.chat.selectedChatModelId ?? "")
  ) {
    return { kind: "error", message: { key: "studio.composer.submit.attachmentsUnsupported" } }
  }
  if (!input.chat.selectedChatModelId?.trim()) {
    return { kind: "error", message: { key: "studio.composer.submit.chooseModel" } }
  }

  // A harness-declared slash command is ordinary native input. Codevalanche does
  // not reinterpret it into a separate execution mode or transport.
  const submittedModelId = input.chat.selectedChatModelId
  const submittedModel =
    input.chat.chatModelOptions.find((model) => model.id === submittedModelId) || input.selectedChatModel
  const submittedModelChoice = input.selectedModelChoice ?? submittedModel?.modelChoice
  // The one binding check every surface that starts a turn uses (the preview
  // annotation too); it is the desktop admission authority's own rule.
  if (
    !submittedModelChoice || isCodevalancheAgentDefaultRunChoice(submittedModelChoice)
    || !agentChatModelChoiceBindsSelection({ selectedModelId: submittedModelId, modelChoice: submittedModelChoice })
  ) {
    return { kind: "error", message: { key: "studio.composer.submit.chooseModelAgain" } }
  }
  const initialDraft: StudioChatPromptDraft = {
    ...(input.executionContext ? { executionContext: structuredClone(input.executionContext) } : {}),
    id: input.restoredAdmissionKey?.trim() || input.buildDraftId(),
    conversationId: input.conversationId,
    body: submittedPrompt,
    displayBody: input.displayPrompt ?? submittedPrompt,
    createdAt: (input.restoredAdmissionKey?.trim() && input.restoredAdmissionCreatedAt) || input.now(),
    workspaceRevision: input.activeWorkspaceRevision,
    attachments: readyAttachments,
    modelId: submittedModelId,
    ...(submittedModelChoice ? { modelChoice: submittedModelChoice } : {}),
    ...(input.nativePermission ? { nativePermission: input.nativePermission } : {}),
    reasoningEffort: input.selectedChatModelIntelligence,
    // Codevalanche does not project a permission/sandbox concept onto the harness.
    // The mode is retained only as presentation/run-concurrency metadata.
    mode: "write",
    attachmentBatchId: readyAttachments.length > 0 ? attachmentBatchId : undefined,
  }
  return {
    kind: "ready",
    draft: initialDraft,
    submittedModel,
    submittedModelId,
  }
}
