/**
 * n10 A3 (UI): the owner's cards of a coordinator wake that did not get through (missions_owner_cards):
 * `wake_failed`, after 3 failed attempts, and `wake_refused`, a start the runtime refused for good
 * (A3 0005, RV1 F3), and `delivery_unconfirmed`, updates handed to a turn that ended without saying
 * whether it got them. The coordinator's updates wait on the card until the owner tries again.
 *
 * A3 0005's routes: `GET …/projects/owner-cards` answers `{ok, cards: [{id, kind, eventCount, createdAtMs}]}`
 * (the open cards, in order; `agent` and `words` for a message to an agent, otherwise `updates`, whose they are; `retried` when
 * the same updates were already tried again), `POST …/projects/owner-cards/{id}/retry` answers
 * `{ok, card}`, or `{ok:false, error}` with 409 for the route's own codes. A change is signalled on the
 * `approvals` source, so the cards are read with the approvals (useCodevalancheStudioOwnerApprovals).
 * There is no "dismiss": it would drop updates the coordinator never got.
 */
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { codevalancheStudioOwnerCardRetryOutcome, readCodevalancheStudioOwnerCards } from "./codevalancheStudioOwnerCardAnswers.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export type CodevalancheStudioOwnerCardKind = "wake_failed" | "wake_refused" | "delivery_unconfirmed"
export type CodevalancheStudioWakeGaveUpOwnerCard = {
  readonly id: string
  readonly kind: CodevalancheStudioOwnerCardKind
  /** How many updates wait on the card. An update's own text never reaches the UI. */
  readonly eventCount: number
  /** When the card was made, or null when the answer has no readable time (the card still shows). */
  readonly createdAt: string | null
  /** A message one agent may not have got: who it was for and its words. */
  readonly message?: { readonly agent: string; readonly words: string }
  /** The agents whose updates wait on the card. */
  readonly from?: readonly string[]
  /** An earlier card of the same updates was already tried again, and that try failed too. */
  readonly retried?: true
}

/**
 * The card waits for the owner's press. The app itself tries again only updates that surely did not
 * arrive, and only once: each failed try makes a new card, so a card's own id cannot count the tries.
 */
export const codevalancheStudioOwnerCardWaitsForOwner = (card: CodevalancheStudioWakeGaveUpOwnerCard): boolean =>
  card.kind === "delivery_unconfirmed" || card.retried === true

export function buildCodevalancheStudioWakeGaveUpCard(card: CodevalancheStudioWakeGaveUpOwnerCard): { id: string; kind: CodevalancheStudioOwnerCardKind; title: string; body: string } {
  const count = { count: String(card.eventCount) }
  if (card.message) return { id: card.id, kind: card.kind, title: studioT("studio.coordinator.messageUnconfirmed.title"), body: studioT("studio.coordinator.messageUnconfirmed.body", { agent: card.message.agent }) }
  if (card.kind === "delivery_unconfirmed") return { id: card.id, kind: card.kind, title: studioT("studio.coordinator.deliveryUnconfirmed.title"), body: studioT("studio.coordinator.deliveryUnconfirmed.body", count) }
  // RV2b N1: a refusal for good can be a bad setting or a coordinator conversation that is gone (404/410); the
  // card does not know which, so it says what works for both: open the coordinator, then try again.
  return card.kind === "wake_refused"
    ? { id: card.id, kind: card.kind, title: studioT("studio.coordinator.wakeRefused.title"), body: studioT("studio.coordinator.wakeRefused.body", count) }
    : { id: card.id, kind: card.kind, title: studioT("studio.coordinator.wakeGaveUp.title"), body: studioT("studio.coordinator.wakeGaveUp.body", count) }
}

const route = (workspaceId: string) => codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects/owner-cards", workspaceId)

/** The open cards, or null when they could not be read (an app before A3 0005, a refusal): keep the last copy. */
export async function fetchCodevalancheStudioOwnerCards(workspaceId: string, signal?: AbortSignal): Promise<CodevalancheStudioWakeGaveUpOwnerCard[] | null> {
  // A list: studioRequest's 15 s limit, joined to the caller's cancel.
  const answer = await studioRequest(route(workspaceId), { cache: "no-store", credentials: "same-origin", signal })
  const payload = answer.ok ? answer.body : null
  return payload && (payload as Record<string, unknown>).ok === true ? readCodevalancheStudioOwnerCards(payload) : null
}

/**
 * The owner's "Try again". The route's own codes come with 409, so the answer's body decides.
 * No time limit: the retry may start the coordinator's run, and a limit that fired first would say
 * "failed" about a retry that went through.
 */
export async function retryCodevalancheStudioOwnerCard(workspaceId: string, id: string): Promise<"closed" | "failed"> {
  const answer = await studioRequest(`${route(workspaceId)}/${encodeURIComponent(id)}/retry`, { method: "POST", cache: "no-store", credentials: "same-origin", timeoutMs: null })
  return codevalancheStudioOwnerCardRetryOutcome(answer.body)
}
