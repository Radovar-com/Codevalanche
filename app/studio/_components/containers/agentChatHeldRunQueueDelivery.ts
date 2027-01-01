import { isCodevalancheComposerSessionCommand } from "../../../../lib/ai/codevalancheComposerFollowUpContract.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"

/**
 * #77 (owner, 11 Oct 2026): A QUEUED MESSAGE AND A RUN THAT HAS ALREADY ANSWERED.
 *
 * A Claude Code run whose model has ended its turn can stay open for its
 * background work: up to two minutes for a shell task (a preview server), and
 * for as long as a subagent works. In Queue mode a message sent in that time
 * waited for the whole of it, while the harness sat idle and would have taken
 * it at once as its next turn -- which is what Claude Code's own terminal does
 * with a message typed while background tasks run.
 *
 * The message typed during the hold goes in through the composer's own Steer
 * path (`planAgentChatFollowUpSubmit`, `heldAfterAnswer`). This decides the
 * rows that were ALREADY waiting when the hold began: the first of them, and
 * only the first, goes in through the queued row's own Steer operation (the
 * server reserves, delivers and settles it exactly as for a person's press).
 * Its turn ends the hold; the next row waits for the next one, so the order
 * the person queued them in is the order the agent reads them.
 *
 * A row that cannot go in live stays queued and runs when the hold ends, as
 * before: one with files the harness takes none of live, a session command, one
 * for another model, one already held for Retry. One automatic attempt per
 * row and run: a refusal is never retried in a loop.
 */
type LiveRun = {
  readonly steerSupported: boolean
  /** The harness takes a message's files live. Absent: it does not. */
  readonly filesGoLive?: boolean
  readonly runningModelId: string | null | undefined
}

/** The live turn can take this row as it is: words, the turn's own model, and files only where they go with it. */
function liveTurnTakes(head: StudioChatRunPromptDraft, run: LiveRun): boolean {
  return run.steerSupported && !isCodevalancheAgentDefaultRunChoice(head.modelChoice)
    && Boolean(head.body.trim()) && !isCodevalancheComposerSessionCommand(head.body)
    && (head.attachments.length === 0 || (run.filesGoLive === true && head.attachments.every((file) => file.status === "ready" && file.id)))
    && Boolean(run.runningModelId) && head.modelId === run.runningModelId
}

/**
 * An annotated message sent with Steer. It is queued first, which keeps its
 * words, element data and pictures together, and the live turn takes it from
 * there at once, unless something waits before it.
 */
export function resolveAgentChatAnnotatedTurnDelivery(input: LiveRun & {
  readonly isRunningAgent: boolean
  readonly runId: string | null | undefined
  readonly followUpBehavior: "steer" | "queue"
  readonly queuedPrompts: readonly StudioChatRunPromptDraft[]
  /** The messages sent this way, by id, not yet handed over. */
  readonly asked: ReadonlySet<string>
}): string | null {
  if (!input.isRunningAgent || !input.runId?.trim() || input.followUpBehavior !== "steer") return null
  const head = input.queuedPrompts.find((prompt) => prompt.queueDelivery?.state !== "sent")
  if (!head || !input.asked.has(head.id) || (head.queueDelivery?.state ?? "queued") !== "queued") return null
  return liveTurnTakes(head, input) ? head.id : null
}

export type AgentChatHeldRunQueueDelivery = Readonly<{ key: string; promptId: string; runId: string }>

export function resolveAgentChatHeldRunQueueDelivery(input: {
  readonly isRunningAgent: boolean
  readonly runId: string | null | undefined
  /** The run's own word on its state: `held` is the model done, the harness waiting on background work. */
  readonly backgroundWorkState: string | null | undefined
  readonly steerSupported: boolean
  readonly filesGoLive?: boolean
  /** The model the running turn uses. */
  readonly runningModelId: string | null | undefined
  readonly queuedPrompts: readonly StudioChatRunPromptDraft[]
  /** Keys already tried (`runId` + row id). */
  readonly attempted: ReadonlySet<string>
}): AgentChatHeldRunQueueDelivery | null {
  const runId = input.runId?.trim()
  if (!input.isRunningAgent || !runId || input.backgroundWorkState !== "held" || !input.steerSupported) return null
  // The first row not already started. Anything but a plain queued row there
  // (sending, held for Retry, a delivery nobody can confirm) holds the order.
  const head = input.queuedPrompts.find((prompt) => prompt.queueDelivery?.state !== "sent")
  if (!head || ("queueEditing" in head && head.queueEditing) || (head.queueDelivery?.state ?? "queued") !== "queued") return null
  if (!liveTurnTakes(head, input)) return null
  const key = `${runId}\u0000${head.id}`
  return input.attempted.has(key) ? null : Object.freeze({ key, promptId: head.id, runId })
}

/**
 * 1.1.69.4 (owner, 16 Nov 2026): MESSAGES HELD BEHIND A FAILED RUN, AND A NEW TURN.
 *
 * Messages sent while a run failed are held by the queue ("Waiting: an earlier
 * message failed"). When the person then starts a new turn, nothing released
 * them: they stayed held while that turn worked. As in the CLI, a live turn
 * takes them: with Steer the first held one goes in through the queued row's
 * own Steer operation (the agent reads it at its next step) and the next one
 * follows once it has gone; with Queue, or one the live turn cannot take
 * (files, a session command, another model), the queue resumes and they run
 * after this turn, in order. A Stop is the person's own hold and is left alone.
 * One attempt per row (or resume) and run.
 */
export type AgentChatFailedRunHeldMessages =
  | Readonly<{ kind: "steer"; key: string; promptId: string; runId: string }>
  | Readonly<{ kind: "resume"; key: string }>

export function resolveAgentChatFailedRunHeldMessages(input: {
  readonly isRunningAgent: boolean
  readonly runId: string | null | undefined
  readonly followUpBehavior: "steer" | "queue"
  readonly steerSupported: boolean
  readonly filesGoLive?: boolean
  readonly runningModelId: string | null | undefined
  readonly queuedPrompts: readonly StudioChatRunPromptDraft[]
  readonly attempted: ReadonlySet<string>
}): AgentChatFailedRunHeldMessages | null {
  const runId = input.runId?.trim()
  if (!input.isRunningAgent || !runId) return null
  const head = input.queuedPrompts.find((prompt) => prompt.queueDelivery?.state !== "sent")
  const delivery = head?.queueDelivery
  if (!head || ("queueEditing" in head && head.queueEditing) || delivery?.state !== "paused" || delivery.pauseReason !== "previous_failed") return null
  const steerable = input.followUpBehavior === "steer" && liveTurnTakes(head, input)
  const result: AgentChatFailedRunHeldMessages = steerable
    ? Object.freeze({ kind: "steer", key: `${runId}\u0000${head.id}`, promptId: head.id, runId })
    : Object.freeze({ kind: "resume", key: `${runId}\u0000resume` })
  return input.attempted.has(result.key) ? null : result
}
