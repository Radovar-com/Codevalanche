/** What the owner-cards routes answered (`codevalancheStudioWakeGaveUpCardModel.ts`). */
import type { CodevalancheStudioOwnerCardKind, CodevalancheStudioWakeGaveUpOwnerCard } from "./codevalancheStudioWakeGaveUpCardModel.ts"

const KINDS: readonly string[] = ["wake_failed", "wake_refused", "delivery_unconfirmed"] satisfies CodevalancheStudioOwnerCardKind[]
const title = (value: unknown): string | null => {
  const text = typeof value === "object" && value !== null ? (value as Record<string, unknown>).title : null
  return typeof text === "string" && text ? text : null
}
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
    const { agent, words, updates, retried } = card as Record<string, unknown>
    const agentTitle = title(agent), from = Array.isArray(updates) ? updates.flatMap(update => title(update) ?? []) : []
    return [{ id: String(id), kind: kind as CodevalancheStudioOwnerCardKind, eventCount, createdAt: positive(createdAtMs) ? new Date(createdAtMs).toISOString() : null,
      ...(agentTitle && typeof words === "string" && words ? { message: { agent: agentTitle, words } } : {}), ...(from.length ? { from } : {}),
      ...(retried === true ? { retried } : {}) }]
  })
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
