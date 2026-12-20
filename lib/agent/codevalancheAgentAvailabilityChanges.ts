/** Mechanical scheduling hints only. A receiver must re-read scoped native authority and the full liveness union. */
type CodevalancheAgentWorkerReleaseHint = Readonly<{ runId: string }>
type Observer = (hint: CodevalancheAgentWorkerReleaseHint) => void | Promise<void>
const CELL = Symbol.for("codevalanche.agent.workerReleaseHints.v1")
function observers(): Set<Observer> {
  const scope = globalThis as typeof globalThis & { [CELL]?: Set<Observer> }
  return scope[CELL] ??= new Set<Observer>()
}
/** Emit after this producer's own registration/lease is released, never as terminal or eligibility evidence. */
export function notifyCodevalancheAgentWorkerReleased(runId: string): void {
  if (typeof runId !== "string" || !runId.trim()) return
  const hint = Object.freeze({ runId })
  for (const observer of [...observers()]) {
    try { void Promise.resolve(observer(hint)).catch(() => {}) } catch { /* A scheduling observer cannot undo cleanup. */ }
  }
}
