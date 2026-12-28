import {
  CODEVALANCHE_PROFILE_HEATMAP_WINDOW_DAYS,
  addCodevalancheProfileDays,
  computeCodevalancheProfileHeatmap,
  computeCodevalancheProfileModelUsage,
  computeCodevalancheProfilePeakDay,
  computeCodevalancheProfileProviderUsage,
  computeCodevalancheProfileStats,
  computeCodevalancheProfileTopProvider,
  type CodevalancheProfileHeatmapCell,
  type CodevalancheProfileModelUsage,
  type CodevalancheProfilePeakDay,
  type CodevalancheProfileProviderTotals,
  type CodevalancheProfileStats,
  type CodevalancheProfileTopProvider,
} from "./codevalancheProfileStats.ts"
import type { AiUsageEvent } from "./typesRuntime.ts"
import type { AiUsageLedgerStore } from "./storeRuntime.ts"
import { AiUsageProfileError } from "./aiUsageErrors.ts"
import type { CodevalancheAccountSubject } from "../codevalanche/session/sessionTypes.ts"

export type CodevalancheProfileApiSnapshot = {
  readonly kind: "ready"
  readonly stage: "full"
  /** A figure nothing was counted for is `null`, never `0`. */
  readonly stats: { readonly [K in keyof CodevalancheProfileStats]: CodevalancheProfileStats[K] | null }
  readonly heatmap: readonly CodevalancheProfileHeatmapCell[]
  readonly providers: readonly CodevalancheProfileProviderTotals[]
}

export type CodevalancheProfileSubject = CodevalancheAccountSubject

export type CodevalancheProfileInsights = {
  readonly topProvider: CodevalancheProfileTopProvider | null
  readonly peakDay: CodevalancheProfilePeakDay | null
  readonly mostActiveHour: number | null
  readonly mostWorkedProject: { readonly title: string; readonly promptCount: number } | null
  readonly topReasoning: { readonly effort: string; readonly percent: number } | null
  readonly totalThreads: number | null
  readonly totalPrompts: number | null
}

/** What the figures cover, and what they leave out. Days are `YYYY-MM-DD`. */
export type CodevalancheProfileCoverage = {
  readonly countingSince: string | null
  /** The last day of the history an older version counted. */
  readonly earlierUntil: string | null
  readonly unreportedRuns: number
  readonly unreportedBy: readonly { readonly driverId: string; readonly runs: number }[]
}

export type CodevalancheProfileApiPayload = {
  readonly subject: CodevalancheProfileSubject
  readonly snapshot: CodevalancheProfileApiSnapshot
  readonly models: readonly CodevalancheProfileModelUsage[]
  readonly insights: CodevalancheProfileInsights
  readonly coverage?: CodevalancheProfileCoverage
}

const PROFILE_QUERY_PAGE_SIZE = 1_000
const PROFILE_QUERY_MAX_PAGES = 10_000

type CodevalancheProfileLocalTimestamp = {
  readonly date: string
  readonly hour: string
  readonly minute: string
  readonly second: string
}

export function normalizeCodevalancheProfileTimeZone(value: string | null | undefined): string {
  const timeZone = typeof value === "string" && value.trim() ? value.trim() : "UTC"
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0)
    return timeZone
  } catch {
    throw new AiUsageProfileError("profile_timezone_invalid", "Invalid Profile timezone.")
  }
}

export function codevalancheProfileTodayInTimeZone(now: Date, timeZone: string): string {
  return readCodevalancheProfileLocalTimestamp(now, normalizeCodevalancheProfileTimeZone(timeZone)).date
}

export function codevalancheProfilePayloadMatchesSubject(
  payload: unknown,
  subject: CodevalancheProfileSubject,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const candidate = (payload as { readonly subject?: unknown }).subject
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false
  const value = candidate as Partial<CodevalancheProfileSubject>
  return value.tenantId === subject.tenantId && value.userId === subject.userId
}

function readCodevalancheProfileLocalTimestamp(value: Date, timeZone: string): CodevalancheProfileLocalTimestamp {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value)
  const read = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? ""
  const year = read("year")
  const month = read("month")
  const day = read("day")
  return {
    date: `${year}-${month}-${day}`,
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  }
}

function projectCodevalancheProfileEventToTimeZone(event: AiUsageEvent, timeZone: string): AiUsageEvent {
  const instant = new Date(event.createdAt)
  if (!Number.isFinite(instant.getTime())) return event
  const local = readCodevalancheProfileLocalTimestamp(instant, timeZone)
  return {
    ...event,
    // The stats engine intentionally consumes UTC-shaped day keys. This
    // pseudo-UTC timestamp contains the requested desktop-local calendar
    // fields so its existing deterministic day/hour arithmetic remains valid.
    createdAt: `${local.date}T${local.hour}:${local.minute}:${local.second}.000Z`,
  }
}

