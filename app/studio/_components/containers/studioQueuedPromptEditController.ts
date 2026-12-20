import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import {
  resolveAgentChatQueuedPromptEditDisposition,
  type AgentChatQueueAuthority,
} from "./agentChatQueueAuthorityClient.ts"

export type StudioQueuedPromptEditComposerState = {
  body: string
  modelId?: string
  modelChoice?: StudioChatRunPromptDraft["modelChoice"]
  references?: StudioChatPromptDraft["references"]
  reasoningEffort: StudioChatPromptDraft["reasoningEffort"]
  attachments: StudioChatPromptDraft["attachments"]
  attachmentBatchId?: string
  orchestr\u0061tionRequested?: boolean
}

export function buildStudioQueuedPromptEditComposerFingerprint(
  state: StudioQueuedPromptEditComposerState,
) {
  return JSON.stringify({
    body: state.body,
    modelId: state.modelId,
    modelChoice: state.modelChoice,
    references: state.references ?? [],
    reasoningEffort: state.reasoningEffort,
    attachments: state.attachments,
    attachmentBatchId: state.attachmentBatchId,
    orchestr\u0061tionRequested: state.orchestr\u0061tionRequested,
  })
}

export async function submitStudioQueuedPromptEdit(input: {
  promptId: string
  queuedDraft: StudioChatRunPromptDraft | null
  submittedComposerFingerprint: string
  getCurrentComposerFingerprint: () => string
  isSubmissionCurrent: () => boolean
  queueAuthority: Pick<AgentChatQueueAuthority, "editByPromptId" | "refresh">
  clearEditTarget: () => void
  clearComposer: () => void
  restoreSubmittedDraft: () => void
  setError: (message: string | null) => void
  showSuccess: (message: string) => void
}) {
  const result = input.queuedDraft
    ? await input.queueAuthority.editByPromptId(input.promptId, input.queuedDraft)
    : { ok: false as const, reason: "row_not_found" }
  if (!result.ok && result.reason === "row_not_found") {
    await input.queueAuthority.refresh()
  }
  if (!input.isSubmissionCurrent()) return result.ok

  input.clearEditTarget()
  const disposition = resolveAgentChatQueuedPromptEditDisposition(result)
  const composerUnchanged = input.getCurrentComposerFingerprint() === input.submittedComposerFingerprint
  if (result.ok) {
    if (composerUnchanged) input.clearComposer()
    input.setError(null)
    if (disposition.successMessage) input.showSuccess(disposition.successMessage)
    return true
  }
  if (composerUnchanged && input.queuedDraft) input.restoreSubmittedDraft()
  input.setError(disposition.error)
  return false
}
