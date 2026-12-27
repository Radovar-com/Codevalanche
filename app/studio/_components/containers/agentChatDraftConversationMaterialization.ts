import { readCreatedConversation } from "../../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { withoutCodevalancheStudioProjectFolders } from "../codevalancheStudioOwnFolderContext.ts"
import { captureCodevalancheBrowserDraftMaterialization } from "../codevalancheStudioBrowserDraftMaterialization.ts"
import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError, presentCodevalancheStudioFailure } from "../codevalancheStudioFailureMessage.ts" // #155 (b), #191
import type { StudioAction } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft, StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage.ts"
import { patchStudioChatComposerRunDraft, type StudioChatComposerRunDraftPatch } from "./studioComposerRunDraftModel.ts"
import { copyAgentChatDraftRunSelection } from "./agentChatDesktopProtocolRunSelection.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
  isDraftWorkspaceConversationId,
  type CodevalancheWorkspaceConversationSummary,
} from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { readCodevalancheNativePermissionLaunchValue } from "../../../../lib/ai/codevalancheNativePermission.ts"
import { buildStudioChatConversationKey } from "./studioConversationChatState.ts"
import type { AgentMessageRequests } from "../../../../lib/generated/contracts/agent-message/index.ts"
import { codevalancheCreateWorkspaceConversationRequest } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export type AgentChatMaterializedRunContext = Pick<
  AgentMessageRequests["runs.queuedSteer"],
  "workspaceId" | "conversationId"
> & {
  conversationKey: string
  preservedDraftConversationId?: string
  selectedPath: string | null
  projectContext: { projectId: string; specId: string | null } | null | undefined
}

export type AgentChatSubmissionPresentation = {
  draftId: string
  conversationKey: string
}

export function beginAgentChatSubmissionPresentation(input: AgentChatSubmissionPresentation) {
  return { ...input }
}

export function isAgentChatSubmissionPresentationVisible(
  current: AgentChatSubmissionPresentation | null,
  conversationKey: string,
) {
  return current?.conversationKey === conversationKey
}

export function settleAgentChatSubmissionPresentation(
  current: AgentChatSubmissionPresentation | null,
  draftId: string,
) {
  return current?.draftId === draftId ? null : current
}

type CreateConversationResponse = {
  conversation?: Partial<Pick<CodevalancheWorkspaceConversationSummary, "id" | "workspaceId" | "permissionMode">>
  error?: string
}

export type AgentChatMaterializedDraft = {
  draft: StudioChatRunPromptDraft
  runContext: AgentChatMaterializedRunContext
  confirmedPermissionMode?: string
}

export type MaterializeAgentChatDraftConversationInput = {
  draft: StudioChatRunPromptDraft
  workspaceId: string
  workspaceRootDir?: string | null
  currentAttachmentBatchId: string
  fetchImpl: typeof fetch
  getActiveRunContext: () => AgentChatMaterializedRunContext
  buildComposerDraftFromCurrentChat: (
    patch: StudioChatComposerRunDraftPatch,
  ) => StudioChatComposerRunDraft
  isSourceDraftContentCurrent?: () => boolean
  writeStoredComposerDraftState: (
    workspaceId: string,
    conversationId: string,
    draft: StudioChatComposerRunDraft,
  ) => "preserved" | void
  dispatchDraftConversationPromptCleared: () => void
  patchActiveComposerDraft: (patch: StudioChatComposerRunDraftPatch) => void
  clearDraftConversationComposerState: () => void
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
}

