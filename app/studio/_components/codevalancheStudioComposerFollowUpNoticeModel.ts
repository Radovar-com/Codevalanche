/**
 * What the composer says about a message typed while a run is still going.
 *
 * WHY THIS EXISTS. The follow-up capability was resolved
 * (`useCodevalancheComposerFollowUpBehavior`) and then rendered NOWHERE: the
 * composer accepted a mid-run message and silently either steered it or queued
 * it, and `unsupportedReason` — copy written specifically so the user would not
 * be degraded to the queue in silence — had no reader. A user could not tell,
 * before pressing enter, whether the agent would hear them now or later.
 *
 * WHY IT IS A PURE MODEL. The decision is three inputs and a few strings, and
 * it has to be identical in the composer, in a mounted test and in the dev UI
 * catalog. Deriving it inside the panel's JSX would put the product's only
 * statement about steering somewhere no test could reach without a browser.
 */

import { describeCodevalancheFollowUpUnsupported } from "../../../lib/ai/codevalancheFollowUpCopy.ts"
import type {
  CodevalancheComposerFollowUpCapability,
} from "@/lib/ai/codevalancheComposerFollowUpContract"
import type {
  AgentChatFollowUpQueueReason,
} from "./containers/agentChatFollowUpSubmitPlan"
import type { AgentChatQueueHold } from "./containers/agentChatQueueAuthorityClient"
import type { StudioChatQueuePauseReason } from "../_state/studioReducer.ts"
import { buildCodevalancheStudioSteerMessageId } from "./containers/codevalancheStudioSteerSegments.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { presentCodevalancheStudioMidRunSteer } from "./codevalancheStudioMidRunMessageModel.ts"

/**
 * What the composer says after a message has been put in the queue, when the
 * reason is not the one the user already knows.
 *
 * WHY IT IS NOT ALWAYS A SENTENCE. A follow-up queued while the agent works is
 * exactly what the setting promises, and the queue list under the composer
 * already shows it; repeating that on every send is the noise the owner asked
 * to remove (2026-09-04). The three cases below are the ones a person CANNOT
 * infer from their own setting, so each gets one plain sentence.
 */
export function describeCodevalancheStudioComposerQueuedFollowUp(
  reason: AgentChatFollowUpQueueReason,
): string | null {
  if (reason === "run_starting") return studioT("studio.composer.queued.runStarting")
  if (reason === "steer_refused") return studioT("studio.composer.queued.steerRefused")
  if (reason === "queue_not_empty") return studioT("studio.composer.queued.queueNotEmpty")
  if (reason === "retry_first") return CODEVALANCHE_STUDIO_COMPOSER_RETRY_FIRST_NOTICE
  // A Steer setting the files could not ride: said once, in the reader's language.
  if (reason === "attachments_queued") return studioT("studio.composer.followUp.attachmentsQueued")
  // #77: the run answered and holds only for its background work, which can take minutes.
  if (reason === "run_holding") return studioT("studio.composer.followUp.heldQueued")
  // B4: the picker no longer names the live run's model; the message waits for its own run.
  if (reason === "model_changed") return studioT("studio.composer.queued.modelChanged")
  // The conversation, not the agent, asked for the queue: say so honestly.
  if (reason === "queue_required") return studioT("studio.composer.queued.queueRequired")
  return null
}

/** A failed send, sent again, went to the front; the follow-ups behind it come next (round 4). */
export const CODEVALANCHE_STUDIO_COMPOSER_RETRY_FIRST_NOTICE =
  "Sent again first. Your queued messages follow."
/** A failed send, sent again while another message runs and nothing else waits. */
export const CODEVALANCHE_STUDIO_COMPOSER_RETRY_NEXT_NOTICE =
  "Sent again. It runs next."

/** Rows were waiting before this message, and the queue is paused. The owner's sentence (22 Sep 2026). */
export const CODEVALANCHE_STUDIO_COMPOSER_QUEUE_PAUSED_NOTICE =
  "Your earlier messages are paused. Press Retry to send them in order."
/** Nothing was waiting, but the queue the message joined is paused. */
export const CODEVALANCHE_STUDIO_COMPOSER_QUEUE_PAUSED_ALONE_NOTICE =
  "Your message is queued, but the queue is paused. Press Retry to send it."
/** The message waits behind one that did not start. */
export const CODEVALANCHE_STUDIO_COMPOSER_QUEUE_FAILED_NOTICE =
  "An earlier message did not start. Press Retry to send your messages in order."

