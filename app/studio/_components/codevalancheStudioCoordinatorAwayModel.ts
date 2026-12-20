/**
 * §5b.7 "What changed while I was away" (mandat „ordinea mesajelor”, 5 Dec 2026): on return to the same mission,
 * ONE line when something relevant changed, e.g. "UI waits for your approval · PDF verified". Each part opens the
 * decision or the proof. Priority: an open decision, a blocker, then a verified result; a request resolved meanwhile
 * shows its outcome. The engine computes the changes from its persisted events since this window's visit mark
 * (contract INTERFATA-B-C.md §5); this pure function only orders, de-duplicates and phrases them, never a model call.
 *
 * The types mirror B's contract (`ProjectsVisit`, `ProjectsOwnerDecision`, `ProjectsMissionResult`) structurally,
 * so this file needs no change when the contract's types land in `lib/projects/codevalancheProjectsView.ts`.
 */
type DecisionAuthor = { kind: "worker"; agentId: string; title: string } | { kind: "coordinator" }
type DecisionOutcome = null | { action: string; option?: number; text?: string | null; windowId?: string | null; atMs: number | null }
type AwayVisitChange = {
  identity: string
  kind: "decision" | "blocked" | "verified" | "resolved"
  decisionId?: string; author?: DecisionAuthor; summary?: string; outcome?: DecisionOutcome
  agentId?: string; title?: string; attempt?: number; status?: string; checkId?: number; versionChanged?: boolean; previousVersion?: boolean
  /** The content fingerprint of the verified files (engine ≥ execuție 36): the proof the part opens is exactly this one. */
  fingerprint?: string | null
}
export type AwayVisit = { since: { atMs: number } | null; changes: AwayVisitChange[] }
type AwayDecision = { decisionId: string; kind: "worker_approval" | "worker_question" | "coordinator_question"; author: DecisionAuthor; destination: { conversationId: string; runId: string | null; agentId: string | null }; requestRef: string }
type AwayWorker = { agentId: string; title: string; conversationId: string; status?: string }

export type AwayTarget =
  | { kind: "decision"; decisionId: string; decisionKind: AwayDecision["kind"] | null; conversationId: string | null; requestRef: string | null }
  | { kind: "proof"; agentId: string; checkId: number | null; fingerprint: string | null; conversationId: string | null }
  | { kind: "agent"; agentId: string; conversationId: string | null }

type AwayPart = {
  identity: string
  /** The localized sentence and its values; the caller translates. */
  text: "waitsApproval" | "waitsAnswer" | "coordinatorAsks" | "blocked" | "failed" | "verified" | "previousVerified" | "approved" | "denied" | "answered" | "stopped" | "agentStopped"
  who: string
  target: AwayTarget
}

const PRIORITY = { decision: 0, blocked: 1, verified: 2, resolved: 3 } as const

/** At most this many parts on the line; the rest is counted ("+2") and lives in DECISIONS and the result. */
const AWAY_LINE_MAX_PARTS = 3

export type AwayLine = { parts: AwayPart[]; more: number }

/**
 * The one "while you were away" surface (the transcript's old digest is retired, 5 Dec 2026): the engine's changes,
 * then, lowest, the workers stopped since this window's last visit (`stoppedBefore` = who was already stopped when the
 * mark was set; null on a first visit, which makes no claim about the past).
 */
export function buildCodevalancheStudioCoordinatorAwayLine(input: {
  visit: AwayVisit | null | undefined
  decisions?: readonly AwayDecision[] | null
  workers?: readonly AwayWorker[] | null
  stoppedBefore?: readonly string[] | null
}): AwayLine {
  const visit = input.visit
  const parts = awayParts(input)
  if (visit && input.stoppedBefore) {
    const said = new Set(parts.map(part => part.target.kind === "decision" ? null : part.target.agentId))
    for (const worker of input.workers ?? []) {
      if (worker.status !== "stopped" || input.stoppedBefore.includes(worker.agentId) || said.has(worker.agentId)) continue
      parts.push({ identity: `stopped:${worker.agentId}`, text: "agentStopped", who: worker.title,
        target: { kind: "agent", agentId: worker.agentId, conversationId: worker.conversationId } })
    }
  }
  return { parts: parts.slice(0, AWAY_LINE_MAX_PARTS), more: Math.max(0, parts.length - AWAY_LINE_MAX_PARTS) }
}

function awayParts(input: Parameters<typeof buildCodevalancheStudioCoordinatorAwayLine>[0]): AwayPart[] {
  const visit = input.visit
  if (!visit?.changes.length) return []
  const decisionOf = new Map((input.decisions ?? []).map(decision => [decision.decisionId, decision]))
  const workerOf = new Map((input.workers ?? []).map(worker => [worker.agentId, worker]))
  // One outcome per identity: the most urgent form of it wins (a replay of the same events adds nothing).
  const byIdentity = new Map<string, AwayVisitChange>()
  for (const change of visit.changes) {
    // On a first visit (no mark yet) only the current, provable state: nothing "resolved meanwhile".
    if (change.kind === "resolved" && !visit.since) continue
    const kept = byIdentity.get(change.identity)
    if (!kept || PRIORITY[change.kind] < PRIORITY[kept.kind]) byIdentity.set(change.identity, change)
  }
  const ordered = [...byIdentity.values()].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind])
  const parts: AwayPart[] = []
  for (const change of ordered) {
    const worker = change.agentId ? workerOf.get(change.agentId) : undefined
    if (change.kind === "decision" || change.kind === "resolved") {
      if (!change.decisionId) continue
      const decision = decisionOf.get(change.decisionId)
      const author = change.author ?? decision?.author
      const who = author?.kind === "worker" ? author.title : ""
      const target: AwayTarget = { kind: "decision", decisionId: change.decisionId, decisionKind: decision?.kind ?? null, conversationId: decision?.destination.conversationId ?? null, requestRef: decision?.requestRef ?? null }
      if (change.kind === "decision") {
        const asks = author?.kind === "coordinator" || decision?.kind === "coordinator_question" ? "coordinatorAsks"
          : decision?.kind === "worker_question" ? "waitsAnswer" : "waitsApproval"
        parts.push({ identity: change.identity, text: asks, who, target })
      } else {
        const action = change.outcome?.action
        const text = action === "approved" ? "approved" : action === "denied" ? "denied" : action === "stopped" || action === "replaced" ? "stopped" : "answered"
        parts.push({ identity: change.identity, text, who, target })
      }
      continue
    }
    if (!change.agentId) continue
    const who = change.title ?? worker?.title ?? ""
    if (change.kind === "blocked") {
      parts.push({ identity: change.identity, text: change.status === "failed" ? "failed" : "blocked", who, target: { kind: "agent", agentId: change.agentId, conversationId: worker?.conversationId ?? null } })
    } else {
      // "PDF verified" needs proof of the version shown; a changed file reads "the previous version was verified".
      parts.push({ identity: change.identity, text: change.versionChanged || change.previousVersion ? "previousVerified" : "verified", who,
        target: { kind: "proof", agentId: change.agentId, checkId: change.checkId ?? null, fingerprint: change.fingerprint ?? null, conversationId: worker?.conversationId ?? null } })
    }
  }
  return parts
}
