import { readCodevalancheStudioSteeredMessageRunId } from "./containers/codevalancheStudioConversationProjection.ts"

/**
 * Emoji reactions under chat messages (Maintainer, 22 Dec 2026). The names and the
 * file they are kept in belong to the engine (`codevalanche-conversations`
 * `reactions.rs`); the pictures here are the same ones the agent reads there.
 */
export const CODEVALANCHE_MESSAGE_REACTION_EMOJI = {
  like: "👍", heart: "❤️", celebrate: "🎉", eyes: "👀", laugh: "😄", thanks: "🙏", fire: "🔥", dislike: "👎",
} as const
export type CodevalancheMessageReactionName = keyof typeof CODEVALANCHE_MESSAGE_REACTION_EMOJI
export const CODEVALANCHE_MESSAGE_REACTION_NAMES = Object.keys(CODEVALANCHE_MESSAGE_REACTION_EMOJI) as readonly CodevalancheMessageReactionName[]

/** The agent's own tool (`agents_tools_reactions.rs`), as each harness names it. */
export const isCodevalancheReactionTool = (toolName: string | null | undefined): boolean =>
  /(?:^|__)codevalanche_react$/u.test(toolName?.trim() ?? "")

export type CodevalancheMessageReaction = Readonly<{
  target: string
  emoji: CodevalancheMessageReactionName
  by: "user" | "agent"
}>

/** What the engine answered. A name this version does not draw is left out. */
export function readCodevalancheMessageReactions(payload: unknown): readonly CodevalancheMessageReaction[] | null {
  const rows = (payload as { reactions?: unknown } | null)?.reactions
  if (!Array.isArray(rows)) return null
  return rows.filter((row): row is CodevalancheMessageReaction => typeof row?.target === "string"
    && Object.hasOwn(CODEVALANCHE_MESSAGE_REACTION_EMOJI, row.emoji) && (row.by === "user" || row.by === "agent"))
}

/**
 * The message a reaction is under, the same while its run is live and after a
 * restart: the run's answer, the words that started the run, or the message's
 * own id (one steered into a run, or one without a run).
 */
export function codevalancheMessageReactionTarget(message: { role: "user" | "assistant"; id: string; runId?: string | null }): string {
  const id = message.id.replace(/^message:/u, "")
  if (message.runId && message.role === "assistant") return `answer:${message.runId}`
  if (message.runId && !readCodevalancheStudioSteeredMessageRunId(id)) return `prompt:${message.runId}`
  return `message:${id}`
}

/** The person's reaction put on or taken off, before the engine has answered. */
export function changeCodevalancheMessageReactions(
  reactions: readonly CodevalancheMessageReaction[],
  change: { target: string; emoji: CodevalancheMessageReactionName; on: boolean },
): readonly CodevalancheMessageReaction[] {
  const others = reactions.filter(row => row.by !== "user" || row.target !== change.target || row.emoji !== change.emoji)
  return change.on ? [...others, { target: change.target, emoji: change.emoji, by: "user" }] : others
}
