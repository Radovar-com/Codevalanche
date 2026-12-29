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
 * An outcome nobody knows goes back to an empty box. Beside newer typing it
 * stands here too, marked `unconfirmed`, so its line never claims it was not sent.
 *
 * One list per conversation, outside React: the submit actions are rebuilt
 * on every render and the transcript reads the list wherever it is drawn.
 * Send again goes through the conversation's CURRENT queue door (the latest
 * render's), never a door captured when the message was lost.
 *
 * It outlives the app (agentChatLostFollowUpStorage.ts): closed or killed, the
 * bubble is back when the conversation opens, and nothing sends it but the person.
 */
export type AgentChatLostFollowUpSend = Readonly<{
  /** Exactly what was handed to the queue (may carry the Figma block after the words). */
  sentMessage: string
  /** Words captured before the open page was attached to the outgoing message. */
  composerBody?: string
  reason: string
  retryOf: string | null
  fastModeSubmission: unknown
  capturedAt: string | undefined
  executionContext: unknown
  /** The GitHub issue or PR the message was prepared from (Astra 45), sent with it again. */
  githubTaskContext?: string
  /** The queue's answer was lost: it may hold the message already, and Send again asks about the same one. */
  unconfirmed?: boolean
  /** That very message, for as long as the app is open: under its own identity the queue cannot take it twice. */
  unconfirmedDraft?: import("./studioComposerRunDraftStorage.ts").StudioChatRunPromptDraft
  /** Unconfirmed, and its words went back into the empty box: no bubble while they stand there. */
  inBox?: boolean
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
  /**
   * The message's identity in the queue, kept with the bubble. Send again asks under it every
   * time -- after a restart, or from a second window showing the same bubble -- so a queue that
   * took the message once answers from its record and never adds it twice.
   */
  draftId?: string
  /** Its own references, when they are not back in the box: Send again takes these, never the box's. */
  references?: readonly string[]
}>

export type AgentChatLostFollowUp = Readonly<{
  id: string
  conversationKey: string
  /** The person's own words, as the bubble shows them. */
  words: string
  createdAt: string
  send: AgentChatLostFollowUpSend
}>

type Door = (send: AgentChatLostFollowUpSend) => unknown

const EMPTY: readonly AgentChatLostFollowUp[] = Object.freeze([])
const lists = new Map<string, readonly AgentChatLostFollowUp[]>()
const doors = new Map<string, Door>()
const listeners = new Set<() => void>()
/** Where the messages wait while the app is closed: the project's drafts file connects itself (agentChatLostFollowUpStorage.ts). */
type AgentChatLostFollowUpStorage = Readonly<{
  save: (item: AgentChatLostFollowUp) => void
  forget: (item: AgentChatLostFollowUp) => void
}>
let storage: AgentChatLostFollowUpStorage | null = null
/** Conversations whose saved messages were read back since the app opened. */
const restored = new Set<string>()
/** Sent again or given up in this window: a read already on its way must not bring them back. */
const left = new Set<string>()
/** The unconfirmed message whose words stand in the conversation's box, one per conversation. */
const inBoxes = new Map<string, AgentChatLostFollowUp>()

/** Unique across restarts: the message is saved under it. */
function newId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** The queue identity of a message that never had one: the same for every window that reads the bubble back. */
export const buildAgentChatLostDraftId = (id: string): string => `cq_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`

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
  const id = `lost-follow-up-${newId()}`
  const item: AgentChatLostFollowUp = Object.freeze({
    id,
    conversationKey: input.conversationKey,
    words: input.words,
    createdAt: input.now?.() ?? new Date().toISOString(),
    send: Object.freeze({ ...input.send, draftId: input.send.draftId ?? buildAgentChatLostDraftId(id) }),
  })
  if (item.send.inBox) {
    forgetAgentChatMessageInBox(input.conversationKey)
    inBoxes.set(input.conversationKey, item)
    storage?.save(item)
    return item
  }
  lists.set(input.conversationKey, Object.freeze([...(lists.get(input.conversationKey) ?? EMPTY), item]))
  reachOtherWindows()
  storage?.save(item)
  changed()
  return item
}

/** The unconfirmed message whose words are in the box: the same words sent again ask about this very one. */
export function readAgentChatMessageInBox(conversationKey: string): AgentChatLostFollowUp | undefined {
  return inBoxes.get(conversationKey)
}

/** Taken by the queue, or the person wrote something else: what they send next is a new message. `box`: what it holds now. */
export function forgetAgentChatMessageInBox(conversationKey: string, box?: string): void {
  const item = inBoxes.get(conversationKey)
  if (!item || item.words === box) return
  inBoxes.delete(conversationKey)
  left.add(item.id)
  storage?.forget(item)
}

