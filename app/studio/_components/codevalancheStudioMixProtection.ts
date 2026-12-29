// Window-local readers only. A scope, file or recording never leaves its owner.
type ReadRisk = () => string | null
// Work that cannot be put away by itself, such as a running recording, holds the
// page: it shows its own question or its Stop button and answers true.
type HoldPage = () => boolean
const readers = new Set<ReadRisk>()
const holds = new Map<ReadRisk, HoldPage>()
const closing = new Set<ReadRisk>()

export function registerStudioMixProtection(read: ReadRisk, hold?: HoldPage): () => void {
  const entry = () => read()
  readers.add(entry)
  if (hold) holds.set(entry, hold)
  return () => { readers.delete(entry); holds.delete(entry) }
}

// Work still being saved after its page went away. Only closing the app can lose
// it, so it never holds a page nor cancels a navigation already approved.
export function registerStudioMixClosing(read: ReadRisk): () => void {
  const entry = () => read()
  readers.add(entry)
  closing.add(entry)
  return () => { readers.delete(entry); closing.delete(entry) }
}

// A clean editor still owns a native modal. A running-task question must
// appear above it. Without a task and without material to lose, ask nothing.
export function readStudioMixProtection() {
  if (!readers.size) return null
  const questions = new Map<ReadRisk, string>()
  for (const read of readers) {
    const text = read()
    if (text) questions.set(read, text)
  }
  return {
    text: [...new Set(questions.values())].join("\n"),
    // Approval cannot be carried across an unmount into a new recording.
    current: () => {
      for (const read of readers) {
        const text = closing.has(read) ? null : read()
        if (text && questions.get(read) !== text) return false
      }
      return true
    },
  }
}

// Synchronous by design. The caller has not touched tab state, announced
// a pending conversation, or started closing the workspace at this point.
export function confirmStudioMixNavigation(risk = readStudioMixProtection()): boolean {
  if (!risk?.text) return true
  // An open montage saves itself when its page goes away, so it asks nothing.
  let held = false
  for (const read of readers) if (read() && holds.get(read)?.()) held = true
  return !held && risk.current()
}
