import type { StudioChatPendingAttachment } from "../../_state/studioReducer.ts"
import { StudioUiComposerDraftSchema } from "../../../../lib/codevalanche/studio/studioUiStateDocument.ts"
import { connectStudioWorkspaceStoredDraftsReader, noteStudioComposerDraftTooLongToSave, saveStudioWorkspaceComposerDraft } from "./studioDurableUiStateClient.ts"
import { awaitsAgentChatLostFollowUps, buildAgentChatLostDraftId, connectAgentChatLostFollowUpStorage, restoreAgentChatLostFollowUps, type AgentChatLostFollowUp, type AgentChatLostFollowUpSend } from "./agentChatLostFollowUps.ts"

/**
 * Where a message that did not get through waits while the app is closed: in
 * the project's drafts file, beside its conversation's draft and never in it,
 * under `<conversation>#unsent:<id>`. It is written, confirmed before a quit
 * and erased by Delete chat exactly like a draft (`studio_ui.rs` reads the
 * same mark); an older build keeps the words and ignores the entry.
 */
const UNSENT_MARK = "#unsent:"

/** The chat key is `<workspace>:<conversation>`. */
function place(item: Pick<AgentChatLostFollowUp, "conversationKey" | "id">) {
  const colon = item.conversationKey.indexOf(":")
  return {
    workspaceId: item.conversationKey.slice(0, colon),
    conversationId: `${item.conversationKey.slice(colon + 1)}${UNSENT_MARK}${item.id}`,
  }
}

/** A stored file by its ids; the bytes are in the project's attachment store. */
function storedFile(file: StudioChatPendingAttachment) {
  const { localId, id, batchId, fileName, mimeType, sizeBytes, kind, largePaste } = file
  return { localId, id, batchId, fileName, mimeType, sizeBytes, kind, ...(largePaste ? { largePaste } : {}) }
}

/**
 * Not kept: the permission (a file in the project must not grant one, so after
 * a restart Send again uses the one the composer shows) and the run that held
 * the conversation, which a restart ended.
 */
function save(item: AgentChatLostFollowUp): void {
  const { nativePermission: _permission, holdingRunId: _run, unconfirmedDraft: _draft, attachments, ...send } = item.send
  const draft = StudioUiComposerDraftSchema.safeParse({
    body: item.words,
    updatedAt: item.createdAt,
    unsentMessage: JSON.parse(JSON.stringify({ ...send, ...(attachments ? { attachments: attachments.map(storedFile) } : {}) })),
  })
  if (draft.success) saveStudioWorkspaceComposerDraft({ ...place(item), draft: draft.data, immediate: true })
  // Over the store's cap: the quit says so instead of closing over the words.
  else noteStudioComposerDraftTooLongToSave(place(item))
}

/** The message was taken by the queue, or the person gave it up. */
function forget(item: AgentChatLostFollowUp): void {
  saveStudioWorkspaceComposerDraft({ ...place(item), draft: null, immediate: true })
}

const text = (value: unknown): string | null => typeof value === "string" ? value : null

function readStoredFile(value: unknown): StudioChatPendingAttachment[] {
  const file = value as Partial<ReturnType<typeof storedFile>> | null
  if (!file || typeof file !== "object" || !text(file.localId) || !text(file.id) || !text(file.batchId) || !text(file.fileName)
    || !text(file.mimeType) || typeof file.sizeBytes !== "number" || (file.kind !== "image" && file.kind !== "document")) return []
  return [{ ...file as ReturnType<typeof storedFile>, previewUrl: null, status: "ready", error: null }]
}

/** The messages one conversation left unsent, oldest first, from the project's saved drafts. */
function readStored(conversationKey: string, drafts: Record<string, unknown>): AgentChatLostFollowUp[] {
  const prefix = place({ conversationKey, id: "" }).conversationId
  const box = StudioUiComposerDraftSchema.safeParse(drafts[prefix.slice(0, -UNSENT_MARK.length)])
  return Object.entries(drafts).flatMap(([key, value]) => {
    if (!key.startsWith(prefix)) return []
    const draft = StudioUiComposerDraftSchema.safeParse(value)
    if (!draft.success || !draft.data.body.trim()) return []
    // An older build that rewrote the file kept only the words.
    const kept = draft.data.unsentMessage ?? {}
    const id = key.slice(prefix.length)
    const send: AgentChatLostFollowUpSend = {
      sentMessage: text(kept.sentMessage) ?? draft.data.body,
      reason: text(kept.reason) ?? "queue_not_empty",
      retryOf: text(kept.retryOf),
      draftId: text(kept.draftId) ?? buildAgentChatLostDraftId(id),
      fastModeSubmission: kept.fastModeSubmission ?? null,
      capturedAt: text(kept.capturedAt) ?? undefined,
      executionContext: kept.executionContext,
      ...(text(kept.githubTaskContext) ? { githubTaskContext: text(kept.githubTaskContext)! } : {}),
      ...(kept.unconfirmed === true ? { unconfirmed: true } : {}),
      // Its words are no longer in the box: they stand as a bubble instead of being gone.
      ...(kept.inBox === true && box.success && box.data.body === draft.data.body ? { inBox: true } : {}),
      ...(Array.isArray(kept.references) ? { references: kept.references.flatMap((each) => text(each) ?? []) } : {}),
      // Always an exact list: without one, Send again would take the files of the message in the box.
      attachments: Array.isArray(kept.attachments) ? kept.attachments.flatMap(readStoredFile) : [],
    }
    return [{ id, conversationKey, words: draft.data.body, createdAt: draft.data.updatedAt, send }]
  }).sort((left, right) => left.createdAt.localeCompare(right.createdAt))
}

connectAgentChatLostFollowUpStorage({ save, forget })
// The conversation is opened: what it left unsent before the app closed stands in it again.
connectStudioWorkspaceStoredDraftsReader({
  needs: (workspaceId, conversationId) => awaitsAgentChatLostFollowUps(`${workspaceId}:${conversationId}`),
  read: (workspaceId, conversationId, drafts) => {
    const conversationKey = `${workspaceId}:${conversationId}`
    restoreAgentChatLostFollowUps(conversationKey, readStored(conversationKey, drafts))
  },
})
