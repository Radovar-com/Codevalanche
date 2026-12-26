import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
/**
 * Follow-ups typed while a run is active.
 *
 * MEASURED FIRST: `containers/agentChatQueuedPromptOperations.ts` already owns
 * insert / remove / promote / move / limit over `StudioChatPromptDraft`, and it
 * was NOT rebuilt — this model imports its limit so a second, drifting cap
 * cannot exist. What that file does not answer, and what the composer needs:
 *
 *   - dedupe: typing the same follow-up twice while waiting queues it twice,
 *   - cancel-all: only one-at-a-time removal existed,
 *   - what happens when the run ENDS.
 *
 * The rules below are the whole point, and each is a test:
 *   ORDER      queued follow-ups drain first-in-first-out; nothing reorders
 *              them implicitly. Only an explicit promote/move reorders.
 *   DEDUPE     an identical body (trimmed, whitespace-collapsed) already in the
 *              queue is reported as a duplicate and NOT queued again. The
 *              caller is told which entry it matched, so the UI can point at it
 *              rather than silently swallowing the keystroke.
 *   NEVER DROP every operation returns the queue, including refusals. A caller
 *              that ignores the status still ends up with the entries intact.
 *   RUN END    a run that COMPLETED drains the head. A run that failed, was
 *              cancelled, or was interrupted HOLDS the queue: auto-firing the
 *              next follow-up into a broken run is how a queue turns into a
 *              runaway. The user restarts it deliberately.
 *
 * Generic over anything with `{ id, body }`, so `StudioChatPromptDraft`
 * satisfies it structurally without this model importing chat state.
 */

import { STUDIO_CHAT_QUEUED_PROMPT_LIMIT } from "./containers/agentChatQueuedPromptOperations.ts"

export const STUDIO_COMPOSER_FOLLOW_UP_LIMIT = STUDIO_CHAT_QUEUED_PROMPT_LIMIT

export type StudioComposerFollowUpLike = {
  id: string
  body: string
}

export type StudioComposerFollowUpEnqueue<T extends StudioComposerFollowUpLike> =
  | { status: "queued"; queue: T[] }
  | { status: "duplicate"; queue: T[]; duplicateOfId: string }
  | { status: "refused"; reason: "empty-body" | "duplicate-id" | "queue-full"; queue: T[] }

type StudioComposerFollowUpCancel<T extends StudioComposerFollowUpLike> =
  | { status: "cancelled"; queue: T[]; cancelled: T }
  | { status: "missing"; queue: T[] }

type StudioComposerFollowUpRunOutcome =
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"

type StudioComposerFollowUpDrain<T extends StudioComposerFollowUpLike> =
  | { action: "start-next"; followUp: T; queue: T[] }
  | { action: "hold"; queue: T[]; reason: "run-did-not-complete" }
  | { action: "idle"; queue: T[] }

/** Appends at the back. Never reorders, never overwrites. */
export function enqueueStudioComposerFollowUp<T extends StudioComposerFollowUpLike>(
  queue: readonly T[],
  followUp: T,
  options: { limit?: number } = {},
): StudioComposerFollowUpEnqueue<T> {
  const current = queue.slice()
  if (normalizeBody(followUp.body).length === 0) {
    return { status: "refused", reason: "empty-body", queue: current }
  }
  if (current.some((entry) => entry.id === followUp.id)) {
    return { status: "refused", reason: "duplicate-id", queue: current }
  }
  const duplicate = current.find(
    (entry) => normalizeBody(entry.body) === normalizeBody(followUp.body),
  )
  if (duplicate) {
    return { status: "duplicate", queue: current, duplicateOfId: duplicate.id }
  }
  const limit = options.limit ?? STUDIO_COMPOSER_FOLLOW_UP_LIMIT
  if (current.length >= limit) {
    return { status: "refused", reason: "queue-full", queue: current }
  }
  return { status: "queued", queue: [...current, followUp] }
}

export function cancelStudioComposerFollowUp<T extends StudioComposerFollowUpLike>(
  queue: readonly T[],
  id: string,
): StudioComposerFollowUpCancel<T> {
  const index = queue.findIndex((entry) => entry.id === id)
  if (index < 0) return { status: "missing", queue: queue.slice() }
  const next = queue.slice()
  const [cancelled] = next.splice(index, 1)
  if (!cancelled) return { status: "missing", queue: queue.slice() }
  return { status: "cancelled", queue: next, cancelled }
}

/**
 * Returns what was cancelled, in queue order. The caller needs it: "3 queued
 * follow-ups discarded" with an undo is honest, a silent empty list is not.
 */
export function cancelAllStudioComposerFollowUps<T extends StudioComposerFollowUpLike>(
  queue: readonly T[],
): { queue: T[]; cancelled: T[] } {
  return { queue: [], cancelled: queue.slice() }
}

/** FIFO head. Order of the remainder is preserved exactly. */
export function takeNextStudioComposerFollowUp<T extends StudioComposerFollowUpLike>(
  queue: readonly T[],
): { followUp: T | null; queue: T[] } {
  if (queue.length === 0) return { followUp: null, queue: [] }
  const next = queue.slice()
  const [followUp] = next.splice(0, 1)
  return { followUp: followUp ?? null, queue: next }
}

