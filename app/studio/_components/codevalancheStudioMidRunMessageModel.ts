import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioComposerSteerStatus } from "./codevalancheStudioComposerFollowUpNoticeModel.ts"
import type { StudioChatQueuePauseReason } from "../_state/studioReducer.ts"
import { stripCodevalancheVoiceTurnInstruction } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"

/**
 * A message the person sent while the agent worked, as the conversation shows
 * it (owner mockup, 24 Oct 2026, "like Claude Code"): the SAME user bubble as
 * any other message, with one quiet line under it.
 *
 *   - `read`: the agent has it -- "Read by the agent", the bubble at full
 *     strength.
 *   - `waiting`: on its way, delivered but not read yet, or waiting in the
 *     queue for the end of the turn -- the bubble faded, "It will read this at
 *     the next step".
 *   - `checking`: nobody could confirm it arrived; the Studio asks again by
 *     itself -- faded, "Checking…". Once those checks are spent it says "Not
 *     confirmed yet." with Send again (same words, same identity, so a
 *     delivery that did happen is never repeated).
 *   - `held`: a queued message the queue is holding (paused after a Stop, did
 *     not start, blocked) -- faded, with its reason. After a failed turn the
 *     person can send any waiting row; the failure has its own Retry.
 *
 * RETIRED HERE: the technical receipts under the bubble ("Steering --
 * delivered, waiting for the agent to read it", "Picked up in the next turn",
 * a red "Unconfirmed -- it may have reached the agent" box) and the toasts
 * that repeated them. The B10 "steered in" lines are superseded by this.
 */
type CodevalancheStudioMidRunMessagePhase = "read" | "waiting" | "checking" | "held" | "lost"

export type CodevalancheStudioMidRunMessagePresentation = Readonly<{
  phase: CodevalancheStudioMidRunMessagePhase
  /** Not read by the agent yet: the bubble is drawn faded. */
  faded: boolean
  /** The one muted line under the bubble. */
  line: string
  /** The one text action beside the line, or null. */
  action: "send_again" | "send" | "retry" | "sign_in" | null
  /** Only a message that is still only ours to change (a waiting queued row) offers Edit. */
  canEdit: boolean
}>

/**
 * Waiting for the agent: owner, 3 Nov 2026 (1.1.12), "once sent it is sent",
 * like a message to Claude Code. RETIRED HERE: "It will read this at the next
 * step", the faded bubble, Edit and the "⋯" of a waiting row.
 */
const NO_LINE = ""
const WAITING: CodevalancheStudioMidRunMessagePresentation = Object.freeze({ phase: "waiting", faded: false, line: NO_LINE, action: null, canEdit: false })

/**
 * The one `retry` that offers nothing: another window took the message over.
 * The row's state reaches the transcript as `retry` alone, so it is said there.
 */
export const CODEVALANCHE_STUDIO_STEER_TAKEN_OVER = () => {}

/** A message handed to the running agent (steered), by its receipt. */
export function presentCodevalancheStudioMidRunSteer(
  status: Pick<CodevalancheStudioComposerSteerStatus, "state"> & { readonly retry?: unknown },
  /**
   * The agent already answered it: something of the agent's stands under the
   * message in the conversation. Maintainer, 5 Dec 2026 (1.1.78.2): "Read by the
   * agent" is a passing state, like Claude Code and Codex -- once the answer
   * is there it says nothing more, so past messages carry no line.
   */
  answered = false,
): CodevalancheStudioMidRunMessagePresentation {
  if (status.state === "picked_up") {
    return Object.freeze({ phase: "read", faded: false, line: answered ? NO_LINE : studioT("studio.midRun.readByAgent"), action: null, canEdit: false })
  }
  if (status.state === "unconfirmed") {
    if (status.retry === CODEVALANCHE_STUDIO_STEER_TAKEN_OVER) {
      return Object.freeze({ phase: "checking", faded: true, line: studioT("studio.composer.followUp.unconfirmedNotice"), action: null, canEdit: false })
    }
    // A retry rides the receipt only once the automatic checks are spent.
    return status.retry
      ? Object.freeze({ phase: "checking", faded: true, line: studioT("studio.midRun.notConfirmed"), action: "send_again", canEdit: false })
      : Object.freeze({ phase: "checking", faded: true, line: studioT("studio.midRun.checking"), action: null, canEdit: false })
  }
  // `sending` and `steering`: it left the box, or the harness took it, and the
  // agent reads it when its current step ends. Owner, 3 Nov 2026 (1.1.12):
  // once sent it is sent -- the bubble at full strength, no line, no Edit.
  return WAITING
}

type QueuedRowState = "queued" | "paused" | "failed" | "blocked" | "delivery_unknown" | "sending" | "sent"

/**
 * The short line on a paused queued message, by WHY the queue is paused
 * (8 Nov 2026): the person's Stop says "Paused"; a first message the app could
 * not start says "Did not start"; messages behind a failed run say so. One
 * function for every place that names a paused row.
 */
export function describeCodevalancheStudioQueuePausedLine(reason: StudioChatQueuePauseReason | null | undefined): string {
  if (reason === "could_not_start") return studioT("studio.core.queuedFollowUpStateFailed")
  if (reason === "previous_failed") return studioT("studio.queue.paused.previousFailed")
  if (reason === "session_expired") return studioT("studio.queue.waitingSignIn")
  return studioT("studio.core.goalStatusPaused")
}

