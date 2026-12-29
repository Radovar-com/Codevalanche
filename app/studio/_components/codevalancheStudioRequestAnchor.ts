import { readCodevalancheDesktopShellRequestRef } from "@/lib/desktop/codevalancheDesktopQuickAsk.ts"
import { createCodevalancheStudioMessageReach, onCodevalancheStudioMessageReader } from "./codevalancheStudioMessageReach.ts"
import { readCodevalancheStudioMissingRequest, setCodevalancheStudioMissingRequest } from "./codevalancheStudioMissingRequest.ts"

export function studioRequestAnchorId(requestEventRef: string) {
  return `projects-native-request-${requestEventRef}`
}

export function studioTaskDecisionRef(assignmentId: string, need: string) {
  return `task-decision:${assignmentId}:${need}`
}

export function studioRunDecisionRef(kind: "approval" | "question", requestId: string) {
  return `run-decision:${kind}:${requestId}`
}

/** The place of one message, for opening its author at the moment it wrote (F07). */
export function studioMessageRef(messageId: string) {
  return `message:${messageId}`
}

/** The owner's question in a Coordinator turn. Never the answer or a later turn. */
export function studioOwnerRunRef(runId: string) {
  return `owner-run:${runId}`
}

/** The place of one attempt: the answer its run left in the thread (F05, the failure before a repair). */
export function studioRunRef(runId: string) {
  return `run:${runId}`
}

/** How long a link to an old message waits for history that is being read: past the read's own limit. */
const HISTORY_WAIT_MS = 40_000
const MOVES = ["wheel", "pointerdown", "keydown"] as const

type FollowedLink = { workspaceId: string; conversationId: string; requestEventRef: string }
let requestList: ((link: FollowedLink) => boolean) | null = null
const following = new Set<() => unknown>()

/**
 * What the Coordinator asks has no card in a conversation, only in the list of what waits (Activity). The list says
 * here whether it holds a followed request and then shows it; it says so again when it has read more.
 */