/** A queued run failed, and the messages behind it are paused (integrator's rule, 22 Sep 2026). */
export const CODEVALANCHE_STUDIO_QUEUE_RUN_DID_NOT_FINISH_NOTICE =
  "An earlier message did not finish. Choose a queued message to send next."

/**
 * What the Studio says when a run the QUEUE started has been settled.
 *
 * A failed queued run pauses the messages behind it — the queue authority does
 * that in the same write that settles the failed row, for the Studio and the
 * background wakeup alike — because queued messages are often order-dependent
 * ("change it", then "test it") and continuing past an account limit would burn
 * the whole queue in failures. The person can choose which message goes next.
 *
 * Only for a FAILED run: a run the person stopped pauses the rest too, but the
 * person pressed Stop and the list already says "Paused" with its Retry. And
 * only when a paused row is actually left — the authority's pause ends with the
 * last row it protects.
 */
export function describeCodevalancheStudioQueueAfterSettledRun(input: {
  readonly settledAs: "failed" | "cancelled" | null | undefined
  /** The queue as the settlement returned it. */
  readonly remaining: readonly Readonly<{ queueDelivery?: Readonly<{ state: string }> }>[]
}): string | null {
  if (input.settledAs !== "failed") return null
  return input.remaining.some((prompt) => prompt.queueDelivery?.state === "paused")
    ? CODEVALANCHE_STUDIO_QUEUE_RUN_DID_NOT_FINISH_NOTICE
    : null
}

/**
 * The sentence for a queued message, decided on the queue it actually joined.
 *
 * WHY THE QUEUE AND NOT ONLY THE REASON. The reason is taken before the send
 * and knows only that rows were waiting. When those rows are HELD — the queue
 * was stopped, or its first message did not start — nothing runs until the
 * person presses Retry, and "your earlier messages go first" told them the
 * opposite (installed app, 22 Sep 2026: Stop with a follow-up queued, then a
 * new message, then silence). A held queue is never something a person can
 * infer from their own setting, so it always earns a sentence, and the sentence
 * names the one action. The message itself still joins BEHIND the held rows and
 * un-pauses nothing: order is the owner's contract.
 */
export function resolveCodevalancheStudioComposerQueuedFollowUpNotice(input: {
  readonly reason: AgentChatFollowUpQueueReason
  readonly hold: AgentChatQueueHold | null
  /** Rows were already waiting when this message was sent. */
  readonly hasEarlierMessages: boolean
  /**
   * Why a paused queue is paused (8 Nov 2026). Before, a queue the app itself
   * paused because it could not start the agent said the same "paused" as the
   * person's own Stop, so the person never learned the agent had not started.
   */
  readonly pauseReason?: StudioChatQueuePauseReason | null
}): string | null {
  // A retry that went to the front and resumed the queue says so. One the
  // queue did not resume (the Retry was refused) is still waiting, paused, and
  // gets the paused sentences below instead — never a claim it goes first.
  if (input.reason === "retry_first" && input.hold !== "paused") {
    return input.hasEarlierMessages
      ? CODEVALANCHE_STUDIO_COMPOSER_RETRY_FIRST_NOTICE
      : CODEVALANCHE_STUDIO_COMPOSER_RETRY_NEXT_NOTICE
  }
  if (input.hold === "paused") {
    if (input.pauseReason === "could_not_start") return CODEVALANCHE_STUDIO_COMPOSER_QUEUE_FAILED_NOTICE
    if (input.pauseReason === "previous_failed") return CODEVALANCHE_STUDIO_QUEUE_RUN_DID_NOT_FINISH_NOTICE
    if (input.pauseReason === "session_expired") return studioT("studio.queue.waitingSignIn")
    return input.hasEarlierMessages
      ? CODEVALANCHE_STUDIO_COMPOSER_QUEUE_PAUSED_NOTICE
      : CODEVALANCHE_STUDIO_COMPOSER_QUEUE_PAUSED_ALONE_NOTICE
  }
  if (input.hold === "failed") return CODEVALANCHE_STUDIO_COMPOSER_QUEUE_FAILED_NOTICE
  return describeCodevalancheStudioComposerQueuedFollowUp(input.reason)
}

/**
 * The sentence for a message the queue would not take.
 *
 * This is the whole point of the repair: before it, a queue that refused the
 * message returned a quiet "no" and the message was simply gone — no transcript
 * line, no queued row, no draft, nothing said. The message now comes back to
 * the box and this sentence explains why it is there.
 *
 * A function, not a constant: a module-level string is evaluated once at
 * import, in English, so the reader's language would never reach the toast.
 */
