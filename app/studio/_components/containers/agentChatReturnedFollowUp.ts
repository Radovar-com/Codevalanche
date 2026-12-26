import { keepAgentChatLostFollowUp, type AgentChatLostFollowUpSend } from "./agentChatLostFollowUps.ts"

/**
 * How many times the person pressed Stop in each conversation. A message still
 * on its way when Stop is pressed belongs to the turn that was stopped: it
 * reads the count when it is sent and again before it would be queued. Counted
 * at the press, not at the engine's answer, and never compared by clock.
 * A Stop pressed in another window counts here too: the message can be on its
 * way in one window and the turn stopped from the other.
 */
const personStops = new Map<string, number>()
const STOPS_CHANNEL = "codevalanche-person-stops-v1"
let otherWindows: BroadcastChannel | null = null

function countStop(conversationKey: string): void {
  personStops.set(conversationKey, (personStops.get(conversationKey) ?? 0) + 1)
}

/** Opened when the first message is sent or the first Stop is pressed, then kept for the life of the window. */
function reachOtherWindows(): BroadcastChannel | null {
  if (otherWindows || typeof window === "undefined" || typeof BroadcastChannel === "undefined") return otherWindows
  otherWindows = new BroadcastChannel(STOPS_CHANNEL)
  // Outside a browser (Node renders these modules too) an open channel would keep the process alive.
  const { unref } = otherWindows as { unref?: () => void }
  unref?.call(otherWindows)
  otherWindows.onmessage = (event: MessageEvent<{ conversationKey?: unknown } | null>) => {
    const conversationKey = event.data?.conversationKey
    if (typeof conversationKey === "string" && conversationKey && conversationKey.length <= 512) countStop(conversationKey)
  }
  return otherWindows
}

export function noteAgentChatPersonStop(conversationKey: string): void {
  countStop(conversationKey)
  reachOtherWindows()?.postMessage({ conversationKey })
}

export function readAgentChatPersonStops(conversationKey: string): number {
  reachOtherWindows()
  return personStops.get(conversationKey) ?? 0
}

/**
 * An unsent message goes back to the person. An empty box takes its words. A
 * box that already holds other words keeps them letter for letter, and the
 * message stands beside them as its own bubble with Send again, its files with
 * it. So does a message whose files are no longer in that box (Send again from
 * its bubble): the words alone would lose them. RETIRED HERE: both texts
 * joined in one box, where one Enter sent the two.
 */
export function returnAgentChatFollowUp(input: {
  conversationKey: string
  /** What the message's own conversation holds in its box now. */
  box: string
  /** The box is editing another message: nothing else goes into it. */
  boxIsTaken?: boolean
  /** The files that box holds now, by local id. */
  boxFiles: readonly string[]
  /** The person's words, without the Figma block sent after them. */
  words: string
  send: AgentChatLostFollowUpSend
  putInBox: (words: string) => void
  /** The bubble carries these files from now on: the box lets go of them. */
  releaseFiles: (localIds: string[]) => void
}): void {
  if (!input.boxIsTaken && !input.box.trim() && (input.send.attachments ?? []).every((file) => input.boxFiles.includes(file.localId))) {
    input.putInBox(input.words)
    return
  }
  standAgentChatFollowUpApart(input)
}

/** The message stands in its conversation as its own bubble, and its files leave the box with it. */
export function standAgentChatFollowUpApart(input: Pick<Parameters<typeof returnAgentChatFollowUp>[0], "conversationKey" | "words" | "send" | "releaseFiles">): void {
  const files = input.send.attachments
  // A file still uploading has nothing to send yet: it stays in the box, where its upload ends.
  const carried = files?.every((file) => file.status === "ready") ? files : undefined
  keepAgentChatLostFollowUp({ conversationKey: input.conversationKey, words: input.words, send: { ...input.send, attachments: carried } })
  if (carried?.length) input.releaseFiles(carried.map((file) => file.localId))
}
