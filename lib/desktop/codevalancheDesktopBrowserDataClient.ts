import { saveHistory, type HistoryWrite, removeDownloads, type DownloadRemoval, removeHistory, type HistoryEntryRemoval, downloadsListUrl, downloadsRoute, historyListUrl, historyRoute, type BrowserListQuery } from "../generated/contracts/workspace-routes/browser-requests.ts"
import { consentListing, consentRequest, recorded, refused } from "../generated/contracts/consent-views.ts"
/**
 * Renderer-side client for the browser data routes (history, downloads,
 * consent). Client-safe: no node imports, only the shared entry types.
 *
 * Every helper resolves rather than throws on a transport failure: the
 * browser chrome and the Settings page must keep working when the server is
 * restarting. A failed read is told apart from an empty list.
 */

import { z } from "zod"
import { browserReplies, DataRefusal, DataStatus, DownloadsList, downloadsLimit, HistoryList, HistoryProblem, HistorySaved } from "../generated/contracts/workspace-routes/browser-data.ts"
import { codevalancheHeldAsks } from "../client-runtime/codevalancheHeldAsks.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import type {
  CodevalancheDesktopBrowserDownloadEntry,
  CodevalancheDesktopBrowserHistoryEntry,
} from "./codevalancheDesktopBrowserDataStore.ts"
import type { CodevalancheDesktopBrowserHistoryOrigin } from "./codevalancheDesktopBrowserHistoryOrigin.ts"
import type {
  CodevalancheDesktopBrowserConsentDecision,
  CodevalancheDesktopBrowserConsentLateReason,
  CodevalancheDesktopBrowserConsentRequest,
} from "./codevalancheDesktopBrowserConsent.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

export const CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE = historyRoute
export const CODEVALANCHE_DESKTOP_BROWSER_DOWNLOADS_ROUTE = downloadsRoute
const CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/browser/consent")

type CodevalancheDesktopBrowserDataEntries<T> =
  | { readonly ok: true; readonly entries: T[] }
  | DataFailure

const fetchBrowserDataRead = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

type DataFailure = { readonly ok: false; readonly kind: "refused" | "unavailable" | "invalid" }
type ReplyStatus = (typeof browserReplies)[keyof typeof browserReplies]

function dataFailure(status: number, value: unknown, contract: ReplyStatus): DataFailure {
  if ([404, 405, 501, 503].includes(status)) return { ok: false, kind: "unavailable" }
  if (status === contract.invalid && "problems" in contract) {
    const problem = HistoryProblem.strict().safeParse(value).data
    if (problem && contract.problems.some(code => code === problem.error)) return { ok: false, kind: "refused" }
  }
  if ("failed" in contract && status === contract.failed && DataStatus.safeParse(value).data?.ok === false) return { ok: false, kind: "refused" }
  if (status === contract.invalid && DataRefusal.safeParse(value).data?.error === contract.error) return { ok: false, kind: "refused" }
  return { ok: false, kind: "invalid" }
}

const listSuccess = { error: z.never().optional(), issues: z.never().optional(), code: z.never().optional() }

async function readBrowserList<T extends { workspaceId: string }>(
  url: string,
  schema: z.ZodType<{ ok: true; entries: T[] }>,
  contract: ReplyStatus,
  input: BrowserListQuery,
  fetchImpl: typeof fetch = fetchBrowserDataRead,
): Promise<{ ok: true; entries: T[] } | DataFailure> {
  try {
    const response = await fetchImpl(url, { cache: "no-store" })
    const value: unknown = await response.json().catch(() => null)
    if (!response.ok || response.status !== contract.success) return dataFailure(response.status, value, contract)
    const result = schema.safeParse(value).data
    const scope = input.workspaceId?.trim()
    if (!result || (scope && result.entries.some(row => row.workspaceId !== scope))
      || (input.limit && input.limit > 0 && result.entries.length > input.limit)) {
      return { ok: false, kind: "invalid" }
    }
    return result
  } catch {
    return { ok: false, kind: "unavailable" }
  }
}

const historyList = HistoryList.extend(listSuccess)
// Compact drawer replies may omit detail fields. Use the same defaults as the native reader.
const downloadRow = DownloadsList.shape.entries.element
const downloadsList = DownloadsList.extend({
  ...listSuccess,
  entries: z.array(downloadRow.extend({
    origin: downloadRow.shape.origin.default(""),
    grantedBy: downloadRow.shape.grantedBy.default(""),
    bytes: downloadRow.shape.bytes.default(null),
    completedAt: downloadRow.shape.completedAt.default(null),
    error: downloadRow.shape.error.default(null),
  })).max(downloadsLimit),
})

