import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { publishConversationChangeAcrossWindows } from "./codevalancheConversationChanges.ts"
import { readCodevalancheStudioFormattingLocale, translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import type { CodevalancheWorkspaceConversationSearchHit, CodevalancheWorkspaceConversationSearchPage } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import type { CodevalancheWorkspaceConversationEntry, CodevalancheWorkspaceConversationReport } from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceSummary } from "../../../lib/codevalanche/workspace/workspaceTypes.ts"
import { getCodevalancheTimePresentation } from "../../../lib/localization/codevalancheLocalePresentationRef.ts"
import { formatCodevalancheDate } from "../../../lib/localization/codevalancheTimeFormat.ts"
import { formatCodevalancheSettingsRelativeTime } from "../../../lib/localization/codevalancheSettingsLocalization.ts"
import { createCodevalancheStudioRequestError, readCodevalancheStudioFailureReason } from "./codevalancheStudioFailureMessage.ts" // Lot G — G1 (UI-14 part 2)
import { describeCodevalancheStudioPromptOrigin } from "./codevalancheStudioPromptOrigin.ts"
import { isRecord } from "../../../lib/isRecord.ts"
import { studioRequest, type StudioRequestResult } from "../../../lib/client-runtime/studioRequest.ts"
import {
  CONVERSATION_LIST_REVISION_HEADER, CONVERSATION_LIST_STORAGE_STAMP_HEADER, parseConversationListRevision, type VisibleReadConfirmation,
} from "./boot/codevalancheStudioVisibleRead.ts"
import { conversationEnvelope } from "../../../lib/generated/contracts/workspace-routes/conversation-http.ts"
import { readSidebarConversations } from "../../../lib/codevalanche/workspace/readSidebarConversations.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export const studioConversationsPath = (workspaceId: string) =>
  codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", workspaceId)

export type { CodevalancheWorkspaceConversationSearchHit }

// Client-side title matching mirrors the Rust whole-body normalization. The
// server search itself no longer imports or executes this TypeScript helper.
export const normalizeSearchNeedle = normalizeConversationSearchNeedle

export function resolveCodevalancheStudioProjectLanding(
  conversations: readonly CodevalancheWorkspaceConversationSummary[],
): CodevalancheWorkspaceConversationSummary | null {
  // Every live conversation is a landing, an old "General" included.
  return sortConversationsByUpdatedAt([...conversations])
    .find((conversation) => !conversation.archived) || null
}

type ConversationEntriesReport = Pick<CodevalancheWorkspaceConversationReport, "entries">

export type CodevalancheConversationSearchResult = {
  conversation: CodevalancheWorkspaceConversationSummary
  workspace: CodevalancheWorkspaceSummary
  matchedEntryId: string | null
  snippet: string
  snippetMatchStart?: number
  snippetMatchLength?: number
  relevance?: number
  matchedCreatedAt?: string
  /** COR-S: the match is inside this folded step of the matched answer; choosing the result opens it. */
  matchedStep?: { runId: string; stepId: string }
}

export type CodevalancheWorkspaceConversationSearchReports = Record<string, ConversationEntriesReport>

type CodevalancheStudioConversationRequestErrorKind =
  | "authentication"
  | "authorization"
  | "not_found"
  | "request"

export class CodevalancheStudioConversationRequestError extends Error {
  readonly status: number
  readonly kind: CodevalancheStudioConversationRequestErrorKind

  // Lot G — G1 (UI-14 part 2): the server's own words, read by the Studio's catches.
  readonly serverReason: string | null

  constructor(input: { status: number; message: string; serverReason?: unknown }) {
    super(input.message)
    this.serverReason = readCodevalancheStudioFailureReason(input.serverReason) // Lot G — G1 (UI-14 part 2)
    this.name = "CodevalancheStudioConversationRequestError"
    this.status = input.status
    this.kind = input.status === 401
      ? "authentication"
      : input.status === 403
        ? "authorization"
        : input.status === 404
          ? "not_found"
          : "request"
  }
}

export function buildConversationSearchReportKey(workspaceId: string, conversationId: string) {
  return `${encodeURIComponent(workspaceId)}:${encodeURIComponent(conversationId)}`
}

export function buildWorkspaceConversationApiPath(workspaceId: string, conversationId: string) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", workspaceId, conversationId)
}

