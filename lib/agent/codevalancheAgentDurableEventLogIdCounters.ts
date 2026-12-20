import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

/**
 * The highest `<prefix>_<n>` id the journal already contains, per prefix.
 *
 * WHY IT LIVES HERE. The desktop id allocator has to know this before it mints
 * its first id, and the only way to know it is to look at every id the journal
 * ever committed -- which used to mean a SECOND whole-journal read on top of the
 * chain walk that had just opened the store: measured at 495 MB of disk, paid at
 * every process start, on top of the 495 MB the walk had just read.
 *
 * The walk already parses every event. Folding the counters inside it costs no
 * I/O at all, so this lives next to the index rather than in the route layer,
 * and the route layer imports it so there is exactly ONE implementation of what
 * counts as an id. The counters are DERIVED: like the rest of the index they are
 * rebuildable, they are not the history, and they authorise nothing.
 */

/**
 * `tool_12`, `approval_3`, and a run id with its UUID nonce (`run_7_<uuid>`).
 * The nonce is stripped so a run id still contributes its counter.
 */
const CODEVALANCHE_AGENT_ID_PATTERN =
  /^([A-Za-z][A-Za-z0-9_]*?)_(\d+)(?:_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?$/iu

export function recordCodevalancheAgentDurableIdCounter(counters: Map<string, number>, value: unknown): void {
  if (typeof value !== "string") return
  const match = CODEVALANCHE_AGENT_ID_PATTERN.exec(value)
  if (!match) return
  const prefix = match[1] as string
  const index = Number(match[2])
  if (!Number.isSafeInteger(index) || index < 1) return
  counters.set(prefix, Math.max(counters.get(prefix) || 0, index))
}

/** One event's contribution: its run id, and every string anywhere in its payload. */
export function foldCodevalancheAgentDurableIdCounters(
  counters: Map<string, number>,
  event: CodevalancheAgentEvent,
): void {
  recordCodevalancheAgentDurableIdCounter(counters, event.runId)
  visitCodevalancheAgentDurableIdStrings(event.payload, (value) => {
    recordCodevalancheAgentDurableIdCounter(counters, value)
  })
}

function visitCodevalancheAgentDurableIdStrings(value: unknown, visit: (value: string) => void): void {
  if (typeof value === "string") {
    visit(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) visitCodevalancheAgentDurableIdStrings(item, visit)
    return
  }
  if (!value || typeof value !== "object") return
  for (const item of Object.values(value as Record<string, unknown>)) {
    visitCodevalancheAgentDurableIdStrings(item, visit)
  }
}
