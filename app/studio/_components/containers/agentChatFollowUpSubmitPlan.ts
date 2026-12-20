import {
  isCodevalancheComposerSessionCommand,
  type CodevalancheComposerFollowUpBehavior,
  type CodevalancheComposerSteerDelivery,
} from "../../../../lib/ai/codevalancheComposerFollowUpContract.ts"
import { resolveCodevalancheHarnessLiveInputCapability } from "../../../../lib/ai/codevalancheHarnessRegistry.ts"

/**
 * Where a message the user just pressed send on has to go.
 *
 * WHY THIS EXISTS. The composer's submit path used to answer this question in
 * two places that did not know about each other. The first one asked "is a run
 * going AND do I have a run id" and, when the answer to the second half was no,
 * simply fell through. The second one — `buildAgentChatSubmitDraftPlan` — then
 * decided on `chat.isRunningAgent` alone, with no idea that a steer had just
 * been skipped or refused, and with no idea that messages were already waiting
 * in this conversation's durable queue.
 *
 * Two gaps came out of that silent fall-through:
 *
 *   THE STARTING WINDOW. For the first seconds of a run there is no run id yet
 *   — the desktop has not published one and this tab's registry has not been
 *   given one. A message sent in that window could not be steered, and nothing
 *   in the path said so: it dropped through to the generic plan, and whatever
 *   happened next happened without a word to the person who typed it.
 *
 *   THE ORDER. With no run active and rows still waiting in the queue, the
 *   generic plan started a DIRECT run for the newest message — so the message
 *   typed last executed first, ahead of every message already waiting.
 *
 * There is now ONE decision, taken before anything is sent, and it always names
 * a destination. `reason` is carried so the composer can say plainly what
 * happened instead of leaving the user to infer it from an empty message box.
 *
 * WHY IT IS PURE. It is the whole product rule for "where does my message go",
 * and it has to be assertable without a browser, a harness or a server.
 */

/** Why a message went to the durable queue instead of the agent. */
export type AgentChatFollowUpQueueReason =
  /**
   * A run is live but has no id yet, and the person asked for Steer: nothing
   * can be steered at a run that has not been published. With Queue the
   * missing id changes nothing — that is `run_live`.
   */
  | "run_starting"
  /** A run is live and this message is a normal follow-up: the behavior the user chose. */
  | "run_live"
  /** The harness was asked to take it live and said no. */
  | "steer_refused"
  /** No run is going, but messages sent earlier are still waiting their turn. */
  | "queue_not_empty"
  /**
   * The words the Studio put back after a failed send, sent again: a RETRY of
   * that send. It is queued and moved to the front with Retry, so it runs
   * before the follow-ups that were queued behind it (lane L2-A, round 4).
   */
  | "retry_first"
  /** Confirm the old enqueue without promoting it or lifting a later Stop. */
  | "queue_replay"
  /**
   * The person asked for Steer, but the message carries files. The live
   * channel takes text only (Claude stream-json stdin, Codex `turn/steer`
   * as Codevalanche sends it), so the message and its files go to the queue
   * together and run as the next turn -- never the words now and the files
   * nowhere (owner, 7 Oct 2026).
   */
  | "attachments_queued"
  /**
   * #77: the run has answered and only holds for its background work, and
   * this message cannot go to the agent now (files, a session command, another
   * model, a harness that takes no live input). It waits for that work to end,
   * which can take minutes, so it is said once.
   */
  | "run_holding"
  /**
   * B4: the person asked for Steer, but the model picker no longer names the
   * model the live run is using. The run cannot take a message for another
   * model, so it waits and runs next, with the model now selected.
   */
  | "model_changed"
  /** The conversation takes new messages only after the current turn (Projects' `steer_queue_required`). */
  | "queue_required"

/**
 * Whether a message with files may be steered into a live run of this harness,
 * files and all, instead of waiting in the queue for the next turn: Claude
 * Code takes them as stream-json `image` blocks / `@path`, Codex as
 * `localImage` / `mention` items of `turn/steer` (the harness's own
 * `steerAttachments` capability). The steer then carries the message's
 * attachment-store references (`materials`); a harness without it keeps the
 * message and its files together in the queue (owner, 7 Oct 2026: never the
 * words now and the files nowhere).
 */
export function canSteerWithAttachments(harnessId: string | null | undefined): boolean {
  return resolveCodevalancheHarnessLiveInputCapability(harnessId).steerAttachments
}

