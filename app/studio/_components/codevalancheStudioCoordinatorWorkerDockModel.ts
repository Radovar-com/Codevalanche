import type { DecisionCard, DecisionsView } from "./codevalancheStudioDecisionsModel.ts"

/**
 * B3 · Worker Dock (mandat „ordinea mesajelor”, 5 Dec 2026): the Coordinator's own panel, in urgency order.
 * First the alerts (budget at 100%, the store's held update, budget at 80%), then who waits on the owner
 * or has a problem (each decision its own card, counted one by one), then who works, then who waits for a
 * check; the finished ones only on demand. Pure: DECISIONS' view goes in, never a model call.
 */
export type WorkerDockAlert =
  | { key: string; kind: "budget100" | "budget80"; estimatedRuns: number }
  | { key: string; kind: "store"; textKey: string; needed: number | null; free: number | null }

export type WorkerDockRow = { key: string; conversationId: string; title: string; status: "working" | "queued" | "limit" | "checking" | "checkFailed" | "finished" | "paused" | "stopUnconfirmed" }

export type WorkerDock = {
  alerts: WorkerDockAlert[]
  /** Every decision that waits on the owner, one by one (a grouped command counts each agent's request). */
  decisions: number
  working: WorkerDockRow[]
  toCheck: WorkerDockRow[]
  /** Finished agents: drawn only after "Show finished". */
  finished: WorkerDockRow[]
}

/** One per request the owner answers: a group of the same command is as many requests as agents, and the Coordinator's questions, drawn one at a time, are all counted. */
function countCodevalancheStudioWorkerDockDecisions(waiting: readonly DecisionCard[], extra = 0): number {
  return waiting.reduce((sum, card) => sum + (card.kind === "group" ? card.members.length : card.kind === "coordinator_question" ? card.of : 1), 0) + extra
}

export function buildCodevalancheStudioWorkerDock(view: Pick<DecisionsView, "waiting" | "working" | "canClose" | "notices" | "storeNotice">,
  options: { extraDecisions?: number } = {}): WorkerDock {
  const alerts: WorkerDockAlert[] = []
  // Only the latest budget line speaks: in one period 100% comes after 80%, and the 80% of a new period after an old 100%.
  const budget = view.notices.filter(notice => notice.kind === "budget.reached_100" || notice.kind === "budget.reached_80")
    .sort((a, b) => b.atMs - a.atMs || b.seq - a.seq)[0]
  const reached = budget ? { key: `notice:${budget.seq}`, estimatedRuns: budget.estimatedRuns ?? 0 } : null
  const full = budget?.kind === "budget.reached_100"
  if (reached && full) alerts.push({ ...reached, kind: "budget100" })
  if (view.storeNotice) alerts.push({ key: "store", kind: "store", textKey: view.storeNotice.textKey,
    needed: view.storeNotice.neededBytes, free: view.storeNotice.freeBytes })
  if (reached && !full) alerts.push({ ...reached, kind: "budget80" })

  const working: WorkerDockRow[] = [], toCheck: WorkerDockRow[] = []
  for (const row of view.working) {
    const status = row.line
    ;(status === "checking" || status === "checkFailed" ? toCheck : working).push({ key: row.key, conversationId: row.conversationId, title: row.title, status })
  }
  // A stop nobody confirmed first, then working, then queued, then the ones paused: what moves now reads first.
  const rank = { stopUnconfirmed: -1, working: 0, queued: 1, limit: 2, paused: 3, checking: 0, checkFailed: 0, finished: 0 } as const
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

/**
 * The same hold for what "Allow all" answers: while the owner is on the cards, a group keeps the requests it
 * showed. One that arrives meanwhile, with the same command but in another folder, stands on its own card;
 * they are one group again once the owner leaves.
 */
export function holdCodevalancheStudioDecisionGroups(shown: readonly DecisionCard[], cards: readonly DecisionCard[]): DecisionCard[] {
  const shownIn = new Map(shown.flatMap(card => card.kind === "group" ? card.members.map(member => [member.key, card.key] as const) : []))
  return cards.flatMap((card): readonly DecisionCard[] => {
    if (card.kind !== "group") return [card]
    const seen = card.members.filter(member => shownIn.get(member.key) === card.key)
    if (seen.length < 2) return card.members
    return [{ ...card, members: seen }, ...card.members.filter(member => !seen.includes(member))]
  })
}