const conversationMutations = new Map<string, Promise<VisibleReadConfirmation | undefined>>()

export function mutateConversation(input: Parameters<typeof sendConversationMutation>[0]) {
  const key = buildConversationSearchReportKey(input.workspaceId, input.conversationId)
  const previous = conversationMutations.get(key) ?? Promise.resolve()
  const operation = previous.catch(() => {}).then(() => sendConversationMutation(input))
  conversationMutations.set(key, operation)
  void operation.finally(() => {
    if (conversationMutations.get(key) === operation) conversationMutations.delete(key)
  }).catch(() => {})
  return operation
}

async function sendConversationMutation(input: {
  workspaceId: string
  conversationId: string
  body: { title?: string; pinned?: boolean; archived?: boolean; archivedWithProject?: boolean; read?: boolean; readActivity?: { id: string | null; order: string | null } }
  /**
   * Cancellation, for the callers that are driven by the wake signal (owner
   * review of plan P3). The signal a wake hands an admitted task has to reach
   * the request itself: a slot released while its PATCH is still in flight
   * bounds how many operations a resume STARTS and not how many are running.
   *
   * Only the read-marking callers pass one, and only a read-marking PATCH is
   * cancellable in the first place: it is re-issued on the next wake, so losing
   * it costs an unread badge until then. A title, pin or archive edit is a
   * deliberate act and passes no signal.
   */
  signal?: AbortSignal
  /** Present only for Studio's automatic read of an exact visible activity. */
  listRevision?: string
}) {
  const response = await requestRouteWithin(buildWorkspaceConversationApiPath(input.workspaceId, input.conversationId), {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(input.listRevision ? { [CONVERSATION_LIST_REVISION_HEADER]: input.listRevision } : {}),
    },
    body: JSON.stringify(input.body),
    signal: input.signal,
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || !conversationEnvelope("update", response.status, payload, ["conversation"])) {
    throw createCodevalancheStudioRequestError(payload, studioT("studio.conversation.updateFailed"))
  }
  if (typeof window !== "undefined") {
    const saved = payload?.conversation
    const readConversation = input.body.read === true && payload?.ok === true
      && saved?.id === input.conversationId && saved?.workspaceId === input.workspaceId
      && typeof saved?.readAt === "string"
      ? { workspaceId: input.workspaceId, conversationId: input.conversationId, lastActivityId: saved.lastActivityId, lastActivityOrder: saved.lastActivityOrder }
      : undefined
    // Publish the saved metadata so a cross-project row can update the global
    // Pinned section without re-reading every project or awaiting navigation.
    // A row the list would refuse is not shown: every list is read again instead.
    const confirmed = payload?.ok === true && saved?.id === input.conversationId && saved?.workspaceId === input.workspaceId
    const page = confirmed ? readSidebarConversations({ ok: true, conversations: [saved] }, input.workspaceId) : undefined
    const conversation = page?.ok ? page.conversations[0] : undefined
    const revision = input.listRevision ? parseConversationListRevision(response.headers) : undefined
    const storageStamp = revision ? parseConversationListRevision(response.headers, CONVERSATION_LIST_STORAGE_STAMP_HEADER) : undefined
    const confirmation = revision && storageStamp && conversation && readConversation && input.body.readActivity
      && readConversation.lastActivityId === input.body.readActivity.id
      && readConversation.lastActivityOrder === input.body.readActivity.order ? { revision, storageStamp, conversation } : undefined
    window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
      detail: { readConversation, conversation, ...(confirmed && !conversation ? { remoteWorkspaceId: input.workspaceId } : {}), ...(confirmation ? { confirmedVisibleRead: true } : {}) },
    }))
    if (confirmed) publishConversationChangeAcrossWindows(input.workspaceId)
    return confirmation
  }
}

/**
 * A read's answer body, or the caller's own cancel rethrown as the AbortError
 * fetch used to throw (callers ignore it). A time limit, a lost connection or
 * a broken body read as an empty answer, so the caller's refusal path speaks.
 */
function conversationReadBody<T>(result: StudioRequestResult<T>): Partial<T> {
  if (!result.ok && result.failure === "aborted") throw new DOMException("The operation was aborted.", "AbortError")
  return (result.body && typeof result.body === "object" ? result.body : {}) as Partial<T>
}

