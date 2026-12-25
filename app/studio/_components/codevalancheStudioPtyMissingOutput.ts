/**
 * What each terminal session is missing, by who lost it. `host` is the host's
 * own running total, repeated on every frame after a loss, so it is kept and
 * never added up. `replay` is what this screen could not get back when it
 * reattached; it goes with the screen.
 */
export function createCodevalancheStudioPtyMissingOutput() {
  const totals = new Map<string, { host: number; replay: number }>()
  return {
    /** Takes one report and answers all that the session is missing now. */
    add(sessionId: string, droppedBytes: number, kind: "live" | "replay"): number {
      const before = totals.get(sessionId) ?? { host: 0, replay: 0 }
      const missing = kind === "live"
        ? { ...before, host: Math.max(before.host, droppedBytes) }
        : { ...before, replay: before.replay + droppedBytes }
      totals.delete(sessionId); totals.set(sessionId, missing)
      while (totals.size > 128) totals.delete(totals.keys().next().value!)
      return missing.host + missing.replay
    },
    screenLeft(sessionId: string) {
      const missing = totals.get(sessionId)
      if (missing) totals.set(sessionId, { ...missing, replay: 0 })
    },
    forget(sessionId: string) { totals.delete(sessionId) },
  }
}
