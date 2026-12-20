import { randomUUID } from "node:crypto"
import type { CodevalancheAgentExternalAgentChildProcessLike } from "../../../../../lib/agent/codevalancheAgentExternalAgentRun.ts"
import type { AgentTurnJournalSession } from "../../../../../lib/desktop/agentTurnJournalLifecycle.ts"
import { traceCodevalancheRun } from "../../../../../lib/desktop/codevalancheDesktopRunTrace.ts"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

export type ClaudeCliJournalHooks = Record<"PreToolUse" | "Stop", Array<{ hookCallbackIds: string[]; timeout: number }>>
type Stdin = () => { write(line: string): boolean } | null
type AutomaticTurn = { internalId: string; assignedRunId: string | null; prepared: boolean }

export type ClaudeCliTurnJournalHooks = ReturnType<typeof createClaudeCliTurnJournalHooks>
const CHILD_HOOKS = Symbol.for("codevalanche.desktop.claudeCli.turnJournalHooks.v1")
function childHooks(): WeakMap<object, ClaudeCliTurnJournalHooks> {
  const cell = globalThis as typeof globalThis & { [CHILD_HOOKS]?: WeakMap<object, ClaudeCliTurnJournalHooks> }
  return cell[CHILD_HOOKS] ??= new WeakMap()
}

/** Official SDK initialize/hooks callbacks. Replies always continue; native
 * permission modes and user hooks remain the execution-policy authority. */
export function createClaudeCliTurnJournalHooks(input: {
  journal: AgentTurnJournalSession
  trace?: (runId: string, step: string, details?: Record<string, string | number | boolean | null>) => void
}) {
  const preToolId = `codevalanche_journal_pretool_${randomUUID()}`
  const stopId = `codevalanche_journal_stop_${randomUUID()}`
  const hooks: ClaudeCliJournalHooks = {
    PreToolUse: [{ hookCallbackIds: [preToolId], timeout: 600 }],
    Stop: [{ hookCallbackIds: [stopId], timeout: 600 }],
  }
  const trace = input.trace ?? traceCodevalancheRun
  let journal = input.journal
  let child: CodevalancheAgentExternalAgentChildProcessLike | undefined
  let automatic: AutomaticTurn | null = null
  let pending: Promise<void> = Promise.resolve()
  const unavailable = () => trace(journal.runId?.() ?? "", "turn_snapshot.unavailable", { phase: "hook" })
  const enqueue = (operation: () => Promise<void>): Promise<void> => {
    const result = pending.then(operation)
    pending = result.catch(unavailable)
    return pending
  }
  const prepareAutomatic = async () => {
    const turn = automatic
    if (!turn) return
    if (!turn.prepared) {
      const next = await journal.fork?.(turn.assignedRunId ?? turn.internalId, child)
      if (next) journal = next
      turn.prepared = true
    }
    if (turn.assignedRunId && journal.runId?.() !== turn.assignedRunId) {
      await journal.rekey?.(turn.assignedRunId, child)
    }
  }
  const result = {
    hooks,
    bindChild(next: CodevalancheAgentExternalAgentChildProcessLike) {
      child = next
      childHooks().set(next, result)
    },
    beginAutonomousTurn() {
      automatic = { internalId: `automatic-${randomUUID()}`, assignedRunId: null, prepared: false }
    },
    assignRun(runId: string) {
      if (!automatic) return
      automatic.assignedRunId = runId
      if (automatic.prepared) void enqueue(prepareAutomatic)
    },
    /**
     * A kept child with no background work has finished its turn: seal it now so
     * its Undo shows (Sol, 1.1.17: an edit turn had no Undo until the next message),
     * and hold the idle child under an interval of its own.
     */
    sealIdle(): Promise<void> {
      return enqueue(async () => {
        if (automatic) return
        const next = await journal.fork?.(`idle-${randomUUID()}`, child)
        if (next) journal = next
      })
    },
    currentRunId(): string | undefined { return journal.runId?.() },
    wait(): Promise<void> { return pending },
    async adoptRun(next: AgentTurnJournalSession, runId: string, previousRunId: string,
      nextChild: CodevalancheAgentExternalAgentChildProcessLike, autonomous: boolean): Promise<void> {
      await enqueue(async () => {
        child = nextChild
        if (autonomous) {
          automatic ??= { internalId: `automatic-${randomUUID()}`, assignedRunId: runId, prepared: false }
          automatic.assignedRunId = runId
          await prepareAutomatic()
        } else if (automatic) {
          // An unsurfaced CLI turn still has its own before-tool checkpoint.
          await prepareAutomatic()
        }
        const rekeyUnavailable = autonomous && journal.runId?.() !== runId
        await next.handoff?.(journal.runId?.() ?? previousRunId, nextChild,
          rekeyUnavailable ? { snapshotUnavailable: true } : undefined)
        await next.bindChild?.(nextChild)
        journal = next
        automatic = null
        childHooks().set(nextChild, result)
      })
    },
    handle(requestId: string, request: Record<string, unknown>, stdin: Stdin): boolean {
      if (request.subtype !== "hook_callback" || (request.callback_id !== preToolId && request.callback_id !== stopId)) return false
      const hookInput = request.input && typeof request.input === "object" && !Array.isArray(request.input)
        ? request.input as Record<string, unknown> : {}
      const mainThread = typeof hookInput.agent_id !== "string" || hookInput.agent_id.length === 0
      const boundary = mainThread ? enqueue(prepareAutomatic) : Promise.resolve()
      void boundary.finally(() => {
        try {
          stdin()?.write(`${JSON.stringify({ type: "control_response", response: {
            subtype: "success", request_id: requestId, response: { continue: true },
          } })}\n`)
        } catch {
          // A closed native pipe has no remaining hook callback.
          reportLegacyClaudeFailure("turn-journal-hook-reply")
        }
      })
      return true
    },
  }
  return result
}
