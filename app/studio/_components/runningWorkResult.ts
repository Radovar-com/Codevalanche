import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"

export function missionBusy(view: ProjectsOverviewView) {
  const counts = view.summary?.counts
  return view.summary?.working || counts?.working || counts?.queued || counts?.waiting ||
    view.ownerDecisions?.open || view.ownerDecisions?.items.some(item => item.state === "open") ||
    view.ownerQuestions?.some(question => question.state === "open") || view.checkRequests?.length ||
    view.threads.some(thread => thread.group === "working" || thread.group === "needs_user") ||
    // A result to accept or a merge to choose waits for the owner, though its agent is done.
    view.tasks?.some(task => !task.stale && task.ownerStatus?.group === "needs_owner") ||
    view.tasks?.some(task => task.activeAssignment && !task.stale && (task.nativeWorking ||
      task.attentionItems?.some(item => item.status === "unresolved") ||
      ["working", "waiting_on_you", "queued", "checking", "reopened", "rechecking", "error_retrying"].includes(task.state)))
}

export type WorkResult = {
  workers: NonNullable<ProjectsOverviewView["missionResult"]>["workers"]
  identity: string
  conversations: Set<string>
  done: number
  failed: number
  stopped: number
  denied: number
  problem?: string
}

// The native result can include the check verdict even when the worker
// itself reported success. Stale proofs and self-reports are not failures.
export function failedWorker(worker: WorkResult["workers"][number]) {
  if (worker.status === "failed") return true
  const tests = "tests" in worker ? worker.tests : null
  return worker.status === "reported" && !!tests && typeof tests === "object" &&
    "status" in tests && tests.status === "failed" && "source" in tests && (tests.source === "app" || tests.source === "harness")
}

// A persistent coordinator need never close. Only its workers' current attempts
// identify this result. A new proof, reordered rows or a rewritten conclusion
// does not start another attempt.
export function missionWorkResult(view: ProjectsOverviewView): WorkResult | null {
  const result = view.missionResult
  if (!result?.workers.length || missionBusy(view) || result.counts.working || result.counts.waiting) return null
  const workers = result.workers
  if (view.summary && view.summary.counts.total !== workers.length) return null
  const byId = new Map(workers.map(worker => [worker.agentId, worker]))
  if (byId.size !== workers.length || view.threads.some(thread =>
    byId.get(thread.threadId)?.conversationId !== thread.conversationId)) return null

  const identities: string[] = []
  const conversations = new Set([view.coordinatorConversationId])
  let done = 0, failed = 0, stopped = 0
  let problem: string | undefined
  for (const worker of workers) {
    if (!worker.agentId || !worker.conversationId || !Number.isSafeInteger(worker.attempt) ||
        conversations.has(worker.conversationId)) return null
    if (worker.status === "working" || worker.status === "waiting" || (worker.status === "reported" && !worker.runId)) return null
    if (failedWorker(worker)) { failed++; problem ??= worker.title }
    else if (worker.status === "stopped") stopped++
    else if ((worker.status === "reported" || worker.status === "verified") && worker.runId) done++
    else return null
    conversations.add(worker.conversationId)
    identities.push(JSON.stringify([worker.agentId, worker.conversationId, worker.attempt, worker.runId]))
  }
  const refusals = new Set<string>()
  for (const decision of view.ownerDecisions?.items ?? []) {
    const target = decision.destination
    const worker = target.agentId && byId.get(target.agentId)
    if (decision.outcome?.action !== "denied" || !worker || !worker.runId ||
        target.runId !== worker.runId || target.conversationId !== worker.conversationId) continue
    refusals.add(decision.decisionId)
    problem ??= worker.title
  }
  return { workers, identity: JSON.stringify(identities.sort()), conversations, done, failed, stopped, denied: refusals.size, problem }
}