/** A queued message, waiting for the end of the turn, by its row's state. */
export function presentCodevalancheStudioMidRunQueuedRow(input: {
  readonly state: QueuedRowState | null | undefined
  /** The first held row is the one Retry belongs to: Retry moves it to the front. */
  readonly firstHeld: boolean
  readonly canRetry: boolean
  readonly blockedReason?: string | null
  readonly pauseReason?: StudioChatQueuePauseReason | null
  /**
   * The person's Codevalanche session ended (expired, revoked or signed out).
   * The background queue refuses to send without it and writes nothing, so a
   * waiting row would sit with no word: it says why, and offers Sign in. Once
   * the session is back, the queue's next wakeup (the shell's beat, at most a
   * minute) sends it; nothing here sends.
   */
  readonly signInRequired?: boolean
}): CodevalancheStudioMidRunMessagePresentation {
  const state = input.state ?? "queued"
  if (state === "queued" && input.signInRequired) {
    return Object.freeze({ phase: "held", faded: true, line: studioT("studio.queue.waitingSignIn"), action: "sign_in", canEdit: true })
  }
  // The queue itself says the session ended (it pauses with `session_expired`
  // and lifts that pause after sign-in), whatever this screen believes.
  if (state === "paused" && input.pauseReason === "session_expired") {
    return Object.freeze({ phase: "held", faded: true, line: studioT("studio.queue.waitingSignIn"), action: "sign_in", canEdit: true })
  }
  if (state === "paused" || state === "failed") {
    const followsFailure = state === "paused" && input.pauseReason === "previous_failed"
    return Object.freeze({
      phase: "held", faded: true,
      line: state === "paused" ? describeCodevalancheStudioQueuePausedLine(input.pauseReason) : studioT("studio.core.queuedFollowUpStateFailed"),
      action: followsFailure ? "send" : input.firstHeld && input.canRetry ? "retry" : null,
      canEdit: true,
    })
  }
  if (state === "blocked") {
    return Object.freeze({ phase: "held", faded: true, line: input.blockedReason?.trim() || studioT("studio.terminal.status.blocked"), action: null, canEdit: false })
  }
  if (state === "delivery_unknown") {
    // Its two ways out (Send again, Discard) are in its own menu.
    return Object.freeze({ phase: "checking", faded: true, line: studioT("studio.midRun.checking"), action: null, canEdit: false })
  }
  // Mandate "ordinea mesajelor" (Maintainer, 5 Dec 2026, A2): a message that can
  // only wait for the next turn says so with its real state, "Queued" / "În
  // coadă", apart from one a running turn took. Still sent (3 Nov 2026): full
  // strength, no Edit. Leaving the queue (sending, sent) it waits no more.
  if (state === "queued") return QUEUED()
  return WAITING
}

function QUEUED(): CodevalancheStudioMidRunMessagePresentation {
  return Object.freeze({ phase: "waiting", faded: false, line: studioT("studio.core.queuedFollowUpStateQueued"), action: null, canEdit: false })
}

/**
 * The words of phrases said one after another while the agent works, drawn as
 * ONE bubble. Each queued row of a hands-free conversation carries the hidden
 * voice instruction after its words; joined as they were stored, every
 * instruction but the last stood between the phrases (owner, 12 Nov 2026).
 * Each row is read for its words first, then they are joined.
 */
export function joinCodevalancheStudioMidRunGroupWords(parts: readonly { readonly body: string }[]): string {
  return parts.map((part) => stripCodevalancheVoiceTurnInstruction(part.body).trim()).filter((words) => words.length > 0).join(" ")
}

/**
 * A message that really did not get through: the queue said no (point 5 of
 * the mockup). The person's bubble stays, faded -- the agent never read it --
 * with "Didn't get through." and Send again beside it. Nothing to edit: Send
 * again sends the same words, and the box is the person's for a new message.
 */
export function presentCodevalancheStudioMidRunLost(unconfirmed = false): CodevalancheStudioMidRunMessagePresentation {
  return Object.freeze({ phase: "lost", faded: true, line: studioT(unconfirmed ? "studio.midRun.notConfirmed" : "studio.midRun.notDelivered"), action: "send_again", canEdit: false })
}

/**
 * Plan in chat 4.1 (Maintainer, 7 Dec 2026): a message of the person's is with
 * this run's engine and not read yet -- the harness took it ("steering") and
 * has not said it was picked up. Read only, from the receipts the composer
 * already keeps; a message still on its way or only queued is not counted.
 */
export function hasCodevalancheUnreadMidRunMessage(
  receipts: readonly Pick<CodevalancheStudioComposerSteerStatus, "state" | "runId">[],
  runId: string | null | undefined,
  /** Plan in chat 4.2: also a message still on its way to this run ("sending"). */
  options: { onItsWay?: boolean } = {},
): boolean {
  return Boolean(runId) && receipts.some((receipt) => receipt.runId === runId
    && (receipt.state === "steering" || (options.onItsWay === true && receipt.state === "sending")))
}
