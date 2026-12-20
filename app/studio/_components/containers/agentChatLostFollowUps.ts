import type { StudioChatPendingAttachment, StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import { selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments.ts"
import { captureAgentChatAttachmentSnapshot } from "./agentChatAttachmentSnapshot.ts"
/**
 * A message that really did not get through (owner mockup, 24 Oct 2026,
 * point 5): the durable queue answered that it would not take it, so it is
 * neither with the agent nor waiting. It stays in the conversation as the
 * person's own bubble -- their words, untouched -- with one small line,
 * "Didn't get through", and Send again. RETIRED HERE: the words put back into
 * the box (or glued under newer typing there) with a red "not queued" toast.
 *
 * An outcome nobody knows is NOT this: that message may be in the queue
 * already, and it keeps its own path.
 *
 * One list per conversation, outside React: the submit actions are rebuilt
 * on every render and the transcript reads the list wherever it is drawn.
 * Send again goes through the conversation's CURRENT queue door (the latest
 * render's), never a door captured when the message was lost.
 */
export type AgentChatLostFollowUpSend = Readonly<{
  /** Exactly what was handed to the queue (may carry the Figma block after the words). */
  sentMessage: string
  reason: string
  retryOf: string | null
  fastModeSubmission: unknown
  capturedAt: string | undefined
  executionContext: unknown
  /** The GitHub issue or PR the message was prepared from (Astra 45), sent with it again. */
  githubTaskContext?: string
  nativePermission?: import("@/lib/ai/codevalancheNativePermission").CodevalancheNativePermission | null
  /**
   * n10-S5.7: exactly these files go with the message (a start the route
   * refused while the conversation was busy). Absent: the composer's files.
   */
  attachments?: readonly StudioChatPendingAttachment[]
  /**
   * n10-NATIV T6: the start was refused because THIS run holds the conversation. With Steer the
   * message goes into it (the way a message typed while the agent works does); with Queue it waits.
   */
  holdingRunId?: string
}>

export type AgentChatLostFollowUp = Readonly<{
  id: string
  conversationKey: string
  /** The person's own words, as the bubble shows them. */
  words: string
  createdAt: string
  send: AgentChatLostFollowUpSend
}>

type Door = (send: AgentChatLostFollowUpSend) => void

const EMPTY: readonly AgentChatLostFollowUp[] = Object.freeze([])
const lists = new Map<string, readonly AgentChatLostFollowUp[]>()
const doors = new Map<string, Door>()
const listeners = new Set<() => void>()
let counter = 0

function changed() {
  for (const listener of [...listeners]) listener()
}

/** The message is lost: it stands in its conversation as a bubble with Send again. */
export function keepAgentChatLostFollowUp(input: {
  conversationKey: string
  words: string
  send: AgentChatLostFollowUpSend
  now?: () => string
}): AgentChatLostFollowUp | null {
  if (!input.words.trim()) return null
  counter += 1
  const item: AgentChatLostFollowUp = Object.freeze({
    id: `lost-follow-up-${counter}`,
    conversationKey: input.conversationKey,
    words: input.words,
    createdAt: input.now?.() ?? new Date().toISOString(),
    send: Object.freeze({ ...input.send }),
  })
  lists.set(input.conversationKey, Object.freeze([...(lists.get(input.conversationKey) ?? EMPTY), item]))
  changed()
  return item
}

/** The conversation's lost messages, by its workspace and conversation (its chat key is `<workspace>:<conversation>`). */
export function readAgentChatLostFollowUps(workspaceId: string | null | undefined, conversationId: string | null | undefined): readonly AgentChatLostFollowUp[] {
  return workspaceId && conversationId ? lists.get(`${workspaceId}:${conversationId}`) ?? EMPTY : EMPTY
}

export function subscribeAgentChatLostFollowUps(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The conversation's current way to hand a message to its queue. */
export function registerAgentChatLostFollowUpDoor(conversationKey: string, door: Door): void {
  doors.set(conversationKey, door)
}

/**
 * The conversation is no longer open: it has no door until it is drawn again.
 *
 * A door is the closure of one container render, and that render's ports hold
 * the container's whole props -- the conversation report and its agent loop
 * history. Kept after the person moved on, every conversation ever opened
 * stayed in memory for the life of the window, and Send again could reach a
 * conversation that was not open through a stale render (performance audit,
 * 7 Nov 2026). Releasing it on switch and on unmount restores the contract
 * above: no door, the bubble stays.
 */
export function releaseAgentChatLostFollowUpDoor(conversationKey: string): void {
  doors.delete(conversationKey)
}

/**
 * Send again: the bubble leaves and the same words go to the queue once more,
 * the way they went the first time. Refused again, they come back as a new
 * bubble; taken, they are a queued message like any other. False when the
 * conversation has no door right now (it is not open): the bubble stays.
 */
export function sendAgentChatLostFollowUpAgain(id: string): boolean {
  for (const [conversationKey, list] of lists) {
    const item = list.find((candidate) => candidate.id === id)
    if (!item) continue
    const door = doors.get(conversationKey)
    if (!door) return false
    const rest = list.filter((candidate) => candidate.id !== id)
    if (rest.length > 0) lists.set(conversationKey, Object.freeze(rest))
    else lists.delete(conversationKey)
    changed()
    door(item.send)
    return true
  }
  return false
}

/**
 * Hand a message the start route refused to the conversation's queue, as a
 * queued message (Maintainer, 14 Nov 2026: a queued message was still running, so
 * the start was refused). False when the conversation has no door now.
 */
export function queueAgentChatRefusedStart(conversationKey: string, send: AgentChatLostFollowUpSend): boolean {
  const door = doors.get(conversationKey)
  if (!door) return false
  door(send)
  return true
}

/** The start route's answer when a queued message still runs in the conversation. */
export function isAgentChatQueueClaimActiveRefusal(error: unknown): boolean {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return /\bcodevalanche_desktop_conversation_queue_claim_active\b/u.test(text)
}

/**
 * n10-S5.7 (card S5): a start the route refused because the conversation was
 * busy joins its queue with its files. RETIRED HERE: such a message with files
 * was not queued (only words were), so it came back to the box as unsent.
 * The send carries exactly the refused draft's files, an empty list included,
 * so neither newer files in the box nor an absent one changes what the person sent.
 */
export function buildAgentChatRefusedStartSend(
  draft: Pick<StudioChatPromptDraft, "body" | "createdAt" | "executionContext" | "nativePermission" | "attachments">,
  holdingRunId?: string | null,
): AgentChatLostFollowUpSend {
  return {
    ...(holdingRunId?.trim() ? { holdingRunId: holdingRunId.trim() } : {}),
    sentMessage: draft.body, reason: "queue_not_empty", retryOf: null, fastModeSubmission: null,
    capturedAt: draft.createdAt, executionContext: draft.executionContext, nativePermission: draft.nativePermission ?? null,
    // S5-A01: always the exact list, also when empty. Left out, the door read "no list" and took
    // the box's files of the moment it was refused, which belong to the next message.
    attachments: captureAgentChatAttachmentSnapshot(draft.attachments),
  }
}

/**
 * The files a queued message carries. With `exact` (the refused start's own
 * files) they are those, even while that draft is still the view's running
 * prompt: the start was refused, so they never became the running turn's.
 * Otherwise the composer's files minus the running turn's, as before.
 */
export function selectAgentChatQueuedMessageFiles(input: {
  exact?: readonly StudioChatPendingAttachment[]
  isRunning: boolean
  pendingChatAttachments: readonly StudioChatPendingAttachment[]
  runningPrompt: Pick<StudioChatPromptDraft, "attachments"> | null | undefined
}): StudioChatPendingAttachment[] {
  if (input.exact) return captureAgentChatAttachmentSnapshot(input.exact)
  return selectAgentChatFollowUpAttachments(input)
}
