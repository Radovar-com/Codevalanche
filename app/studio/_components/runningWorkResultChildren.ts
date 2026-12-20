import { ensureStudioEngineRun, readStudioEngineRun } from "./codevalancheStudioEngineState.ts"
import { readCodevalancheSubagentSummaries } from "./codevalancheSubagentTranscriptStore.ts"
import { failedWorker, type WorkResult } from "./runningWorkResult.ts"

export function summaries(workspaceId: string, runId: string) {
  const run = readStudioEngineRun(runId)
  return run?.workspaceId && run.workspaceId !== workspaceId ? [] : [...readCodevalancheSubagentSummaries(runId).values()]
}

// A row can disappear before its native child receipts arrive. Retain the
// last positive count only for the lifetime of that session's engine entry.
const expected = new WeakMap<ReturnType<typeof ensureStudioEngineRun>, { workspaceId: string; count: number }>()
export function rememberChildren(workspaceId: string, runId: string, count: number) {
  const run = ensureStudioEngineRun(runId)
  if (run.workspaceId && run.workspaceId !== workspaceId) return
  const previous = expected.get(run)
  if (!previous || (previous.workspaceId === workspaceId && previous.count < count)) expected.set(run, { workspaceId, count })
}

export function awaitingChildren(workspaceId: string, runId: string, children = summaries(workspaceId, runId)) {
  const run = readStudioEngineRun(runId)
  const known = run && expected.get(run)
  return (known?.workspaceId === workspaceId && children.length < known.count) || children.some(child => child.status === "working")
}

// A worker can report back before its background children. Count the worker
// only once, even when several of those children failed.
export function readWorkerVerdicts(workspaceId: string, result: WorkResult) {
  const totals = { ...result }
  for (const worker of result.workers) {
    if (!worker.runId) continue
    const children = summaries(workspaceId, worker.runId)
    if (awaitingChildren(workspaceId, worker.runId, children)) return { waiting: worker.runId, totals }
    if (!children.length || failedWorker(worker) || worker.status === "stopped") continue
    if (children.some(child => child.status === "failed")) {
      totals.failed++
      totals.done--
      totals.problem ??= worker.title
    } else if (children.some(child => child.status === "stopped")) {
      totals.stopped++
      totals.done--
    }
  }
  return { waiting: null, totals }
}
