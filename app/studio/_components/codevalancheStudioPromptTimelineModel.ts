import { truncateCodevalancheText } from "../../../lib/codevalanche/text/codevalancheTextBoundary.ts"
import type { StudioChatRunLocalEntry } from "../_state/studioReducer.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  projectCodevalancheStudioConversationReadModel,
  type CodevalancheStudioConversationReadModelTurn,
} from "./containers/codevalancheStudioConversationProjection.ts"
import { codevalancheStudioMissionsEventSentence } from "./codevalancheStudioMissionsEventSentence.ts"
import {
  projectCodevalancheStudioPeerMessagePresentation,
  projectCodevalancheStudioPeerWokenTurnPresentation,
  projectCodevalancheStudioProjectsOutcomeTurnPresentation,
  readCodevalancheMissionsEvent,
} from "./codevalancheStudioPeerMessagePresentation.ts"
import { describeCodevalancheStudioProjectsContextBody, isCodevalancheStudioHarnessFallbackEntry } from "./codevalancheStudioPromptOrigin.ts"
import { plainCodevalancheAgentReport } from "./transcript/codevalancheAgentReportTurns.ts"
import {
  isVisibleChatConversationEntry,
  isVisibleStudioChatLocalEntry,
} from "./codevalancheStudioChatPanelModel.ts"

export type CodevalancheStudioPromptTimelineItem = {
  id: string
  /** Which side of the conversation the turn is, so the rail can address it. */
  role: "user" | "assistant"
  /**
   * Index among visible turns OF THE SAME ROLE; the DOM fallback for a turn
   * whose id has no anchor, which resolves against that role's articles.
   */
  roleOrdinal: number
  title: string
  preview: string
  createdAt: string
}

/** A single message needs no navigation rail. */
export const PROMPT_TIMELINE_MIN_PROMPTS = 2

/** Enough of a long answer for its preview; the rest of it is not read again on every render. */
const PROMPT_TIMELINE_READ_CHARS = 2_000

/**
 * What the conversation itself shows for a turn (`codevalancheStudioChatTranscriptRow`), as plain words: the stored
 * text of an agent's message carries conversation ids, run ids and message codes. Null: the turn is not drawn there.
 */
function presentPromptTimelineTurn(turn: CodevalancheStudioConversationReadModelTurn): { title: string; body: string } | null {
  const entry = turn.serverEntry
  const plain = (body: string) => plainCodevalancheAgentReport(body.slice(0, PROMPT_TIMELINE_READ_CHARS))
  if (entry) {
    const event = readCodevalancheMissionsEvent(entry.id, turn.body)
    if (event) return { title: event.agentTitle, body: codevalancheStudioMissionsEventSentence(event, event.agentTitle, studioT) }
    const peer = projectCodevalancheStudioPeerMessagePresentation(entry.id, turn.body)
    if (peer) return { title: peer.originLabel, body: plain(peer.body) }
    if (isCodevalancheStudioHarnessFallbackEntry(entry)) return null
  }
  // The message that woke the conversation has its own row above.
  if (projectCodevalancheStudioPeerWokenTurnPresentation(turn.role, turn.body)) return null
  const outcome = projectCodevalancheStudioProjectsOutcomeTurnPresentation(turn.role, turn.body)
  if (outcome) return { title: outcome.originLabel, body: outcome.body }
  const body = describeCodevalancheStudioProjectsContextBody(turn.body, entry?.promptOrigin)
    ?? (turn.role === "assistant" ? plain(turn.body) : turn.body)
  return { title: turn.title, body }
}

/**
 * One tick per visible chat turn, in transcript order, derived from the same
 * projection the chat panel renders — so tick N always matches the N-th
 * rendered chat article.
 *
 * BOTH ROLES. The rail used to tick only user prompts, which made it useless
 * for the half of a conversation the user did not write: an agent's report, or
 * a message an agent received from another agent, could not be jumped to at
 * all even though it is exactly the thing you scroll back to find. Ticking
 * every visible turn is what makes this a conversation index rather than a list
 * of things you typed. Internal and hidden ledger entries are still excluded —
 * that filtering belongs to the projection, and is unchanged.
 */
export function buildCodevalancheStudioPromptTimelineItems(input: {
  serverEntries: readonly CodevalancheWorkspaceConversationEntry[]
  localEntries: readonly StudioChatRunLocalEntry[]
}): CodevalancheStudioPromptTimelineItem[] {
  const readModel = projectCodevalancheStudioConversationReadModel({
    serverEntries: input.serverEntries,
    localEntries: input.localEntries.filter(isVisibleStudioChatLocalEntry),
    isServerChatTurn: isVisibleChatConversationEntry,
  })
  const items: CodevalancheStudioPromptTimelineItem[] = []
  const ordinalsByRole: Record<"user" | "assistant", number> = { user: 0, assistant: 0 }
  for (const turn of readModel.turns) {
    if (turn.role !== "user" && turn.role !== "assistant") continue
    const words = presentPromptTimelineTurn(turn)
    if (!words) continue
    items.push({
      id: turn.id,
      role: turn.role,
      roleOrdinal: ordinalsByRole[turn.role],
      title: buildPromptTimelinePreview(words.title || words.body, 64),
      preview: buildPromptTimelinePreview(words.body || words.title, 180),
      createdAt: turn.createdAt,
    })
    ordinalsByRole[turn.role] += 1
  }
  return items
}

export function buildPromptTimelinePreview(value: string, maxLength: number) {
  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= maxLength) return normalized
  return `${truncateCodevalancheText(normalized, Math.max(1, maxLength - 1)).trimEnd()}…`
}
