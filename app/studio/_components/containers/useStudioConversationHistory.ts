"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { readConversationSliceResponse } from "../../../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { isPermanentlyDeletedConversation } from "../boot/codevalancheStudioReadRecovery.ts"
import { STUDIO_CONTAINER_ERROR_CODE, StudioContainerError } from "./studioContainerErrors.ts"
import type { CodevalancheWorkspaceConversationSliceRevision } from "../../../../lib/codevalanche/workspace/workspaceConversationSliceTypes.ts"

import {
  nextStudioConversationHistoryRetryDelayMs,
  planStudioConversationHistoryPage,
  resolveStudioConversationHistoryState,
  STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES,
  type StudioConversationCompletedHistory,
  type StudioConversationHistoryStatus,
} from "./studioConversationResource.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
const isBrowserOffline = () => typeof navigator !== "undefined" && navigator.onLine === false

/**
 * READING OLDER HISTORY, ONE PAGE AT A TIME, WHEN THE READER ASKS (review
 * finding 3; owner decision 9 Oct 2026).
 *
 * WHAT THIS REPLACED, TWICE. The shell first followed its first page with
 * `limit: page.total` — the ENTIRE thread in one request — and swallowed the
 * failure in an empty `() => {}`. Review finding 3 turned that into one bounded
 * page per request with a visible `incomplete` state; but the pages still
 * followed one another ON THEIR OWN: every merged page grew `entriesShown`,
 * which re-ran the effect for the next one, until the thread was whole. Opening
 * a 10 000-entry conversation cost 84 reads and all 10 000 entries in memory
 * before anybody had scrolled.
 *
 * NOW: nothing is read until the reader asks. `requestOlder` is called by the
 * transcript's scroll owner when the reader climbs to the start of what is on
 * screen; it reads exactly ONE page, and a second call while that page is out
 * is the same request, not another one. `requestWhole` is the explicit reach of
 * a reader who needs everything at once (select-all, find): one read of all
 * older entries, bounded by `STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES`.
 * A page that lands answers the ask; it does not ask for the next one.
 *
 * Unchanged: a failure is a state the reader can see (`incomplete`) and a button
 * they can press, with a bounded automatic backoff behind it; one ticket plus
 * one `AbortController` per request, so a page in flight is abandoned the moment
 * the reader changes conversation or the workspace unmounts, and a late answer
 * can never publish into the thread that replaced it; and the hook owns the
 * REQUEST, never the payload — what lands is handed to `onPage`, and the caller
 * merges it (`mergeStudioConversationHistoryPage`) and remembers it.
 */
type StudioConversationHistoryPageAnswer =
  Pick<StudioConversationCompletedHistory, "workspaceId" | "conversationId" | "slice"> & {
    /** An older response can omit the revision. The history hook reports an empty string then. */
    revision: CodevalancheWorkspaceConversationSliceRevision | ""
    /** Omitted when a compatible server did not report the authority for this page. */
    damaged?: boolean
    windowAuthority?: "current" | "moved" | "superseded"
  }

export type { StudioConversationHistoryPageAnswer }

export type StudioConversationHistoryLoad = {
  status: StudioConversationHistoryStatus
  /** Entries older than what is on screen that the thread is known to have. */
  olderRemaining: number
  /** The manual affordance behind the transcript's "show earlier" control. */
  retry: () => void
  /** The reader reached the start of what is on screen: read the next older page. */
  requestOlder: () => void
  /** The reader needs the whole thread (select-all, find): read everything older in one request. */
  requestWhole: () => void
}

/** What the reader asked for in one conversation; answered when its page lands. */
type HistoryAsk = { conversationKey: string; scope: "page" | "whole"; serial: number }