export async function fetchWorkspaceConversationList(input: {
  workspaceId: string
  signal: AbortSignal
  /** Without it the archived ones are left out. */
  includeArchived?: boolean
  /** The conversation whose absence the caller reads: a list without it that also has a row it could not read is refused. */
  expecting?: string
}): Promise<CodevalancheWorkspaceConversationSummary[]> {
  // studioRequest: a list read that never answers ends at the 15 s limit as a
  // refusal instead of leaving the tab or header waiting for good.
  const result = await studioRequest(studioConversationsPath(input.workspaceId)
    + (input.includeArchived ? "?archived=include" : ""), { signal: input.signal })
  if (!result.ok && result.failure === "aborted") throw new DOMException("The operation was aborted.", "AbortError")
  const page = readSidebarConversations(result.body, input.workspaceId, result)
  if (!page.ok || page.nextCursor || (page.incomplete && (!page.conversations.length
    || (input.expecting !== undefined && !page.conversations.some(row => row.id === input.expecting))))) {
    const body = result.body
    const reason = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : undefined
    const listFailure = !result.ok && (result.failure === "network" || result.failure === "timeout")
      ? "unavailable" : page.ok ? "invalid" : page.kind
    throw Object.assign(new CodevalancheStudioConversationRequestError({
      status: result.status ?? 0,
      message: reason || studioT("studio.conversations.loadFailed"),
      serverReason: reason,
    }), { listFailure })
  }
  return page.conversations
}

type WorkspaceConversationsForSearch = {
  workspace: CodevalancheWorkspaceSummary
  conversations: Awaited<ReturnType<typeof fetchWorkspaceConversationList>>
}

export function buildCrossWorkspaceSearchResults(input: {
  workspaceConversations: WorkspaceConversationsForSearch[]
  reports: CodevalancheWorkspaceConversationSearchReports
  query: string
}): CodevalancheConversationSearchResult[] {
  const query = normalizeSearchNeedle(input.query)

  if (!query) {
    // No query: show recent chats across all projects, sorted by updatedAt
    const allRecent: Pick<CodevalancheConversationSearchResult, "conversation" | "workspace">[] = []
    for (const { workspace, conversations: workspaceConversations } of input.workspaceConversations) {
      for (const conversation of workspaceConversations) {
        allRecent.push({
          conversation,
          workspace,
        })
      }
    }
    return allRecent
      .sort((left, right) => right.conversation.updatedAt.localeCompare(left.conversation.updatedAt))
      .slice(0, 30)
      .map((result) => ({
        ...result,
        matchedEntryId: null,
        // Format only the rows returned to the reader, in the interface language.
        snippet: formatCodevalancheSettingsRelativeTime(result.conversation.updatedAt),
      }))
  }

  // Split query into individual search tokens for multi-word matching
  const queryTokens = query.split(/\s+/).filter((token) => token.length > 0)

  const results: CodevalancheConversationSearchResult[] = []
  for (const { workspace, conversations: workspaceConversations } of input.workspaceConversations) {
    // Check if workspace name itself matches
    const workspaceNameNormalized = normalizeSearchNeedle(workspace.name)

    for (const conversation of workspaceConversations) {
      const titleNormalized = normalizeSearchNeedle(conversation.title)
      const titleMatchesAll = queryTokens.every((token) => titleNormalized.includes(token))
      const titleMatchesAny = queryTokens.some((token) => titleNormalized.includes(token))
      const workspaceNameMatchesAny = queryTokens.some((token) => workspaceNameNormalized.includes(token))

      const report = input.reports[buildConversationSearchReportKey(workspace.id, conversation.id)]
      const matchingEntry = report?.entries.find((entry) => {
        if (!isSearchableConversationEntry(entry)) return false
        const entryText = normalizeSearchNeedle(`${entry.title} ${entry.body}`)
        return queryTokens.every((token) => entryText.includes(token))
      })

      // Find best matching entry for snippet context even if title matches
      const contextEntry = matchingEntry || (titleMatchesAll ? report?.entries.find((entry) => {
        if (!isSearchableConversationEntry(entry)) return false
        const entryText = normalizeSearchNeedle(`${entry.title} ${entry.body}`)
        return queryTokens.some((token) => entryText.includes(token))
      }) : null)

      const hasMatch = titleMatchesAll || matchingEntry || (workspaceNameMatchesAny && titleMatchesAny)
      if (!hasMatch) continue

      results.push({
        conversation,
        workspace,
        matchedEntryId: contextEntry?.id || matchingEntry?.id || null,
        snippet: contextEntry
          ? formatConversationSearchSnippet(contextEntry)
          : matchingEntry
            ? formatConversationSearchSnippet(matchingEntry)
            : "Conversation title match",
      })
    }
  }

  // Sort: selected workspace first, then by recency
  return results.sort((left, right) => {
    return right.conversation.updatedAt.localeCompare(left.conversation.updatedAt)
  })
}