/**
 * Whether Stop with words in the box may stop the turn and send them as the
 * next one in one step ("stop and redirect", Esc + message in Claude Code;
 * the steer route's `mode: "now"`). Elsewhere Stop only stops.
 */
export function canStopAndRedirect(harnessId: string | null | undefined): boolean {
  return resolveCodevalancheHarnessLiveInputCapability(harnessId).steerNow
}

export type AgentChatFollowUpSubmitPlan =
  /** `heldAfterAnswer`: a Queue message the held run takes now as its next turn (#77). */
  | { readonly kind: "steer"; readonly runId: string; readonly heldAfterAnswer?: true }
  | { readonly kind: "queue"; readonly reason: AgentChatFollowUpQueueReason }
  | { readonly kind: "run" }

/**
 * Decide where this message goes.
 *
 * The order of the arms is the product rule, top to bottom:
 *
 *   1. A live run that CAN take the message live, and a user who asked for
 *      that, gets it live. This is the only arm that steers.
 *   2. Any other live run queues it. A missing run id is not a reason to guess
 *      and not a reason to start a second run; it is a reason to queue — and,
 *      for a person who asked for Steer, to say the agent was still starting.
 *   3. No run, but rows already waiting: queue it behind them. Messages execute
 *      in the order they were sent, and a direct run would jump that order.
 *   4. Otherwise run it.
 *
 * `hasMessage` is false for a send that carries only attachments; such a send
 * has nothing to queue, so it keeps the ordinary run path.
 *
 * A session command (`isCodevalancheComposerSessionCommand`) never takes arm
 * 1: it waits for the live turn to end, as Claude Code does with input typed
 * while it works (owner, 11 Oct 2026). It is queued, never refused, and needs
 * no sentence: its queued row is the answer.
 */
