import type { DecisionCard, DecisionsView } from "./codevalancheStudioDecisionsModel.ts"

/**
 * B3 · Worker Dock (mandat „ordinea mesajelor”, 5 Dec 2026): the Coordinator's own panel, in urgency order.
 * First the alerts (budget at 100%, the store's held update, budget at 80%), then who waits on the owner
 * or has a problem (each decision its own card, counted one by one), then who works, then who waits for a
 * check; the finished ones only on demand. Pure: DECISIONS' view goes in, never a model call.
 */
export type WorkerDockAlert =
  | { key: string; kind: "budget100" | "budget80" }
  | { key: string; kind: "store"; textKey: string; needed: number | null; free: number | null }

export type WorkerDockRow = { key: string; conversationId: string; title: string; status: "working" | "queued" | "limit" | "checking" | "finished" }

export type WorkerDock = {
  alerts: WorkerDockAlert[]
  /** Every decision that waits on the owner, one by one (a grouped command counts each agent's request). */
  decisions: number
  working: WorkerDockRow[]
  toCheck: WorkerDockRow[]
  /** Finished agents: drawn only after "Show finished". */
  finished: WorkerDockRow[]
}

/** One per request the owner answers: a group of the same command is as many requests as agents. */
function countCodevalancheStudioWorkerDockDecisions(waiting: readonly DecisionCard[], extra = 0): number {
  return waiting.reduce((sum, card) => sum + (card.kind === "group" ? card.members.length : 1), 0) + extra
}

export function buildCodevalancheStudioWorkerDock(view: Pick<DecisionsView, "waiting" | "working" | "canClose" | "notices" | "storeNotice">,
  options: { extraDecisions?: number } = {}): WorkerDock {
  const alerts: WorkerDockAlert[] = []
  // Only the latest of each budget threshold speaks; 100% outranks 80% (the 80% line is old news then).
  const budget = [...view.notices].filter(notice => notice.kind === "budget.reached_100" || notice.kind === "budget.reached_80")
    .sort((a, b) => b.atMs - a.atMs || b.seq - a.seq)
  const reached100 = budget.find(notice => notice.kind === "budget.reached_100")
  const reached80 = budget.find(notice => notice.kind === "budget.reached_80")
  if (reached100) alerts.push({ key: `notice:${reached100.seq}`, kind: "budget100" })
  if (view.storeNotice) alerts.push({ key: "store", kind: "store", textKey: view.storeNotice.textKey,
    needed: view.storeNotice.neededBytes, free: view.storeNotice.freeBytes })
  if (reached80 && !reached100) alerts.push({ key: `notice:${reached80.seq}`, kind: "budget80" })

  const working: WorkerDockRow[] = [], toCheck: WorkerDockRow[] = []
  for (const row of view.working) {
    const status = row.line === "checking" ? "checking" : row.line
    ;(status === "checking" ? toCheck : working).push({ key: row.key, conversationId: row.conversationId, title: row.title, status })
  }
  // Working first, then queued, then the ones paused at their limit: what moves now reads first.
  const rank = { working: 0, queued: 1, limit: 2, checking: 0, finished: 0 } as const
  working.sort((a, b) => rank[a.status] - rank[b.status])
  return { alerts, decisions: countCodevalancheStudioWorkerDockDecisions(view.waiting, options.extraDecisions ?? 0), working, toCheck,
    finished: view.canClose.map(row => ({ key: row.key, conversationId: row.conversationId, title: row.title, status: "finished" as const })) }
}

/**
 * §5b.8 "I hold the pointer on Allow and another worker interrupts": while the owner's pointer or focus is on
 * the decisions, the cards already on screen keep their places; a request that arrives meanwhile goes after
 * them (the counter still updates). A card that resolved meanwhile leaves; nothing takes its identity.
 */
export function holdCodevalancheStudioDecisionOrder<T extends { key: string }>(shown: readonly string[], cards: readonly T[]): T[] {
  const place = new Map(shown.map((key, index) => [key, index]))
  const kept = cards.filter(card => place.has(card.key)).sort((a, b) => place.get(a.key)! - place.get(b.key)!)
  return [...kept, ...cards.filter(card => !place.has(card.key))]
}
