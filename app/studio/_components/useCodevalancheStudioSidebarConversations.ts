"use client"

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { observeConversationChangesAcrossWindows } from "./codevalancheConversationChanges.ts"

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { readSidebarConversations } from "../../../lib/codevalanche/workspace/readSidebarConversations.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { runCodevalancheStudioBackgroundRead } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

type ReadOwner = { controller: AbortController; generation: number; refresh: boolean }

/**
 * How long one page of a project's list may take before the sidebar stops
 * waiting for it (8 Nov 2026, "stări implicite" item 1).
 *
 * WHY. A read that never answered kept its project's rows as skeletons for the
 * rest of the session: the status stayed "loading" with no way out but a
 * restart, and because background reads share two slots, one hung read also
 * held back every other project's list. After this bound the read FAILS like
 * any other failed read: the section says the list could not load and offers
 * Retry, which the sidebar already had for a refused read.
 */
export const CODEVALANCHE_STUDIO_SIDEBAR_CONVERSATIONS_PAGE_TIMEOUT_MS = 20_000

type SidebarConversationsFetch = (url: string, init: { signal: AbortSignal }) => Promise<Pick<Response, "ok" | "json"> & Partial<Pick<Response, "status">>>

/** One page of a project's list, bounded in time; a timeout fails as "could not load", never hangs. */
export async function fetchCodevalancheStudioSidebarConversationsPage(input: {
  readonly workspaceId: string
  readonly fetch: SidebarConversationsFetch
  readonly url: string
  /** The read's own signal: a cancelled read is still a cancellation, not a failure. */
  readonly signal: AbortSignal
  readonly timeoutMs?: number
}): Promise<SidebarConversationsPagePayload> {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? CODEVALANCHE_STUDIO_SIDEBAR_CONVERSATIONS_PAGE_TIMEOUT_MS)
  const signal = AbortSignal.any([input.signal, timeout])
  let response: Pick<Response, "ok" | "json"> & Partial<Pick<Response, "status">>
  let payload: unknown
  try {
    response = await input.fetch(input.url, { signal })
    payload = await response.json().catch((error: unknown) => {
      if (signal.aborted) throw error
      return {}
    })
  } catch (error) {
    if (input.signal.aborted) throw error
    const failure = !timeout.aborted && error instanceof Error ? error
      : new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.sidebarLoadChatsFailed, studioT("studio.sidebar.loadChatsFailed"))
    throw Object.assign(failure, { listFailure: "unavailable" })
  }
  const page = readSidebarConversations(payload, input.workspaceId, response)
  if (!page.ok) {
    throw Object.assign(createCodevalancheStudioRequestError(payload, studioT("studio.sidebar.loadChatsFailed")),
      { listFailure: page.kind })
  }
  return page
}
type Status = "idle" | "loading" | "ready" | "error"

/**
 * How long one project's list may be reused by a LATER mount.
 *
 * WHY A MODULE-SCOPE CACHE AT ALL. The `loaded` set below already settles this
 * hook into one read per project per session — but it lives in a `useRef`, so
 * it is one read per project per MOUNT, and the shell renders this sidebar from
 * two mutually exclusive branches: the start rail while no project is open
 * (`CodevalancheStudioShell.tsx`, the `!selectedWorkspace` return) and the main
 * column once one is. Moving between them is a full remount, so a boot that
 * came up on the start screen and then opened a project asked every project for
 * its conversations twice — 2N requests for N projects, before the user has
 * done anything. Promoting the answer to module scope, the way
 * `useCodevalancheRunningWork.ts` promotes its poller, makes the second pass
 * free.
 *
 * WHY A MINUTE. Inside one mount the list is held for the whole session with no
 * bound at all, so any finite bound across mounts is the tighter promise. A
 * minute covers the boot transition and ordinary navigation while keeping a
 * list another window changed from surviving longer than that. The mutations
 * this window makes drop it outright — see
 * `forgetCodevalancheStudioSidebarConversations`.
 */
const SIDEBAR_CONVERSATIONS_CACHE_TTL_MS = 60_000

/** `workspaceId` -> the last COMPLETE list that project answered with. */
const sidebarConversationsCache = new Map<string, {
  readAtMs: number
  conversations: CodevalancheWorkspaceConversationSummary[]
}>()

/**
 * Forget every remembered list.
 *
 * For the mutations that change what a project would answer — a new individual
 * task, an unarchive, an archived-conversation delete. The mount that calls
 * this keeps its own `loaded` set and re-reads nothing now, exactly as before;
 * what goes is the copy a later mount would have been seeded from.
 */
export function forgetCodevalancheStudioSidebarConversations(): void {
  sidebarConversationsCache.clear()
}