export function buildWorkspaceConversationSearchApiPath(workspaceId: string) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/search", workspaceId)
}

/**
 * The longest query the search route accepts (`q` is `.max(200)` there). A
 * longer one was refused with a 400 by every workspace, and the dialog said
 * "Results are incomplete" over what was really a too-long query: the field
 * stops at this length and the request is clamped to it.
 */
export const CODEVALANCHE_CONVERSATION_SEARCH_QUERY_MAX_LENGTH = 200

/** Cut to the route's limit without splitting a surrogate pair. */
export function clampConversationSearchQuery(query: string): string {
  if (query.length <= CODEVALANCHE_CONVERSATION_SEARCH_QUERY_MAX_LENGTH) return query
  let end = CODEVALANCHE_CONVERSATION_SEARCH_QUERY_MAX_LENGTH
  const last = query.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return query.slice(0, end)
}

// Bounded page walk. Speed item 22 (3 Nov 2026): the walk asked for the
// server's default 50 hits a page, so a common word cost up to 20 requests per
// project, each one re-running the whole match. It now asks for the route's
// largest page and stops after 5: the same 1000 hits in a quarter of the
// requests, and a query with fewer hits still costs one.
// The engine sends each conversation once, by its best hit: the limit counts
// conversations, so a long one cannot use it up and hide the older ones.
const CONVERSATION_BODY_SEARCH_MAX_PAGES = 5, CONVERSATION_BODY_SEARCH_PAGE_SIZE = 200

type WorkspaceSearchHits = CodevalancheWorkspaceConversationSearchPage["results"]
type WorkspaceSearchPageResponse = Partial<Pick<CodevalancheWorkspaceConversationSearchPage, "results" | "nextCursor">> & {
  ok?: boolean
  error?: string
}

/**
 * Complete server-side body search for one workspace: pages through the
 * search route's opaque cursors and returns one hit per conversation. Unlike the
 * historical report-based path, this covers EVERY conversation body in the
 * workspace regardless of any client-side report cap.
 */
export async function fetchWorkspaceConversationBodySearch(
  workspaceId: string,
  query: string,
  /** `onLimited`: the walk stopped at its page bound with more matches left on the server. */
  options: { signal?: AbortSignal; onLimited?: () => void } = {},
): Promise<WorkspaceSearchHits> {
  const entries: WorkspaceSearchHits = []
  const seen = new Set<string>()
  const deadline = performance.now() + 15_000
  const remaining = () => {
    options.signal?.throwIfAborted()
    const ms = Math.ceil(deadline - performance.now())
    if (ms <= 0) throw Object.assign(createCodevalancheStudioRequestError({}, studioT("studio.search.messagesFailed")), { status: 0 })
    return ms
  }
  let cursor: string | null = null
  for (let page = 0; page < CONVERSATION_BODY_SEARCH_MAX_PAGES; page += 1) {
    const searchParams = new URLSearchParams({ q: clampConversationSearchQuery(query), limit: String(CONVERSATION_BODY_SEARCH_PAGE_SIZE), group: "conversation" })
    if (cursor) searchParams.set("cursor", cursor)
    const result = await studioRequest<WorkspaceSearchPageResponse>(`${buildWorkspaceConversationSearchApiPath(workspaceId)}?${searchParams.toString()}`, { signal: options.signal, timeoutMs: remaining() })
    remaining()
    const payload = conversationReadBody(result)
    if (!result.ok || !conversationEnvelope("find", result.status, payload, ["nextCursor", "totalMatches"]) || !Array.isArray(payload.results)) {
      throw Object.assign(createCodevalancheStudioRequestError(payload, studioT("studio.search.messagesFailed")), { status: result.status ?? 0 })
    }
    entries.push(...payload.results)
    cursor = typeof payload.nextCursor === "string" && payload.nextCursor.length > 0
      ? payload.nextCursor
      : null
    if (!cursor) break
    if (seen.has(cursor)) throw createCodevalancheStudioRequestError({}, studioT("studio.search.messagesFailed"))
    seen.add(cursor)
  }
  if (cursor) options.onLimited?.()
  return entries
}

