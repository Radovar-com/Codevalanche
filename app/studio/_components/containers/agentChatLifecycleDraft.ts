"use client"

import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceAgentRequestMode } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { StudioChatPromptDraft } from "@/app/studio/_state/studioReducer"
import {
  buildStudioChatAttachmentBatchId,
  mapRunAttachmentsToPendingAttachments,
  mapStoredChatAttachmentsToPendingAttachments,
  type StoredStudioChatAttachmentSummary,
} from "./studioChatAttachmentModel.ts"
import { buildStudioChatComposerDraft, buildStudioChatPromptDraftId } from "./studioComposerDraftStorage.ts"
import type { StudioChatComposerDraft } from "./studioComposerDraftStorage.ts"

export function buildAgentChatLifecyclePromptDraft(input: {
  prompt: string
  run: CodevalancheWorkspaceAgentLoopRun | null
  sourceAttachments?: readonly StoredStudioChatAttachmentSummary[]
  conversationId: string
  mode: CodevalancheWorkspaceAgentRequestMode
  selectedWorkspaceId: string
  selectedChatModelId: string
  selectedChatModelIntelligence: StudioChatPromptDraft["reasoningEffort"]
  workspaceRevision: string
  attachmentBatchId?: string
  replaceRunId?: string | null
  retryOfRunId?: string | null
}): StudioChatPromptDraft {
  const run = input.run
  const attachments = run
    ? mapRunAttachmentsToPendingAttachments(run, input.selectedWorkspaceId)
    : mapStoredChatAttachmentsToPendingAttachments(input.sourceAttachments || [], input.selectedWorkspaceId)
  return {
    id: buildStudioChatPromptDraftId(),
    conversationId: input.conversationId,
    body: input.prompt,
    createdAt: new Date().toISOString(),
    workspaceRevision: input.workspaceRevision,
    attachments,
    modelId: run?.modelId || input.selectedChatModelId,
    reasoningEffort: input.selectedChatModelIntelligence,
    mode: input.mode,
    attachmentBatchId: run?.attachments[0]?.batchId ||
      input.sourceAttachments?.[0]?.batchId ||
      (attachments.length > 0 ? input.attachmentBatchId : undefined),
    replaceRunId: input.replaceRunId ?? null,
    retryOfRunId: input.retryOfRunId ?? null,
  }
}

export function buildAgentChatBranchPromptDraft(input: {
  body: string
  run: CodevalancheWorkspaceAgentLoopRun | null
  selectedWorkspaceId: string
  selectedChatModelId: string
  selectedChatModelIntelligence: StudioChatPromptDraft["reasoningEffort"]
  requestedMode: CodevalancheWorkspaceAgentRequestMode
  workspaceRevision: string
}): StudioChatComposerDraft {
  const run = input.run
  return buildStudioChatComposerDraft({
    modelId: run?.modelId || input.selectedChatModelId,
    reasoningEffort: input.selectedChatModelIntelligence,
    mode: input.requestedMode,
    body: buildAgentChatBranchPrompt({ body: input.body, run }),
    attachments: run ? mapRunAttachmentsToPendingAttachments(run, input.selectedWorkspaceId) : [],
    attachmentBatchId: run?.attachments[0]?.batchId || buildStudioChatAttachmentBatchId(),
    workspaceRevision: input.workspaceRevision,
  })
}

function buildAgentChatBranchPrompt(input: {
  body: string
  run: CodevalancheWorkspaceAgentLoopRun | null
}) {
  const run = input.run
  return [
    "Branch from this prior AI workspace message.",
    run ? `Source run: ${run.id}` : null,
    run ? `Original mode: ${run.mode}` : null,
    "",
    "Reference message:",
    input.body.trim(),
    "",
    "Continue from this point with the same governance boundaries and review expectations.",
  ].filter((line): line is string => line !== null).join("\n")
}
