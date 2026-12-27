import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readCreatedConversation } from "../../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { codevalancheCreateWorkspaceConversationRequest } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { buildGoalConversationTitle } from "./agentChatCommandAndRunHelpers.ts"

/**
 * A conversation for a goal set from an empty draft (lane L2-C, 2026-09-22).
 *
 * A goal belongs to a conversation, and a draft (`draft-new`) is not one yet.
 * Before the CLI-only pivot (0de444e14) the typed `/goal` created the
 * conversation first, titled from the objective by `buildGoalConversationTitle`
 * — a helper that outlived its only caller. This restores that one step for
 * the composer's goal dialog: the same route every other conversation is
 * created through, the same title rule, nothing else.
 *
 * Any refusal reads the same plain sentence. The route's own messages are
 * written for developers ("Invalid conversation request."), and none of them
 * changes what the person can do next, which is try again.
 */
export type AgentChatGoalConversationResult =
  | { readonly ok: true; readonly conversationId: string }
  | { readonly ok: false; readonly error: CodevalancheStudioMessage }

/*
 * THE GOAL LINE (round 2, integrator decision 2026-09-22).
 *
 * The agent reads only the messages it is sent, and nothing may carry the goal
 * to it behind the person's back (every native harness receives the person's
 * own turn, byte for byte). So a saved goal leaves one visible, editable line
 * in the conversation's message box — "Goal: <objective>" and a blank line —
 * and the person adds what they want and sends it themselves. Nothing here
 * sends anything.
 *
 * Text the person already typed is left exactly where it is. Putting the line
 * above it was the alternative, and it is the more surprising one: it changes
 * what they are about to send, and after a goal change it would stack a second
 * goal line over an unsent first one. This follows the watcher Fix rule in the
 * container, which refuses a non-empty draft rather than glue its prompt to the
 * person's words; the toast says the goal was not added. The one thing that is
 * replaced is our own previous goal line, untouched — changing the goal then
 * changes the line.
 *
 * The label is fixed English, never translated: UI language is not
 * conversation language (`codevalanche-localization-prompt-boundary`), and
 * this line becomes part of what the person sends.
 */
export const AGENT_CHAT_GOAL_COMPOSER_LABEL = "Goal:"

export function buildAgentChatGoalComposerLine(objective: string): string {
  return `${AGENT_CHAT_GOAL_COMPOSER_LABEL} ${objective.trim()}\n\n`
}

export type AgentChatGoalComposerPort = {
  /** The message box's text right now. */
  readBody: () => string
  /** Replaces the message box's text (it held nothing, or only our untouched line). */
  setBody: (body: string) => void
  /** The message box element, to put the caret after the line. */
  getTextarea?: () => HTMLTextAreaElement | null
  /** Gives a conversation that is not on screen yet a message box that opens with this text. */
  seedConversation: (conversationId: string, body: string) => void
}

/** Returns whether the goal line was put in a message box. */
export function placeAgentChatGoalLineInComposer(input: {
  conversationId: string
  objective: string
  createdConversation: boolean
  /** The objective this save replaced, when it replaced one. */
  previousObjective?: string | null
  port: AgentChatGoalComposerPort
  schedule?: (work: () => void) => void
}): boolean {
  const line = buildAgentChatGoalComposerLine(input.objective)
  if (input.createdConversation) {
    input.port.seedConversation(input.conversationId, line)
    return true
  }
  const current = input.port.readBody().trim()
  const previous = input.previousObjective?.trim()
  const onlyOurUntouchedLine = Boolean(previous) && current === buildAgentChatGoalComposerLine(previous!).trim()
  // The box still holds the `/goal …` command while this goal saves: that is
  // the person asking for exactly this line, so it gives way to it.
  const commandForThisGoal = /^\/goal\s+/u.test(current) && current.replace(/^\/goal\s+/u, "").trim() === input.objective.trim()
  if (current && !onlyOurUntouchedLine && !commandForThisGoal) return false
  input.port.setBody(line)
  const schedule = input.schedule
    ?? ((work: () => void) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(work) : work()))
  schedule(() => {
    const textarea = input.port.getTextarea?.()
    if (!textarea) return
    textarea.value = line
    textarea.focus()
    textarea.setSelectionRange(line.length, line.length)
  })
  return true
}

export async function createAgentChatGoalConversation(input: {
  workspaceId: string
  objective: string
  idempotencyKey?: string
  fetchImpl?: typeof fetch
}): Promise<AgentChatGoalConversationResult> {
  const refusal = { ok: false as const, error: createCodevalancheStudioMessage("studio.goal.couldNotStartConversation") }
  try {
    const request = codevalancheCreateWorkspaceConversationRequest(input.workspaceId)
    const response = await (input.fetchImpl || codevalancheRouteFetch).call(
      globalThis,
      request.path,
      {
        method: request.method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: buildGoalConversationTitle(input.objective), idempotencyKey: input.idempotencyKey }),
      },
    )
    const payload = readCreatedConversation(response.ok, await response.json().catch(() => null), { workspaceId: input.workspaceId }, response.status)
    const conversationId = payload.conversation?.id
    if (!response.ok || !conversationId) return refusal
    return { ok: true, conversationId }
  } catch {
    return refusal
  }
}
