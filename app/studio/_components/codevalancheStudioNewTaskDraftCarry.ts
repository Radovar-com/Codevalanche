/**
 * A New task's words travel with it when the person picks another project.
 *
 * WHAT WAS WRONG. The composer's project picker (and "Individual task") only
 * pushed `/studio?workspaceId=B&conversationId=draft-new`. The draft is stored
 * per project, and the composer remounts per project, so B opened with ITS OWN
 * New task slot: the prompt and @references the person had just typed vanished
 * from the box (or B's old unsent text showed up instead). The words were still
 * in A's slot, and the next "New task" click on A cleared that slot for good.
 *
 * WHAT CHANGES. Before the route moves, the live text, references and folder
 * context are written into B's New task slot through the same durable writer a
 * materialized conversation uses, so both the local cache and the server copy
 * agree. A's slot is then cleared, because the draft has moved, not been copied.
 *
 * NEVER OVER B'S OWN WORDS. When B already holds an unsent New task with text,
 * references or files, nothing is carried and A keeps its draft: picking A
 * again brings it back. One draft is never silently traded for another.
 *
 * FILES STAY WITH A. Pending attachments were uploaded into A's attachment
 * batch and cannot be resolved from B. So when the draft has files, the words
 * are still carried, but A's slot is NOT cleared: the files (and a copy of the
 * words) are still there when the person picks A again, instead of being
 * deleted by the next "New task" click on a slot we emptied.
 */
import { buildStudioChatAttachmentBatchId } from "./containers/studioChatAttachmentModel.ts"
import { clearStudioComposerDraftState, writeStudioComposerDraftStateDurably } from "./containers/studioComposerDraftContinuityActions.ts"
import {
  buildStudioChatComposerDraft,
  clearStoredComposerRunDraftState,
  readStoredComposerRunDraftState,
  type StudioChatComposerRunDraft,
  type StudioComposerDraftStorageSubject,
} from "./containers/studioComposerDraftStorage.ts"
import { CodevalancheComposerExecutionContextSchema } from "../../../lib/codevalanche/workspace/workspaceExecutionContextSchema.ts"
import { codevalancheExecutionPathKey, type CodevalancheComposerExecutionContext } from "../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"
import { readCodevalancheStudioProjectFolders } from "./codevalancheStudioProjectFolders.ts"

export type CodevalancheStudioNewTaskDraftCarryPorts = {
  /** Only what decides "B already has its own draft" is read back. */
  readTarget: (subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string) => StudioChatComposerRunDraft | { body: string; references?: readonly string[]; attachments: readonly unknown[]; executionContext?: CodevalancheComposerExecutionContext } | null
  write: (subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string, draft: StudioChatComposerRunDraft) => void
  clear: (subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string) => void
}

const defaultPorts: CodevalancheStudioNewTaskDraftCarryPorts = {
  readTarget: (subject, workspaceId, conversationId) => readStoredComposerRunDraftState(subject, workspaceId, conversationId, "")?.draft ?? null,
  write: writeStudioComposerDraftStateDurably,
  // The draft has moved, even one the previous New task had left there, which the shared clear keeps.
  clear: (subject, workspaceId, conversationId) => {
    clearStoredComposerRunDraftState(subject, workspaceId, conversationId)
    clearStudioComposerDraftState(subject, workspaceId, conversationId)
  },
}

export type CodevalancheStudioNewTaskDraftCarryResult = "nothing_to_carry" | "target_has_draft" | "carried" | "carried_files_kept"

