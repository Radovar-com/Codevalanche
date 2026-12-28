import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * The only two ways words cross between a side chat and its conversation
 * (owner, 2 Nov 2026: "btw" works as in Claude, where nothing flows back on
 * its own). Both are the person's own press, and both only put text in a
 * composer: nothing is sent for them.
 *
 * - "Read what's new in main": the main conversation's turns written after
 *   the copy, for the side chat's composer.
 * - "Send to main": the side chat's last answer, for the main composer.
 */

/** `origin` marks a row copied from another conversation (a fork's copy). */
type BridgeEntry = { kind: string; body: string; createdAt: string; origin?: unknown }

/** Enough for the turns since a copy; a longer stretch keeps its most recent part. */
const MAX_BRIDGE_CHARACTERS = 12_000
const MAX_BRIDGE_TURNS = 24

function spokenTurns(entries: readonly BridgeEntry[]) {
  return entries.filter((entry) => (entry.kind === "user" || entry.kind === "agent") && entry.body.trim())
}

/** The main conversation's turns after `since` (the side chat's copy time), or null when there are none. */
export function buildCodevalancheStudioSideChatMainUpdate(input: {
  mainTitle: string
  entries: readonly BridgeEntry[]
  since: string | null
}): string | null {
  const since = input.since ? Date.parse(input.since) : Number.NaN
  const written = spokenTurns(input.entries)
    .filter((entry) => Number.isNaN(since) || Date.parse(entry.createdAt) > since)
  const turns = written.slice(-MAX_BRIDGE_TURNS)
  if (turns.length === 0) return null
  const lines: string[] = []
  let used = 0
  for (const entry of [...turns].reverse()) {
    const speaker = entry.kind === "user" ? studioT("studio.panes.sideChat.speakerYou") : studioT("studio.panes.sideChat.speakerAgent")
    const line = `${speaker}: ${entry.body.trim()}`
    if (used + line.length > MAX_BRIDGE_CHARACTERS && lines.length > 0) break
    lines.unshift(line.length > MAX_BRIDGE_CHARACTERS ? `${line.slice(0, MAX_BRIDGE_CHARACTERS)}…` : line)
    used += line.length
  }
  // Earlier turns that did not fit, or that the screen has not read back yet, are marked, not dropped in silence.
  const oldest = input.entries[0]
  const unread = !Number.isNaN(since) && oldest !== undefined && Date.parse(oldest.createdAt) > since
  if (lines.length < written.length || unread) lines.unshift("…")
  return `${studioT("studio.panes.sideChat.mainUpdateIntro", { title: input.mainTitle })}\n\n${lines.join("\n\n")}`
}

/**
 * A row copied from another conversation. The report names an origin on every
 * row (its own conversation's id when it was not copied), so only an origin
 * naming another conversation marks a copy (bug hunt 1.1.10: every row read as
 * copied, and "Send to main" never found an answer).
 */
function isCopiedEntry(entry: BridgeEntry, ownConversationId: string | null): boolean {
  if (!entry.origin) return false
  const taskId = typeof entry.origin === "object" ? (entry.origin as { taskId?: unknown }).taskId : null
  if (typeof taskId !== "string" || !taskId) return true
  return taskId !== ownConversationId
}

export function latestSideChatAnswer(entries: readonly BridgeEntry[], conversationId: string | null) {
  return entries.findLast(entry => entry.kind === "agent" && !isCopiedEntry(entry, conversationId) && entry.body.trim())
}

/** The side chat's last answer, framed for the main composer, or null when it has none. */
export function buildCodevalancheStudioSideChatAnswerForMain(input: {
  /** The side chat whose answer goes back: its own rows name it as their origin. */
  sideChatConversationId: string | null
  sideChatTitle: string
  entries: readonly BridgeEntry[]
}): string | null {
  // A copied answer is the main conversation's own: only the side chat's answers go back.
  const answer = latestSideChatAnswer(input.entries, input.sideChatConversationId)
  if (!answer) return null
  const body = answer.body.trim()
  return `${studioT("studio.panes.sideChat.fromSideChat", { title: input.sideChatTitle })}\n\n${body.length > MAX_BRIDGE_CHARACTERS ? `${body.slice(0, MAX_BRIDGE_CHARACTERS)}…` : body}`
}