// Older sidecars return a snapshot without a resume cursor. Only the held read requires it.
const consentRows = z.array(consentRequest.extend({ kind: z.enum(["open_website", "download"]) }))
const snapshot = consentListing.extend({
  ...({ ok: z.literal(true), requests: consentRows } satisfies Partial<Record<keyof typeof consentListing.shape, z.ZodType>>),
  error: z.never().optional(),
}).partial({ cursor: true })
const heldListing = snapshot.required({ cursor: true })

function withQuery(route: string, params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") continue
    search.set(key, String(value))
  }
  const query = search.toString()
  return query ? `${route}?${query}` : route
}

const consentRecorded = recorded.extend({ ok: z.literal(true), error: z.never().optional(), reason: z.never().optional() })
const consentRefused = refused.extend({ ok: z.literal(false), remembered: z.never().optional() })

const cleared = DataStatus.strict()
const saved = HistorySaved.strict()

async function readBrowserWrite(response: Response, contract: ReplyStatus): Promise<{ ok: true } | DataFailure> {
  const value: unknown = await response.json().catch(() => null)
  if (!response.ok || response.status !== contract.success) return dataFailure(response.status, value, contract)
  if (contract === browserReplies.saveHistory) {
    const reply = saved.safeParse(value).data
    if (!reply) return { ok: false, kind: "invalid" }
    if (!reply.persisted) return { ok: false, kind: "refused" }
  } else if (cleared.safeParse(value).data?.ok !== true) return { ok: false, kind: "invalid" }
  return { ok: true }
}

// Preserve the renderer's visit/remove/clear order before requests reach the
// store's per-file write queue. Different projects can still record in parallel;
// a global clear is a barrier across every earlier and later history mutation.
const historyMutationQueues = new Map<string, Promise<void>>()
let globalHistoryMutationBarrier: Promise<void> = Promise.resolve()

function serializeHistoryMutation<T>(workspaceId: string | null | undefined, operation: () => Promise<T>): Promise<T> {
  const scope = workspaceId?.trim() || null
  const dependencies = scope
    ? [globalHistoryMutationBarrier, historyMutationQueues.get(scope) ?? Promise.resolve()]
    : [globalHistoryMutationBarrier, ...historyMutationQueues.values()]
  const result = Promise.all(dependencies).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  if (scope) {
    historyMutationQueues.set(scope, settled)
    void settled.then(() => {
      if (historyMutationQueues.get(scope) === settled) historyMutationQueues.delete(scope)
    })
  } else {
    globalHistoryMutationBarrier = settled
  }
  return result
}

export function fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi(
  input: BrowserListQuery = {},
  fetchImpl?: typeof fetch,
): Promise<CodevalancheDesktopBrowserDataEntries<CodevalancheDesktopBrowserHistoryEntry>> {
  return readBrowserList(historyListUrl(input), historyList, browserReplies.history, input, fetchImpl)
}

/** `origin`: who opened the page this time; absent is the person (owner, 12 Oct 2026). */
export async function recordCodevalancheDesktopBrowserHistoryVisitViaApi(
  input: Omit<HistoryWrite, "origin" | "titleOnly"> & { origin?: CodevalancheDesktopBrowserHistoryOrigin },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return postHistoryMutation(input.workspaceId, input, fetchImpl)
}

/**
 * The title a page reported after its visit was recorded. It names the entry
 * already there and is never counted as a visit; an address with no entry
 * stays without one.
 */
