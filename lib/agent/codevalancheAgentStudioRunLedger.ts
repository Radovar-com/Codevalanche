import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

/**
 * Lot C — C7 (RC-5): every event of one run a view has read, in seq order,
 * contiguous from seq 1. A view that watches a run keeps it between reads, so
 * each read asks only for what came after it, and the live stream and the reads
 * can both feed it without an event being applied twice.
 */
export type CodevalancheAgentStudioRunEventLedger = {
  readonly runId: string
  readonly events: CodevalancheAgentEvent[]
}

export function createCodevalancheAgentStudioRunEventLedger(runId: string): CodevalancheAgentStudioRunEventLedger {
  return { runId: runId.trim(), events: [] }
}

/**
 * Appends what extends the ledger: this run's events, each once, in order, and
 * none past a hole. Returns the events it appended and whether it met a hole --
 * an event whose predecessor the ledger does not hold yet, which a cursor read
 * closes (the stream and the reads can arrive in either order).
 */
export function appendCodevalancheAgentStudioRunLedgerEvents(
  ledger: CodevalancheAgentStudioRunEventLedger,
  events: readonly CodevalancheAgentEvent[],
): { appended: CodevalancheAgentEvent[]; gap: boolean } {
  const appended: CodevalancheAgentEvent[] = []
  let gap = false
  const candidates = events
    .filter((event) => event.runId === ledger.runId && Number.isSafeInteger(event.seq))
    .sort((left, right) => left.seq - right.seq)
  for (const event of candidates) {
    const next = ledger.events.length + 1
    if (event.seq < next) continue
    if (event.seq > next) {
      gap = true
      break
    }
    ledger.events.push(event)
    appended.push(event)
  }
  return { appended, gap }
}
