import type { CodevalancheRunningWorkAttention } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"

/**
 * Sidebar cards (Maintainer, 31 Oct 2026, mockup "runda 4"): one card for every
 * conversation and every goal (Lead), two fixed rows, one state at most.
 *
 * Row 1: the title, then ONE thing on the right: the state when there is one,
 * otherwise the time. Row 2: the branch on the left, the agent and its exact
 * model on the right. Nothing here grows the card.
 *
 * Pure on purpose: what a card says, which tab it belongs to and whether it
 * needs the person are rules, unit-tested without React.
 */

export type SidebarCardTone = "amber" | "red" | "blue" | "green" | "grey"

export type SidebarCardSignal =
  /** Spinner, no text: the agent is working. */
  | { kind: "working" }
  /** A goal's verified progress while its agents work: a ring and "3/12". */
  | { kind: "progress"; verified: number; total: number
    /** The engine verifies nothing yet: the ring counts finished agents, the same ones the list puts under Done. */
    finished?: true }
  | { kind: "asks" }
  | { kind: "permission" }
  /** A goal with several agents waiting on the person. */
  | { kind: "waiting"; count: number }
  | { kind: "stopped" }
  /** Nothing runs: the work waits for a provider's usage limit to reset (SPEC-BARA-STANGA "Așteaptă limita"). */
  | { kind: "limit" }
  /** No AI is connected: nothing can start until one is (SPEC-BARA-STANGA "Niciun AI", K7). */
  | { kind: "noAi" }
  | { kind: "verified"; verified: number; total: number }
  | { kind: "partial" }

export function sidebarCardSignalTone(signal: SidebarCardSignal): SidebarCardTone {
  switch (signal.kind) {
    case "asks": case "permission": case "waiting": case "partial": case "noAi": return "amber"
    case "working": case "progress": return "blue"
    case "verified": return "green"
    case "stopped": case "limit": return "grey"
  }
}

/** Only these stop the work until the person answers; they are what the project count adds up. */
export function sidebarCardNeedsYou(signal: SidebarCardSignal | null): boolean {
  return !!signal && (signal.kind === "asks" || signal.kind === "permission" || signal.kind === "waiting")
}

/** Every repository has one of these: naming it on each card says nothing. */
const DEFAULT_BRANCHES = new Set(["main", "master"])
/** The branch a card names: only one that sets it apart. The hover card still names every branch. */
export function sidebarCardNamesBranch(branch: string | null | undefined): string | null {
  return branch && !DEFAULT_BRANCHES.has(branch) ? branch : null
}

export type { CodevalancheRunningWorkAttention as SidebarConversationAttention }

export function deriveSidebarConversationSignal(input: {
  isRunning: boolean
  isAwaitingApproval: boolean
  attention: CodevalancheRunningWorkAttention | null
}): SidebarCardSignal | null {
  if (input.attention === "question") return { kind: "asks" }
  if (input.attention === "approval" || input.isAwaitingApproval) return { kind: "permission" }
  if (input.isRunning) return { kind: "working" }
  return null
}

export function deriveSidebarGoalSignal(summary: ProjectsCoordinatorSummary | null | undefined, options: { noAi?: boolean } = {}): SidebarCardSignal | null {
  if (!summary) return null
  const counts = summary.counts
  if (summary.lifecycle === "stopped" || summary.lifecycle === "archived" || summary.lifecycle === "deleted") return { kind: "stopped" }
  // An active project with no AI to run on: the reason nothing moves, above everything but what already waits on the person.
  if (options.noAi && summary.lifecycle === "active" && summary.waitingCount === 0) return { kind: "noAi" }
  if (summary.lifecycle === "active" && summary.waitingCount > 0) {
    // One waiting request reads like a conversation's own; several are counted.
    if (summary.waitingCount > 1) return { kind: "waiting", count: summary.waitingCount }
    return summary.oldestAttention?.kind === "permission" ? { kind: "permission" } : { kind: "asks" }
  }
  if (summary.lifecycle === "active" && summary.waitingForLimit) return { kind: "limit" }
  const working = summary.lifecycle === "active" && (summary.working || counts.working > 0 || (counts.queued ?? 0) > 0)
  if (working && counts.total > 0 && counts.verified !== null) return { kind: "progress", verified: counts.verified, total: counts.total }
  if (working && counts.total > 0) return { kind: "progress", verified: (counts.accepted ?? 0) + (counts.notVerified ?? 0), total: counts.total, finished: true }
  if (working) return { kind: "working" }
  if (summary.goal && counts.total > 0 && counts.verified !== null) {
    if (counts.verified === counts.total) return { kind: "verified", verified: counts.verified, total: counts.total }
    if (counts.notVerified !== null && counts.verified + counts.notVerified + (counts.accepted ?? 0) === counts.total) return { kind: "partial" }
  }
  return null
}