export async function updateCodevalancheDesktopBrowserHistoryTitleViaApi(
  input: Pick<HistoryWrite, "workspaceId" | "url"> & { title: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return postHistoryMutation(input.workspaceId, { ...input, titleOnly: true }, fetchImpl)
}

function postHistoryMutation(workspaceId: string, body: HistoryWrite, fetchImpl: typeof fetch): Promise<boolean> {
  return serializeHistoryMutation(workspaceId, async () => {
    try {
      const response = await fetchImpl(...saveHistory(body))
      return (await readBrowserWrite(response, browserReplies.saveHistory)).ok
    } catch {
      return false
    }
  })
}

export async function removeCodevalancheDesktopBrowserHistoryEntryViaApi(
  input: HistoryEntryRemoval,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  // A missing address means clear the scope. A single-entry removal may never send that request.
  const { workspaceId, url } = input
  if (typeof url !== "string" || !url.trim()) return false
  return serializeHistoryMutation(workspaceId, async () => {
    try {
      const response = await fetchImpl(...removeHistory({ workspaceId, url }))
      return (await readBrowserWrite(response, browserReplies.removeHistory)).ok
    } catch {
      return false
    }
  })
}

export function fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi(
  input: BrowserListQuery = {},
  fetchImpl?: typeof fetch,
): Promise<CodevalancheDesktopBrowserDataEntries<CodevalancheDesktopBrowserDownloadEntry>> {
  return readBrowserList(downloadsListUrl(input), downloadsList, browserReplies.downloads, input, fetchImpl)
}

/** Clears history and the download list together: one "Clear browsing data" action, two files. */
export async function clearCodevalancheDesktopBrowserDataViaApi(
  input: DownloadRemoval = {},
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return serializeHistoryMutation(input.workspaceId, async () => {
    try {
      const [history, downloads] = await Promise.allSettled([
        fetchImpl(...removeHistory(input)),
        fetchImpl(...removeDownloads(input)),
      ])
      if (history.status !== "fulfilled" || downloads.status !== "fulfilled") return false
      const [historyCleared, downloadsCleared] = await Promise.all([
        readBrowserWrite(history.value, browserReplies.removeHistory),
        readBrowserWrite(downloads.value, browserReplies.removeDownloads),
      ])
      return historyCleared.ok && downloadsCleared.ok
    } catch {
      return false
    }
  })
}

/** Null when the list could not be read: that is not "nothing is asked". */
export async function fetchPendingCodevalancheDesktopBrowserConsentsViaApi(
  input: { workspaceId?: string | null } = {},
  fetchImpl: typeof fetch = fetchBrowserDataRead,
): Promise<CodevalancheDesktopBrowserConsentRequest[] | null> {
  try {
    const response = await fetchImpl(withQuery(CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE, input), { cache: "no-store" })
    if (response.status !== 200) return null
    return snapshot.safeParse(await response.json()).data?.requests ?? null
  } catch {
    return null
  }
}

/**
 * How long past the server's own hold the client keeps a held ask before it
 * gives it up: a socket that never answers must not stall the watch for good.
 */
const CODEVALANCHE_DESKTOP_BROWSER_CONSENT_HOLD_GRACE_MS = 5_000

/**
 * CU-W10 B04: one held ask for a project's pending questions. The server
 * answers at once when the list changed since `after` (or `after` is null),
 * otherwise when it changes or `waitMs` passes. Resolves with the list and the
 * cursor that names it; null when the ask failed, was refused, was let go
 * (`signal`), or came back without a cursor. Never throws.
 */
export async function waitForCodevalancheDesktopBrowserConsentChangeViaApi(
  input: { workspaceId: string; after: string | null; waitMs: number; signal?: AbortSignal },
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly requests: CodevalancheDesktopBrowserConsentRequest[]; readonly cursor: string } | null> {
  if (input.signal?.aborted) return null
  const held = new AbortController()
  const letGo = () => held.abort()
  input.signal?.addEventListener("abort", letGo, { once: true })
  const deadline = setTimeout(letGo, Math.max(0, input.waitMs) + CODEVALANCHE_DESKTOP_BROWSER_CONSENT_HOLD_GRACE_MS)
  try {
    const url = withQuery(CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE, {
      workspaceId: input.workspaceId,
      after: input.after,
      waitMs: Math.max(0, Math.trunc(input.waitMs)),
    })
    const response = await fetchImpl(url, { cache: "no-store", signal: held.signal })
    if (response.status !== 200) return null
    const payload = heldListing.safeParse(await response.json()).data
    if (!payload?.cursor) return null
    return { requests: payload.requests, cursor: payload.cursor }
  } catch {
    return null
  } finally {
    clearTimeout(deadline)
    input.signal?.removeEventListener("abort", letGo)
  }
}

/**
 * True when the answer reached the waiting tool. A late answer resolves to the
 * reason the server gave (#198: the question expired, its run ended, or it was
 * no longer waiting); any other failure resolves to false.
 */
export async function decideCodevalancheDesktopBrowserConsentViaApi(
  input: { requestId: string; decision: CodevalancheDesktopBrowserConsentDecision; saveDirectory?: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | Readonly<{ ok: false; reason: CodevalancheDesktopBrowserConsentLateReason | "not_remembered" }>> {
  try {
    const response = await codevalancheHeldAsks.urgent(() => fetchImpl(CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE, {
      method: "POST",
      priority: "high",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }))
    const body: unknown = await response.json()
    if (response.status === 200) return consentRecorded.safeParse(body).success
    const refusal = consentRefused.safeParse(body).data
    if (!refusal) return false
    if (response.status === 409 && refusal.error === "browser_consent_not_remembered") {
      return { ok: false, reason: "not_remembered" }
    }
    if (response.status !== 404 || refusal.error !== "unknown_request") return false
    const reason = refusal.reason
    return reason === "expired" || reason === "run_ended" || reason === "not_waiting" ? { ok: false, reason } : false
  } catch {
    return false
  }
}
