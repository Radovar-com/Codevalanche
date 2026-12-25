// One local Performance entry per operation per module lifetime. Never pass
// exception text, URLs, keys, payloads, or identifiers into the timeline.
type LocalFallbackOperation =
  | "stream.refusal" | "stream.replay" | "stream.cancel" | "stream.observe"
  | "stop.preflight" | "stop.receipt" | "decision.observe"
  | "queue.intent" | "queue.steer" | "queue.snapshot" | "queue.observer"
  | "queue.claimant.read" | "queue.claimant.write" | "queue.refresh"
  | "draft.permission" | "draft.model" | "draft.write" | "draft.notify"
  | "draft.clear" | "draft.purge" | "draft.queue" | "draft.selection"
  | "draft.session" | "draft.local" | "draft.restore" | "draft.snapshot"
  | "draft.legacy.read" | "draft.legacy.remove"
  | "voice.locale" | "voice.stop" | "voice.progress" | "voice.state"
  | "voice.cue" | "voice.cue.start" | "voice.cue.attack" | "voice.voices"

const marked = new Set<LocalFallbackOperation>()

export function markLocalFallback(operation: LocalFallbackOperation): void {
  if (marked.has(operation)) return
  marked.add(operation)
  try {
    globalThis.performance?.mark?.(`codevalanche.fallback.${operation}`)
  } catch {
    // An unavailable timeline must never change settlement or trigger retries.
    return
  }
}
