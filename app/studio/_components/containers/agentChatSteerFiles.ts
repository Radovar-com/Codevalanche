import type { StudioChatEntryAttachmentSummary, StudioChatPendingAttachment } from "@/app/studio/_state/studioReducer"
import { isCodevalancheComposerSessionCommand, type CodevalancheComposerSteerAttempt } from "../../../../lib/ai/codevalancheComposerFollowUpContract.ts"
import { canSteerWithAttachments, canStopAndRedirect } from "./agentChatFollowUpSubmitPlan.ts"

/**
 * The files of a message steered into the live run, and Stop with words in
 * the box (owner mockup, 24 Oct 2026; steer route `materials` and `mode`).
 */

/** The steer route's limit: one attachment batch, at most twelve files. */
const STEER_FILES_LIMIT = 12

type SteerMaterial = NonNullable<CodevalancheComposerSteerAttempt["materials"]>[number]

/**
 * The attachment-store references a steer carries for these files, or null
 * when they cannot ride it: the harness takes no files live, one is still
 * uploading (or has no stored id), they span batches, or there are too many.
 * Null keeps today's rule -- the message waits in the queue with its files.
 */
export function selectAgentChatSteerMaterials(
  harnessId: string | null | undefined,
  files: readonly StudioChatPendingAttachment[],
): readonly SteerMaterial[] | null {
  if (files.length === 0) return []
  if (!canSteerWithAttachments(harnessId) || files.length > STEER_FILES_LIMIT) return null
  if (files.some((file) => file.status !== "ready" || !file.id || !file.batchId)) return null
  if (new Set(files.map((file) => file.batchId)).size !== 1) return null
  return files.map((file) => ({ type: "attachment" as const, batchId: file.batchId, id: file.id! }))
}

/** The chips its bubble shows: names and kinds, never bytes. */
export function summarizeAgentChatSteerFiles(files: readonly StudioChatPendingAttachment[]): StudioChatEntryAttachmentSummary[] {
  return files.flatMap((file) => file.id ? [{
    id: file.id, batchId: file.batchId, fileName: file.fileName, mimeType: file.mimeType, sizeBytes: file.sizeBytes, kind: file.kind,
  }] : [])
}

/**
 * Files already riding a steer whose answer is not in yet. They stay in the
 * composer until the agent has them (so a definite "not delivered" queues the
 * message WITH them), but they belong to that message: the next one typed
 * meanwhile never carries them a second time.
 */
const inFlight = new Map<string, Set<string>>()

const byMessage = new Map<string, { conversationKey: string; localIds: readonly string[] }>()

/** These files ride this steered message until it has its answer. */
export function holdAgentChatSteerFilesFor(messageId: string, conversationKey: string, localIds: readonly string[]): void {
  if (localIds.length === 0) return
  byMessage.set(messageId, { conversationKey, localIds: [...localIds] })
  holdAgentChatSteerFiles(conversationKey, localIds)
}

/** The files riding this steered message now. */
export function readAgentChatSteerFilesFor(messageId: string): readonly string[] {
  return byMessage.get(messageId)?.localIds ?? []
}

/** The message has its answer: its files are released, and returned (null when it carried none). */
export function settleAgentChatSteerFilesFor(messageId: string): { conversationKey: string; localIds: readonly string[] } | null {
  const held = byMessage.get(messageId)
  if (!held) return null
  byMessage.delete(messageId)
  releaseAgentChatSteerFiles(held.conversationKey, held.localIds)
  return held
}

export function readAgentChatSteerFilesInFlight(conversationKey: string): ReadonlySet<string> {
  return inFlight.get(conversationKey) ?? new Set()
}

export function holdAgentChatSteerFiles(conversationKey: string, localIds: readonly string[]): void {
  if (localIds.length === 0) return
  const held = inFlight.get(conversationKey) ?? new Set<string>()
  for (const id of localIds) held.add(id)
  inFlight.set(conversationKey, held)
}

export function releaseAgentChatSteerFiles(conversationKey: string, localIds: readonly string[]): void {
  const held = inFlight.get(conversationKey)
  if (!held) return
  for (const id of localIds) held.delete(id)
  if (held.size === 0) inFlight.delete(conversationKey)
}

/**
 * Stop pressed (or Esc) with words in the box: stop the running turn and
 * send them as the next one, in one step, as Esc + message does in Claude
 * Code. Only where the live run's harness can (`steerNow`) and only for words
 * that may be steered at all; anywhere else Stop only stops.
 */
export function canAgentChatStopAndRedirect(input: {
  readonly harnessId: string | null | undefined
  readonly isRunning: boolean
  readonly steerSupported: boolean
  readonly message: string
}): boolean {
  return input.isRunning && input.steerSupported && input.message.trim().length > 0
    && !isCodevalancheComposerSessionCommand(input.message) && canStopAndRedirect(input.harnessId)
}
