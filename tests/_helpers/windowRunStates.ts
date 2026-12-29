import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import recordedStates from "../fixtures/contracts/window-run-states.json" with { type: "json" }

type Values = Map<string, string>
const recorded = recordedStates as unknown as {
  /** Texts a page makes new each time (ids, the current time). Any text may stand in their place. */
  generated: string[]
  events: CodevalancheAgentEvent[]
  runs: { events: number[]; state: Partial<CodevalancheAgentRunState>; absent?: string[] }[]
}
const generated = new Set(recorded.generated)

function matches(kept: unknown, given: unknown, values: Values): boolean {
  if (typeof kept === "string" && generated.has(kept)) {
    if (typeof given !== "string" || (values.get(kept) ?? given) !== given) return false
    values.set(kept, given)
    return true
  }
  if (kept === null || given === null || typeof kept !== "object" || typeof given !== "object") return kept === given
  if (Array.isArray(kept) !== Array.isArray(given)) return false
  const keys = Object.keys(kept), theirs = Object.keys(given).filter(key => (given as Record<string, unknown>)[key] !== undefined)
  return keys.length === theirs.length
    && theirs.every(key => key in kept && matches((kept as Record<string, unknown>)[key], (given as Record<string, unknown>)[key], values))
}

function withValues(kept: unknown, values: Values): unknown {
  if (typeof kept === "string") return values.get(kept) ?? kept
  if (Array.isArray(kept)) return kept.map(item => withValues(item, values))
  if (kept === null || typeof kept !== "object") return kept
  return Object.fromEntries(Object.entries(kept).map(([key, item]) => [key, withValues(item, values)]))
}

/**
 * The state the engine reads from these events, recorded in window-run-states.json. It works inside a test's browser
 * page too. The Rust test codevalanche-agent-runtime/tests/chat_run_states.rs answers for every state there.
 * Events that were not recorded are refused: add them to the file and take the state from that test.
 */
export function windowRunState(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentRunState {
  for (const run of recorded.runs) {
    const values: Values = new Map()
    if (run.events.length === events.length && run.events.every((position, index) => matches(recorded.events[position], events[index], values))) {
      const empty = Object.entries(createEmptyCodevalancheChatKernelState()).filter(([field]) => !run.absent?.includes(field))
      return { ...Object.fromEntries(empty), ...withValues(run.state, values) as object } as CodevalancheAgentRunState
    }
  }
  throw new Error(`no recorded engine state for these events: ${JSON.stringify(events)}`)
}