export async function buildCodevalancheProfileApiPayload(input: {
  readonly store: AiUsageLedgerStore
  readonly subject: { readonly tenantId: string; readonly userId: string }
  readonly today: string
  readonly timeZone?: string
}): Promise<CodevalancheProfileApiPayload> {
  const rows = await readSubjectUsageEvents(input.store, input.subject)
  const timeZone = normalizeCodevalancheProfileTimeZone(input.timeZone)
  const timelineRows = rows.map((row) => projectCodevalancheProfileEventToTimeZone(row, timeZone))
  const fromDate = addCodevalancheProfileDays(input.today, -(CODEVALANCHE_PROFILE_HEATMAP_WINDOW_DAYS - 1))
  return {
    subject: {
      tenantId: input.subject.tenantId,
      userId: input.subject.userId,
    },
    snapshot: {
      kind: "ready",
      stage: "full",
      stats: computeCodevalancheProfileStats(timelineRows, input.today),
      heatmap: computeCodevalancheProfileHeatmap(timelineRows, fromDate, input.today),
      providers: computeCodevalancheProfileProviderUsage(rows),
    },
    models: computeCodevalancheProfileModelUsage(rows),
    insights: {
      topProvider: computeCodevalancheProfileTopProvider(rows),
      peakDay: computeCodevalancheProfilePeakDay(timelineRows),
      mostActiveHour: computeMostActiveHour(timelineRows),
      mostWorkedProject: computeMostWorkedProject(rows),
      topReasoning: computeTopReasoning(rows),
      totalThreads: new Set(rows.map((row) => row.context.conversationId).filter(Boolean)).size,
      totalPrompts: computeTotalPrompts(rows),
    },
  }
}

function computeTotalPrompts(rows: readonly AiUsageEvent[]): number {
  const promptIds = new Set<string>()
  let unbound = 0
  for (const row of rows) {
    const promptId = row.context.turnId?.trim()
      || row.context.messageId?.trim()
      || row.context.runId?.trim()
    if (promptId) promptIds.add(promptId)
    else unbound += 1
  }
  return promptIds.size + unbound
}

async function readSubjectUsageEvents(
  store: AiUsageLedgerStore,
  subject: { readonly tenantId: string; readonly userId: string },
): Promise<AiUsageEvent[]> {
  const events: AiUsageEvent[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let hasMore = true
  let pageCount = 0
  while (hasMore) {
    pageCount += 1
    if (pageCount > PROFILE_QUERY_MAX_PAGES) {
      throw new AiUsageProfileError("profile_history_pagination_limit_exceeded", "Profile lifetime history exceeded the safe pagination limit.")
    }
    const result = await store.query({
      tenantId: subject.tenantId,
      userId: subject.userId,
      limit: PROFILE_QUERY_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    })
    // Defense in depth: a custom/misconfigured store cannot cross the subject
    // boundary even if it ignores the query filter.
    events.push(...result.events.filter((event) =>
      event.tenantId === subject.tenantId && event.userId === subject.userId,
    ))
    const nextCursor = result.hasMore ? result.nextCursor : undefined
    if (nextCursor && seenCursors.has(nextCursor)) {
      throw new AiUsageProfileError("profile_history_repeated_cursor", "Profile lifetime history returned a repeated cursor.")
    }
    cursor = nextCursor
    if (cursor) seenCursors.add(cursor)
    if (result.hasMore && !cursor) {
      throw new AiUsageProfileError("profile_history_pagination_stalled", "Profile lifetime history could not continue pagination.")
    }
    hasMore = Boolean(cursor)
  }
  return events
}

function computeMostActiveHour(rows: readonly AiUsageEvent[]): number | null {
  const counts = new Map<number, number>()
  const seenPrompts = new Set<string>()
  for (const row of rows) {
    const promptId = row.context.turnId?.trim()
      || row.context.messageId?.trim()
      || row.context.runId?.trim()
      || `event:${row.id}`
    if (seenPrompts.has(promptId)) continue
    seenPrompts.add(promptId)
    const hour = new Date(row.createdAt).getUTCHours()
    if (Number.isFinite(hour)) counts.set(hour, (counts.get(hour) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null
}

/**
 * One project is one workspace, whatever it was called at the time, under the
 * last name it was worked on with. Older answers without a workspace have only
 * the name and stay apart: it may since belong to another project.
 */
function computeMostWorkedProject(rows: readonly AiUsageEvent[]): CodevalancheProfileInsights["mostWorkedProject"] {
  const projects = new Map<string, { title: string; namedAt: string; prompts: Set<string> }>()
  for (const row of rows) {
    const label = row.context.projectNameSnapshot?.trim() || row.context.workspaceNameSnapshot?.trim() || ""
    const workspaceId = row.context.workspaceId?.trim()
    if (!workspaceId && !label) continue
    const promptId = row.context.turnId?.trim()
      || row.context.messageId?.trim()
      || row.context.runId?.trim()
      || `event:${row.id}`
    const key = JSON.stringify([Boolean(workspaceId), workspaceId || label])
    const project = projects.get(key) ?? { title: "", namedAt: "", prompts: new Set<string>() }
    project.prompts.add(promptId)
    if (label && row.createdAt >= project.namedAt) Object.assign(project, { title: label, namedAt: row.createdAt })
    projects.set(key, project)
  }
  const top = [...projects.values()].filter(({ title }) => title)
    .sort((a, b) => b.prompts.size - a.prompts.size || a.title.localeCompare(b.title))[0]
  return top ? { title: top.title, promptCount: top.prompts.size } : null
}

function computeTopReasoning(rows: readonly AiUsageEvent[]): CodevalancheProfileInsights["topReasoning"] {
  const counts = new Map<string, number>()
  const seenPrompts = new Set<string>()
  for (const row of rows) {
    const effort = row.metadata?.providerExecution?.executedReasoningEffort?.trim()
    const promptId = row.context.turnId?.trim()
      || row.context.messageId?.trim()
      || row.context.runId?.trim()
      || `event:${row.id}`
    if (effort && !seenPrompts.has(promptId)) {
      seenPrompts.add(promptId)
      counts.set(effort, (counts.get(effort) ?? 0) + 1)
    }
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
  if (!top) return null
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0)
  return { effort: top[0], percent: Math.round((top[1] / total) * 100) }
}