export function carryCodevalancheStudioNewTaskDraft(input: {
  subject: StudioComposerDraftStorageSubject | undefined
  sourceWorkspaceId: string | null | undefined
  targetWorkspaceId: string
  conversationId: string
  body: string
  references: readonly string[]
  executionContext?: CodevalancheComposerExecutionContext
  carryEmptyFolders?: boolean
  pendingAttachmentCount: number
}, ports: CodevalancheStudioNewTaskDraftCarryPorts = defaultPorts): CodevalancheStudioNewTaskDraftCarryResult {
  if (!input.subject || !input.sourceWorkspaceId || input.sourceWorkspaceId === input.targetWorkspaceId) return "nothing_to_carry"
  // A's project folders were given to A alone; only folders the person added to this task move with it.
  const sourceProjectFolders = new Set(input.carryEmptyFolders === true ? []
    : readCodevalancheStudioProjectFolders(input.sourceWorkspaceId).map(codevalancheExecutionPathKey))
  const additionalFolderPaths = (input.executionContext?.additionalFolderPaths ?? [])
    .filter(folder => !sourceProjectFolders.has(codevalancheExecutionPathKey(folder)))
  // Never carry a workspace-specific Git checkout/worktree across workspaces.
  const carriedContext: CodevalancheComposerExecutionContext | undefined = additionalFolderPaths.length > 0
    ? { additionalFolderPaths: [...additionalFolderPaths], environment: null }
    : undefined
  const hasExplicitFolderCarry = input.carryEmptyFolders === true && additionalFolderPaths.length > 0
  // Only the words decide unless the user explicitly chose a folder to carry into Tasks.
  if (input.body.trim().length === 0 && input.references.length === 0 && !hasExplicitFolderCarry) return "nothing_to_carry"
  const target = ports.readTarget(input.subject, input.targetWorkspaceId, input.conversationId)
  const targetHasDraft = Boolean(target && (target.body.trim().length > 0 || (target.references?.length ?? 0) > 0 || target.attachments.length > 0))
  if (targetHasDraft) {
    if (!hasExplicitFolderCarry || !carriedContext || !target) return "target_has_draft"
    const mergedFolders = [...new Set([...(target.executionContext?.additionalFolderPaths ?? []), ...carriedContext.additionalFolderPaths])]
    const executionContext = { additionalFolderPaths: mergedFolders, environment: target.executionContext?.environment ?? null }
    if (!CodevalancheComposerExecutionContextSchema.safeParse(executionContext).success) return "target_has_draft"
    ports.write(input.subject, input.targetWorkspaceId, input.conversationId, buildStudioChatComposerDraft({
      body: target.body,
      references: target.references ?? [],
      executionContext,
      attachments: "attachments" in target && Array.isArray(target.attachments) ? [...target.attachments] as StudioChatComposerRunDraft["attachments"] : [],
      attachmentBatchId: ("attachmentBatchId" in target && typeof target.attachmentBatchId === "string" ? target.attachmentBatchId : undefined) || buildStudioChatAttachmentBatchId(),
      workspaceRevision: ("workspaceRevision" in target && typeof target.workspaceRevision === "string" ? target.workspaceRevision : ""),
      modelId: ("modelId" in target && typeof target.modelId === "string" ? target.modelId : ""),
      reasoningEffort: ("reasoningEffort" in target ? target.reasoningEffort ?? null : null),
      mode: ("mode" in target && target.mode ? target.mode : "chat"),
    }))
    return "carried"
  }
  // Only clear the source for a context the destination draft reader accepts.
  // A checkout-only draft has no words to protect, but its destination still belongs to B.
  const destination = target?.executionContext?.environment
    ? { additionalFolderPaths: carriedContext?.additionalFolderPaths ?? target.executionContext.additionalFolderPaths,
        environment: target.executionContext.environment }
    : carriedContext
  if (destination && !CodevalancheComposerExecutionContextSchema.safeParse(destination).success) return "nothing_to_carry"
  ports.write(input.subject, input.targetWorkspaceId, input.conversationId, buildStudioChatComposerDraft({
    // The body byte for byte, as the first-run seed keeps it: a prompt is user text.
    body: input.body,
    references: input.references,
    ...(destination ? { executionContext: destination } : {}),
    // Files belong to A's batch; B gets a fresh one (see FILES STAY WITH A).
    attachments: [],
    attachmentBatchId: buildStudioChatAttachmentBatchId(),
    // Unknown revision and no model: B's own opening rules pick them, as for any New task.
    workspaceRevision: "",
    modelId: "",
    reasoningEffort: null,
    mode: "chat",
  }))
  if (input.pendingAttachmentCount > 0) return "carried_files_kept"
  if (input.body.trim().length > 0 || input.references.length > 0) {
    ports.clear(input.subject, input.sourceWorkspaceId, input.conversationId)
  }
  return "carried"
}
