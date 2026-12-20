import type { CodevalancheHarnessBackgroundWorkState } from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { buildCodevalancheHarnessBackgroundWorkEnvelope } from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { traceCodevalancheRun } from "../../../../../lib/desktop/codevalancheDesktopRunTrace.ts"

type ClaudeCliRunTrace = (runId: string, step: string, details?: Record<string, string | number | boolean | null>) => void
type ClaudeCliBackgroundTask = { id: string; description: string | null }

/** `child.released` when the run let a live child go, `child.exited` otherwise. */
export function traceClaudeCliChildSettled(input: {
  runId: string
  result: { ok: true; exitCode: number } | { ok: false; error: string }
  released: boolean
  trace?: ClaudeCliRunTrace
}): void {
  ;(input.trace ?? traceCodevalancheRun)(input.runId, input.released ? "child.released" : "child.exited", {
    ok: input.result.ok,
    exitCode: input.result.ok && !input.released ? input.result.exitCode : null,
  })
}

/** One background-work line for the run's own stream. */
export function formatClaudeCliBackgroundWorkLine(state: CodevalancheHarnessBackgroundWorkState, tasks: readonly ClaudeCliBackgroundTask[]): string {
  return `${buildCodevalancheHarnessBackgroundWorkEnvelope({
    source: "claude_cli",
    state,
    taskCount: tasks.length,
    tasks: tasks.map((task) => ({ id: task.id, description: task.description })),
  })}\n`
}
