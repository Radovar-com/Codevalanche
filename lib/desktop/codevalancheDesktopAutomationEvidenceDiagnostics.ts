import path from "node:path"

export type AutomationEvidenceOperation = "record" | "read" | "cleanup"
export type AutomationEvidenceDiagnostic = {
  workspaceRoot: string
  automationId: string
  operation: AutomationEvidenceOperation
  code: "success_evidence_capacity" | "success_evidence_corrupt" | "success_evidence_io" | "success_evidence_diagnostics_capacity" | "success_evidence_store_unconfirmed"
  runId: string | null
  at: string
}
type Scope = { workspaceRoot: string; automationId?: string }
const MAX_DIAGNOSTICS = 256
const diagnostics = new Map<string, AutomationEvidenceDiagnostic>()
let overflowAt: string | null = null

function key(scope: Scope, operation: AutomationEvidenceOperation, runId: string | null): string {
  return JSON.stringify([path.resolve(scope.workspaceRoot), scope.automationId ?? "*", operation, runId])
}

/** Bounded, immediate signal independent of the evidence file that failed. */
export async function observeAutomationEvidence<T>(scope: Scope, operation: AutomationEvidenceOperation, runId: string | null, task: () => Promise<T>): Promise<T> {
  const identity = key(scope, operation, runId)
  try {
    const result = await task()
    // Only revalidation of this exact operation/run can resolve its diagnostic.
    diagnostics.delete(identity)
    return result
  } catch (error) {
    const code = error instanceof Error && error.message === "codevalanche_desktop_automation_success_evidence_capacity_exhausted"
      ? "success_evidence_capacity" : error instanceof Error && error.message === "codevalanche_desktop_automation_success_evidence_store_unconfirmed"
        ? "success_evidence_store_unconfirmed" : error instanceof SyntaxError || (error instanceof Error && (error.name === "ZodError" || ("code" in error && error.code === "state_corrupt")))
        ? "success_evidence_corrupt" : "success_evidence_io"
    if (diagnostics.has(identity) || diagnostics.size < MAX_DIAGNOSTICS) {
      diagnostics.set(identity, { workspaceRoot: path.resolve(scope.workspaceRoot), automationId: scope.automationId ?? "*",
        operation, code, runId, at: new Date().toISOString() })
    } else overflowAt ??= new Date().toISOString()
    throw error
  }
}

/** Native-proven retirement revalidates cleanup only for the retired chains. */
export function resolveRetiredAutomationEvidenceDiagnostics(workspaceRoot: string, retired: readonly {
  automationId: string; runId: string; rootRunId?: string; retryOfRunId?: string
}[]): void {
  const root = path.resolve(workspaceRoot)
  const keys = new Set(retired.flatMap(run => [run.runId, run.rootRunId, run.retryOfRunId]
    .filter((id): id is string => Boolean(id)).flatMap(id => [`${run.automationId}:${id}`, `*:${id}`])))
  for (const [key, entry] of diagnostics) {
    if (entry.workspaceRoot === root && entry.operation === "cleanup" && entry.runId && keys.has(`${entry.automationId}:${entry.runId}`)) diagnostics.delete(key)
  }
}