type CodevalancheConversationBodySearchWorkspaceHits = Pick<WorkspaceConversationsForSearch, "workspace"> & {
  /** Conversation summaries used to resolve body-hit conversation ids. */
  conversations: Readonly<WorkspaceConversationsForSearch["conversations"]>
  /** Server body hits for this workspace from fetchWorkspaceConversationBodySearch. */
  hits: Readonly<WorkspaceSearchHits>
}

export type { CodevalancheConversationBodySearchWorkspaceHits }

/**
 * Pure merge of title-driven results (e.g. buildCrossWorkspaceSearchResults)
 * with server-side body hits. Conversations already present in titleResults
 * are kept as-is; body hits add every remaining conversation exactly once
 * (first hit per conversation wins, and hits arrive most-recent-first). Hits
 * whose conversation id cannot be resolved against the provided summaries are
 * dropped so deleted conversations never resurface.
 */
export function mergeConversationSearchResults(input: {
  titleResults: readonly CodevalancheConversationSearchResult[]
  bodyHitsByWorkspace: readonly CodevalancheConversationBodySearchWorkspaceHits[]
}): CodevalancheConversationSearchResult[] {
  const bodyHitsByWorkspace = input.bodyHitsByWorkspace.map(group => ({ ...group, hits: group.hits.filter(isReadableSearchHit) }))
  const ranked = bodyHitsByWorkspace.some(group => group.hits.some(hit => hit.relevance !== undefined))
  const results: CodevalancheConversationSearchResult[] = input.titleResults.map(result => ranked ? { ...result, relevance: 2 } : result)
  const seen = new Set(
    results.map((result) => buildConversationSearchReportKey(result.workspace.id, result.conversation.id)),
  )
  for (const { workspace, conversations, hits } of bodyHitsByWorkspace) {
    const conversationById = new Map(conversations.map((conversation) => [conversation.id, conversation]))
    for (const hit of hits) {
      const key = buildConversationSearchReportKey(workspace.id, hit.conversationId)
      if (seen.has(key)) continue
      const conversation = conversationById.get(hit.conversationId)
      if (!conversation) continue
      seen.add(key)
      const speaker = `${describeConversationSearchSpeaker(hit.role === "user", hit.promptOrigin)}: `
      const snippet = hit.snippet.replace(/\s+/g, " ").trim()
      const before = hit.snippet.slice(0, hit.snippetMatchStart).replace(/\s+/g, " ").trimStart()
      const match = hit.snippet.slice(hit.snippetMatchStart, hit.snippetMatchStart + hit.snippetMatchLength).replace(/\s+/g, " ")
      // Body hits carry the stored message ID. The transcript projects it into its entry namespace.
      results.push({
        conversation, workspace, matchedEntryId: `message:${hit.messageId}`,
        snippet: speaker + snippet,
        snippetMatchStart: speaker.length + before.length,
        snippetMatchLength: Math.min(match.length, Math.max(0, snippet.length - before.length)),
        ...(hit.relevance !== undefined ? { relevance: hit.relevance, matchedCreatedAt: hit.createdAt } : {}),
        ...readConversationSearchHitStep(hit),
      })
    }
  }
  return results.sort((left, right) => (right.relevance ?? 0) - (left.relevance ?? 0)
    || (right.matchedCreatedAt ?? right.conversation.updatedAt).localeCompare(left.matchedCreatedAt ?? left.conversation.updatedAt))
}

/** The texts a result is built from; a damaged hit is left out, the others stay. */
function isReadableSearchHit(hit: unknown): boolean {
  return isRecord(hit) && typeof hit.conversationId === "string" && typeof hit.messageId === "string"
    && typeof hit.snippet === "string" && typeof (hit.createdAt ?? "") === "string"
}

