/** Long enough that a conversation only passed through asks for nothing. */
const AGENT_TURN_PREPARATION_DELAY_MS = 2_000

/**
 * 23 Dec 2026: the first message in a project waited 3.5 to 6.7 s on Windows while Undo copied
 * the project's files, and the copies take about as long as a short message does to write. They
 * are asked for when the person enters the box or stays 2 s in the conversation, and once more
 * at the first words, which finds them made or goes on with them. The engine waits for the
 * app's start and for working agents. A failure costs only that time: it is not shown.
 */
export function createAgentTurnPreparation(request: (workspaceId: string) => Promise<unknown>) {
  const asked = new Set<string>()
  return function prepare(workspaceId: string, moment: "opened" | "words") {
    const key = `${moment}:${workspaceId}`
    if (!workspaceId || asked.has(key)) return
    asked.add(key)
    request(workspaceId).catch(() => undefined)
  }
}

/** Calls `ask` once: at the box's focus, or after the delay if that comes first. */
export function watchAgentTurnPreparation(box: () => unknown, ask: () => void, target: Pick<Document, "addEventListener" | "removeEventListener"> = document) {
  const stop = () => {
    clearTimeout(timer)
    target.removeEventListener("focusin", entered)
  }
  const once = () => { stop(); ask() }
  const entered = (event: Event) => { if (event.target && event.target === box()) once() }
  const timer = setTimeout(once, AGENT_TURN_PREPARATION_DELAY_MS)
  target.addEventListener("focusin", entered)
  return stop
}