export function describeCodevalancheStudioComposerFollowUpNotQueuedNotice(): string {
  return studioT("studio.composer.followUp.notSent")
}

/**
 * The queue may have taken the message: its answer was lost and the queue
 * could not be read to find out. The sentence claims neither outcome — "not
 * sent" would invite the second send that runs it twice (lane L2-A, round 5).
 */
export const CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE =
  "We could not confirm your message was queued. Check the queue before sending it again."

/** The same for a message handed to the running agent whose delivery nobody can confirm. */
export const CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE =
  "We could not confirm your message reached the agent. Check the conversation before sending it again."

/**
 * The reader's language for the queue and steer sentences above.
 *
 * The constants stay English: the queue code compares them and its tests pin
 * them. A module-level string is evaluated once, in English, so without this
 * a Romanian reader got every one of these toasts in English. The toast bridge
 * passes each message through here; any other message is returned unchanged.
 */
export function localizeCodevalancheStudioComposerQueueNotice(message: string): string {
  const keys: Readonly<Record<string, Parameters<typeof studioT>[0]>> = {
    [CODEVALANCHE_STUDIO_COMPOSER_RETRY_FIRST_NOTICE]: "studio.composer.queued.retryFirst",
    [CODEVALANCHE_STUDIO_COMPOSER_RETRY_NEXT_NOTICE]: "studio.composer.queued.retryNext",
    [CODEVALANCHE_STUDIO_COMPOSER_QUEUE_PAUSED_NOTICE]: "studio.composer.queued.paused",
    [CODEVALANCHE_STUDIO_COMPOSER_QUEUE_PAUSED_ALONE_NOTICE]: "studio.composer.queued.pausedAlone",
    [CODEVALANCHE_STUDIO_COMPOSER_QUEUE_FAILED_NOTICE]: "studio.composer.queued.failed",
    [CODEVALANCHE_STUDIO_QUEUE_RUN_DID_NOT_FINISH_NOTICE]: "studio.composer.queued.runDidNotFinish",
    [CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE]: "studio.composer.followUp.unconfirmedNotice",
    [CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE]: "studio.composer.steer.unconfirmedNotice",
  }
  const key = Object.hasOwn(keys, message) ? keys[message] : undefined
  return key ? studioT(key) : message
}

/** One message already handed to a running agent, and how far it has got. */
export type CodevalancheStudioComposerSteerStatus = Readonly<{
  /** The conversation owns this receipt; equal message ids in another chat are unrelated. */
  conversationKey: string
  /** The run the harness says received and picked up the message. */
  runId: string
  /** The client message id from the harness envelope. */
  messageId: string
  /**
   * `sending` and `unconfirmed` are this tab's own (B13): the message left the
   * box and is on its way to the agent, or its delivery could not be confirmed
   * and it stays visible with a Send again. `steering` and `picked_up` are the
   * harness's.
   */
  state: "sending" | "unconfirmed" | "steering" | "picked_up"
  /** Null until pickup: before that nobody knows which turn will take it. */
  sameTurn: boolean | null
  /**
   * `unconfirmed` only: sends the SAME words again under the SAME identity, so
   * a delivery that did happen is answered "delivered" and never repeated.
   */
  retry?: () => void
  /** Beside `retry`: Delete, for a message the person no longer wants. */
  discard?: () => void
}>

export type CodevalancheStudioComposerFollowUpNotice = Readonly<{
  /** `steer` and `queue` are product outcomes, not styling hints. */
  tone: "steer" | "queue"
  /**
   * What happens to the message the user is typing RIGHT NOW, or null when
   * nothing needs saying: the owner asked for this line to stop standing
   * over the composer during every run (2026-09-04). It is written only
   * when the outcome is NOT the one the user chose — a steer preference the
   * active harness cannot honour — because that is the case a person cannot
   * infer from their own setting.
   */
  text: string | null
  /** Message-scoped receipts; the transcript attaches them by conversation/run/message identity. */
  sent: readonly CodevalancheStudioComposerSteerReceipt[]
}>

export type CodevalancheStudioComposerSteerReceipt = Readonly<CodevalancheStudioComposerSteerStatus & {
  text: string
}>

/**
 * Receipts belong beside the exact user message they describe. A conversation,
 * run and client message id together make that identity; a later pending prompt
 * must never inherit every receipt the container has seen.
 */
