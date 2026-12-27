import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { readConversationSliceResponse } from "../../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "next/navigation"
import { scheduleCancellableBrowserTimeout } from "@/lib/ui/browserTimer"
import { codevalancheHeldAsks } from "@/lib/client-runtime/codevalancheHeldAsks.ts"
import { runCodevalancheStudioBackgroundRead } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { isDraftWorkspaceConversationId, type CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { useStudioRequestedNewTask } from "./useStudioRequestedNewTask.ts"
import {
  applyStudioConversationHistoryCompletion,
  buildCodevalancheStudioConversationRevision,
  buildStudioConversationResourceKey,
  buildStudioConversationSliceUrl,
  buildStudioNewTaskSelection,
  createStudioConversationStore,
  isStudioClientConversationSwitchSettled,
  mergeStudioConversationHistoryPage,
  planStudioConversationPrefetch,
  STUDIO_CONVERSATION_PREFETCH_DELAY_MS,
  rememberStudioConversationSlice,
  resolveStudioClientConversationSwitch,
  restoreRememberedStudioConversationHistory,
  type StudioClientConversationSwitch,
  type StudioConversationCompletedHistory,
  type StudioConversationPayloadSlice,
  type StudioSelectedWorkspacePayload,
} from "./containers/studioConversationResource"
import {
  useStudioConversationHistory,
  type StudioConversationHistoryPageAnswer,
} from "./containers/useStudioConversationHistory"
import type { CodevalancheStudioShellProps } from "./codevalancheStudioShellProps"
import { useStudioTranscriptSearchTarget } from "./transcript/useStudioTranscriptSearchTarget.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

type PendingConversationNavigation = {
  workspaceId: string
  conversationId: string
  title: string
} | null

export function useStudioConversationResourceOwner(input: {
  initialSelected: CodevalancheStudioShellProps["selected"]
  serverSelected: StudioSelectedWorkspacePayload | null
  composerDraftStorageSubject: CodevalancheStudioShellProps["composerDraftStorageSubject"]
  router: { push: (href: string) => void; refresh?: () => void }
}) {
  const { initialSelected, serverSelected, composerDraftStorageSubject, router } = input
  const [pendingConversationNavigation, setPendingConversationNavigation] = useState<PendingConversationNavigation>(null)
  /**
   * Client-side conversation switching (see studioConversationResource.ts).
   *
   * A click on a row of the current project moves the URL with
   * `history.pushState` (Next's router observes it, so usePathname,
   * useSearchParams and history follow) and shows the conversation from the
   * resource: from memory when it is held at the revision the sidebar reports,
   * otherwise from ONE small `/conversation?slice=1` read. Neither path
   * renders a /studio document, which is what a switch used to cost. The
   * server payload catches up on the next refresh anything else asks for, and
   * the first payload that no longer shows the conversation the switch started
   * from settles it. Drafts, archived rows and other projects keep the server
   * navigation and its overlay.
   */
  const conversationStoreRef = useRef<ReturnType<typeof createStudioConversationStore>>(null)
  conversationStoreRef.current ??= createStudioConversationStore()
  // Per-shell freshest conversation metadata from live change events (never global, cleared on subject/workspace refresh).
  const liveConversationMetaRef = useRef<Map<string, { revision: string; archived?: boolean; deleted?: boolean }>>(null)
  liveConversationMetaRef.current ??= new Map()
  const invalidatedConversationsRef = useRef<Set<string>>(null)
  invalidatedConversationsRef.current ??= new Set()
  const [clientConversationSwitch, setClientConversationSwitch] = useState<StudioClientConversationSwitch | null>(null)
  const [pendingConversationSlice, setPendingConversationSlice] = useState<{
    conversationId: string
    slice: StudioConversationPayloadSlice
    damaged?: boolean
    revision: string
  } | null>(null)
  const conversationSubject = composerDraftStorageSubject
  const searchParams = useSearchParams()
  const routeConversationId = searchParams.get("conversationId")
  const routeWorkspaceId = searchParams.get("workspaceId")
  const { showsRequestedNewTask, endRequestedNewTask } = useStudioRequestedNewTask({ serverSelected, routeConversationId, onRequested: () => {
    conversationRequestTicketRef.current += 1
    conversationRequestAbortRef.current?.abort()
    conversationRequestAbortRef.current = null
    setClientConversationSwitch(null)
    setPendingConversationSlice(null)
    setPendingConversationNavigation(null)
  } })
  const conversationRevisions = useMemo(() => {
    const revisions = new Map<string, string>()
    for (const conversation of initialSelected?.conversationSummaries ?? []) {
      revisions.set(conversation.id, buildCodevalancheStudioConversationRevision(conversation))
    }
    return revisions
  }, [initialSelected])
  useEffect(() => {
    liveConversationMetaRef.current!.clear()
    invalidatedConversationsRef.current!.clear()
  }, [initialSelected, conversationSubject.tenantId, conversationSubject.userId])
  useEffect(() => {
    if (!initialSelected) return
    rememberStudioConversationSlice(conversationStoreRef.current!, {
      subject: conversationSubject,
      payload: initialSelected,
      revision: conversationRevisions.get(initialSelected.selectedConversationId) ?? "absent",
    })
  }, [initialSelected, conversationSubject, conversationRevisions])
  useEffect(() => {
    if (clientConversationSwitch && isStudioClientConversationSwitchSettled(clientConversationSwitch, initialSelected)) {
      setClientConversationSwitch(null)
      setPendingConversationSlice(null)
    }
  }, [clientConversationSwitch, initialSelected])
  useEffect(() => {
    if (!pendingConversationSlice || pendingConversationSlice.damaged || !serverSelected) return
    const metaKey = `${serverSelected.workspace.id}::${pendingConversationSlice.conversationId}`
    invalidatedConversationsRef.current!.delete(metaKey)
  }, [pendingConversationSlice, serverSelected])
  /**
   * A conversation report is BOUNDED (workspaceConversationEntryBound.ts): the
   * studio document carries at most its newest eighty entries, a client-side
   * switch its newest page. Older history is read ON DEMAND (owner decision,
   * 9 Oct 2026) — when the reader climbs to the start of the transcript — and
   * what has been read is held here, layered under fresh payloads.
   */
  const [completedConversationHistory, setCompletedConversationHistory] =
    useState<StudioConversationCompletedHistory | null>(null)
  const [unconfirmedHistoryReport, setUnconfirmedHistoryReport] = useState<StudioSelectedWorkspacePayload["conversationReport"] | null>(null)
  const requestedHistoryRefresh = useRef<StudioSelectedWorkspacePayload["conversationReport"] | null>(null)
  const selectedBase = useMemo(
    () => {
      if (showsRequestedNewTask && serverSelected) return buildStudioNewTaskSelection(serverSelected)
      const resolved = resolveStudioClientConversationSwitch({
        serverSelected,
        clientSwitch: clientConversationSwitch,
        store: conversationStoreRef.current!,
        pendingSlice: pendingConversationSlice,
      })
      if (resolved.active || !resolved.selected) return resolved.selected
      const serverRevision = conversationRevisions.get(resolved.selected.selectedConversationId) ?? "absent"
      const key = buildStudioConversationResourceKey({
        tenantId: conversationSubject.tenantId,
        userId: conversationSubject.userId,
        workspaceId: resolved.selected.workspace.id,
        conversationId: resolved.selected.selectedConversationId,
        revision: serverRevision,
      })
      return restoreRememberedStudioConversationHistory(resolved.selected, conversationStoreRef.current!, key)
    },
    [showsRequestedNewTask, serverSelected, clientConversationSwitch, pendingConversationSlice, conversationRevisions, conversationSubject.tenantId, conversationSubject.userId],
  )
  const selected = useMemo(
    () => applyStudioConversationHistoryCompletion(selectedBase, completedConversationHistory),
    [selectedBase, completedConversationHistory],
  )
  const shownWorkspaceId = selected?.workspace.id ?? null
  const shownConversationId = selected?.selectedConversationId ?? null
  const shownConversationIdRef = useRef(shownConversationId)
  shownConversationIdRef.current = shownConversationId
  useEffect(() => {
    if (typeof window === "undefined" || !serverSelected) return
    const workspaceId = serverSelected.workspace.id
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{
        conversation?: Partial<CodevalancheWorkspaceConversationSummary> & { id?: string; workspaceId?: string }
        confirmedVisibleRead?: boolean
        remoteWorkspaceId?: string
      }>).detail
      if (detail?.conversation?.id) {
        const targetWorkspaceId = detail.conversation.workspaceId ?? workspaceId
        if (targetWorkspaceId !== workspaceId) return
        if (detail.confirmedVisibleRead && detail.conversation.id === shownConversationIdRef.current) return
        const metaKey = `${workspaceId}::${detail.conversation.id}`
        liveConversationMetaRef.current!.set(metaKey, {
          revision: buildCodevalancheStudioConversationRevision(detail.conversation),
          archived: Boolean(detail.conversation.archived),
          deleted: Boolean(detail.conversation.deletedAt),
        })
        invalidatedConversationsRef.current!.delete(metaKey)
        return
      }
      if (detail?.remoteWorkspaceId && detail.remoteWorkspaceId !== workspaceId) return
      for (const row of serverSelected.conversationSummaries) {
        invalidatedConversationsRef.current!.add(`${workspaceId}::${row.id}`)
      }
    }
    window.addEventListener("codevalanche-conversations-changed", onChanged)
    return () => window.removeEventListener("codevalanche-conversations-changed", onChanged)
  }, [serverSelected, conversationSubject.tenantId, conversationSubject.userId])
  // The draft needs a server selection, even within the mounted project.
  // Cover the old editor without redirecting its autosave or starting a navigation timer.
  const pendingDraftNavigation = shownWorkspaceId && routeWorkspaceId === shownWorkspaceId
    && isDraftWorkspaceConversationId(routeConversationId) && !isDraftWorkspaceConversationId(shownConversationId)
    ? { title: studioT("studio.core.newConversation") }
    : null
  const shownEntryCount = selected?.conversationReport?.entries?.length ?? 0
  const shownEntryTotal = selected?.conversationReport?.entryTotal ?? null
  // The oldest entry on screen anchors the next page's older edge (lane P1).
  // With an offset alone, a thread that regenerated a turn or compacted older
  // entries between two pages made the next page start past what was never
  // shown, and a missing turn in a transcript is invisible.
  const shownOldestEntry = selected?.conversationReport?.entries?.[0] ?? null
  const shownOldestEntryId = shownOldestEntry?.id ?? null
  const shownOldestEntryCreatedAt = shownOldestEntry?.createdAt ?? null
  /**
   * OLDER HISTORY ARRIVES IN PAGES, WHEN THE READER ASKS, AND A FAILURE IS A
   * STATE (review finding 3; on demand since 9 Oct 2026).
   *
   * What was here first asked for the WHOLE history in one request and
   * swallowed its failure; then it paged, but on its own, every merged page
   * asking for the next until the thread was whole. `useStudioConversationHistory`
   * now reads one bounded page per `requestOlder` — which the transcript's scroll
   * owner calls when the reader climbs to the start of what is on screen — and
   * nothing at all otherwise. Each page is merged BY ENTRY ID into what is on
   * screen, so a thread that grew at the newest end while a page was in flight
   * cannot be duplicated or reordered, and the accumulated slice is what gets
   * remembered — a later visit is served the history it already paid for.
   */
  // A partial answer is displayable but never a canonical cache revision.
  const [damagedPage, setDamagedPage] = useState<StudioSelectedWorkspacePayload["conversationReport"] | null>(null)
  const damaged = Boolean(selectedBase?.conversationReport && (damagedPage === selectedBase.conversationReport ||
    (pendingConversationSlice?.damaged && pendingConversationSlice.slice.conversationReport === selectedBase.conversationReport)))
  const historyView = { selected, damaged, report: selectedBase?.conversationReport, routeWorkspaceId, routeConversationId }
  const historyViewRef = useRef(historyView)
  historyViewRef.current = historyView
  const baseConversationKey = `${selectedBase?.workspace.id ?? ""}::${selectedBase?.selectedConversationId ?? ""}`
  useEffect(() => {
    // A different thread keeps none of the previous one's pages. The merge
    // already refuses a mismatch, so this is about not holding the memory.
    setCompletedConversationHistory(null)
    setUnconfirmedHistoryReport(null)
    setDamagedPage(null)
    requestedHistoryRefresh.current = null
  }, [baseConversationKey, conversationSubject.tenantId, conversationSubject.userId])
  const rememberHistoryPage = useCallback((answer: StudioConversationHistoryPageAnswer) => {
    const view = historyViewRef.current
    if (!view.selected || view.selected.workspace.id !== answer.workspaceId || view.selected.selectedConversationId !== answer.conversationId
      || (view.routeWorkspaceId && view.routeWorkspaceId !== answer.workspaceId)
      || (view.routeConversationId && view.routeConversationId !== answer.conversationId)) return

    if (answer.damaged && view.report) setDamagedPage(view.report)
    if (answer.windowAuthority === "moved" && view.report && requestedHistoryRefresh.current !== view.report) {
      requestedHistoryRefresh.current = view.report
      setUnconfirmedHistoryReport(view.report)
      router.refresh?.()
    }
    const merged = mergeStudioConversationHistoryPage(view.selected, {
      workspaceId: answer.workspaceId,
      conversationId: answer.conversationId,
      slice: answer.slice,
    })
    if (!merged || merged === view.selected) return
    const slice: StudioConversationPayloadSlice = {
      selectedConversationId: merged.selectedConversationId,
      selectedConversationArchived: merged.selectedConversationArchived,
      conversationReport: merged.conversationReport,
      agentLoopHistory: merged.agentLoopHistory,
      startProvenance: merged.startProvenance,
    }
    // A page cut at a different revision can add older rows, but the combined
    // window must not be reused as a canonical snapshot of that revision.
    if (!answer.damaged && !view.damaged && (!answer.windowAuthority || answer.windowAuthority === "current")) {
      rememberStudioConversationSlice(conversationStoreRef.current!, {
        subject: conversationSubject,
        payload: { workspace: { id: answer.workspaceId } } as unknown as StudioSelectedWorkspacePayload,
        revision: answer.revision || conversationRevisions.get(answer.conversationId) || "absent",
        slice,
      })
    }
    setCompletedConversationHistory({
      workspaceId: answer.workspaceId,
      conversationId: answer.conversationId,
      slice,
    })
  }, [conversationSubject, conversationRevisions, router])
  const displayedRevision = selectedBase !== serverSelected && pendingConversationSlice?.conversationId === shownConversationId
    ? pendingConversationSlice.revision : null
  const conversationHistoryLoad = useStudioConversationHistory({
    workspaceId: shownWorkspaceId,
    conversationId: shownConversationId,
    entriesShown: shownEntryCount,
    entryTotal: shownEntryTotal,
    oldestEntryId: shownOldestEntryId,
    oldestEntryCreatedAt: shownOldestEntryCreatedAt,
    revision: displayedRevision || (shownConversationId ? conversationRevisions.get(shownConversationId) ?? null : null),
    onPage: rememberHistoryPage,
  })
  const historyStatus = damaged || (unconfirmedHistoryReport && unconfirmedHistoryReport === selectedBase?.conversationReport
    && conversationHistoryLoad.status === "complete") ? "incomplete" : conversationHistoryLoad.status
  /**
   * One ticket per conversation request, so a slice that arrives for a
   * conversation the reader has already left is dropped instead of published
   * (the model-authority ticket pattern from AgentChatContainer). A→B→A never
   * shows B's answer under A.
   */
  type ConversationSliceResponse = NonNullable<ReturnType<typeof readConversationSliceResponse>>
  // A read belongs to one mounted shell and one exact resource revision.
  // A null ticket belongs to a warming plan. Only a click can promote it.
  type SliceRead = { controller: AbortController; started: boolean; ticket: number | null; release?: () => void }
  const conversationReadsRef = useRef<Map<string, SliceRead> | null>(null)
  conversationReadsRef.current ??= new Map()
  const conversationRequestTicketRef = useRef(0)
  const conversationRequestAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => {
    // Foreground reads belong to this shell's workspace and subject lifetime.
    // Their fallback navigation is a side effect even after the shell unmounts.
    conversationRequestTicketRef.current += 1
    conversationRequestAbortRef.current?.abort()
    conversationRequestAbortRef.current = null
    for (const read of conversationReadsRef.current!.values()) read.controller.abort()
    conversationReadsRef.current!.clear()
  }, [serverSelected?.workspace.id, conversationSubject.tenantId, conversationSubject.userId])
  const requestConversationSlice = useCallback((input: {
    workspaceId: string
    conversationId: string
    key: string
    revision: string
    /** A prefetch only warms the store unless a click takes over the read. */
    prefetch?: boolean
  }) => {
    const ticket = input.prefetch ? null : ++conversationRequestTicketRef.current
    const reads = conversationReadsRef.current!
    const pending = reads.get(input.key)
    if (input.prefetch) {
      // The idle plan was made before the timer. A click may already have
      // opened this conversation, or may still be reading it.
      if (conversationStoreRef.current!.entries.has(input.key) || (pending && !pending.controller.signal.aborted)) {
        return () => {}
      }
    } else {
      if (pending?.started && !pending.controller.signal.aborted) {
        // Keep the original queue slot until its body settles. Transfer the
        // right to publish and cancel, including across a second click.
        const previous = conversationRequestAbortRef.current
        if (previous !== pending.controller) previous?.abort()
        conversationRequestAbortRef.current = pending.controller
        pending.release ??= codevalancheHeldAsks.beginUrgent(pending.controller.signal)
        pending.ticket = ticket
        return () => { if (pending.ticket === ticket) pending.controller.abort() }
      }
      // Never make a foreground click wait behind queued background work.
      pending?.controller.abort()
      conversationRequestAbortRef.current?.abort()
    }
    const controller = new AbortController()
    const flight: SliceRead = { controller, ticket, started: false }
    reads.set(input.key, flight)
    if (!input.prefetch) {
      conversationRequestAbortRef.current = controller
      flight.release = codevalancheHeldAsks.beginUrgent(controller.signal)
    }
    const retire = () => {
      flight.release?.()
      if (reads.get(input.key) === flight) reads.delete(input.key)
    }
    const publishConversationSlice = (result: ConversationSliceResponse) => {
      if (controller.signal.aborted) return
      // Remembered under the revision the SERVER answered with, not the one
      // the sidebar guessed: a thread that moved on between the click and the
      // answer must not be filed under the stale key.
      if (!result.damaged) rememberStudioConversationSlice(conversationStoreRef.current!, {
        subject: conversationSubject,
        payload: { workspace: { id: input.workspaceId } } as unknown as StudioSelectedWorkspacePayload,
        revision: result.revision || input.revision,
        slice: result.slice,
      })
      if (flight.ticket !== conversationRequestTicketRef.current) return
      setPendingConversationSlice({ conversationId: input.conversationId, slice: result.slice, damaged: result.damaged, revision: result.revision || input.revision })
      setPendingConversationNavigation(null)
    }
    const read = () => {
      flight.started = true
      return requestRouteWithin(buildStudioConversationSliceUrl({ workspaceId: input.workspaceId, conversationId: input.conversationId }), {
        signal: controller.signal,
        cache: "no-store",
      }).then(async (response) => {
        const raw: unknown = await response.json()
        const result = readConversationSliceResponse(response.ok, raw, input, false, response.status)
        if (!result) {
          const fault = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null
          const failure = {
            code: fault && "code" in fault && typeof fault.code === "string" ? fault.code : undefined,
            errorCode: fault && "errorCode" in fault && typeof fault.errorCode === "string" ? fault.errorCode : undefined,
            error: fault && "error" in fault && typeof fault.error === "string" ? fault.error : undefined,
          }
          throw createCodevalancheStudioRequestError(failure, studioT("studio.conversation.openFailed"))
        }
        return result
      })
    }
    void (input.prefetch ? runCodevalancheStudioBackgroundRead(read, controller.signal) : read())
      .then((result) => {
        /**
         * The first page is what makes the switch fast. The rest of the thread is
         * NOT requested here any more (review finding 3).
         *
         * It used to be: `limit: result.page.total` — the whole thread in one
         * request, issued a few milliseconds after the bounded page whose entire
         * purpose is to avoid that read, with `() => {}` for a failure. The
         * history loader above now pages backwards from whatever is on screen,
         * which is the same mechanism for a client switch, a direct URL, a
         * refresh and a Back, and which says so when a page cannot be read.
         */
        retire()
        publishConversationSlice(result)
      }, () => {
        retire()
        if (controller.signal.aborted || flight.ticket !== conversationRequestTicketRef.current) return
        // The conversation could not be read on its own: fall back to the
        // server navigation rather than leaving the reader on the old thread.
        setClientConversationSwitch(null)
        router.push(buildStudioConversationHref(input.workspaceId, input.conversationId))
      })
    return () => { if (flight.ticket === ticket) controller.abort() }
  }, [conversationSubject, router])

  /**
   * The URL is the authority for which conversation is on screen.
   *
   * A client-side switch moves the URL with `pushState`, which means Back and
   * Forward move it too — and nothing else about the page changes, because
   * there is no server payload behind those history entries any more. Without
   * this effect the location bar said one conversation and the transcript
   * showed another (measured: Back changed `?conversationId=` and left the
   * previous thread mounted). So whenever the URL names a conversation that is
   * not the one being shown, the shell opens it: from the server payload if
   * that is what the URL asks for, otherwise from the resource, exactly as a
   * click would. A link pasted into the window lands the same way.
   */
  useStudioTranscriptSearchTarget({
    workspaceId: shownWorkspaceId,
    conversationId: shownConversationId,
    messageId: searchParams.get("workspaceId") === shownWorkspaceId && routeConversationId === shownConversationId
      ? searchParams.get("messageId")
      : null,
    entries: selected?.conversationReport?.entries,
    olderRemaining: conversationHistoryLoad.olderRemaining,
    historyStatus,
    requestOlder: conversationHistoryLoad.requestOlder,
  })
  const resolveTargetConversationMeta = useCallback((
    workspaceId: string,
    conversationId: string,
    clickedSummary?: Partial<CodevalancheWorkspaceConversationSummary> | null,
  ) => {
    const serverSummary = serverSelected?.workspace.id === workspaceId
      ? serverSelected.conversationSummaries.find((row) => row.id === conversationId) ?? null
      : null
    const serverRevision = conversationRevisions.get(conversationId) ?? "absent"
    const metaKey = `${workspaceId}::${conversationId}`
    const live = liveConversationMetaRef.current!.get(metaKey)
    const clickedRevision = clickedSummary ? buildCodevalancheStudioConversationRevision(clickedSummary) : null
    const revision = clickedRevision && clickedRevision !== "absent" && clickedRevision !== serverRevision
      ? clickedRevision
      : live?.revision && live.revision !== "absent"
        ? live.revision
        : serverRevision
    const archived = Boolean(clickedSummary?.archived || live?.archived || serverSummary?.archived)
    const deleted = Boolean(clickedSummary?.deletedAt || live?.deleted || serverSummary?.deletedAt)
    const invalidated = invalidatedConversationsRef.current!.has(metaKey)
    return { serverSummary, serverRevision, revision, archived, deleted, invalidated }
  }, [serverSelected, conversationRevisions])

  const hasRememberedConversation = useCallback((conversation: Partial<CodevalancheWorkspaceConversationSummary> & { id: string }): boolean => {
    if (!serverSelected) return false
    const workspaceId = serverSelected.workspace.id
    const target = resolveTargetConversationMeta(workspaceId, conversation.id, conversation)
    if (target.archived || target.deleted || target.invalidated) return false
    const key = buildStudioConversationResourceKey({
      tenantId: conversationSubject.tenantId,
      userId: conversationSubject.userId,
      workspaceId,
      conversationId: conversation.id,
      revision: target.revision,
    })
    return conversationStoreRef.current!.entries.has(key)
  }, [serverSelected, resolveTargetConversationMeta, conversationSubject])

  const openConversation = useCallback((conversation: Partial<CodevalancheWorkspaceConversationSummary> & { id: string }): boolean => {
    if (typeof window === "undefined" || !serverSelected) return false
    const workspaceId = serverSelected.workspace.id
    const target = resolveTargetConversationMeta(workspaceId, conversation.id, conversation)
    if (target.revision !== "absent" && target.revision !== target.serverRevision) {
      liveConversationMetaRef.current!.set(`${workspaceId}::${conversation.id}`, {
        revision: target.revision,
        archived: target.archived,
        deleted: target.deleted,
      })
    }
    if (!isDraftWorkspaceConversationId(conversation.id)) endRequestedNewTask()
    if (!target.serverSummary || target.archived || target.deleted || isDraftWorkspaceConversationId(conversation.id)) return false
    const fromConversationId = serverSelected.selectedConversationId
    if (!fromConversationId) return false
    const serverSelectedRevision = conversationRevisions.get(fromConversationId) ?? "absent"
    const key = buildStudioConversationResourceKey({
      tenantId: conversationSubject.tenantId,
      userId: conversationSubject.userId,
      workspaceId,
      conversationId: conversation.id,
      revision: target.revision,
    })
    window.history.pushState(null, "", buildStudioConversationHref(workspaceId, conversation.id))
    if (fromConversationId === conversation.id && target.revision === serverSelectedRevision && !target.invalidated) {
      conversationRequestTicketRef.current += 1
      conversationRequestAbortRef.current?.abort()
      conversationRequestAbortRef.current = null
      setClientConversationSwitch(null)
      setPendingConversationSlice(null)
      setPendingConversationNavigation(null)
      return true
    }
    setPendingConversationSlice(null)
    setClientConversationSwitch({ workspaceId, fromConversationId, conversationId: conversation.id, key })
    if (!target.invalidated && conversationStoreRef.current!.entries.has(key)) {
      conversationRequestTicketRef.current += 1
      conversationRequestAbortRef.current?.abort()
      conversationRequestAbortRef.current = null
      setPendingConversationNavigation(null)
    } else {
      invalidatedConversationsRef.current!.delete(`${workspaceId}::${conversation.id}`)
      requestConversationSlice({ workspaceId, conversationId: conversation.id, key, revision: target.revision })
    }
    return true
  }, [serverSelected, resolveTargetConversationMeta, conversationRevisions, conversationSubject, requestConversationSlice])

  useEffect(() => {
    // The route still names the conversation "+" was pressed in.
    if (showsRequestedNewTask) return
    if (!routeConversationId) {
      // Back to /studio has a server-selected conversation of its own. A
      // previous client switch or optimistic row must not cover it.
      if (clientConversationSwitch || pendingConversationSlice || pendingConversationNavigation) {
        conversationRequestTicketRef.current += 1
        conversationRequestAbortRef.current?.abort()
        setClientConversationSwitch(null)
        setPendingConversationSlice(null)
        setPendingConversationNavigation(null)
      }
      return
    }
    if (!serverSelected) return
    const target = resolveTargetConversationMeta(serverSelected.workspace.id, routeConversationId)
    const serverSelectedRevision = conversationRevisions.get(serverSelected.selectedConversationId) ?? "absent"
    if (routeConversationId === serverSelected.selectedConversationId
      && target.revision === serverSelectedRevision && !target.invalidated) {
      // The sidebar can already have cleared the client switch. Retire the
      // abandoned read before the shown-conversation fast path can return.
      conversationRequestTicketRef.current += 1
      conversationRequestAbortRef.current?.abort()
      conversationRequestAbortRef.current = null
      setClientConversationSwitch(null)
      setPendingConversationSlice(null)
      setPendingConversationNavigation(null)
      return
    }
    const shown = clientConversationSwitch?.conversationId ?? serverSelected.selectedConversationId
    const key = buildStudioConversationResourceKey({
      tenantId: conversationSubject.tenantId,
      userId: conversationSubject.userId,
      workspaceId: serverSelected.workspace.id,
      conversationId: routeConversationId,
      revision: target.revision,
    })
    if (shown === routeConversationId && (!clientConversationSwitch || clientConversationSwitch.key === key) && !target.invalidated) return
    const summary = target.serverSummary
    // A draft, an archived thread or a conversation this project does not list
    // is not something the resource can answer: those keep the server render,
    // which the navigation that produced this URL will have asked for.
    if (!summary || target.archived || target.deleted || isDraftWorkspaceConversationId(routeConversationId)) return
    setPendingConversationSlice(null)
    setClientConversationSwitch({
      workspaceId: serverSelected.workspace.id,
      fromConversationId: serverSelected.selectedConversationId,
      conversationId: routeConversationId,
      key,
    })
    if (!target.invalidated && conversationStoreRef.current!.entries.has(key)) {
      conversationRequestTicketRef.current += 1
      conversationRequestAbortRef.current?.abort()
      return
    }
    invalidatedConversationsRef.current!.delete(`${serverSelected.workspace.id}::${routeConversationId}`)
    requestConversationSlice({
      workspaceId: serverSelected.workspace.id,
      conversationId: routeConversationId,
      key,
      revision: target.revision,
    })
  }, [showsRequestedNewTask, routeConversationId, serverSelected, clientConversationSwitch, pendingConversationSlice, pendingConversationNavigation, conversationSubject, conversationRevisions, resolveTargetConversationMeta, requestConversationSlice])

  /**
   * A few likely destinations, warmed once the shell is idle (Lot 3, step 5).
   *
   * Bounded to the rows next to the open one, cancelled when the project or the
   * selection changes, and skipped entirely for anything already held. Warming
   * is never allowed to publish: a prefetched slice only enters the store.
   */
  useEffect(() => {
    if (!serverSelected) return
    const plan = planStudioConversationPrefetch({
      subject: conversationSubject,
      workspaceId: serverSelected.workspace.id,
      selectedConversationId: serverSelected.selectedConversationId,
      conversations: serverSelected.conversationSummaries.map((conversation) => ({
        id: conversation.id,
        revision: buildCodevalancheStudioConversationRevision(conversation),
        archived: conversation.archived,
      })),
      store: conversationStoreRef.current!,
    })
    if (plan.length === 0) return
    let cancelled = false
    const cancelReads: Array<() => void> = []
    const cancel = scheduleCancellableBrowserTimeout(() => {
      if (cancelled) return
      for (const entry of plan) {
        cancelReads.push(requestConversationSlice({
          workspaceId: serverSelected.workspace.id,
          conversationId: entry.conversationId,
          key: entry.key,
          revision: entry.revision,
          prefetch: true,
        }))
      }
    }, STUDIO_CONVERSATION_PREFETCH_DELAY_MS)
    return () => {
      cancelled = true
      cancel()
      cancelReads.forEach(cancelRead => cancelRead())
    }
  }, [serverSelected, conversationSubject, requestConversationSlice])
  return {
    selected,
    conversationStoreRef,
    setClientConversationSwitch,
    setPendingConversationSlice,
    conversationSubject,
    conversationRevisions,
    conversationHistoryLoad: historyStatus === conversationHistoryLoad.status ? conversationHistoryLoad : { ...conversationHistoryLoad, status: historyStatus },
    conversationRequestTicketRef,
    conversationRequestAbortRef,
    requestConversationSlice,
    pendingDraftNavigation,
    pendingConversationNavigation,
    setPendingConversationNavigation,
    openConversation,
    hasRememberedConversation,
  }
}