export function useStudioConversationHistory(input: {
  workspaceId: string | null
  conversationId: string | null
  entriesShown: number
  entryTotal: number | null
  /**
   * The oldest entry on screen. It travels with the request so the server ends
   * the page immediately before it: a thread that appends during a live run,
   * regenerates a turn or compacts older entries between two pages cannot make
   * the next page skip entries the reader never saw, which an offset alone
   * cannot promise.
   */
  oldestEntryId?: string | null
  oldestEntryCreatedAt?: string | null
  /** The revision the entries on screen came from, so a move can be reported. */
  revision?: string | null
  onPage: (answer: StudioConversationHistoryPageAnswer) => void
  pageSize?: number
  /** Tests and the dev harness only; the browser's own `fetch` otherwise. */
  fetchImpl?: typeof fetch
}): StudioConversationHistoryLoad {
  const {
    workspaceId,
    conversationId,
    entriesShown,
    entryTotal,
    oldestEntryId,
    oldestEntryCreatedAt,
    revision,
    pageSize,
    fetchImpl,
  } = input
  const conversationKey = workspaceId && conversationId ? `${workspaceId}::${conversationId}` : null
  const [ask, setAsk] = useState<HistoryAsk | null>(null)
  // The failure belongs to the thread it happened in, so a switch never shows
  // the previous thread's `incomplete` for the render before the reset lands.
  const [failedFor, setFailedFor] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  // Consecutive failures live in a ref: counting them must not itself re-run the
  // effect, or the backoff would be skipped by the very state that measures it.
  const failuresRef = useRef(0)
  const ticketRef = useRef(0)
  const serialRef = useRef(0)
  const onPageRef = useRef(input.onPage)
  onPageRef.current = input.onPage
  // What the page plan reads. Kept current WITHOUT being a reason to re-issue the
  // page in flight: a live run growing the newest end while the reader's page is
  // out must not cancel it and ask again.
  const latestRef = useRef({ entriesShown, entryTotal, oldestEntryCreatedAt, revision })
  latestRef.current = { entriesShown, entryTotal, oldestEntryCreatedAt, revision }

  // A different thread starts from a clean slate, with nothing asked for: an ask
  // left over from A must not fire when the reader comes back to A, and A's old
  // failure is not news when they do — their next climb asks again.
  useEffect(() => {
    failuresRef.current = 0
    setAsk(null)
    setFailedFor(null)
  }, [workspaceId, conversationId])

  const activeAsk = ask && ask.conversationKey === conversationKey ? ask : null
  const activeAskKey = activeAsk ? `${activeAsk.conversationKey}|${activeAsk.scope}|${activeAsk.serial}` : null
  const failed = failedFor !== null && failedFor === conversationKey

  useEffect(() => {
    if (!activeAsk || !workspaceId || !conversationId || !conversationKey) return
    const latest = latestRef.current
    const plan = planStudioConversationHistoryPage({
      workspaceId,
      conversationId,
      entriesShown: latest.entriesShown,
      entryTotal: latest.entryTotal,
      pageSize: activeAsk.scope === "whole" ? STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES : pageSize,
      // The oldest entry is a dependency on purpose: if the payload under the
      // page is replaced while it is out, the page is re-cut from the new edge.
      oldestEntryId,
      oldestEntryCreatedAt: latest.oldestEntryCreatedAt,
      revision: latest.revision,
    })
    if (!plan) {
      // Nothing older: the ask is answered by the thread already being whole.
      setAsk(null)
      return
    }
    const ticket = (ticketRef.current += 1)
    const controller = new AbortController()
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let waitingForNetwork = false
    let permanentlyDeleted = false
    const retryOnReconnect = () => {
      if (!waitingForNetwork || controller.signal.aborted || isBrowserOffline()) return
      waitingForNetwork = false
      failuresRef.current = 0
      setFailedFor(null)
      setRetryNonce((value) => value + 1)
    }
    if (typeof window !== "undefined") window.addEventListener?.("online", retryOnReconnect)
    const read = fetchImpl ?? ((...args: Parameters<typeof fetch>) => requestRouteWithin(...args))
    void Promise.resolve()
      .then(() => read(plan.url, { signal: controller.signal, cache: "no-store" }))
      .then(async (response) => {
        const raw: unknown = await response.json().catch(() => null)
        const result = readConversationSliceResponse(response.ok, raw, { workspaceId, conversationId }, true, response.status)
        if (!result) {
          const fault = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null
          const code = fault && "code" in fault ? fault.code : undefined
          const error = fault && "error" in fault ? fault.error : undefined
          permanentlyDeleted = isPermanentlyDeletedConversation(response.status, code)
          throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.conversationHistoryReadFailed, typeof error === "string" ? error : studioT("studio.conversation.restUnreadable"))
        }
        return result
      })
      .then((result) => {
        // A page that belongs to a thread the reader has already left is dropped,
        // never published.
        if (controller.signal.aborted || ticket !== ticketRef.current) return
        failuresRef.current = 0
        setFailedFor(null)
        // The ask is answered BEFORE the page is handed over, in the same batch:
        // the merge moves the oldest entry, and an ask still open at that moment
        // would read the next page by itself — the walk this hook exists to stop.
        setAsk((current) => (current?.serial === activeAsk.serial ? null : current))
        const answeredRevision = typeof result.revision === "string" ? result.revision : ""
        const displayed = latestRef.current
        const page = result.page
        let windowAuthority: StudioConversationHistoryPageAnswer["windowAuthority"]
        if (answeredRevision && typeof page?.total === "number" && Number.isSafeInteger(page.total)
          && page.total >= 0 && typeof page.revisionChanged === "boolean") {
          if (answeredRevision === displayed.revision && page.total === displayed.entryTotal) {
            windowAuthority = "current"
          } else if (answeredRevision === latest.revision && page.total === latest.entryTotal) {
            // A different revision can change the transcript without changing its total.
            windowAuthority = "superseded"
          } else if (page.revisionChanged || page.total !== latest.entryTotal) {
            windowAuthority = "moved"
          }
        }
        onPageRef.current({
          workspaceId,
          conversationId,
          slice: result.slice,
          ...(result.damaged ? { damaged: true } : {}),
          revision: answeredRevision,
          ...(windowAuthority ? { windowAuthority } : {}),
        })
      }, () => {
        // An abandoned request is not a failure of this thread's history.
        if (controller.signal.aborted) return
        if (ticket !== ticketRef.current) return
        failuresRef.current += 1
        setFailedFor(conversationKey)
        if (permanentlyDeleted) return
        if (isBrowserOffline()) {
          waitingForNetwork = true
          return
        }
        const delay = nextStudioConversationHistoryRetryDelayMs(failuresRef.current)
        // Backoff spent: the state stays `incomplete` and the manual retry is the
        // way forward. Retrying forever is not one.
        if (delay === null) return
        retryTimer = setTimeout(() => {
          retryTimer = null
          if (isBrowserOffline()) {
            waitingForNetwork = true
            return
          }
          setRetryNonce((value) => value + 1)
        }, delay)
      })
    return () => {
      ticketRef.current += 1
      controller.abort()
      if (typeof window !== "undefined") window.removeEventListener?.("online", retryOnReconnect)
      if (retryTimer) clearTimeout(retryTimer)
    }
    // `activeAsk` is read through `activeAskKey`, which names it exactly.
  }, [activeAskKey, retryNonce, workspaceId, conversationId, conversationKey, oldestEntryId, pageSize, fetchImpl])

  const hasOlder = useCallback(() => {
    const latest = latestRef.current
    return typeof latest.entryTotal === "number" && latest.entryTotal > latest.entriesShown
  }, [])

  const requestOlder = useCallback(() => {
    if (!conversationKey || !hasOlder()) return
    const serial = (serialRef.current += 1)
    // One page in flight per thread. A page that failed is still the open ask:
    // scrolling again does not hammer a sidecar that just refused, the retry
    // (automatic, bounded, or the reader's button) is the way forward.
    setAsk((current) => (current && current.conversationKey === conversationKey
      ? current
      : { conversationKey, scope: "page", serial }))
  }, [conversationKey, hasOlder])

  const requestWhole = useCallback(() => {
    if (!conversationKey || !hasOlder()) return
    const serial = (serialRef.current += 1)
    // Supersedes a page in flight: the page is aborted and its interval is part
    // of the one read that replaces it.
    setAsk((current) => (current && current.conversationKey === conversationKey && current.scope === "whole"
      ? current
      : { conversationKey, scope: "whole", serial }))
    failuresRef.current = 0
    setFailedFor(null)
  }, [conversationKey, hasOlder])

  const retry = useCallback(() => {
    if (!conversationKey) return
    // An explicit ask starts the backoff over: the reader has new information
    // (they pressed it), which the automatic schedule does not.
    failuresRef.current = 0
    setFailedFor(null)
    const serial = (serialRef.current += 1)
    setAsk((current) => (current && current.conversationKey === conversationKey
      ? current
      : { conversationKey, scope: "page", serial }))
    setRetryNonce((value) => value + 1)
  }, [conversationKey])

  const state = resolveStudioConversationHistoryState({
    entriesShown,
    entryTotal,
    failed,
    loading: Boolean(activeAsk) && !failed,
  })
  return { status: state.status, olderRemaining: state.olderRemaining, retry, requestOlder, requestWhole }
}
