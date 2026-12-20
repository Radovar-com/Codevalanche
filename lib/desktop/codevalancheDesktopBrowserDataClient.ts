/**
 * Renderer-side client for the browser data routes (history, downloads,
 * consent). Client-safe: no node imports, only the shared entry types.
 *
 * Every helper resolves rather than throws on a transport failure: the
 * browser chrome and the Settings page must keep working when the server is
 * restarting. Settings reads retain an explicit failure outcome; legacy
 * browser chrome callers still receive an empty list on failure.
 */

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

export const CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/browser/history")
export const CODEVALANCHE_DESKTOP_BROWSER_DOWNLOADS_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/browser/downloads")
const CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/browser/consent")

export type CodevalancheDesktopBrowserDataReadOutcome<T> =
  | { readonly ok: true; readonly entries: T[] }
  | { readonly ok: false }

const fetchBrowserDataRead = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

async function readBrowserDataList<T>(url: string, fetchImpl: typeof fetch = fetchBrowserDataRead): Promise<CodevalancheDesktopBrowserDataReadOutcome<T>> {
  try {
    const response = await fetchImpl(url, { cache: "no-store" })
    if (!response.ok) return { ok: false }
    const payload = await readJson<{ ok: unknown; entries: T[] }>(response)
    return payload?.ok === true && Array.isArray(payload.entries)
      ? { ok: true, entries: [...payload.entries] }
      : { ok: false }
  } catch {
    return { ok: false }
  }
}

type CodevalancheDesktopBrowserConsentApiResponse = {
  readonly ok: boolean
  readonly requests: readonly CodevalancheDesktopBrowserConsentRequest[]
  /** CU-W10 B04: names the list this answer carries; a held ask brings it back as `after`. */
  readonly cursor?: string
  readonly error?: string
}

function withQuery(route: string, params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") continue
    search.set(key, String(value))
  }
  const query = search.toString()
  return query ? `${route}?${query}` : route
}

async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T
  } catch {
    return null
  }
}

async function readMutationAcknowledgment(response: Response, requirePersisted = false): Promise<boolean> {
  if (!response.ok) return false
  const payload = await readJson<Record<string, unknown>>(response)
  return Boolean(payload && typeof payload === "object" && !Array.isArray(payload)
    && payload.ok === true && (!requirePersisted || payload.persisted === true))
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

export async function fetchCodevalancheDesktopBrowserHistoryViaApi(
  input: { workspaceId?: string | null; limit?: number } = {},
  fetchImpl?: typeof fetch,
): Promise<CodevalancheDesktopBrowserHistoryEntry[]> {
  const outcome = await fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi(input, fetchImpl)
  return outcome.ok ? outcome.entries : []
}

export function fetchCodevalancheDesktopBrowserHistoryOutcomeViaApi(
  input: { workspaceId?: string | null; limit?: number } = {},
  fetchImpl?: typeof fetch,
): Promise<CodevalancheDesktopBrowserDataReadOutcome<CodevalancheDesktopBrowserHistoryEntry>> {
  return readBrowserDataList(withQuery(CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE, input), fetchImpl)
}

/** `origin`: who opened the page this time; absent is the person (owner, 12 Oct 2026). */
export async function recordCodevalancheDesktopBrowserHistoryVisitViaApi(
  input: { workspaceId: string; url: string; title?: string | null; origin?: CodevalancheDesktopBrowserHistoryOrigin },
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
  input: { workspaceId: string; url: string; title: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return postHistoryMutation(input.workspaceId, { ...input, titleOnly: true }, fetchImpl)
}

function postHistoryMutation(workspaceId: string, body: Record<string, unknown>, fetchImpl: typeof fetch): Promise<boolean> {
  return serializeHistoryMutation(workspaceId, async () => {
    try {
      const response = await fetchImpl(CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      return await readMutationAcknowledgment(response, true)
    } catch {
      return false
    }
  })
}

export async function removeCodevalancheDesktopBrowserHistoryEntryViaApi(
  input: { workspaceId?: string | null; url: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return serializeHistoryMutation(input.workspaceId, async () => {
    try {
      const response = await fetchImpl(withQuery(CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE, input), { method: "DELETE" })
      return await readMutationAcknowledgment(response)
    } catch {
      return false
    }
  })
}

export async function fetchCodevalancheDesktopBrowserDownloadsViaApi(
  input: { workspaceId?: string | null; limit?: number } = {},
  fetchImpl?: typeof fetch,
): Promise<CodevalancheDesktopBrowserDownloadEntry[]> {
  const outcome = await fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi(input, fetchImpl)
  return outcome.ok ? outcome.entries : []
}

export function fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi(
  input: { workspaceId?: string | null; limit?: number } = {},
  fetchImpl?: typeof fetch,
): Promise<CodevalancheDesktopBrowserDataReadOutcome<CodevalancheDesktopBrowserDownloadEntry>> {
  return readBrowserDataList(withQuery(CODEVALANCHE_DESKTOP_BROWSER_DOWNLOADS_ROUTE, input), fetchImpl)
}

/** Clears history and the download list together: one "Clear browsing data" action, two files. */
export async function clearCodevalancheDesktopBrowserDataViaApi(
  input: { workspaceId?: string | null } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  return serializeHistoryMutation(input.workspaceId, async () => {
    try {
      const [history, downloads] = await Promise.allSettled([
        fetchImpl(withQuery(CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE, input), { method: "DELETE" }),
        fetchImpl(withQuery(CODEVALANCHE_DESKTOP_BROWSER_DOWNLOADS_ROUTE, input), { method: "DELETE" }),
      ])
      if (history.status !== "fulfilled" || downloads.status !== "fulfilled") return false
      const [historyCleared, downloadsCleared] = await Promise.all([
        readMutationAcknowledgment(history.value),
        readMutationAcknowledgment(downloads.value),
      ])
      return historyCleared && downloadsCleared
    } catch {
      return false
    }
  })
}

export async function fetchPendingCodevalancheDesktopBrowserConsentsViaApi(
  input: { workspaceId?: string | null } = {},
  fetchImpl: typeof fetch = fetchBrowserDataRead,
): Promise<CodevalancheDesktopBrowserConsentRequest[]> {
  try {
    const response = await fetchImpl(withQuery(CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE, input), { cache: "no-store" })
    if (!response.ok) return []
    const payload = await readJson<CodevalancheDesktopBrowserConsentApiResponse>(response)
    return payload?.ok && Array.isArray(payload.requests) ? [...payload.requests] : []
  } catch {
    return []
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
    if (!response.ok) return null
    const payload = await readJson<CodevalancheDesktopBrowserConsentApiResponse>(response)
    if (payload?.ok !== true || !Array.isArray(payload.requests)) return null
    if (typeof payload.cursor !== "string" || !payload.cursor) return null
    return { requests: [...payload.requests], cursor: payload.cursor }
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
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_BROWSER_CONSENT_ROUTE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
    if (response.ok) return true
    const refusal = await readJson<{ reason?: unknown; error?: unknown }>(response)
    // "Always allow" that could not be stored is refused before anything is allowed (browser-consent, 409).
    if (refusal?.error === "browser_consent_not_remembered") return { ok: false, reason: "not_remembered" }
    const reason = refusal?.reason
    return reason === "expired" || reason === "run_ended" || reason === "not_waiting" ? { ok: false, reason } : false
  } catch {
    return false
  }
}
