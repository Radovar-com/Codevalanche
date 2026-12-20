import { validateCodevalancheAgentEventLog, type CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentEventStore } from "./codevalancheAgentEventStore.ts"

export function createInMemoryCodevalancheAgentEventStore(initialEvents: CodevalancheAgentEvent[] = []): CodevalancheAgentEventStore {
  const events = [...initialEvents]
  return {
    append(event) {
      const next = [...events, event]
      const validation = validateCodevalancheAgentEventLog(next.filter((item) => item.runId === event.runId))
      if (!validation.ok) {
        throw new Error(`invalid_codevalanche_agent_event_log:${validation.errors.join(",")}`)
      }
      events.push(event)
    },
    list(runId) {
      return runId ? events.filter((event) => event.runId === runId).map((event) => ({ ...event })) : events.map((event) => ({ ...event }))
    },
    listSince(runId, afterSeq) {
      return events
        .filter((event) => event.runId === runId && event.seq > afterSeq)
        .map((event) => ({ ...event }))
    },
  }
}