export function resolveCodevalancheStudioComposerSteerReceiptsForTranscriptTurn(input: {
  readonly conversationKey: string
  readonly role: "user" | "assistant"
  readonly transcriptMessageIds: readonly (string | null | undefined)[]
  readonly receipts: readonly CodevalancheStudioComposerSteerReceipt[]
}): readonly CodevalancheStudioComposerSteerReceipt[] {
  if (input.role !== "user" || input.receipts.length === 0) return []
  const transcriptIds = new Set(input.transcriptMessageIds.flatMap((id) => {
    const normalized = normalizeTranscriptMessageId(id)
    return normalized ? [normalized] : []
  }))
  if (transcriptIds.size === 0) return []
  return input.receipts.filter((receipt) => {
    if (receipt.conversationKey !== input.conversationKey) return false
    const id = buildCodevalancheStudioSteerMessageId(receipt.runId, receipt.messageId)
    return id !== null && transcriptIds.has(id)
  })
}

function normalizeTranscriptMessageId(id: string | null | undefined): string {
  let value = (id ?? "").trim()
  while (value.startsWith("message:")) value = value.slice("message:".length)
  return value
}

/**
 * The one quiet line under a message sent while the agent worked (owner
 * mockup, 24 Oct 2026): "Read by the agent" once it picked it up, "It will
 * read this at the next step" while it is on its way or delivered, "Checking…"
 * (then "Not confirmed yet.") when nobody could confirm it arrived. See
 * codevalancheStudioMidRunMessageModel.ts for the bubble it belongs to.
 *
 * RETIRED HERE: "Steering — delivered, waiting for the agent to read it",
 * "Picked up in the next turn", "Picked up — the turn could not be confirmed"
 * and the red "Unconfirmed — it may have reached the agent." line.
 */
export function describeCodevalancheStudioComposerSteerStatus(
  status: CodevalancheStudioComposerSteerStatus,
): string {
  return presentCodevalancheStudioMidRunSteer(status).line
}

/**
 * The notice, or null when there is nothing true to say.
 *
 * Null while no run is going: a composer that permanently advertises steering
 * would be describing a capability that is not in use, and the empty state is
 * the one the user sees most. Null too when the run behaves exactly as the
 * user's own setting says it will — the queued messages already show
 * themselves in the composer's queue list, and a sentence repeating the
 * setting on every run is noise the owner asked to remove.
 */
export function buildCodevalancheStudioComposerFollowUpNotice(input: {
  readonly isRunningAgent: boolean
  readonly capability: CodevalancheComposerFollowUpCapability | null | undefined
  readonly steers?: readonly CodevalancheStudioComposerSteerStatus[]
  /** Named so the copy can say WHO will hear the message. */
  readonly harnessLabel?: string | null
}): CodevalancheStudioComposerFollowUpNotice | null {
  // Every steered message keeps its one line, "Read by the agent" included.
  const sent = (input.steers ?? []).flatMap((status) => {
    const text = describeCodevalancheStudioComposerSteerStatus(status)
    return [Object.freeze({
      conversationKey: status.conversationKey,
      runId: status.runId,
      messageId: status.messageId,
      state: status.state,
      sameTurn: status.sameTurn,
      ...(status.retry ? { retry: status.retry } : {}),
      ...(status.discard ? { discard: status.discard } : {}),
      text,
    })]
  })
  if (!input.isRunningAgent || !input.capability) {
    // B13: a message still on its way, or one nobody could confirm, keeps its
    // line after the run ends -- the run ending is not an answer about it --
    // and one the agent read keeps "Read by the agent".
    const local = sent.filter((receipt) => receipt.state === "sending" || receipt.state === "unconfirmed" || receipt.state === "picked_up")
    return local.length > 0 ? Object.freeze({ tone: "steer", text: null, sent: Object.freeze(local) }) : null
  }
  if (input.capability.effectiveBehavior === "steer") {
    // Steering is what the user asked for and what they get: the per-message
    // lines below say when each one was picked up, and that is the whole
    // story. Nothing stands over the composer.
    return sent.length > 0
      ? Object.freeze({ tone: "steer", text: null, sent: Object.freeze(sent) })
      : null
  }
  // Queue. Only a REFUSED steer earns a sentence: the resolver's own words
  // for why the harness could not take the message live. A queue the user
  // chose says nothing; its messages are already listed in the composer.
  const degraded = input.capability.unsupportedReason
  if (!degraded && sent.length === 0) return null
  return Object.freeze({
    tone: "queue",
    text: degraded ? describeCodevalancheFollowUpUnsupported(input.capability.unsupportedHarnessLabel ?? input.harnessLabel) : null,
    sent: Object.freeze(sent),
  })
}