export function planAgentChatFollowUpSubmit(input: {
  readonly isRunning: boolean
  readonly runId?: string | null
  readonly followUpBehavior: CodevalancheComposerFollowUpBehavior
  readonly pendingQueuedPromptCount: number
  /**
   * The rows of `pendingQueuedPromptCount` that will actually run on their own
   * (not paused after a Stop, not failed). Only these hold a new message's
   * place in line (B6, B10). Absent: every pending row counts.
   */
  readonly runnableQueuedPromptCount?: number
  readonly hasMessage: boolean
  /** The words themselves: a session command among them waits for the live turn. */
  readonly message?: string
  /** The message carries files added for it (not the running turn's own). */
  readonly hasAttachments?: boolean
  /** The live run's harness takes the message's files with it (`canSteerWithAttachments`). */
  readonly steerAttachmentsSupported?: boolean
  /** The box holds the words of a failed send the Studio put back (round 4). */
  readonly retryOfFailedSend?: boolean
  /** Only the original enqueue key can resolve a missing acknowledgement. */
  readonly replayEnqueue?: boolean
  /**
   * #77 (owner, 11 Oct 2026): the model has ended its turn and the run only
   * holds for its background work (a preview server, a subagent): the harness
   * is idle and takes a message as its next turn, as Claude Code's terminal
   * does. Queue would make it wait up to two minutes, or for a subagent.
   */
  readonly runHeldAfterAnswer?: boolean
  /** The running harness takes live input at all. */
  readonly steerSupported?: boolean
  /** The message is for the model the run is using; another model waits for its own run. */
  readonly sameModelAsRun?: boolean
  /** B4: known for certain that the picker names another model than the live run's. */
  readonly selectedModelDiffersFromRun?: boolean
  /**
   * A queued message is being sent or runs now (its row is `sending` or
   * `sent`), whether or not this view follows that run. The conversation is
   * busy with it: a new message joins the queue behind it.
   */
  readonly queuedRunInFlight?: boolean
}): AgentChatFollowUpSubmitPlan {
  const runId = typeof input.runId === "string" && input.runId.trim().length > 0 ? input.runId.trim() : null
  const runnable = input.runnableQueuedPromptCount ?? input.pendingQueuedPromptCount
  // Files hold a message back from the live run only where they cannot go with it.
  const filesHoldItBack = input.hasAttachments === true && input.steerAttachmentsSupported !== true
  if (input.replayEnqueue) return { kind: "queue", reason: "queue_replay" }
  // 0. A retry of a failed send keeps its place: first in the queue, ahead of
  //    the follow-ups that were queued behind it — never behind them (the H99
  //    arm below) and never steered into a later message's run. With nothing
  //    running and nothing waiting it is first already, and simply runs.
  if (input.retryOfFailedSend && input.hasMessage && (input.isRunning || input.pendingQueuedPromptCount > 0)) {
    return { kind: "queue", reason: "retry_first" }
  }
  if (input.isRunning) {
    // #77: a Queue message to a run held only by its background work goes in
    // now. Messages already waiting keep their order (they go in one by one,
    // `agentChatHeldRunQueueDelivery.ts`); one that cannot go in says why it waits.
    if (input.hasMessage && input.runHeldAfterAnswer && input.followUpBehavior !== "steer" && input.pendingQueuedPromptCount === 0) {
      if (input.steerSupported && runId && !filesHoldItBack && input.sameModelAsRun
        && !isCodevalancheComposerSessionCommand(input.message)) return { kind: "steer", runId, heldAfterAnswer: true }
      return { kind: "queue", reason: "run_holding" }
    }
    if (input.hasMessage && isCodevalancheComposerSessionCommand(input.message)) return { kind: "queue", reason: "run_live" }
    if (input.hasMessage && input.followUpBehavior === "steer" && runId && !filesHoldItBack) {
      // B6: messages already waiting in the queue go first. A steer now would
      // reach the agent BEFORE them (e.g. rows queued in the starting window),
      // so the newer message joins the line behind them instead. Queueing it
      // is the simpler of the two correct orders: steering the waiting rows
      // first would need a multi-row backend reservation that does not exist.
      if (runnable > 0) return { kind: "queue", reason: "queue_not_empty" }
      // B4: the run belongs to another model; it would refuse or withdraw it.
      if (input.selectedModelDiffersFromRun) return { kind: "queue", reason: "model_changed" }
      return { kind: "steer", runId }
    }
    if (input.hasMessage && input.followUpBehavior === "steer" && filesHoldItBack) {
      return { kind: "queue", reason: "attachments_queued" }
    }
    // The starting window is a reason only for a person who asked for Steer:
    // it is why their message could not go to the agent live. With Queue the
    // message is queued with or without a run id, so the reason is their own
    // setting, which needs no sentence (lane L2-A: "Queued — the agent was
    // still starting." stood over every early follow-up of a Queue setting).
    return {
      kind: "queue",
      reason: runId || input.followUpBehavior !== "steer" ? "run_live" : "run_starting",
    }
  }
  // B10: rows paused by a Stop (or failed) wait for the person's Resume or
  // Retry, not for this message; they do not hold a new message back. RETIRED
  // HERE: every message after a Stop queued behind a paused queue, so nothing
  // the person sent ran at all.
  // Maintainer, 14 Nov 2026: a message sent while a queued one still ran was
  // refused in red ("A queued message is still running…") and put back in the
  // box. RETIRED HERE: the direct start beside a running queued message. It
  // waits in the queue behind it, in the order it was sent.
  if (input.hasMessage && (runnable > 0 || input.queuedRunInFlight === true)) {
    return { kind: "queue", reason: "queue_not_empty" }
  }
  return { kind: "run" }
}

export type AgentChatFollowUpSteerOutcome =
  /** The harness took it: the message is with the agent and nothing else happens. */
  | { readonly kind: "accepted" }
  /** The harness said no: the message goes to the durable queue. */
  | { readonly kind: "queue"; readonly reason: AgentChatFollowUpQueueReason }
  /** Nobody knows whether the harness took it: the message stays visible and is NOT sent twice. */
  | { readonly kind: "keep_visible" }

/**
 * What to do once the steer attempt comes back.
 *
 * `indeterminate` deliberately does NOT queue. An unknown delivery may have
 * reached the agent, and queuing it would be the one outcome that can show the
 * same message to the agent twice; the message stays in the box, where the
 * person can decide. Only an explicit refusal falls back to the queue.
 */
export function planAgentChatFollowUpAfterSteer(
  delivery: CodevalancheComposerSteerDelivery,
): AgentChatFollowUpSteerOutcome {
  if (delivery === "delivered") return { kind: "accepted" }
  if (delivery === "refused") return { kind: "queue", reason: "steer_refused" }
  if (delivery === "refused_queue_required") return { kind: "queue", reason: "queue_required" }
  return { kind: "keep_visible" }
}
