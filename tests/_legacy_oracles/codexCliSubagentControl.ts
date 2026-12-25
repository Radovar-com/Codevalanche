// FN-3 reference from lib/desktop/codexCliSubagentControl.ts, Git blob 52da99efd9d7728e4d262fb3fd3a6b77fd198895.
import { traceCodevalancheRun } from "../../lib/desktop/codevalancheDesktopRunTrace.ts"
import { buildCodexSteerInput } from "../../lib/desktop/codexCliSteerDelivery.ts"

const GLOBAL_SUBAGENT_CONTROLS_KEY = "__codevalancheCodexSubagentControls"
const CONTROL_TIMEOUT_MS = 8_000

export type CodexCliSubagentControlInput =
  | { readonly action: "stop"; readonly childId: string }
  | { readonly action: "message"; readonly childId: string; readonly message: string; readonly messageId: string }

export type CodexCliSubagentControlResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: "run_not_live" | "child_unknown" | "child_not_running" | "message_empty" | "turn_rejected" }

type CodexCliSubagentControl = (input: CodexCliSubagentControlInput) => Promise<CodexCliSubagentControlResult>
type ControlEntry = { readonly control: CodexCliSubagentControl; readonly token: object }
type ControlGlobal = typeof globalThis & { [GLOBAL_SUBAGENT_CONTROLS_KEY]?: Map<string, ControlEntry> }

function controls(): Map<string, ControlEntry> {
  const root = globalThis as ControlGlobal
  return root[GLOBAL_SUBAGENT_CONTROLS_KEY] ??= new Map()
}

/** A Stop or a message for one of the run's own agents, on the connection the run holds open. */
export function createCodexCliSubagentControl(input: {
  request: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>
  isSubagent: (threadId: string) => boolean
  turnOf: (threadId: string) => string | null
}): CodexCliSubagentControl {
  return async (command) => {
    const threadId = command.childId.trim()
    if (!input.isSubagent(threadId)) return { ok: false, error: "child_unknown" }
    const turnId = input.turnOf(threadId)
    try {
      if (command.action === "stop") {
        if (!turnId) return { ok: false, error: "child_not_running" }
        await input.request("turn/interrupt", { threadId, turnId }, CONTROL_TIMEOUT_MS)
        return { ok: true }
      }
      if (!command.message.trim()) return { ok: false, error: "message_empty" }
      const items = buildCodexSteerInput(command.message, [])
      await (turnId
        ? input.request("turn/steer", { threadId, expectedTurnId: turnId, input: items, clientUserMessageId: command.messageId }, CONTROL_TIMEOUT_MS)
        : input.request("turn/start", { threadId, input: items }, CONTROL_TIMEOUT_MS))
      return { ok: true }
    } catch {
      return { ok: false, error: "turn_rejected" }
    }
  }
}

/** Register one owner and return cleanup that cannot delete a later replacement. */
export function registerCodexCliSubagentControl(runId: string, control: CodexCliSubagentControl): () => void {
  const token = {}
  controls().set(runId, { control, token })
  return () => {
    if (controls().get(runId)?.token === token) controls().delete(runId)
  }
}

export async function controlCodexCliSubagent(runId: string, input: CodexCliSubagentControlInput): Promise<CodexCliSubagentControlResult> {
  const result = await (controls().get(runId)?.control(input) ?? { ok: false as const, error: "run_not_live" as const })
  traceCodevalancheRun(runId, "subagent.control", { childId: input.childId, action: input.action, ...(result.ok ? {} : { error: result.error }) })
  return result
}
