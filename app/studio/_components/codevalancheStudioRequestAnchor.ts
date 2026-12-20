export function studioRequestAnchorId(requestEventRef: string) {
  return `projects-native-request-${requestEventRef}`
}

export function studioTaskDecisionRef(assignmentId: string, need: string) {
  return `task-decision:${assignmentId}:${need}`
}

export function studioRunDecisionRef(kind: "approval" | "question", requestId: string) {
  return `run-decision:${kind}:${requestId}`
}

/**
 * Scroll and focus one request inside the matching chat pane, including when
 * the pane or the request is still loading. Multiple panes may render the same
 * request, so look inside the visible matching conversation.
 */
export function followCodevalancheStudioRequestAnchor(input: {
  workspaceId: string
  conversationId: string
  requestEventRef: string
  onDone?: () => void
  timeoutMs?: number
}): () => void {
  if (typeof document === "undefined") return () => {}
  let observer: MutationObserver | undefined, timeout: ReturnType<typeof setTimeout> | undefined, done = false
  const finish = () => { if (done) return; done = true; observer?.disconnect(); if (timeout !== undefined) clearTimeout(timeout); input.onDone?.() }
  const find = () => {
    const id = `#${CSS.escape(studioRequestAnchorId(input.requestEventRef))}`
    const selector = input.requestEventRef.startsWith("run-decision:")
      ? `${id},[data-run-decision-ref="${CSS.escape(input.requestEventRef)}"]` : id
    const panes = Array.from(document.querySelectorAll<HTMLElement>("[data-codevalanche-chat-workspace]"))
    const matching = panes.filter(pane => pane.dataset.codevalancheChatWorkspace === input.workspaceId
      && pane.dataset.codevalancheChatConversation === input.conversationId && !pane.closest('[hidden], [inert], [aria-hidden="true"]'))
    const card = matching.flatMap(pane => Array.from(pane.querySelectorAll<HTMLElement>(selector)))
      .find(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible")
    if (!card) return false
    card.scrollIntoView({ block: "center" }); card.tabIndex = -1; card.focus({ preventScroll: true }); finish(); return true
  }
  if (find()) return () => {}
  observer = new MutationObserver(() => { find() })
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: [
    "id", "data-run-decision-ref", "data-codevalanche-chat-workspace", "data-codevalanche-chat-conversation", "hidden", "aria-hidden", "inert",
  ] })
  timeout = setTimeout(finish, input.timeoutMs ?? 5000)
  return () => { done = true; observer?.disconnect(); if (timeout !== undefined) clearTimeout(timeout) }
}
