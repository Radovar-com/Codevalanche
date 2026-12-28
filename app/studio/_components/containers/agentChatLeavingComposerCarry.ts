/**
 * Words typed into a box that is already leaving belong where the person is going.
 *
 * Audit 23 Nov 2026 (1.1.73.10, reproduced by teste/drumuri/drum-09): in a
 * project's Coordinator, "+" (New task) moves the address to the New task at
 * once, but the screen keeps the Coordinator's composer for a few hundred
 * milliseconds while the new conversation loads. What the person typed in that
 * window was saved as the COORDINATOR's draft; then New task opened with its
 * own empty draft and the words vanished from the box (and, typed whole in that
 * window, were never in New task's saved draft, so a restart lost them too).
 *
 * The composer notes an edit made while the address already names another
 * conversation. When this same box then opens that conversation with an empty
 * draft, the words move there and the conversation they were typed into gets
 * back the text it had before.
 */

import type { AgentMessageRequests } from "../../../../lib/generated/contracts/agent-message/index.ts"

type StudioConversationAddress = Readonly<
  Pick<AgentMessageRequests["runs.queuedSteer"], "workspaceId" | "conversationId">
>

export type LeavingComposerCarry = {
  readonly source: StudioConversationAddress
  readonly destination: StudioConversationAddress
  /** The source box's text before the first edit made while it was leaving. */
  readonly sourceBodyBefore: string
  /** The source box's text after the latest such edit. */
  readonly body: string
  readonly notedAtMs: number
}

/** A box that has not switched within this long is not leaving: the carry lapses. */
export const LEAVING_COMPOSER_CARRY_MAX_AGE_MS = 5_000

// ONE slot for the window, not one per box: the box that is leaving and the box
// that opens next are often different containers (the Coordinator shows in the
// project panel, New task in the main view), so a per-container ref never met.
let pendingCarry: LeavingComposerCarry | null = null
export function readPendingLeavingComposerCarry() { return pendingCarry }
export function writePendingLeavingComposerCarry(carry: LeavingComposerCarry | null) { pendingCarry = carry }
/** The box opening `opened` takes the words meant for it; a box opening anything else leaves them. */
export function consumePendingLeavingComposerCarry(opened: StudioConversationAddress, openedBody: string, nowMs: number) {
  const carry = pendingCarry
  if (!carry || !sameAddress(carry.destination, opened)) return null
  pendingCarry = null
  return takeLeavingComposerCarry({ carry, opened, openedBody, nowMs })
}

export function readStudioConversationAddressFromSearch(search: string): StudioConversationAddress | null {
  const params = new URLSearchParams(search)
  const workspaceId = params.get("workspaceId")?.trim()
  const conversationId = params.get("conversationId")?.trim()
  return workspaceId && conversationId ? { workspaceId, conversationId } : null
}

const sameAddress = (a: StudioConversationAddress, b: StudioConversationAddress) =>
  a.workspaceId === b.workspaceId && a.conversationId === b.conversationId

/** Enter can reach the old box even after a second switch. Only a return to that box reclaims the words. */
export function isLeavingComposerSend(workspaceId: string | undefined, conversationId: string, body: string) {
  const carry = pendingCarry
  if (!carry || carry.source.workspaceId !== workspaceId || carry.source.conversationId !== conversationId
    || carry.body !== body || typeof window === "undefined") return false
  const current = readStudioConversationAddressFromSearch(window.location.search)
  if (!current) return false
  if (!sameAddress(carry.source, current)) return true
  // Sending here cancels the transfer, or the abandoned destination would reopen with the sent text.
  pendingCarry = null
  return false
}

/** Called for every edit of the box's text; returns the carry to keep (or null). */
export function noteLeavingComposerEdit(input: {
  readonly previous: LeavingComposerCarry | null
  readonly bound: StudioConversationAddress
  readonly address: StudioConversationAddress | null
  readonly bodyBefore: string
  readonly body: string
  readonly nowMs: number
}): LeavingComposerCarry | null {
  const { previous, bound, address } = input
  if (!address || sameAddress(address, bound)) return null
  const continues = previous && sameAddress(previous.source, bound) && sameAddress(previous.destination, address)
    && input.nowMs - previous.notedAtMs <= LEAVING_COMPOSER_CARRY_MAX_AGE_MS
  return {
    source: bound,
    destination: address,
    sourceBodyBefore: continues ? previous.sourceBodyBefore : input.bodyBefore,
    body: input.body,
    notedAtMs: input.nowMs,
  }
}

/**
 * Decides what the box that just opened `opened` shows. Only an EMPTY opening
 * draft receives the words: a conversation with words of its own keeps them,
 * and then the source keeps what was typed into it (nothing is lost either way).
 */
export function takeLeavingComposerCarry(input: {
  readonly carry: LeavingComposerCarry | null
  readonly opened: StudioConversationAddress
  readonly openedBody: string
  readonly nowMs: number
}): { readonly body: string; readonly source: StudioConversationAddress; readonly sourceBody: string } | null {
  const { carry } = input
  if (!carry || !sameAddress(carry.destination, input.opened)) return null
  if (input.nowMs - carry.notedAtMs > LEAVING_COMPOSER_CARRY_MAX_AGE_MS) return null
  if (input.openedBody.trim()) return null
  const typed = carry.body.startsWith(carry.sourceBodyBefore) ? carry.body.slice(carry.sourceBodyBefore.length) : carry.body
  if (!typed.trim()) return null
  return { body: typed.trimStart(), source: carry.source, sourceBody: carry.sourceBodyBefore }
}
