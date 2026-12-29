import { readFileSync } from "node:fs"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

type Journal = {
  name: string
  events: CodevalancheAgentEvent[]
  states: { through: number; state: CodevalancheAgentRunState }[]
}

const shared = JSON.parse(readFileSync(
  new URL("../fixtures/contracts/run-states-shared-cases.json", import.meta.url), "utf8")) as {
  journals: Journal[]
  histories: Record<string, Record<string, CodevalancheAgentRunState>>
}

/**
 * A run's events and the state the engine reads from them. The Rust test
 * codevalanche-agent-runtime/tests/run_states_shared_cases.rs answers for every state here.
 * `through` asks for the state after that many events; the whole run otherwise.
 */
export function sharedRunJournal(name: string, through?: number) {
  const journal = shared.journals.find(item => item.name === name)
  if (!journal) throw new Error(`no shared run named ${name}`)
  const count = through ?? journal.events.length
  const step = journal.states.find(item => item.through === count)
  if (!step) throw new Error(`${name} has no state after ${count} events`)
  return structuredClone({ events: journal.events.slice(0, count), state: step.state })
}

/** The engine's state of one run in tests/fixtures/fn3-agent-runtime/runs-history-extra-node.json. */
export function sharedHistoryRunState(caseName: string, runId: string): CodevalancheAgentRunState {
  const state = shared.histories[caseName]?.[runId]
  if (!state) throw new Error(`no shared state for ${caseName}: ${runId}`)
  return structuredClone(state)
}