/**
 * W7-HISTORY: a project with thousands of conversations is read in pages.
 *
 * The first page (the newest rows) is handed to `onFirstPage` so the sidebar
 * paints, and releases its boot hold, without waiting for the whole history;
 * then the COMPLETE list is read in ONE unpaged request and is what resolves.
 *
 * Why not walk the cursor to the end: the history is one ledger file, so every
 * request (a page or the whole list) reads and sorts all of it on the server.
 * Walking 5000 rows in pages of 1000 was six full reads at boot instead of one
 * (review W7-HISTORY R2); first page + whole list is two, and the second is a
 * single snapshot, so the result is never a mix of two moments (a delete plus
 * a create between pages, or a row edited after it was read: review R4).
 *
 * A server that does not page (an older sidecar, or paging switched off by the
 * signed remote kill switch) answers the whole list at once and that answer is
 * used as is; so does a project whose whole list fits in the first page.
 */
const SIDEBAR_CONVERSATIONS_FIRST_PAGE_LIMIT = 200

type SidebarConversationsPagePayload = Extract<ReturnType<typeof readSidebarConversations>, { ok: true }>

async function readCodevalancheStudioConversationListInPages(input: {
  /**
   * One request; throws for a refused answer, returns the parsed payload
   * otherwise. `pageQuery` is appended to the list's own query: "" asks for
   * the whole list, `&limit=…[&cursor=…]` for one page.
   */
  fetchPage: (pageQuery: string) => Promise<SidebarConversationsPagePayload>
  onFirstPage?: (conversations: CodevalancheWorkspaceConversationSummary[]) => void
  signal?: AbortSignal
}): Promise<CodevalancheWorkspaceConversationSummary[]> {
  const first = await input.fetchPage(`&limit=${SIDEBAR_CONVERSATIONS_FIRST_PAGE_LIMIT}`)
  input.signal?.throwIfAborted()
  if (!first.nextCursor && !first.incomplete) return first.conversations
  if (first.conversations.length) input.onFirstPage?.(first.conversations)
  input.signal?.throwIfAborted()
  if (first.nextCursor) {
    const full = await input.fetchPage("")
    input.signal?.throwIfAborted()
    if (!full.incomplete && !full.nextCursor) return full.conversations
    if (full.conversations.length) input.onFirstPage?.(full.conversations)
  }
  throw Object.assign(new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.sidebarLoadChatsFailed, studioT("studio.sidebar.loadChatsFailed")),
    { listFailure: "invalid" })
}