export function connectAgentChatLostFollowUpStorage(connected: AgentChatLostFollowUpStorage): void {
  storage = connected
}

/** True until the conversation's saved messages were read back once. */
export function awaitsAgentChatLostFollowUps(conversationKey: string): boolean {
  return !restored.has(conversationKey)
}

/**
 * After a restart: the saved messages stand in their conversation again, each
 * once. Read once per opening of the app, because from then on this window's
 * list is the newer copy (one sent or given up meanwhile must not come back).
 */
export function restoreAgentChatLostFollowUps(conversationKey: string, stored: readonly AgentChatLostFollowUp[]): void {
  if (restored.has(conversationKey)) return
  restored.add(conversationKey)
  const here = lists.get(conversationKey) ?? EMPTY
  const box = stored.findLast((item) => item.send.inBox && !left.has(item.id))
  if (box && !inBoxes.has(conversationKey)) inBoxes.set(conversationKey, box)
  const saved = stored.filter((item) => !item.send.inBox && !left.has(item.id) && !here.some((own) => own.id === item.id))
  if (saved.length === 0) return
  lists.set(conversationKey, Object.freeze([...saved, ...here]))
  reachOtherWindows()
  changed()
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
 * The saved copy goes only after the queue answered: a kill in between
 * brings the bubble back instead of losing the words.
 */
export function sendAgentChatLostFollowUpAgain(id: string): boolean {
  for (const [conversationKey, list] of lists) {
    const item = list.find((candidate) => candidate.id === id)
    if (!item) continue
    const door = doors.get(conversationKey)
    if (!door) return false
    leave(conversationKey, id)
    void Promise.resolve(door(item.send)).then(() => storage?.forget(item), () => {
      // Nobody took it and nobody gave it back: it stands where it stood.
      lists.set(conversationKey, Object.freeze([...(lists.get(conversationKey) ?? EMPTY), item]))
      changed()
    })
    return true
  }
  return false
}

/** The person gives the message up: it leaves the conversation and the disk. */
export function discardAgentChatLostFollowUp(id: string): void {
  for (const [conversationKey, list] of lists) {
    const item = list.find((candidate) => candidate.id === id)
    if (!item) continue
    leave(conversationKey, id)
    storage?.forget(item)
    return
  }
}

/** Another window showing the same bubble lets it go too: the queue remembers an identity for a while only. */
const LEFT_CHANNEL = "codevalanche-unsent-left-v1"
let otherWindows: BroadcastChannel | null = null
function reachOtherWindows(): BroadcastChannel | null {
  if (otherWindows || typeof window === "undefined" || typeof BroadcastChannel === "undefined") return otherWindows
  otherWindows = new BroadcastChannel(LEFT_CHANNEL)
  const { unref } = otherWindows as { unref?: () => void }
  unref?.call(otherWindows)
  otherWindows.onmessage = (event: MessageEvent<{ conversationKey?: unknown; id?: unknown } | null>) => {
    const { conversationKey, id } = event.data ?? {}
    if (typeof conversationKey === "string" && typeof id === "string") drop(conversationKey, id)
  }
  return otherWindows
}

function leave(conversationKey: string, id: string): void {
  drop(conversationKey, id)
  reachOtherWindows()?.postMessage({ conversationKey, id })
}

function drop(conversationKey: string, id: string): void {
  left.add(id)
  const rest = (lists.get(conversationKey) ?? EMPTY).filter((candidate) => candidate.id !== id)
  if (rest.length > 0) lists.set(conversationKey, Object.freeze(rest))
  else lists.delete(conversationKey)
  changed()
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
  draft: Pick<StudioChatPromptDraft, "body" | "createdAt" | "executionContext" | "nativePermission" | "attachments" | "references">,
  holdingRunId?: string | null,
): AgentChatLostFollowUpSend {
  return {
    ...(holdingRunId?.trim() ? { holdingRunId: holdingRunId.trim() } : {}),
    sentMessage: draft.body, reason: "queue_not_empty", retryOf: null, fastModeSubmission: null,
    capturedAt: draft.createdAt, executionContext: draft.executionContext, nativePermission: draft.nativePermission ?? null,
    // S5-A01: always the exact list, also when empty. Left out, the door read "no list" and took
    // the box's files of the moment it was refused, which belong to the next message.
    attachments: captureAgentChatAttachmentSnapshot(draft.attachments),
    references: draft.references ?? [],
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
