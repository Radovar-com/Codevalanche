import { readCodevalancheStudioSteeredMessageRunId } from "./containers/codevalancheStudioConversationProjection.ts"

import {
  CODEVALANCHE_MESSAGE_REACTION_EMOJI, reactionList, reactionRow, reactionSuccessStatus,
  type CodevalancheMessageReaction, type CodevalancheMessageReactionName, type ReactionChange,
} from "../../../lib/generated/contracts/workspace-routes/message-reactions.ts"
export {
  CODEVALANCHE_MESSAGE_REACTION_EMOJI, CODEVALANCHE_MESSAGE_REACTION_NAMES, reactionChange,
  type CodevalancheMessageReaction, type CodevalancheMessageReactionName, type ReactionChange,
} from "../../../lib/generated/contracts/workspace-routes/message-reactions.ts"

/**
 * The agent's own tool (`agents_tools_reactions.rs`), as each harness names it:
 * alone, behind one of the app's own servers (`mcp__s__t`, `s_t`), or in a
 * title (Gemini CLI's). The whole name: a command that only contains it is
 * still shown as the command it is.
 */
const REACTION_TOOL = /^(?:(?:mcp__?)?(?:codevalanche_peer|codevalanche_permission|emoji_reaction_to_message|cvpeer_[0-9a-f]+)(?:__?|[/.:]))?codevalanche_react(?: \((?:codevalanche_peer|cvpeer_[0-9a-f]+) MCP Server\)|\(emoji: [a-z]+\))?$/u
export const isCodevalancheReactionTool = (toolName: string | null | undefined): boolean =>
  REACTION_TOOL.test(toolName?.trim() ?? "")

export type ReactedConversation = Readonly<Record<"workspaceId" | "conversationId", string>>
function belongs(value: { workspaceId?: string; conversationId?: string }, scope: ReactedConversation) {
  return (value.workspaceId === undefined || value.workspaceId === scope.workspaceId) &&
    (value.conversationId === undefined || value.conversationId === scope.conversationId)
}

export function reactionName(value: unknown): value is CodevalancheMessageReactionName {
  return typeof value === "string" && Object.hasOwn(CODEVALANCHE_MESSAGE_REACTION_EMOJI, value)
}

function projectReactions(rows: unknown[], scope: ReactedConversation, change?: ReactionChange): readonly CodevalancheMessageReaction[] | null {
  const list: CodevalancheMessageReaction[] = []
  const seen = new Set<string>()
  let skipped = false
  for (const value of rows) {
    const row = reactionRow.safeParse(value).data
    // A skipped row cannot establish that the user's removed reaction is absent.
    if (!row || !belongs(row, scope) || row.at === undefined) {
      if (change) return null
      skipped = true
      continue
    }
    if (!reactionName(row.emoji)) continue
    const key = JSON.stringify([row.by, row.target, row.by === "user" ? row.emoji : null])
    if (seen.has(key)) return null
    seen.add(key)
    list.push({ target: row.target, emoji: row.emoji, by: row.by })
  }
  if (skipped && !list.length) return null
  if (change && list.some(row => row.by === "user" && row.target === change.target && row.emoji === change.emoji) !== change.on) return null
  return list
}

export async function readReactionReply(response: Response, scope: ReactedConversation, change?: ReactionChange) {
  if (!response.ok || response.status !== reactionSuccessStatus) return null
  const body = reactionList.safeParse(await response.json().catch(() => null)).data
  if (!body?.ok || !belongs(body, scope)) return null
  return projectReactions(body.reactions, scope, change)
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