/** Each workspace owns its transport through body settlement, including abort. */
export function useCodevalancheStudioSidebarConversations(
  workspaceIds: readonly string[],
  navigation?: { workspaceId: string; conversations: CodevalancheWorkspaceConversationSummary[] },
) {
  const [organizerConversations, setOrganizerConversations] = useState<Record<string, CodevalancheWorkspaceConversationSummary[]>>({})
  const [organizerConversationsStatus, setStatus] = useState<Status>("idle")
  const [organizerConversationsError, setError] = useState<string | null>(null)
  const scopeKey = JSON.stringify([...new Set(workspaceIds)].sort())
  const stateRef = useRef({
    mounted: false,
    generation: 0,
    scope: new Set<string>(),
    loaded: new Set<string>(),
    inFlight: new Map<string, ReadOwner>(),
    // W7-HISTORY: in flight, but its first page is already on screen.
    partial: new Set<string>(),
    errors: new Map<string, string>(),
    retryOnReconnect: new Set<string>(),
  })

  const publishStatus = useCallback(() => {
    const state = stateRef.current
    if (!state.mounted) return
    const error = state.errors.values().next().value ?? null
    setError(error)
    const pending = [...state.inFlight.keys()].some(workspaceId => !state.partial.has(workspaceId))
    setStatus(current => error ? "error" : pending
      ? current === "ready" ? "ready" : "loading"
      : "ready")
  }, [])

  const loadWorkspaceConversations = useCallback(function load(
    ids: readonly string[], options: { force?: boolean } = {},
  ) {
    const state = stateRef.current
    if (!state.mounted) return
    for (const workspaceId of new Set(ids)) {
      if (!state.scope.has(workspaceId)) continue
      if (!options.force && state.loaded.has(workspaceId)) continue
      // A forced read is the caller saying the remembered list is wrong. Drop
      // it before the request goes out, so an abort mid-flight cannot leave the
      // next mount seeded from the copy this read was sent to replace.
      if (options.force) sidebarConversationsCache.delete(workspaceId)
      const previous = state.inFlight.get(workspaceId)
      if (previous) {
        if (options.force || previous.controller.signal.aborted) {
          previous.refresh = true
          previous.controller.abort()
          state.loaded.delete(workspaceId)
        }
        continue
      }
      state.errors.delete(workspaceId)
      state.retryOnReconnect.delete(workspaceId)
      const owner: ReadOwner = { controller: new AbortController(), generation: state.generation, refresh: false }
      state.inFlight.set(workspaceId, owner)
      state.partial.delete(workspaceId)
      const current = () => state.mounted && state.generation === owner.generation
        && state.scope.has(workspaceId) && !owner.controller.signal.aborted
        && state.inFlight.get(workspaceId) === owner
      let preview: CodevalancheWorkspaceConversationSummary[] | undefined
      void runCodevalancheStudioBackgroundRead(() => readCodevalancheStudioConversationListInPages({
        signal: owner.controller.signal,
        fetchPage: (pageQuery) => fetchCodevalancheStudioSidebarConversationsPage({
          workspaceId,
          fetch: (url, init) => requestRouteWithin(url, init),
          url: `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", workspaceId)}?archived=include${pageQuery}`,
          signal: owner.controller.signal,
        }),
        // The newest rows paint now; a list already on screen (a forced
        // re-read) is not shrunk to one page while the rest arrives.
        onFirstPage: (conversations) => {
          if (!current()) return
          state.partial.add(workspaceId)
          const prior = preview
          preview = conversations
          setOrganizerConversations(previous => workspaceId in previous && previous[workspaceId] !== prior
            ? previous : { ...previous, [workspaceId]: conversations })
          publishStatus()
        },
      }), owner.controller.signal).then(conversations => {
        if (!current()) return
        state.loaded.add(workspaceId)
        sidebarConversationsCache.set(workspaceId, { readAtMs: Date.now(), conversations })
        setOrganizerConversations(previous => ({ ...previous, [workspaceId]: conversations }))
      }, error => {
        if (!current()) return
        state.errors.set(workspaceId, error instanceof Error ? error.message : studioT("studio.sidebar.loadChatsFailed"))
        if (typeof navigator !== "undefined" && navigator.onLine === false) state.retryOnReconnect.add(workspaceId)
      }).finally(() => {
        // A sibling failure cannot release this owner. An obsolete owner cannot
        // delete its replacement, nor publish into a remounted generation.
        if (state.inFlight.get(workspaceId) !== owner) return
        state.inFlight.delete(workspaceId)
        state.partial.delete(workspaceId)
        if (owner.refresh && state.mounted && state.scope.has(workspaceId)) load([workspaceId], { force: true })
        publishStatus()
      })
    }
    publishStatus()
  }, [publishStatus])

  useEffect(() => {
    const state = stateRef.current
    state.mounted = true
    return () => {
      state.mounted = false
      state.generation += 1
      state.retryOnReconnect.clear()
      for (const owner of state.inFlight.values()) {
        owner.refresh = false
        owner.controller.abort()
      }
    }
  }, [])

  useEffect(() => {
    const state = stateRef.current
    const scope = new Set<string>(JSON.parse(scopeKey))
    state.scope = scope
    for (const [workspaceId, owner] of state.inFlight) {
      if (!scope.has(workspaceId)) {
        owner.refresh = false
        owner.controller.abort()
      }
    }
    for (const workspaceId of state.loaded) if (!scope.has(workspaceId)) state.loaded.delete(workspaceId)
    for (const workspaceId of state.errors.keys()) if (!scope.has(workspaceId)) state.errors.delete(workspaceId)
    for (const workspaceId of state.retryOnReconnect) if (!scope.has(workspaceId)) state.retryOnReconnect.delete(workspaceId)
    // Seeding runs HERE, not in the mount effect: the scope is what says which
    // projects this mount is allowed to hold, and the sidebar's own load
    // effects are registered after this one, so a project seeded here is
    // already `loaded` by the time they ask for it and no request goes out.
    const seeded: Record<string, CodevalancheWorkspaceConversationSummary[]> = {}
    const staleBefore = Date.now() - SIDEBAR_CONVERSATIONS_CACHE_TTL_MS
    for (const workspaceId of scope) {
      if (state.loaded.has(workspaceId) || state.inFlight.has(workspaceId)) continue
      const remembered = sidebarConversationsCache.get(workspaceId)
      if (!remembered) continue
      if (remembered.readAtMs <= staleBefore) {
        sidebarConversationsCache.delete(workspaceId)
        continue
      }
      state.loaded.add(workspaceId)
      seeded[workspaceId] = remembered.conversations
    }
    setOrganizerConversations(previous => ({
      ...seeded,
      // What this mount already holds is at least as fresh as what it was
      // seeded from, so it wins.
      ...Object.fromEntries(Object.entries(previous).filter(([id]) => scope.has(id))),
    }))
  }, [scopeKey])

  // Foreground navigation can supply fresher data while a secondary read waits.
  const adoptWorkspaceConversations = useCallback((
    workspaceId: string,
    conversations: CodevalancheWorkspaceConversationSummary[],
    source: "complete" | "navigation" = "complete",
  ) => {
    const state = stateRef.current
    if (!state.mounted || !state.scope.has(workspaceId)) return
    const owner = state.inFlight.get(workspaceId)
    if (owner) {
      // Navigation props contain active rows plus the selected archived row,
      // not necessarily the complete archive. Preserve an outstanding full
      // refresh, but give it a new owner only after the old body has settled.
      owner.refresh = source === "navigation"
      owner.controller.abort()
    }
    if (source === "complete") {
      state.loaded.add(workspaceId)
      state.retryOnReconnect.delete(workspaceId)
    }
    // Navigation props are active rows plus the selected archived one, not the
    // whole archive, so they are not a list a later mount may be seeded from.
    if (source === "complete") sidebarConversationsCache.set(workspaceId, { readAtMs: Date.now(), conversations })
    else sidebarConversationsCache.delete(workspaceId)
    state.errors.delete(workspaceId)
    setOrganizerConversations(previous => {
      const incomingIds = new Set(conversations.map(conversation => conversation.id))
      const keptArchived = source === "navigation"
        ? (previous[workspaceId] || []).filter(conversation => conversation.archived && !incomingIds.has(conversation.id))
        : []
      return { ...previous, [workspaceId]: [...conversations, ...keptArchived] }
    })
    if (source === "complete" || owner || state.loaded.has(workspaceId)) publishStatus()
  }, [publishStatus])

  const navigationWorkspaceId = navigation?.workspaceId
  const navigationConversations = navigation?.conversations
  useEffect(() => {
    if (navigationWorkspaceId && navigationConversations) {
      adoptWorkspaceConversations(navigationWorkspaceId, navigationConversations, "navigation")
    }
  }, [adoptWorkspaceConversations, navigationWorkspaceId, navigationConversations])

  useEffect(() => {
    const stopObserving = observeConversationChangesAcrossWindows()
    const handleConversationChanged = (event: Event) => {
      const remoteWorkspaceId = (event as CustomEvent<{ remoteWorkspaceId?: string }>).detail?.remoteWorkspaceId
      if (remoteWorkspaceId) {
        loadWorkspaceConversations([remoteWorkspaceId], { force: true })
        return
      }
      const conversation = (event as CustomEvent<{ conversation?: CodevalancheWorkspaceConversationSummary }>).detail?.conversation
      const state = stateRef.current
      if (!conversation || !state.scope.has(conversation.workspaceId)) return
      // A saved mutation wins over a metadata read started before that edit.
      // Retain its refresh ownership so an unread workspace still gets its
      // complete list once that obsolete response body has settled.
      const owner = state.inFlight.get(conversation.workspaceId)
      if (owner) {
        owner.refresh = true
        owner.controller.abort()
      }
      const replace = (rows: CodevalancheWorkspaceConversationSummary[]) => {
        const retained = rows.filter(row => row.id !== conversation.id)
        return conversation.deletedAt ? retained : [...retained, conversation]
      }
      const remembered = sidebarConversationsCache.get(conversation.workspaceId)
      if (remembered) sidebarConversationsCache.set(conversation.workspaceId, {
        ...remembered,
        conversations: replace(remembered.conversations),
      })
      setOrganizerConversations(previous => ({
        ...previous,
        [conversation.workspaceId]: replace(previous[conversation.workspaceId] ?? []),
      }))
    }
    const resumeOnReconnect = () => {
      const pending = stateRef.current.retryOnReconnect
      if (!pending.size) return
      const workspaceIds = [...pending]
      pending.clear()
      loadWorkspaceConversations(workspaceIds, { force: true })
    }
    window.addEventListener("codevalanche-conversations-changed", handleConversationChanged)
    window.addEventListener("online", resumeOnReconnect)
    return () => {
      window.removeEventListener("codevalanche-conversations-changed", handleConversationChanged)
      window.removeEventListener("online", resumeOnReconnect)
      stopObserving()
    }
  }, [loadWorkspaceConversations])

  const hasPendingWorkspaceConversations = useCallback(() => stateRef.current.inFlight.size > 0, [])
  return { organizerConversations, organizerConversationsStatus,
    organizerConversationsError, loadWorkspaceConversations, adoptWorkspaceConversations, hasPendingWorkspaceConversations }
}
