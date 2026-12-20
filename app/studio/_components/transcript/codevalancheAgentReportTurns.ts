import { projectCodevalancheStudioPeerMessagePresentation, readCodevalancheMissionsEvent } from "../codevalancheStudioPeerMessagePresentation.ts"
import type { CodevalancheStudioConversationReadModelTurn } from "../containers/codevalancheStudioConversationProjection.ts"
import { buildScopedTranscriptAnchorId, DEFAULT_TRANSCRIPT_SURFACE_ID } from "./markerResolution.ts"

export type CodevalancheStudioAgentReport = {
  /** The transcript row's anchor, kept so a link to the report still lands here. */
  anchorId: string
  from: { conversationId: string; title: string }
  body: string
  createdAt?: string | null
}

/**
 * A report's words as plain text for its one line: the app's own machine
 * block (```codevalanche-report) is dropped, other code keeps its text,
 * Markdown marks go. "Show all" opens the same text with its line breaks.
 */
export function plainCodevalancheAgentReport(body: string): string {
  return body
    .replace(/```codevalanche-report[^\n]*\n[\s\S]*?(?:```|$)/gu, "")
    .replace(/```[^\n]*\n?/gu, "")
    .replace(/`([^`\n]*)`/gu, "$1")
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/gu, "$1")
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
}

/**
 * Whether an agent's report asks something of the owner: its last
 * ```codevalanche-report block says status "blocked" or carries questions.
 * Such a report is never folded away (RV2b, 16 Nov 2026).
 */
export function codevalancheAgentReportNeedsOwner(body: string): boolean {
  const blocks = [...body.matchAll(/```codevalanche-report[^\n]*\n([\s\S]*?)```/gu)]
  const last = blocks[blocks.length - 1]?.[1]
  if (!last) return false
  try {
    const report: unknown = JSON.parse(last)
    if (!report || typeof report !== "object" || Array.isArray(report)) return false
    const { status, questions } = report as { status?: unknown; questions?: unknown }
    return status === "blocked" || (Array.isArray(questions) && questions.some(question => typeof question === "string" && question.trim() !== ""))
  } catch {
    return false
  }
}

/**
 * An agent's report to the Coordinator, read from its transcript turn (the
 * "From <agent> (<id>), run <id>:" delivery the ledger writes), or null for
 * every other turn. Only the Coordinator's own chat folds reports (Maintainer,
 * 16 Nov 2026); a piece of a steered answer, the app's own event lines and a
 * report that needs the owner are never one.
 */
export function readCodevalancheAgentReportTurn(turn: CodevalancheStudioConversationReadModelTurn, surfaceId: string | undefined): CodevalancheStudioAgentReport | null {
  const entry = turn.serverEntry
  if (!entry || turn.steerSegment || entry.projectsAction) return null
  // The app's own event lines (needs you, waiting, failed, merge conflict...) are written as "From <agent>"
  // too; they stay visible lines, never folded (RV2b, 16 Nov 2026).
  if (/^(?:message:)?agent-coordination:missions:/u.test(entry.id) || readCodevalancheMissionsEvent(entry.id, entry.body)) return null
  const peer = projectCodevalancheStudioPeerMessagePresentation(entry.id, entry.body)
  if (!peer || peer.direction !== "received") return null
  // A report that needs the owner (blocked, or questions to answer) stays a full, visible card.
  if (codevalancheAgentReportNeedsOwner(peer.body)) return null
  return {
    anchorId: buildScopedTranscriptAnchorId(surfaceId || DEFAULT_TRANSCRIPT_SURFACE_ID, entry.id),
    from: { conversationId: peer.peerConversationId, title: peer.peerTitle },
    body: peer.body,
    createdAt: entry.createdAt ?? null,
  }
}

/**
 * The agents a Coordinator answer is about, by the mentions it writes
 * ("[Fix login](#agent-<id>)"), first mention first, each agent once. The
 * chat names them in a small label above the answer, as Claude's project
 * chat names the thread a message is about (Maintainer, 16 Nov 2026).
 */
export function readCodevalancheCoordinatorAnswerAgents(body: string): string[] {
  const titles = new Map<string, string>()
  for (const match of body.matchAll(/\[([^\]\n]{1,200})\]\(#agent-([A-Za-z0-9_.:-]{1,160})\)/gu)) {
    if (!titles.has(match[2]!)) titles.set(match[2]!, match[1]!.trim())
  }
  return [...titles.values()].filter(Boolean)
}
