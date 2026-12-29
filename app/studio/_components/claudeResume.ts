import { createContext } from "react"
import type { CodevalancheWorkspaceConversationEntry } from "../../../lib/codevalanche/workspace/schemas/delivery.ts"
import type { CodevalancheAgentStudioContextOccupancy } from "../../../lib/agent/codevalancheAgentStudioProjection.ts"

type ResumeReading = { full: number; summary: number }
type ResumeMessage = Pick<CodevalancheWorkspaceConversationEntry, "kind" | "id" | "relatedId" | "createdAt">
type ResumeMode = "summary" | "full"
export type ClaudeResumeOffer = {
  reading: ResumeReading
  selected: ResumeMode
  phase: "ready" | "starting" | "failed"
  choose: (mode: ResumeMode) => void
  intercept: (text: string) => boolean
}

const idlePeriod = 30 * 24 * 60 * 60 * 1000

export const ResumeOriginContext = createContext<{
  conversationId: string
  firstEntryId: string
  href: string
} | null>(null)

// Before rendering, require the exact bound reading, never the meter's rounded
// percentage. The short bar shows the local excerpt's size limit, not a bill.
export function claudeResumeReading(occupancy: CodevalancheAgentStudioContextOccupancy | null,
  entries: readonly ResumeMessage[], now: number): ResumeReading | null {
  if (!occupancy || occupancy.precision !== "exact" || occupancy.source !== "provider_reported"
    || occupancy.kind !== "retained_context") return null
  const { activeContextTokens: used, effectiveWindowTokens: capacity } = occupancy
  if (!capacity || !Number.isSafeInteger(capacity) || capacity <= 0 || !Number.isSafeInteger(used)
    || used < capacity * 0.75) return null
  let latest = 0
  for (const entry of entries) {
    if (entry.kind === "user" || entry.kind === "agent") latest = Math.max(latest, Date.parse(entry.createdAt))
  }
  if (!latest || now - latest < idlePeriod) return null
  // Same cap as COMPACT_HANDOFF_BUDGET_CHARS. The native packer may use less.
  return { full: Math.min(1, used / capacity), summary: Math.min(0.25, 10000 / capacity) }
}

// The report's last turn is a boundary only. The renderer never reads, quotes
// or reconstructs the historical text for the new conversation.
export function claudeResumeAnchor(entries: readonly ResumeMessage[]) {
  const last = entries.findLast(row => row.kind === "agent" || row.kind === "user")
  if (!last?.relatedId || last.kind !== "agent" || last.id !== "message:desktop-run-assistant:" + last.relatedId) return null
  return { runId:last.relatedId, messageId:last.id.slice("message:".length) }
}
