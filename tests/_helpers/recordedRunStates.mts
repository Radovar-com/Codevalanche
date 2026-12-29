import { readFileSync } from "node:fs"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"

const recorded = JSON.parse(readFileSync(new URL("../fixtures/contracts/chat-run-states.json", import.meta.url), "utf8")) as {
  events: CodevalancheAgentEvent[]
  runs: { events: number[]; state: Partial<CodevalancheAgentRunState> }[]
  journals: Record<string, number[]>
}
const positions = new Map(recorded.events.map((event, index) => [JSON.stringify(event), index]))
const states = new Map(recorded.runs.map(run => [run.events.join(), run.state]))

/**
 * The state the engine reads from exactly these events, recorded in chat-run-states.json.
 * The Rust test codevalanche-agent-runtime/tests/chat_run_states.rs answers for every state there.
 * Events that were not recorded are refused: add them to the file and take the state from that test.
 */
export function recordedRunState(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentRunState {
  const state = states.get(events.map(event => positions.get(JSON.stringify(event)) ?? "?").join())
  if (!state) throw new Error(`no recorded engine state for these events: ${JSON.stringify(events).slice(0, 2_000)}`)
  return { ...createEmptyCodevalancheChatKernelState(), ...structuredClone(state) }
}

const journals = new Set(Object.values(recorded.journals).map(journal => journal.join()))

/** Refuses a run the engine was not shown: chat_run_states.rs proves it accepts every recorded one. */
export function assertRecordedRunJournal(events: readonly CodevalancheAgentEvent[]): void {
  if (!journals.has(events.map(event => positions.get(JSON.stringify(event)) ?? "?").join())) {
    throw new Error(`not a recorded run: ${JSON.stringify(events).slice(0, 2_000)}`)
  }
}

/** The events of one recorded run, in the order the engine wrote them. */
export function recordedRunJournal(name: string): CodevalancheAgentEvent[] {
  const journal = recorded.journals[name]
  if (!journal) throw new Error(`no recorded run named ${name}`)
  return structuredClone(journal.map(index => recorded.events[index]!))
}
