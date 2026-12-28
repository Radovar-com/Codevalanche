import { readFileSync } from "node:fs"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"

const rows = JSON.parse(readFileSync(new URL("../fixtures/contracts/studio-run-states.json", import.meta.url), "utf8")) as {
  events: CodevalancheAgentEvent[]
  state?: Partial<CodevalancheAgentRunState>
}[]
const states = new Map(rows.map((row) => [JSON.stringify(row.events), row.state]))

/**
 * The state the engine reads from exactly these events, as recorded in studio-run-states.json.
 * codevalanche-agent-runtime/tests/studio_run_states.rs replays every run there. Events that were
 * not recorded are refused: add them to the file with the state that test gives.
 */
export function engineRunState(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentRunState {
  const state = states.get(JSON.stringify(events))
  if (!state) throw new Error(`no recorded engine state for these events: ${JSON.stringify(events).slice(0, 2_000)}`)
  return { ...createEmptyCodevalancheChatKernelState(), ...structuredClone(state) }
}