/** COR-S: a hit inside a folded step names its run and step; any other hit names none. */
function readConversationSearchHitStep(hit: WorkspaceSearchHits[number]): { matchedStep?: { runId: string; stepId: string } } {
  return hit.matchIn === "step" && typeof hit.runId === "string" && hit.runId && typeof hit.stepId === "string" && hit.stepId
    ? { matchedStep: { runId: hit.runId, stepId: hit.stepId } }
    : {}
}

export function sortConversationsByUpdatedAt(conversations: ReadonlyArray<CodevalancheWorkspaceConversationSummary>) {
  return [...conversations].sort((left, right) => {
    const leftTime = Date.parse(left.updatedAt)
    const rightTime = Date.parse(right.updatedAt)
    const safeLeftTime = Number.isFinite(leftTime) ? leftTime : 0
    const safeRightTime = Number.isFinite(rightTime) ? rightTime : 0
    return safeRightTime - safeLeftTime
  })
}

function isSearchableConversationEntry(entry: CodevalancheWorkspaceConversationEntry) {
  return entry.kind === "user" || entry.kind === "agent"
}

function formatConversationSearchSnippet(entry: CodevalancheWorkspaceConversationEntry) {
  return `${describeConversationSearchSpeaker(entry.kind === "user", entry.promptOrigin)}: ${truncateConversationSearchSnippet(entry.body)}`
}

/** #62: a turn Claude Code started by itself is named as the transcript names it, never "You". */
function describeConversationSearchSpeaker(isUser: boolean, promptOrigin: CodevalancheWorkspaceConversationSearchHit["promptOrigin"]): string {
  if (!isUser) return "AI"
  return describeCodevalancheStudioPromptOrigin("user", null, promptOrigin) ?? "You"
}

function truncateConversationSearchSnippet(value: string) {
  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= 96) return normalized
  return `${normalized.slice(0, 95).trim()}...`
}

export function buildStudioConversationHref(workspaceId: string, conversationId: string, messageId?: string | null) {
  const params = new URLSearchParams({
    workspaceId,
    conversationId,
  })
  if (messageId) params.set("messageId", messageId)
  return `/studio?${params.toString()}`
}

export function formatConversationUpdatedAt(value: string) {
  const timestamp = new Date(value).getTime()
  if (!Number.isFinite(timestamp)) return ""

  const diffMs = Math.max(0, Date.now() - timestamp)
  const minuteMs = 60 * 1000
  const hourMs = 60 * minuteMs
  const dayMs = 24 * hourMs
  const weekMs = 7 * dayMs

  // The short age in the interface language ("3w" in English, "3 săpt." in
  // Romanian, Arabic digits and units in Arabic): Intl's narrow unit, never
  // English letters glued to a number (18 Dec 2026).
  if (diffMs < hourMs) return formatShortAge(Math.max(1, Math.floor(diffMs / minuteMs)), "minute")
  if (diffMs < dayMs) return formatShortAge(Math.floor(diffMs / hourMs), "hour")
  if (diffMs < weekMs) return formatShortAge(Math.floor(diffMs / dayMs), "day")
  return formatShortAge(Math.floor(diffMs / weekMs), "week")
}

const shortAgeFormats = new Map<string, Intl.NumberFormat>()

function shortAgeLocale(): string {
  try {
    return readCodevalancheStudioFormattingLocale() || "en"
  } catch {
    return "en" // no snapshot yet
  }
}

function formatShortAge(value: number, unit: "minute" | "hour" | "day" | "week"): string {
  const locale = shortAgeLocale()
  const key = `${locale}/${unit}`
  let format = shortAgeFormats.get(key)
  if (!format) {
    try {
      format = new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" })
    } catch {
      format = new Intl.NumberFormat("en", { style: "unit", unit, unitDisplay: "narrow" })
    }
    shortAgeFormats.set(key, format)
  }
  return format.format(value)
}

// The conversation list's hover title. It used to pin "en-US", so the date read
// in English month order no matter which interface language was selected; the
// presentation now comes from the published localization snapshot.
export function formatConversationUpdatedAtTitle(value: string) {
  const timestamp = new Date(value).getTime()
  if (!Number.isFinite(timestamp)) return studioT("studio.conversation.updatedDateUnavailable")
  return studioT("studio.conversation.updatedTitle", { date: formatCodevalancheDate(new Date(value), getCodevalancheTimePresentation()) })
}
