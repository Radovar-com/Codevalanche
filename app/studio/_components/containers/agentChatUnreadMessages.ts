import type { StudioAction } from "@/app/studio/_state/studioReducer"
import type { StudioChatComposerRunDraft, StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage"
import type { StudioRunQueueProjectedPrompt } from "./agentChatQueueClientModel"
import type { UnreadMessageControls, UnreadSentMessage } from "../UnreadMessageActions"
import type { UnreadMessageAnswer } from "../../../../lib/agent/codevalancheUnreadMessageClient.ts"
import { splitCodevalancheFigmaContextPrompt } from "../../../../lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { readStudioAnnotatedTurnForDisplay } from "../previewAnnotationDisplay.ts"
import { buildCodevalancheStudioSteerMessageId } from "./codevalancheStudioSteerSegments.ts"

type UnreadRow = StudioChatRunPromptDraft & Partial<Pick<StudioRunQueueProjectedPrompt, "queueRowId" | "queueRowRevision">>

type UnreadMessagePorts = {
  liveRunId: string | null
  request: (message: UnreadSentMessage, action: "send_now" | "take_back") => Promise<UnreadMessageAnswer>
  readRows: () => readonly UnreadRow[]
  refreshRows: () => Promise<void>
  /** Hands the row to the running agent under the row's own id; true once the agent has it. */
  steerRow: (promptId: string) => Promise<boolean>
  /** Takes the row out of the queue for good; false when it is not there as shown. */
  removeRow: (row: { queueRowId: string; queueRowRevision: number }) => Promise<boolean>
  /** The box has files or references of its own, which are never replaced. */
  boxHasOwnFiles: () => boolean
  putInBox: (row: StudioChatRunPromptDraft) => void
  /** The same, for a conversation the person has left meanwhile: the box on screen is another's. */
  leaveInItsBox: (row: StudioChatRunPromptDraft) => void
  isCurrent: () => boolean
  warn: () => void
}

type OffScreenBox = {
  /** The box as that conversation left it. */
  words: string
  dispatch: (action: StudioAction) => void
  save: (draft: Pick<StudioChatComposerRunDraft, "body" | "attachments" | "references"> & { attachmentBatchId?: string; pendingAdmissionKey: undefined }) => void
}

/** Puts a returned row in the box of a conversation that is not on screen; words left there stay after it. */
export function leaveQueuedPromptInItsBox(row: StudioChatRunPromptDraft, box: OffScreenBox): void {
  const words = splitCodevalancheFigmaContextPrompt(row.displayBody ?? row.body).message
  const body = box.words.trim() ? `${words}\n\n${box.words}` : words
  const references = row.references ?? []
  box.dispatch({ type: "chat/setPrompt", prompt: body })
  box.dispatch({ type: "chat/setComposerReferences", references })
  box.dispatch({ type: "chat/setPendingAttachments", attachments: row.attachments })
  if (row.attachmentBatchId) box.dispatch({ type: "chat/setAttachmentBatchId", batchId: row.attachmentBatchId })
  box.save({ body, references, attachments: row.attachments, pendingAdmissionKey: undefined,
    ...(row.attachmentBatchId ? { attachmentBatchId: row.attachmentBatchId } : {}) })
}

export function createAgentChatUnreadMessages(ports: UnreadMessagePorts): UnreadMessageControls {
  const { liveRunId } = ports

  /** The row leaves the queue first, so the message can never be both in the box and sent. */
  async function bringBack(row: UnreadRow): Promise<boolean> {
    if (ports.boxHasOwnFiles()) return false
    // An annotation's element data would show in the box as text: its row keeps it, with Edit for the words.
    if (readStudioAnnotatedTurnForDisplay(row.displayBody ?? row.body)) return false
    const { queueRowId, queueRowRevision } = row
    if (!queueRowId || !queueRowRevision || !await ports.removeRow({ queueRowId, queueRowRevision })) {
      ports.warn()
      return true
    }
    // It is out of the queue: from here its own conversation keeps the words, on screen or not.
    if (ports.isCurrent()) ports.putInBox(row)
    else ports.leaveInItsBox(row)
    return true
  }

  async function sendNow(message: UnreadSentMessage) {
    // Refused: the agent has read it meanwhile, which is what was asked for.
    if (await ports.request(message, "send_now") === "failed") ports.warn()
  }

  return {
    liveRunId,
    sendNow,
    async takeBack(message) {
      const answer = await ports.request(message, "take_back")
      if (answer === "failed") ports.warn()
      if (answer !== "done") return
      // The engine put it in the queue, held. From there it goes to the box, or
      // stays in sight with Edit and Send when the box or the person is elsewhere.
      try { await ports.refreshRows() } catch {
        ports.warn()
        return
      }
      if (!ports.isCurrent()) return
      const sentId = buildCodevalancheStudioSteerMessageId(message.runId, message.messageId)
      const row = ports.readRows().find(({ queueDelivery }) => queueDelivery?.state === "paused" && queueDelivery.returnedMessageId === sentId)
      if (row) await bringBack(row)
    },
    async sendRowNow(row) {
      if (!liveRunId) return
      if (await ports.steerRow(row.id)) await sendNow({ runId: liveRunId, messageId: row.id, body: row.body })
    },
    async takeRowBack(row) {
      const current = ports.readRows().find((candidate) => candidate.id === row.id)
      if (!current || current.queueRowRevision !== row.queueRowRevision) {
        ports.warn()
        return true
      }
      return bringBack(current)
    },
  }
}