export async function materializeAgentChatDraftConversationForSubmit(
  input: MaterializeAgentChatDraftConversationInput,
): Promise<AgentChatMaterializedDraft | null> {
  if (!isDraftWorkspaceConversationId(input.draft.conversationId)) return null
  const draft = isCodevalancheAgentDefaultRunChoice(input.draft.modelChoice) ? structuredClone(input.draft) : input.draft
  const permissionMode = readCodevalancheNativePermissionLaunchValue(draft.nativePermission?.value)
  const composerAtSend = input.buildComposerDraftFromCurrentChat({ body: "" })
  // The person may open another conversation meanwhile: its file and task are not this message's.
  const sourceContext = input.getActiveRunContext()
  const browserMaterialization = captureCodevalancheBrowserDraftMaterialization(input.workspaceId, draft.conversationId ?? DRAFT_WORKSPACE_CONVERSATION_ID)
  try {
    const { path, method } = codevalancheCreateWorkspaceConversationRequest(input.workspaceId)
    const response = await input.fetchImpl.call(
      globalThis,
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          initialPrompt: draft.body,
          idempotencyKey: `studio-send:${draft.id}`,
          // The conversation is born with the model and effort its first
          // message runs with. RETIRED (H98): a conversation created from
          // "New task" with no model of its own, whose choice lived only in
          // the local composer draft and fell back to the workspace default
          // after a restart.
          ...(draft.modelChoice ? { modelPreference: { modelChoice: copyAgentChatDraftRunSelection(draft).modelChoice, reasoningEffort: draft.reasoningEffort } } :
            { ...(draft.modelId?.trim() ? { modelId: draft.modelId } : {}), ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}) }),
          // N4 / B19: and with the permission mode it runs with, so a mode
          // picked on the New task (Full access included) stays with THIS
          // conversation, the only place an unrestricted mode is remembered.
          // "Nothing picked" is not a mode of the conversation's own.
          ...(permissionMode ? { permissionMode } : {}),
        }),
      },
    )
    const payload: CreateConversationResponse = readCreatedConversation(response.ok, await response.json().catch(() => null),
      { workspaceId: input.workspaceId }, response.status)
    const conversationId = payload.conversation?.id
    if (!response.ok) {
      throw createCodevalancheStudioRequestError(payload, studioT("studio.conversation.createFailedStatus", { status: response.status }))
    }
    if (typeof conversationId !== "string" || !conversationId.trim() || isDraftWorkspaceConversationId(conversationId) ||
      (payload.conversation?.workspaceId !== undefined && payload.conversation.workspaceId !== input.workspaceId)) {
      throw createCodevalancheStudioRequestError(payload, studioT("studio.conversation.createFailedNoId"))
    }
    browserMaterialization?.(conversationId)
    const materializedDraft = { ...draft, conversationId }
    const runContext: AgentChatMaterializedRunContext = {
      ...sourceContext,
      conversationId,
      conversationKey: buildStudioChatConversationKey(input.workspaceId, conversationId),
    }
    const ownPatch: StudioChatComposerRunDraftPatch = {
      body: "",
      executionContext: composerAtSend.executionContext ? draft.executionContext
        : withoutCodevalancheStudioProjectFolders(draft.executionContext, { id: input.workspaceId, rootDir: input.workspaceRootDir }),
      ...copyAgentChatDraftRunSelection(draft),
      reasoningEffort: draft.reasoningEffort,
      mode: draft.mode,
      attachments: draft.attachments,
      attachmentBatchId: draft.attachmentBatchId || input.currentAttachmentBatchId,
      workspaceRevision: draft.workspaceRevision,
    }
    const composerNow = input.buildComposerDraftFromCurrentChat(ownPatch)
    // New task may hold the next message by now. The conversation's own copy
    // carries the identity and references of the message that made it.
    const conversationDraft = {
      ...(composerNow.id === composerAtSend.id ? composerNow
        : patchStudioChatComposerRunDraft({ draft: composerAtSend, patch: ownPatch })),
      body: "",
    }
    if (input.writeStoredComposerDraftState(input.workspaceId, conversationId, conversationDraft) === "preserved") {
      runContext.preservedDraftConversationId = conversationId
    }
    // New task reuses its scope. The receipt can consume only the content it submitted.
    if (input.isSourceDraftContentCurrent?.() !== false) {
      input.dispatchDraftConversationPromptCleared()
      input.patchActiveComposerDraft({ body: "", executionContext: undefined })
      input.clearDraftConversationComposerState()
    }
    // An idempotent create returns the saved row, whose mode may differ from the request.
    const confirmedPermissionMode = permissionMode && payload.conversation?.workspaceId === input.workspaceId
      && payload.conversation.permissionMode === permissionMode ? permissionMode : undefined
    return { draft: materializedDraft, runContext, confirmedPermissionMode }
  } catch (error) {
    input.setError(presentCodevalancheStudioFailure(error, studioT("studio.conversation.createFailed")))
    return null
  }
}

/**
 * The New task box, emptied: words AND files.
 *
 * WHY (owner, 17 Oct 2026: a long paste sent from New task came back as a chip
 * in the NEXT New task). The chat-state multiplexer keeps one in-memory slice
 * per conversation key, and New task always has the same key. Materializing a
 * New task cleared that slice's prompt and its stored draft, but not its
 * `pendingChatAttachments`; the run settles (and releases its files) under the
 * NEW conversation's key, so nothing ever emptied the New task slice. The next
 * "New conversation" restored that slice and the draft hydration merged its
 * "live" chips into the empty saved draft. The files of a sent message belong
 * to the conversation it became, never to the next New task.
 *
 * The batch id is kept unless a fresh one is given: a run refused after
 * materialization restores its files into this box, and that restore only
 * recognises them inside their own batch.
 */
export function buildAgentChatDraftConversationComposerResetActions(input: { attachmentBatchId?: string } = {}): StudioAction[] {
  return [
    { type: "chat/setPrompt", prompt: "" },
    { type: "chat/setPendingAttachments", attachments: [] },
    ...(input.attachmentBatchId ? [{ type: "chat/setAttachmentBatchId", batchId: input.attachmentBatchId } as const] : []),
  ]
}

export function buildAgentChatDraftConversationKey(workspaceId: string) {
  return buildStudioChatConversationKey(workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID)
}