export function offerCodevalancheStudioRequestList(show: (link: FollowedLink) => boolean): () => void {
  requestList = show
  for (const find of [...following]) find()
  return () => { if (requestList === show) requestList = null }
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
  /** Said already why the link's own target is gone: this only shows its place, and lets go when the person moves. */
  quiet?: boolean
}): () => void {
  if (typeof document === "undefined") return () => {}
  let observer: MutationObserver | undefined, timeout: ReturnType<typeof setTimeout> | undefined, asking: (() => void) | undefined, done = false, moved = false
  const messageId = input.requestEventRef.startsWith("message:") ? input.requestEventRef.slice(8) : null
  // A new click asks about its own request; the last one's notice goes.
  if (!input.quiet && readCodevalancheStudioMissingRequest()) setCodevalancheStudioMissingRequest(null)
  const stop = () => {
    done = true; following.delete(find); observer?.disconnect(); clearTimeout(timeout); asking?.()
    document.removeEventListener("input", typing, true)
    for (const event of MOVES) document.removeEventListener(event, moving, true)
  }
  const finish = () => { if (done) return; stop(); input.onDone?.() }
  // Someone already writing here keeps the cursor: taking it would drop the letters that follow.
  const typing = () => finish()
  // Someone who scrolled, clicked or used the keyboard since the click is not taken elsewhere for a card that is gone.
  const moving = () => { moved = true; if (input.quiet) finish() }
  const ownerRun = input.requestEventRef.startsWith("owner-run:") ? input.requestEventRef.slice(10) : null
  const locate = () => {
    const id = `#${CSS.escape(studioRequestAnchorId(input.requestEventRef))}`
    // A saved message is drawn under its entry id, `message:<id>`; one just written, under its own.
    const selector = ownerRun !== null ? `[data-chat-speaker="user"][data-owner-run-id="${CSS.escape(ownerRun)}"]`
      : messageId !== null ? `[data-message-id="${CSS.escape(messageId)}"],[data-message-id="${CSS.escape(input.requestEventRef)}"]` : input.requestEventRef.startsWith("run:")
      ? `[data-message-run-id="${CSS.escape(input.requestEventRef.slice(4))}"]` : input.requestEventRef.startsWith("run-decision:")
      ? `${id},[data-run-decision-ref="${CSS.escape(input.requestEventRef)}"]` : id
    const panes = Array.from(document.querySelectorAll<HTMLElement>("[data-codevalanche-chat-workspace]"))
    const matching = panes.filter(pane => pane.dataset.codevalancheChatWorkspace === input.workspaceId
      && pane.dataset.codevalancheChatConversation === input.conversationId && !pane.closest('[hidden], [inert], [aria-hidden="true"]'))
    const visible = (element: HTMLElement) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible"
    for (const pane of matching) {
      const found = Array.from(pane.querySelectorAll<HTMLElement>(selector)).filter(visible)
      // An attempt can have written several messages: its answer, or its failure, is the last one.
      if (found.length) return found[input.requestEventRef.startsWith("run:") ? found.length - 1 : 0]
    }
  }
  const find = () => {
    if (requestList?.(input)) { finish(); return true }
    const card = locate()
    if (!card) return false
    // One taller than the window is read from its first line, not from its middle.
    card.scrollIntoView({ block: card.getBoundingClientRect().height > window.innerHeight * 0.6 ? "start" : "center" }); card.tabIndex = -1; card.focus({ preventScroll: true }); finish(); return true
  }
  const watch = (look: () => void) => {
    const watching = new MutationObserver(look)
    watching.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: [
      "id", "data-run-decision-ref", "data-message-id", "data-message-run-id", "data-owner-run-id", "data-codevalanche-chat-workspace", "data-codevalanche-chat-conversation", "hidden", "aria-hidden", "inert",
    ] })
    return watching
  }
  if (find()) return () => {}
  following.add(find)
  document.addEventListener("input", typing, true)
  for (const event of MOVES) document.addEventListener(event, moving, { capture: true, passive: true })
  // An old message can be outside what the conversation has read or drawn: it is asked for, then looked for again.
  const { workspaceId, conversationId } = input, runId = input.requestEventRef.startsWith("run:") ? input.requestEventRef.slice(4) : null
  const reach = messageId !== null ? createCodevalancheStudioMessageReach({ workspaceId, conversationId, messageId })
    : ownerRun !== null ? createCodevalancheStudioMessageReach({ workspaceId, conversationId, runId: ownerRun, owner: true })
    : runId !== null ? createCodevalancheStudioMessageReach({ workspaceId, conversationId, runId }) : null
  let reading = reach?.() ?? false
  const again = () => { if (!done && !find() && reach) reading = reach() }
  observer = watch(again)
  if (reach) asking = onCodevalancheStudioMessageReader(again)
  const started = Date.now()
  const giveUp = () => {
    if (reading && Date.now() - started < HISTORY_WAIT_MS) { timeout = setTimeout(giveUp, 500); return }
    if (input.quiet) { finish(); return }
    const missing = { workspaceId: input.workspaceId, conversationId: input.conversationId, ref: input.requestEventRef, moved }
    setCodevalancheStudioMissingRequest(missing)
    // The card came after all: the notice goes, and the focus stays where the owner has it by now.
    const late = watch(() => {
      if (readCodevalancheStudioMissingRequest() !== missing) late.disconnect()
      else if (locate()) { late.disconnect(); setCodevalancheStudioMissingRequest(null) }
    })
    finish()
  }
  timeout = setTimeout(giveUp, input.timeoutMs ?? 5000)
  return stop
}

/** The question a link of the app names, shown in its conversation; a link that names none does nothing. */
export function followCodevalancheStudioRequestLink(href: string): void {
  const requestEventRef = readCodevalancheDesktopShellRequestRef(href)
  if (!requestEventRef) return
  const target = new URL(href, window.location.origin).searchParams
  followCodevalancheStudioRequestAnchor({ workspaceId: target.get("workspaceId") ?? "", conversationId: target.get("conversationId") ?? "", requestEventRef })
}
