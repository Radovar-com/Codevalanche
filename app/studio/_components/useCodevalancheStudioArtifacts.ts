"use client"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceArtifactsRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { useCallback, useEffect, useMemo, useState } from "react"
import { STUDIO_REQUEST_TIMEOUT_MS, studioRequestSignal } from "@/lib/client-runtime/studioRequest.ts"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient.ts"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { readBoards, type StudioBoard } from "./studioBoard.ts"
import { readPublishedPages, type PublishedPage } from "./codevalancheStudioPublishedPages.ts"
import { readCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import { projectWorkspaceArtifacts, safeArtifactPath, artifactKind, type WorkspaceArtifact, type WorkspaceArtifactDocument } from "@/lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

const ARTIFACT_FALLBACK_MS = 5_000

function observeArtifactRead(
  source: "running" | "files" | null,
  workspaceId: string,
  read: (signal: AbortSignal) => Promise<boolean>,
) {
  const lifetime = new AbortController()
  let timer: number | undefined
  let armedFor: number | undefined
  let reading = false
  let hasStartedRead = false
  let catchUp = false
  let hinted = false
  let lastHintReadStarted = -Infinity
  let fallbackAt = performance.now() + ARTIFACT_FALLBACK_MS
  let notificationsReady: boolean | undefined
  let readyInvalidation = false
  const canRead = () => !lifetime.signal.aborted && document.visibilityState !== "hidden"

  function clearTimer() {
    window.clearTimeout(timer)
    timer = undefined
    armedFor = undefined
  }

  function arm() {
    if (!source || !canRead() || reading) return
    const due = hinted ? Math.min(fallbackAt, lastHintReadStarted + ARTIFACT_FALLBACK_MS) : fallbackAt
    if (armedFor === due) return
    clearTimer()
    armedFor = due
    timer = window.setTimeout(refresh, Math.max(0, due - performance.now()))
  }

  function refresh() {
    clearTimer()
    if (!canRead()) return
    if (reading) { catchUp = true; return }
    reading = true
    hasStartedRead = true
    const startedAt = performance.now()
    if (hinted) lastHintReadStarted = startedAt
    hinted = false
    if (startedAt >= fallbackAt) fallbackAt = startedAt + ARTIFACT_FALLBACK_MS
    void read(lifetime.signal).then(ok => {
      // Re-anchor on a validated answer, never on a hint or a failed fetch.
      if (ok) fallbackAt = performance.now() + ARTIFACT_FALLBACK_MS
    }).finally(() => {
      reading = false
      if (catchUp) { catchUp = false; refresh() }
      else arm()
    })
  }

  const unsubscribe = source ? getStateNotificationClient().subscribe(source, () => {
    if (readyInvalidation || !canRead()) return
    if (!hasStartedRead) { refresh(); return }
    // Under continuous workspace-wide signals, use at most one read per lane
    // per safety window. The first signal can still beat the periodic read.
    hinted = true
    if (!reading && performance.now() - lastHintReadStarted >= ARTIFACT_FALLBACK_MS) refresh()
    else arm()
  }, ready => {
    const reconnected = ready && notificationsReady === false
    notificationsReady = ready
    if (reconnected) {
      // Ready also invalidates the source in the same frame. One catch-up is enough.
      readyInvalidation = true
      queueMicrotask(() => { readyInvalidation = false })
      refresh()
    }
  }) : subscribeCodevalancheStudioWorkspaceFilesChanged(changed => {
    if (changed === null || changed === workspaceId) refresh()
  })
  const onVisibility = () => {
    if (canRead()) refresh()
    else clearTimer()
  }
  document.addEventListener("visibilitychange", onVisibility)
  // An already-connected source supplies the initial read at subscription.
  if (!notificationsReady) refresh()
  return () => {
    lifetime.abort()
    clearTimer()
    unsubscribe()
    document.removeEventListener("visibilitychange", onVisibility)
  }
}

export type ArtifactsInput = { settledTurn?: number; workspaceId: string; workspaceRoot: string; conversationId: string | null; visible: boolean; paneOpen?: boolean; onOpen(): void; onShowInFiles(path: string): void }
export function useCodevalancheStudioArtifacts(input: ArtifactsInput) {
  const [documents, setDocuments] = useState<WorkspaceArtifact[]>([])
  const [boards,setBoards] = useState<StudioBoard[]>([])
  const [boardId,setBoardId] = useState<string|null>(null)
  function openBoardId(id:string) {
    setSelectedPage(null); setSelected(null); setPageVersion(null); setBoardId(id); input.onOpen()
  }
  const [pages, setPages] = useState<PublishedPage[]>([])
  const [selectedPage, setSelectedPage] = useState<PublishedPage | null>(null)
  const [pageVersion, setPageVersion] = useState<number | null>(null)
  const [tabs, setTabs] = useState<string[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [origin, setOrigin] = useState<Record<string, string>>({})
  const [file, setFile] = useState<WorkspaceArtifactDocument | null>(null)
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const [openAttempt, setOpenAttempt] = useState<{ scope: string; failure?: ReturnType<typeof pageFailureKey> } | null>(null)
  const [listReadState, setListReadState] = useState<{ scope: string; failure?: ReturnType<typeof pageFailureKey>; phase: "error" | "ready" } | null>(null)
  const [readState, setReadState] = useState<{ scope: string; path: string; failure?: ReturnType<typeof pageFailureKey>; phase: "loading" | "error" | "ready" } | null>(null)
  const [retry, setRetry] = useState(0)
  const [canOpenExternally, setCanOpenExternally] = useState(false)
  const storageKey = `codevalanche.artifacts.seen.v1:${input.workspaceId}:${input.workspaceRoot}`
  const [scope, setScope] = useState(storageKey)
  if (scope !== storageKey) {
    setBoards([]); setBoardId(null); setPages([]); setSelectedPage(null); setPageVersion(null)
    setScope(storageKey); setDocuments([]); setTabs([]); setSelected(null); setFile(null); setSeen(new Set()); setOpenAttempt(null); setCanOpenExternally(false)
  }
  useEffect(() => { try { const paths: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]"); if (Array.isArray(paths)) setSeen(new Set(paths.filter((path): path is string => typeof path === "string").slice(-2000))) } catch { /* Preferences are optional. */ } }, [storageKey])
  const endpoint = codevalancheRoutePath("/api/codevalanche/workspaces/:param/artifacts", input.workspaceId)
  const { path: readPath, method: readMethod } = codevalancheWorkspaceArtifactsRequests.GET(input.workspaceId)
  const urlFor = useCallback((path?: string, html = false) => `${readPath}?${new URLSearchParams({ expectedWorkspaceId: input.workspaceId, conversationId: input.conversationId ?? "default", ...(path ? { path, ...origin } : { includePages: "1" }), ...(html ? { view: "html" } : {}) })}`, [readPath, input.workspaceId, input.conversationId, origin])
  const readScope = JSON.stringify([storageKey, input.conversationId])
  useEffect(() => { setOpenAttempt(null) }, [readScope, selected, selectedPage?.pageId, boardId])
  useEffect(() => observeArtifactRead(input.visible ? "running" : null, input.workspaceId, async signal => {
    try {
      const response = await requestRouteWithin(urlFor(), { method: readMethod, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, signal), cache: "no-store" })
      const value = await pageResult(response)
      if (value.workspaceId !== input.workspaceId || !Array.isArray(value.documents)) {
        throw new CodevalancheStudioError("artifact_list_read_invalid")
      }
      if (signal.aborted) return false
      const listed = readPublishedPages(value.pages)
      setBoards(readBoards(value.boards))
      setPages(listed)
      setSelectedPage(previous => {
        if (!previous) return null
        const current = listed.find(row => row.pageId === previous.pageId)
        return current ?? (previous.latestVersion === 0 ? previous : null)
      })
      setDocuments(value.documents)
      setCanOpenExternally(value.canOpenExternally === true)
      setListReadState({ scope: readScope, phase: "ready" })
      return true
    } catch (cause) {
      if (!signal.aborted) setListReadState({ scope: readScope, phase: "error", failure: pageFailureKey(cause, "studio.artifacts.error") })
      return false
    }
  }), [input.workspaceId, input.visible, readScope, readMethod, urlFor, retry, input.settledTurn])

  useEffect(() => {
    if (!input.visible || !selected) return
    setReadState(previous => previous?.scope === readScope && previous.path === selected && previous.phase === "ready" ? previous
      : { scope: readScope, path: selected, phase: "loading" })
    return observeArtifactRead("files", input.workspaceId, async signal => {
      try {
        const response = await requestRouteWithin(urlFor(selected), { method: readMethod, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, signal), cache: "no-store" })
        const value = await pageResult(response)
        const document = value.document as WorkspaceArtifactDocument | undefined
        if (value.workspaceId !== input.workspaceId || document?.path !== selected) {
          throw new CodevalancheStudioError("artifact_document_read_invalid")
        }
        if (signal.aborted) return false
        setFile(document)
        setReadState({ scope: readScope, path: selected, phase: "ready" })
        setSeen(previous => {
          if (previous.has(selected)) return previous
          const next = new Set(previous); next.add(selected)
          try { localStorage.setItem(storageKey, JSON.stringify([...next].slice(-2000))) } catch { /* Preferences are optional. */ }
          return next
        })
        return true
      } catch (cause) {
        if (!signal.aborted) {
          setFile(null)
          setReadState({ scope: readScope, path: selected, phase: "error", failure: pageFailureKey(cause, "studio.artifacts.error") })
        }
        return false
      }
    })
  }, [input.workspaceId, input.visible, selected, readScope, storageKey, readMethod, urlFor, retry])
  const ordered = useMemo(() => projectWorkspaceArtifacts(documents, input.conversationId ?? "default") as WorkspaceArtifact[], [documents, input.conversationId])
  function fileOrigin(path: string, record?: WorkspaceArtifact): Record<string, string> {
    if (artifactKind(path) !== "html") return {}
    if (record?.conversationId) return { artifactConversationId: record.conversationId, ...(record.fromAgentCopy ? { artifactFromCopy: "1" } : {}) }
    const conversation = readCodevalancheStudioAgentCopyConversation(input.workspaceId)
    return conversation ? { agentConversationId: conversation } : {}
  }
  function open(path: string, record?: WorkspaceArtifact) {
    const safe = safeArtifactPath(path)
    if (!safe || !artifactKind(safe)) return
    const target = fileOrigin(safe, record)
    if (JSON.stringify(target) !== JSON.stringify(origin)) { setFile(null); setReadState(null); setOrigin(target) }
    setBoardId(null); setSelectedPage(null)
    setTabs(previous => previous.includes(safe) ? previous : [...previous, safe]); setSelected(safe); input.onOpen()
  }
  function select(path: string | null) { setBoardId(null); setSelectedPage(null); setSelected(path) }
  function openPage(page: PublishedPage, version: number | null = null) {
    setBoardId(null); setSelected(null); setPageVersion(version); setSelectedPage(page); input.onOpen()
  }
  function openPageId(pageId: string, version: number | null) {
    openPage(pages.find(row => row.pageId === pageId) ?? { pageId, title: "", latestVersion: 0 }, version)
  }
  function removePage(pageId: string) {
    setPages(previous => previous.filter(page => page.pageId !== pageId))
    setSelectedPage(previous => previous?.pageId === pageId ? null : previous)
    setRetry(value => value + 1)
  }
  const currentRead = selected ? (readState?.path === selected ? readState : null) : listReadState
  const phase = currentRead?.scope === readScope ? currentRead.phase : "loading"
  return { ...input, boards, boardId, openBoardId, pages, openPage, openPageId, pageVersion, setPageVersion, removePage, selectedPage: pages.find(row => row.pageId === selectedPage?.pageId) ?? selectedPage,
    documents: ordered, tabs, selected, selectedOrigin: origin, activePath: input.visible ? selected : null, file: file?.path === selected ? file : null,
    phase,
    readFailure: phase === "error" ? currentRead?.failure : undefined,
    openFailure: openAttempt?.scope === readScope ? openAttempt.failure : undefined,
    refresh: () => { setOpenAttempt(null); setRetry(value => value + 1) },
    error: phase === "error", canOpenExternally, unseenCount: documents.filter(row => !seen.has(row.path)).length, isUnseen: (path: string) => !seen.has(path),
    isOpen: (path: string) => (input.paneOpen ?? input.visible) && tabs.includes(path),
    open, select, close: (path: string) => { setTabs(previous => previous.filter(tab => tab !== path)); if (selected === path) setSelected(null) }, urlFor,
    openDefault: async (path: string, record?: WorkspaceArtifact) => {
      const scope = !record && path === selected ? origin : fileOrigin(path, record)
      const attempt = { scope: readScope }
      setOpenAttempt(attempt)
      try {
        const response = await requestRouteWithin(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "open", path, ...scope, expectedWorkspaceId: input.workspaceId }),
        })
        await pageResult(response)
      } catch (cause) {
        const failure = pageFailureKey(cause, "studio.artifacts.error")
        setOpenAttempt(current => current === attempt ? { ...attempt, failure } : current)
      }
    },
  }
}
