import type { StudioChatPendingAttachment, StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import { captureAgentChatAttachmentSnapshot } from "./agentChatAttachmentSnapshot.ts"

/**
 * Files a person adds WHILE a run is going belong to the message they send next.
 *
 * WHY THIS EXISTS (owner, 7 Oct 2026: "dau paste dar nu se trimite în
 * atașament"). The composer refused every attachment during a run -- paste,
 * drop, "+" and Ctrl+U -- and the queued follow-up was built with no files at
 * all, although the durable queue carries attachments and runs them as the
 * next turn's input. The refusal existed because the composer's one list also
 * holds the RUNNING turn's own files until that turn settles
 * (`agentChatSubmittedDraftLifecycleOwner.ts` releases them then), so "the
 * list" could not be shown, counted or queued without resending them. This is
 * the one place that separates the two.
 *
 * `isRunning` is the container's ONE run answer (`resolveAgentChatRunActivity`),
 * never the optimistic reducer flag alone: a run this view only watches has no
 * `runningPrompt`, and its files are kept out of the saved draft from the
 * moment it is admitted (`releaseAgentChatSubmittedAttachments`), so after a
 * reload they cannot come back here as the next message's.
 */
export function selectAgentChatFollowUpAttachments(input: {
  isRunning: boolean
  pendingChatAttachments: readonly StudioChatPendingAttachment[]
  /** The draft the run was started with; its files belong to that turn. */
  runningPrompt: Pick<StudioChatPromptDraft, "attachments"> | null | undefined
}): StudioChatPendingAttachment[] {
  if (!input.isRunning) return captureAgentChatAttachmentSnapshot(input.pendingChatAttachments)
  const runningTurn = new Set((input.runningPrompt?.attachments ?? []).map((attachment) => attachment.localId))
  return captureAgentChatAttachmentSnapshot(input.pendingChatAttachments.filter((attachment) => !runningTurn.has(attachment.localId)))
}

/**
 * The saved composer draft without the files a run was just admitted with, or
 * null when it holds none of them.
 *
 * The files belong to the run from its admission on. This session's composer
 * list keeps them until the run settles (or restores them if it fails); the
 * SAVED draft lets go at once, so a reload during the run cannot bring them
 * back as files of the next message and send them a second time.
 */
export function releaseAgentChatSubmittedAttachments<T extends Pick<StudioChatPendingAttachment, "localId">>(
  savedAttachments: readonly T[] | null | undefined,
  submittedAttachments: readonly Pick<StudioChatPendingAttachment, "localId">[],
): T[] | null {
  if (!savedAttachments || submittedAttachments.length === 0) return null
  const submitted = new Set(submittedAttachments.map((attachment) => attachment.localId))
  if (!savedAttachments.some((attachment) => submitted.has(attachment.localId))) return null
  return savedAttachments.filter((attachment) => !submitted.has(attachment.localId))
}

export type AgentChatFollowUpQueuedAttachments =
  | { readonly kind: "uploading" }
  /** Files that could not be uploaded: the message waits until they are removed or attached again. */
  | { readonly kind: "failed"; readonly count: number }
  | {
    readonly kind: "ready"
    readonly attachments: StudioChatPendingAttachment[]
    readonly attachmentBatchId: string | undefined
  }

/**
 * The files a queued follow-up carries, in the shape the durable queue accepts.
 *
 * A file still uploading has no server identity yet; queuing the words without
 * it would silently split the message from its file, so the caller waits. The
 * queue row is a strict schema: the large-paste counts are a composer-only
 * display detail and are left out, the file itself travels. The batch is the
 * files' own, which is the one the queue dispatch checks them against.
 *
 * A file that could not be uploaded is not skipped either: the queued row used
 * to carry only the ready files while the red chip stayed behind in the
 * composer, so the message ran without it and nobody was told (owner, 9 Oct
 * 2026). The caller refuses to queue and says how many files failed.
 */
export function planAgentChatFollowUpQueuedAttachments(
  attachments: readonly StudioChatPendingAttachment[],
): AgentChatFollowUpQueuedAttachments {
  const failed = attachments.filter((attachment) => attachment.status === "error").length
  if (failed > 0) return { kind: "failed", count: failed }
  if (attachments.some((attachment) => attachment.status === "uploading")) return { kind: "uploading" }
  const ready = attachments
    .filter((attachment) => attachment.status === "ready" && attachment.id)
    .map(({ largePaste: _largePaste, ...attachment }) => attachment)
  return { kind: "ready", attachments: ready, attachmentBatchId: ready[0]?.batchId }
}
