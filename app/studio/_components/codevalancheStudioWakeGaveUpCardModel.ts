/**
 * n10 A3 (UI): the owner's cards of a coordinator wake that did not get through (missions_owner_cards):
 * `wake_failed`, after 3 failed attempts, and `wake_refused`, a start the runtime refused for good
 * (A3 0005, RV1 F3). The coordinator's updates wait on the card until the owner tries again.
 *
 * A3 0005's routes: `GET …/projects/owner-cards` answers `{ok, cards: [{id, kind, eventCount, createdAtMs}]}`
 * (the open cards, in order; never the events themselves), `POST …/projects/owner-cards/{id}/retry` answers
 * `{ok, card}`, or `{ok:false, error}` with 409 for the route's own codes. A change is signalled on the
 * `approvals` source, so the cards are read with the approvals (useCodevalancheStudioOwnerApprovals).
 * There is no "dismiss": it would drop updates the coordinator never got.
 */
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export type CodevalancheStudioOwnerCardKind = "wake_failed" | "wake_refused"
export type CodevalancheStudioWakeGaveUpOwnerCard = {
  readonly id: string
  readonly kind: CodevalancheStudioOwnerCardKind
  /** How many updates wait on the card. The updates' own text never reaches the UI. */
  readonly eventCount: number
  /** When the card was made, or null when the answer has no readable time (the card still shows). */
  readonly createdAt: string | null
}

const KINDS: readonly string[] = ["wake_failed", "wake_refused"] satisfies CodevalancheStudioOwnerCardKind[]
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

/** The route's answer: the open cards this version knows, in order. Any other answer shows nothing. */
export function readCodevalancheStudioOwnerCards(payload: unknown): CodevalancheStudioWakeGaveUpOwnerCard[] {
  if (typeof payload !== "object" || payload === null || (payload as Record<string, unknown>).ok !== true) return []
  const cards = (payload as Record<string, unknown>).cards
  if (!Array.isArray(cards)) return []
  return cards.flatMap((card): CodevalancheStudioWakeGaveUpOwnerCard[] => {
    if (typeof card !== "object" || card === null) return []
    const { id, kind, eventCount, createdAtMs } = card as Record<string, unknown>
    if (typeof kind !== "string" || !KINDS.includes(kind) || !positive(id) || !positive(eventCount)) return []
    return [{ id: String(id), kind: kind as CodevalancheStudioOwnerCardKind, eventCount, createdAt: positive(createdAtMs) ? new Date(createdAtMs).toISOString() : null }]
  })
}

export function buildCodevalancheStudioWakeGaveUpCard(card: CodevalancheStudioWakeGaveUpOwnerCard): { id: string; kind: CodevalancheStudioOwnerCardKind; title: string; body: string } {
  const count = { count: String(card.eventCount) }
  // RV2b N1: a refusal for good can be a bad setting or a coordinator conversation that is gone (404/410); the
  // card does not know which, so it says what works for both: open the coordinator, then try again.
  return card.kind === "wake_refused"
    ? { id: card.id, kind: card.kind, title: studioT("studio.coordinator.wakeRefused.title"), body: studioT("studio.coordinator.wakeRefused.body", count) }
    : { id: card.id, kind: card.kind, title: studioT("studio.coordinator.wakeGaveUp.title"), body: studioT("studio.coordinator.wakeGaveUp.body", count) }
}

/**
 * `POST …/owner-cards/{id}/retry`: the card closes when the wake was started or queued, and also
 * when it was already resolved or is gone (two clicks, two windows) — without a message. Anything
 * else keeps the card so the owner can try again.
 */
export function codevalancheStudioOwnerCardRetryOutcome(answer: unknown): "closed" | "failed" {
  if (typeof answer !== "object" || answer === null) return "failed"
  const { ok, error } = answer as Record<string, unknown>
  if (ok === true) return "closed"
  return ok === false && (error === "owner_card_resolved" || error === "owner_card_not_found") ? "closed" : "failed"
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