/** The full drain, in order. Used when the composer hands the queue elsewhere. */
export function drainStudioComposerFollowUps<T extends StudioComposerFollowUpLike>(
  queue: readonly T[],
): { drained: T[]; queue: T[] } {
  return { drained: queue.slice(), queue: [] }
}

/**
 * The run-end decision. See RUN END in the file header: only a completed run
 * drains, and it drains exactly one entry, in order.
 */
export function resolveStudioComposerFollowUpDrainOnRunEnd<T extends StudioComposerFollowUpLike>(
  input: { queue: readonly T[]; outcome: StudioComposerFollowUpRunOutcome },
): StudioComposerFollowUpDrain<T> {
  if (input.queue.length === 0) return { action: "idle", queue: [] }
  if (input.outcome !== "completed") {
    return { action: "hold", queue: input.queue.slice(), reason: "run-did-not-complete" }
  }
  const taken = takeNextStudioComposerFollowUp(input.queue)
  if (!taken.followUp) return { action: "idle", queue: taken.queue }
  return { action: "start-next", followUp: taken.followUp, queue: taken.queue }
}

/**
 * #159 (owner, 12 Oct 2026): A MESSAGE THE HARNESS HAS PICKED UP LEAVES THE LIST.
 *
 * The list above the composer is what still WAITS. A row the queue has handed
 * over -- claimed to start its run (`sending`), or running (`sent`), or on its
 * way into the live run by a Steer (`sending`) -- is the conversation's now:
 * the transcript shows it, as Claude Code's and Codex's own terminals move a
 * queued message out of the queue the moment the agent takes it. Listing it
 * too showed the running message twice -- in the conversation AND as the
 * queue's first row -- under a header that counted one row fewer than it drew.
 *
 * Everything else stays listed: rows still queued, paused behind a Stop or a
 * failure, held after "Did not start", and a Steer delivery nobody can confirm
 * (`delivery_unknown`), which waits for the person to send it again or drop it.
 * A row released back to the queue (its run never started) is listed again,
 * because it is waiting again.
 *
 * ONE rule for the list, its header, and whether the queue banner exists at all
 * (`CodevalancheStudioChatPanel`), so the count and the rows cannot disagree.
 */
function isStudioComposerFollowUpListed(
  prompt: { readonly queueDelivery?: { readonly state: string } | null },
): boolean {
  const state = prompt.queueDelivery?.state
  return state !== "sending" && state !== "sent"
}

export function selectStudioComposerFollowUpListedRows<
  T extends { readonly queueDelivery?: { readonly state: string } | null },
>(queue: readonly T[]): T[] {
  return queue.filter((prompt) => isStudioComposerFollowUpListed(prompt))
}

/**
 * The queue's rows the conversation draws itself, under its turns: every row
 * whose message is not a turn there yet.
 *
 * When a turn ends the queue starts its next row by itself, and the row, its
 * run and the run's prompt reach this window by separate reads, in any order.
 * The prompt is often first (the server writes it before the queue stops
 * listing the row), so for seconds the message stood twice; when the queue's
 * read came first, it stood nowhere. So a row is drawn until its own prompt is
 * there, and not after: the prompt names the row it was (`queueRowId`), and a
 * row that knows its run finds the prompt by it. A claimed row whose run never
 * starts goes back to waiting and was on screen all along.
 *
 * RETIRED HERE: pairing by time and words. The server re-dates a prompt that
 * waited, so the times differed; and the same words sent twice are two messages.
 *
 * A row a Steer is delivering is not drawn: the live run's own rows show it.
 */
export function selectStudioQueuedRowsNotYetInConversation<
  T extends {
    readonly queueRowId?: string
    readonly queueDelivery?: Readonly<{ state: string; steer?: true; serverRunId?: string | null }> | null
  },
>(
  rows: readonly T[],
  turns: readonly {
    readonly role: string
    readonly runId?: string | null
    readonly serverEntry?: { readonly queueRowId?: string } | null
    readonly localEntry?: { readonly queueRowId?: string } | null
  }[],
): T[] {
  const prompts = turns.filter((turn) => turn.role === "user")
  const rowIds = new Set(prompts.flatMap((turn) => [turn.serverEntry?.queueRowId, turn.localEntry?.queueRowId]))
  const runIds = new Set(prompts.map((turn) => turn.runId))
  return rows.filter(({ queueRowId, queueDelivery }) => !queueDelivery?.steer
    && !(queueRowId && rowIds.has(queueRowId))
    && !(queueDelivery?.serverRunId && runIds.has(queueDelivery.serverRunId)))
}

export function describeStudioComposerFollowUpQueue(
  queue: readonly { id: string }[],
  options: { limit?: number } = {},
): { count: number; remaining: number; isFull: boolean; label: string } {
  const limit = options.limit ?? STUDIO_COMPOSER_FOLLOW_UP_LIMIT
  const count = queue.length
  const remaining = Math.max(0, limit - count)
  return {
    count,
    remaining,
    isFull: count >= limit,
    label: studioT("studio.count.queuedFollowUps", { count }),
  }
}

function normalizeBody(body: string): string {
  return body.replace(/\s+/g, " ").trim()
}