/**
 * Close mission (owner, 9 Nov 2026: "I can't remove a mission"). The engine's
 * archive: every agent stops and the mission moves to Closed. Nothing is
 * deleted; Reopen, or the owner's next message in its chat, makes it active again.
 */
export const isCodevalancheStudioMissionClosed = (summary: Pick<ProjectsCoordinatorSummary, "lifecycle"> | null | undefined) =>
  summary?.lifecycle === "archived"

export function isSidebarGoalRunning(summary: ProjectsCoordinatorSummary | null | undefined): boolean {
  if (!summary || summary.lifecycle !== "active") return false
  return summary.working || summary.counts.working > 0 || (summary.counts.queued ?? 0) > 0 || summary.waitingCount > 0
}

export type SidebarTab = "open" | "review" | "closed"
export const SIDEBAR_TABS: readonly SidebarTab[] = ["open", "review", "closed"]

/** Untouched this long, an open card is worth a second look. */
const SIDEBAR_REVIEW_STALE_MS = 14 * 24 * 60 * 60 * 1000

export type SidebarCardFacts = {
  closed: boolean
  signal: SidebarCardSignal | null
  unread: boolean
  updatedAt: string | null | undefined
}

/**
 * "Open" is everything the person has not closed. "To review" is a shortcut
 * inside Open: what waits on them, unread replies, partly verified goals and
 * what nobody touched for two weeks. "Done" holds only what they closed
 * themselves; nothing closes on its own.
 */
export function isSidebarCardInTab(tab: SidebarTab, card: SidebarCardFacts, nowMs: number): boolean {
  if (tab === "closed") return card.closed
  if (card.closed) return false
  if (tab === "open") return true
  if (sidebarCardNeedsYou(card.signal) || card.signal?.kind === "partial" || card.unread) return true
  if (card.signal) return false
  const updated = card.updatedAt ? Date.parse(card.updatedAt) : NaN
  return Number.isFinite(updated) && nowMs - updated >= SIDEBAR_REVIEW_STALE_MS
}

/**
 * The model as the picker names it, without the vendor word the icon already
 * shows ("Claude Opus 5.5" -> "Opus 5.5"). A vendor is a product name, never a
 * translated word, so stripping it is safe in every language.
 */
export function shortSidebarModelLabel(label: string | null | undefined): string {
  const value = (label ?? "").trim()
  if (!value) return ""
  const stripped = value.replace(/^(Claude|Codevalanche)\s+/u, "")
  return plainLocalModelName(stripped || value)
}

/**
 * A downloaded model's file name says how it was packed ("Qwen4-35B-A3B
 * UD-IQ1_M"). The card says which model it is: "Qwen4 35B". Only a name that
 * carries such a packing mark is touched; the hover card keeps the full one.
 */
function plainLocalModelName(label: string): string {
  const packed = /[\s\-_.:](?:UD-)?(?:I?Q\d+(?:_[0-9A-Z]+)*|BF16|F16|F32)(?:…|\.gguf)?$/iu
  if (!packed.test(label)) return label
  const name = label.replace(packed, "").replace(/^.*\//u, "").replace(/-(?:GGUF|A\d+(?:\.\d+)?B)(?=$|[\s-])/giu, "")
  return name.replace(/-(?=\d+(?:\.\d+)?B\b)/giu, " ").trim() || label
}

export function sidebarClosedKey(workspaceId: string, conversationId: string) {
  return `${workspaceId}:${conversationId}`
}
