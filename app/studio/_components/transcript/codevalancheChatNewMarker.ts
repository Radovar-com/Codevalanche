/**
 * Where the "New" line goes in a chat (owner, 8 Nov 2026, like claude.ai):
 * above the first answer that arrived after the person last looked at this
 * conversation. The last seen moment is kept per conversation on this device;
 * a conversation opened for the first time has no line.
 */

export const CODEVALANCHE_CHAT_SEEN_PREFIX = "codevalanche.chat.seen.v1:"

export type CodevalancheChatSeenTurn = { id: string; role: string; createdAt: string }

type SeenStorage = Pick<Storage, "getItem" | "setItem">

function codevalancheChatTurnAt(turn: Pick<CodevalancheChatSeenTurn, "createdAt">): number | null {
  const at = Date.parse(turn.createdAt)
  return Number.isFinite(at) ? at : null
}

/** The newest moment among the turns, or null when none has a valid time. */
export function latestCodevalancheChatTurnAt(turns: readonly Pick<CodevalancheChatSeenTurn, "createdAt">[]): number | null {
  let latest: number | null = null
  for (const turn of turns) {
    const at = codevalancheChatTurnAt(turn)
    if (at !== null && (latest === null || at > latest)) latest = at
  }
  return latest
}

/** The first answer newer than `seenAt`; the person's own messages never start the line. */
export function firstUnreadCodevalancheChatTurnId(turns: readonly CodevalancheChatSeenTurn[], seenAt: number | null): string | null {
  if (seenAt === null) return null
  for (const turn of turns) {
    const at = codevalancheChatTurnAt(turn)
    if (turn.role === "assistant" && at !== null && at > seenAt) return turn.id
  }
  return null
}

export function readCodevalancheChatSeenAt(storage: SeenStorage | null, conversationKey: string): number | null {
  try {
    const raw = storage?.getItem(CODEVALANCHE_CHAT_SEEN_PREFIX + conversationKey)
    const at = raw ? Number(raw) : NaN
    return Number.isFinite(at) ? at : null
  } catch {
    return null
  }
}

/** Moves the seen moment forward only, so an older view never brings old messages back as new. */
export function writeCodevalancheChatSeenAt(storage: SeenStorage | null, conversationKey: string, at: number): void {
  try {
    const previous = readCodevalancheChatSeenAt(storage, conversationKey)
    if (previous !== null && previous >= at) return
    storage?.setItem(CODEVALANCHE_CHAT_SEEN_PREFIX + conversationKey, String(at))
  } catch {
    // Private storage off or full: the line is a convenience, never an error.
  }
}
