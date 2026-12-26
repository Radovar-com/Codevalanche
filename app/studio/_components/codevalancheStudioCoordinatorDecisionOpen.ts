/**
 * F05: a request only the owner can answer and that belongs to no agent's thread (the Coordinator's question, a
 * check to run, an action with an unknown outcome, a scheduled task) is answered in the Activity list. A link to it
 * opens that list at its card.
 */
const PREFIX = "coordinator-decision:"
export const CODEVALANCHE_COORDINATOR_DECISION_OPEN_EVENT = "codevalanche:coordinator-decision-open"
export type CoordinatorDecisionOpen = { workspaceId: string; key: string }

/** `key`: the card's own key in the list (`coordinator_question:<id>`, `check:<id>`, `routine:<id>`, `settle:<id>`; `settle:` alone is the first of its kind). */
export const studioCoordinatorDecisionRef = (key: string) => PREFIX + key
export const isCodevalancheCoordinatorDecisionRef = (ref: string | undefined): ref is string => !!ref?.startsWith(PREFIX)

/** Whether the list has this project's requests and opened; false when nothing there waits any more. */
export function openCodevalancheCoordinatorDecision(workspaceId: string, requestEventRef: string): boolean {
  return !window.dispatchEvent(new CustomEvent<CoordinatorDecisionOpen>(CODEVALANCHE_COORDINATOR_DECISION_OPEN_EVENT,
    { cancelable: true, detail: { workspaceId, key: requestEventRef.slice(PREFIX.length) } }))
}

/** Brings the card into view with the focus on its title, also when it is still being read. */
export function showCodevalancheCoordinatorDecision({ workspaceId, key }: CoordinatorDecisionOpen, timeoutMs = 5000): () => void {
  const find = () => {
    const project = document.querySelector(`[data-testid="agent-activity-project"][data-workspace-id="${CSS.escape(workspaceId)}"]`)
    // The Coordinator's questions come one at a time: a later one waits behind the one on the screen.
    const card = project?.querySelector<HTMLElement>(`[data-decision-key="${CSS.escape(key)}"],[data-decision-place="${CSS.escape(key)}"]`)
      ?? (key.startsWith("coordinator_question:") ? project?.querySelector<HTMLElement>('[data-decision-key^="coordinator_question:"]') : null)
      ?? (key === "settle:" ? project?.querySelector<HTMLElement>('[data-decision-key^="settle:"],[data-decision-place^="settle:"]') : null)
    if (!card) return false
    card.scrollIntoView({ block: "nearest" })
    card.querySelector<HTMLElement>('[data-testid="decision-request-title"]')?.focus({ preventScroll: true })
    return true
  }
  if (find()) return () => {}
  const observer = new MutationObserver(() => { if (find()) stop() })
  observer.observe(document.body, { childList: true, subtree: true })
  const timeout = setTimeout(() => stop(), timeoutMs)
  const stop = () => { observer.disconnect(); clearTimeout(timeout) }
  return stop
}
