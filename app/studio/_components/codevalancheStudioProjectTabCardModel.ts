/**
 * What the card over a project tab says (Maintainer, 2 Nov 2026). Pure: the bar hands
 * in the two app-wide answers it already holds and the project's conversations.
 */
const CARD_LINES = 3

type RunningItem = {
  workspaceId?: string | null
  conversationId?: string | null
  liveness: string
  needsAttention: string | null
  summary: string
  currentStepTitle: string | null
  elapsedMs: number | null
  lastTs: string
}

export type CodevalancheStudioProjectTabCardFacts = {
  readonly waiting: readonly string[]
  readonly working: readonly { readonly title: string; readonly elapsedMs: number | null }[]
  readonly openTitle: string | null
  readonly lastActivityAt: string | null
}

export function buildCodevalancheStudioProjectTabCard(input: {
  workspaceId: string
  running: readonly RunningItem[]
  unread: readonly { workspaceId: string; conversationId: string; title: string; updatedAt: string }[]
  conversations: readonly { id: string; title: string; updatedAt: string }[]
  openConversationId: string | null
}): CodevalancheStudioProjectTabCardFacts {
  const titleOf = (id: string | null | undefined) => input.conversations.find((conversation) => conversation.id === id)?.title ?? null
  const running = input.running.filter((item) => item.workspaceId?.trim() === input.workspaceId)
  const runTitle = (item: RunningItem) => titleOf(item.conversationId) ?? item.currentStepTitle ?? item.summary
  const waiting = new Map<string, string>()
  for (const item of input.unread) if (item.workspaceId === input.workspaceId) waiting.set(item.conversationId, item.title)
  for (const item of running) if (item.needsAttention) waiting.set(item.conversationId?.trim() || runTitle(item), runTitle(item))
  const moments = [...input.conversations.map((conversation) => conversation.updatedAt), ...running.map((item) => item.lastTs)]
  return {
    waiting: [...waiting.values()].filter(Boolean).slice(0, CARD_LINES),
    working: running.filter((item) => !item.needsAttention && item.liveness === "live").slice(0, CARD_LINES)
      .map((item) => ({ title: runTitle(item), elapsedMs: item.elapsedMs })),
    openTitle: titleOf(input.openConversationId),
    lastActivityAt: moments.reduce<string | null>((latest, moment) => !latest || Date.parse(moment) > Date.parse(latest) ? moment : latest, null),
  }
}

const UNITS: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]]

/** "acum 2 ore", in the reader's language, with no words of our own to translate. */
export function formatCodevalancheStudioTimeAgo(iso: string | null, nowMs: number, locale: string): string {
  const at = iso ? Date.parse(iso) : Number.NaN
  if (Number.isNaN(at)) return ""
  const age = Math.max(0, nowMs - at)
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  for (const [unit, ms] of UNITS) if (age >= ms) return format.format(-Math.floor(age / ms), unit)
  return format.format(0, "minute")
}

export function formatCodevalancheStudioDuration(elapsedMs: number, locale: string): string {
  const [unit, ms] = elapsedMs >= 3_600_000 ? ["hour", 3_600_000] as const : ["minute", 60_000] as const
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(Math.max(1, Math.floor(elapsedMs / ms)))
}
