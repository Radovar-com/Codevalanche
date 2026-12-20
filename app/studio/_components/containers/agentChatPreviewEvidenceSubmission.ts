/**
 * What an annotation submission is allowed to CLAIM (MANDATE 18.8).
 *
 * `accepted: true` may only be produced by something that was admitted: a run
 * whose start the container confirmed, or a row that reached the conversation's
 * queue. The composer clears its chips against this value, so "the callback did
 * not explicitly say no" is not enough.
 *
 * Deliberately dependency-free. The submission helper needs the reducer, the
 * attachment model and the queue operations; the surfaces that only have to
 * READ a verdict must not drag those in — the inspector's mounted fixture is
 * the proof that they would.
 */
export type AgentChatPreviewEvidenceSubmission =
  /**
   * `turnId` is the id of the chat draft the turn was built from — the user
   * turn the transcript shows — so a pin can name the turn that carried it
   * instead of an id invented on the side (D12). Optional because a caller
   * that only reads the verdict does not need it.
   */
  | { readonly accepted: true; readonly admitted: "started"; readonly turnId?: string }
  /**
   * The turn is in the server's queue: the queue answered that it took it
   * (lot E, E2). It runs after the current run, and it survives a restart.
   *
   * RETIRED HERE: `durable: false`, the honest limit of the path that wrote a
   * row only this page knew. Nobody sent that row and the next queue snapshot
   * erased it, so no queued verdict may claim less than the queue's answer.
   */
  | { readonly accepted: true; readonly admitted: "queued"; readonly durable: true; readonly turnId?: string }
  | {
    readonly accepted: false
    readonly reason:
      | "conversation_busy"
      /**
       * The conversation has no complete account × model × harness selection,
       * so this turn would be refused by the server the moment it arrived
       * (`invalid_model_choice`). Refused here instead, with words a person can
       * act on, and with the message and its chips kept (H100).
       */
      | "model_binding_incomplete"
      | "attachments_unsupported"
      /**
       * No longer produced (lot E, E2): pictures now wait in the queue with
       * the words. Kept so a verdict recorded before can still be read.
       */
      | "images_while_running"
      | "attachment_upload_failed"
      /**
       * A file the person attached in the composer could not be uploaded, is
       * still uploading, or sits in another batch than the rest: the turn
       * would leave without it, so nothing is sent and the files stay.
       */
      | "attachments_not_ready"
      | "queue_full"
      /**
       * Lot E — E2: the server's queue refused the turn (a stated reason other
       * than a full queue). Nothing was sent; the message and chips are kept.
       */
      | "queue_refused"
      /**
       * Lot E — E2: the queue's answer was lost and the queue could not be
       * read. The turn may be queued; sending the same turn again sends the
       * same draft, so it cannot be queued twice.
       */
      | "queue_outcome_unknown"
      | "not_started"
      /**
       * Lot C — C4: a Browser panel send waits for the native permission
       * profile like a composer turn; the profile could not be read, or was
       * still being read when the wait ran out. Nothing was sent.
       */
      | "permission_unavailable"
      | "permission_still_checking"
    /**
     * The sentence the conversation showed for this refusal, for a surface that
     * must repeat it because the chat column may be hidden behind it.
     */
    readonly message?: string
  }

/**
 * Did this submission refuse? Written for the inspector, which must not read
 * "anything that is not literally `false`" as a sent annotation.
 */
export function isRefusedAgentChatPreviewEvidenceSubmission(
  result: AgentChatPreviewEvidenceSubmission | boolean | void | null,
): boolean {
  if (result === false) return true
  return typeof result === "object" && result !== null && result.accepted === false
}

/** The refusal's own sentence, when it carries one (Lot C — C4). */
export function readAgentChatPreviewEvidenceRefusalMessage(
  result: AgentChatPreviewEvidenceSubmission | boolean | void | null,
): string | null {
  if (typeof result !== "object" || result === null || result.accepted !== false) return null
  return typeof result.message === "string" && result.message.trim() ? result.message : null
}
