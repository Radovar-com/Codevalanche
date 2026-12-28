"use client"
import { writeCodevalancheWebStorageItem } from "@/lib/ui/codevalancheRenamedWebStorage.ts"
import { ArtifactOpened } from "../../../lib/generated/contracts/workspace-routes/artifact-replies.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceArtifactsRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { z } from "zod"
import { STUDIO_REQUEST_TIMEOUT_MS, studioRequestSignal } from "@/lib/client-runtime/studioRequest.ts"
import { isDraftWorkspaceConversationId } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient.ts"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { takeCodevalancheStudioPageOpen, useCodevalancheStudioPageOpenRequest } from "./codevalancheStudioPageOpenRequest.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { readBoards, readDamagedBoards, type DamagedBoard, type StudioBoard } from "./studioBoard.ts"
import { readDamagedPages, readPublishedPages, type DamagedPage, type PublishedPage } from "./codevalancheStudioPublishedPages.ts"
import { readCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import { projectWorkspaceArtifacts, safeArtifactPath, artifactKind, workspaceArtifactKey, workspaceArtifactRecordKey, type WorkspaceArtifact, type WorkspaceArtifactDocument } from "@/lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { readWorkspaceArtifactDocument, readWorkspaceArtifactList } from "@/lib/codevalanche/workspace/readWorkspaceArtifacts.ts"
import type { ResultComparison } from "./codevalancheStudioResultVersions.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

const ARTIFACT_FALLBACK_MS = 5_000

export function observeArtifactRead(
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

/** The file on screen: which one it is (`key`), its path, and what the engine needs to read exactly that one. */
type ArtifactSelection = { key: string; path: string; origin: Record<string, string> }

// Reading preferences only. Reattach to a live record from the engine before making any file request.
const digest = z.string().regex(/^[0-9a-f]{64}$/iu).nullable()
const resultSide = z.object({ key: z.string(), version: digest, seen: digest.optional() })
const readingPlace = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), key: z.string() }),
  z.object({ kind: z.literal("page"), id: z.string(), version: z.number().int().positive().nullable() }),
  z.object({ kind: z.literal("compare"), a: resultSide, b: resultSide, chosen: z.enum(["a", "b"]) }),
])
type ReadingPlace = z.infer<typeof readingPlace>
function savedPlace(key: string | null): ReadingPlace | null {
  if (!key) return null
  try { return readingPlace.safeParse(JSON.parse(localStorage.getItem(key) ?? "null")).data ?? null }
  catch { return null }
}
function savePlace(key: string | null, place: ReadingPlace | null) {
  // Reading does not depend on available storage. An empty place is read back as none.
  if (key) writeCodevalancheWebStorageItem(() => localStorage, key, JSON.stringify(place))
}

export type ArtifactsInput = { tenantId?: string | null; userId?: string | null; settledTurn?: number; workspaceId: string; workspaceRoot: string; conversationId: string | null; visible: boolean; /** Stays the same when a new task becomes a conversation. */ taskScope?: string; paneOpen?: boolean; onOpen(): void; onShowInFiles(path: string): void
  /** The project's conversations, to name the thread a copy or a comment belongs to. */
  conversations?: readonly { readonly id: string; readonly title: string }[] }
export function useCodevalancheStudioArtifacts(input: ArtifactsInput) {
  const [documents, setDocuments] = useState<WorkspaceArtifact[]>([])
  const [boards,setBoards] = useState<StudioBoard[]>([])
  const [damagedBoards,setDamagedBoards] = useState<DamagedBoard[]>([])
  const [boardId,setBoardId] = useState<string|null>(null)
  // F07: two results side by side. Kept while the person visits an author and comes back.
  const [comparison, setComparison] = useState<ResultComparison | null>(null)
  function openBoardId(id:string) {
    chose()
    setComparison(null); setSelectedPage(null); setSelected(null); setPageVersion(null); setBoardId(id); input.onOpen()
  }
  const [pages, setPages] = useState<PublishedPage[]>([])
  const [damagedPages, setDamagedPages] = useState<DamagedPage[]>([])
  const [selectedPage, setSelectedPage] = useState<PublishedPage | null>(null)
  const [pageVersion, setPageVersion] = useState<number | null>(null)
  const [tabs, setTabs] = useState<string[]>([])
  const [selection, setSelected] = useState<ArtifactSelection | null>(null)
  const [file, setFile] = useState<{ scope: string; key: string; document: WorkspaceArtifactDocument } | null>(null)
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const [openAttempt, setOpenAttempt] = useState<{ scope: string; failure?: ReturnType<typeof pageFailureKey> } | null>(null)
  const [listReadState, setListReadState] = useState<{ scope: string; failure?: ReturnType<typeof pageFailureKey>; phase: "error" | "ready" } | null>(null)
  const [readState, setReadState] = useState<{ scope: string; key: string; failure?: ReturnType<typeof pageFailureKey>; phase: "loading" | "error" | "ready" } | null>(null)
  const [retry, setRetry] = useState(0)
  const [canOpenExternally, setCanOpenExternally] = useState(false)
  // The list as an answer in the chat needs it, while this pane is closed: read once per settled turn.
  const [variants, setVariants] = useState<"unasked" | "wanted">("unasked")
  const [variantRows, setVariantRows] = useState<WorkspaceArtifact[]>([])
  const storageKey = `codevalanche.artifacts.seen.v1:${input.workspaceId}:${input.workspaceRoot}`
  const readScope = JSON.stringify([input.tenantId, input.userId, input.workspaceId, input.workspaceRoot, input.conversationId])
  // Every new task has the same draft id, so a place kept under it would open in the next one.
  const isDraft = input.conversationId !== null && isDraftWorkspaceConversationId(input.conversationId)
  const readingKey = input.tenantId && input.userId && input.conversationId && !isDraft ? "codevalanche.artifacts.place.v1:" + readScope : null
  const [scope, setScope] = useState({ read: readScope, draftOf: isDraft ? input.taskScope : undefined })
  // Any explicit selection cancels a late restore, even when the list is still loading.
  const restore = useRef<{ scope: string; place: ReadingPlace | null } | null>(null)
  if (restore.current?.scope !== readScope) restore.current = { scope: readScope, place: savedPlace(readingKey) }
  function chose() { if (restore.current?.scope === readScope) restore.current.place = null }
  // The first message turns a new task into a conversation: what is open in it stays open.
  if (scope.read !== readScope && scope.draftOf !== undefined && scope.draftOf === input.taskScope) setScope({ read: readScope, draftOf: undefined })
  else if (scope.read !== readScope) {
    setComparison(null); setVariantRows([]); setBoards([]); setDamagedBoards([]); setBoardId(null); setPages([]); setDamagedPages([]); setSelectedPage(null); setPageVersion(null)
    setReadState(null); setListReadState(null); setScope({ read: readScope, draftOf: isDraft ? input.taskScope : undefined }); setDocuments([]); setTabs([]); setSelected(null); setFile(null); setSeen(new Set()); setOpenAttempt(null); setCanOpenExternally(false)
  }
  useEffect(() => { try { const paths: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]"); if (Array.isArray(paths)) setSeen(new Set(paths.filter((path): path is string => typeof path === "string").slice(-2000))) } catch { /* Preferences are optional. */ } }, [storageKey])
  const endpoint = codevalancheRoutePath("/api/codevalanche/workspaces/:param/artifacts", input.workspaceId)
  const { path: readPath, method: readMethod } = codevalancheWorkspaceArtifactsRequests.GET(input.workspaceId)
  const urlFor = useCallback((path?: string, html = false, origin: Record<string, string> = {}) => `${readPath}?${new URLSearchParams({ expectedWorkspaceId: input.workspaceId, conversationId: input.conversationId ?? "default", ...(path ? { path, ...origin } : { includePages: "1" }), ...(html ? { view: "html" } : {}) })}`, [readPath, input.workspaceId, input.conversationId])
  useEffect(() => {
    if (restore.current?.scope !== readScope || restore.current.place) return
    const savedSide = ({ row, version, seen }: ResultComparison["a"]) => ({ key: workspaceArtifactRecordKey(row), version, seen })
    savePlace(readingKey, comparison ? { kind: "compare", a: savedSide(comparison.a), b: savedSide(comparison.b), chosen: comparison.chosen }
      : selectedPage ? { kind: "page", id: selectedPage.pageId, version: pageVersion }
      : selection ? { kind: "file", key: selection.key } : null)
  }, [readingKey, readScope, comparison, selectedPage, pageVersion, selection])
  useEffect(() => { setOpenAttempt(null) }, [readScope, selection?.key, selectedPage?.pageId, boardId])
  useEffect(() => observeArtifactRead(input.visible ? "running" : null, input.workspaceId, async signal => {
    try {
      const response = await requestRouteWithin(urlFor(), { method: readMethod, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, signal), cache: "no-store" })
      const value = readWorkspaceArtifactList(await pageResult(response), input.workspaceId)
      if (!value) {
        throw new CodevalancheStudioError("artifact_list_read_invalid")
      }
      if (signal.aborted) return false
      const listed = readPublishedPages(value.pages), unreadable = readDamagedPages(value.pages)
      setBoards(readBoards(value.boards)); setDamagedBoards(readDamagedBoards(value.boards))
      setPages(listed); setDamagedPages(unreadable)
      setSelectedPage(previous => {
        if (!previous) return null
        const current = listed.find(row => row.pageId === previous.pageId)
        // An open page whose file can't be read now stays, with what is being written on it; only a removed one closes.
        return current ?? (previous.latestVersion === 0 || unreadable.some(row => row.pageId === previous.pageId) ? previous : null)
      })
      if (!value.incomplete || value.documents.length) setDocuments(value.documents)
      const pending = restore.current
      if (pending?.scope === readScope && pending.place && !value.incomplete) {
        const saved = pending.place
        pending.place = null
        const find = (key: string) => value.documents.find(row => !row.missing && workspaceArtifactRecordKey(row) === key)
        if (saved.kind === "file") {
          // Opened from a message it is named by its conversation, also where that conversation writes in the project itself.
          const row = find(saved.key) ?? value.documents.find(row => !row.missing && !row.fromAgentCopy
            && row.conversationId === input.conversationId && workspaceArtifactKey(row.path, row.conversationId) === saved.key)
          if (row && safeArtifactPath(row.path) && artifactKind(row.path)) {
            setTabs([saved.key])
            setSelected({ key: saved.key, path: row.path, origin: fileOrigin(row.path, row) })
          } else savePlace(readingKey, null)
        } else if (saved.kind === "page") {
          const page = listed.find(row => row.pageId === saved.id)
          if (page) { setSelectedPage(page); setPageVersion(saved.version) }
          else if (!unreadable.some(row => row.pageId === saved.id)) savePlace(readingKey, null)
        } else {
          const a = find(saved.a.key), b = find(saved.b.key)
          if (a && b) setComparison({ a: { row: a, version: saved.a.version, seen: saved.a.seen },
            b: { row: b, version: saved.b.version, seen: saved.b.seen }, chosen: saved.chosen })
          else savePlace(readingKey, null)
        }
      }
      setCanOpenExternally(value.canOpenExternally)
      setListReadState({ scope: readScope, phase: value.incomplete ? "error" : "ready" })
      return !value.incomplete
    } catch (cause) {
      if (!signal.aborted) setListReadState({ scope: readScope, phase: "error", failure: pageFailureKey(cause, "studio.artifacts.error") })
      return false
    }
  }), [input.workspaceId, input.visible, readScope, readMethod, urlFor, retry, input.settledTurn])

  useEffect(() => {
    if (variants === "unasked" || input.visible) return
    const controller = new AbortController()
    void requestRouteWithin(urlFor(), { method: readMethod, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, controller.signal), cache: "no-store" })
      .then(response => pageResult(response)).then(value => {
        if (controller.signal.aborted) return
        const list = readWorkspaceArtifactList(value, input.workspaceId)
        if (list && (!list.incomplete || list.documents.length)) setVariantRows(list.documents)
      }).catch(() => { /* The answer only offers what was read. */ })
    return () => controller.abort()
  }, [variants, input.visible, input.workspaceId, readMethod, urlFor, input.settledTurn])

  useEffect(() => {
    if (!input.visible || !selection) return
    const { key, path, origin } = selection
    setReadState(previous => previous?.scope === readScope && previous.key === key && previous.phase === "ready" ? previous
      : { scope: readScope, key, phase: "loading" })
    return observeArtifactRead("files", input.workspaceId, async signal => {
      try {
        const response = await requestRouteWithin(urlFor(path, false, origin), { method: readMethod, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, signal), cache: "no-store" })
        const document = readWorkspaceArtifactDocument(await pageResult(response), input.workspaceId, path)
        if (!document) {
          throw new CodevalancheStudioError("artifact_document_read_invalid")
        }
        if (signal.aborted) return false
        setFile({ scope: readScope, key, document })
        setReadState({ scope: readScope, key, phase: "ready" })
        setSeen(previous => {
          if (previous.has(key)) return previous
          const next = new Set(previous); next.add(key)
          try { localStorage.setItem(storageKey, JSON.stringify([...next].slice(-2000))) } catch { /* Preferences are optional. */ }
          return next
        })
        return true
      } catch (cause) {
        if (!signal.aborted) {
          const failure = pageFailureKey(cause, "studio.artifacts.error")
          // A refresh that failed says nothing about what was read before; only a file that is gone is taken away.
          if (failure === "studio.artifacts.fileGone") setFile(null)
          setReadState({ scope: readScope, key, phase: "error", failure })
        }
        return false
      }
    })
  }, [input.workspaceId, input.visible, selection, readScope, storageKey, readMethod, urlFor, retry])
  const ordered = useMemo(() => projectWorkspaceArtifacts(documents, input.conversationId ?? "default"), [documents, input.conversationId])
  function fileOrigin(path: string, record?: WorkspaceArtifact): Record<string, string> {
    if (record?.conversationId) return { artifactConversationId: record.conversationId, ...(record.fromAgentCopy ? { artifactFromCopy: "1" } : {}) }
    const conversation = readCodevalancheStudioAgentCopyConversation(input.workspaceId)
    return conversation ? { agentConversationId: conversation } : {}
  }
  function keyOf(path: string, record?: WorkspaceArtifact) {
    return record ? workspaceArtifactRecordKey({ ...record, path }) : workspaceArtifactKey(path, fileOrigin(path).agentConversationId)
  }
  /** `author`: the thread whose message names the file, when that is not the open conversation. */
  function open(path: string, record?: WorkspaceArtifact, author?: string) {
    const safe = safeArtifactPath(path)
    if (!safe || !artifactKind(safe)) return
    chose()
    const next = author && !record ? { key: workspaceArtifactKey(safe, author), path: safe, origin: { agentConversationId: author } }
      : { key: keyOf(safe, record), path: safe, origin: fileOrigin(safe, record) }
    setComparison(null); setBoardId(null); setSelectedPage(null)
    setTabs(previous => previous.includes(next.key) ? previous : [...previous, next.key])
    // The same file from another place (its chat, the list) is still one read.
    setSelected(previous => previous && previous.key === next.key && JSON.stringify(previous.origin) === JSON.stringify(next.origin) ? previous : next); input.onOpen()
  }
  function showList() { chose(); savePlace(readingKey, null); setPageVersion(null); setComparison(null); setBoardId(null); setSelectedPage(null); setSelected(null) }
  function openPage(page: PublishedPage, version: number | null = null) {
    chose()
    setComparison(null); setBoardId(null); setSelected(null); setPageVersion(version); setSelectedPage(page); input.onOpen()
  }
  function openPageId(pageId: string, version: number | null) {
    openPage(pages.find(row => row.pageId === pageId) ?? { pageId, title: "", latestVersion: 0 }, version)
  }
  // Chosen on the Pages screen: opened once its project and conversation are the ones on screen.
  const openRequest = useCodevalancheStudioPageOpenRequest()
  useEffect(() => {
    if (!openRequest) return
    const target = takeCodevalancheStudioPageOpen(input.workspaceId, input.conversationId)
    if (!target) return
    if ("file" in target) open(target.file.path, target.file)
    else if ("boardId" in target) openBoardId(target.boardId)
    else openPageId(target.pageId, null)
    // The request and the screen it waits for are the only triggers.
  }, [openRequest, input.workspaceId, input.conversationId])
  function compare(next: ResultComparison) { chose(); setBoardId(null); setSelectedPage(null); setSelected(null); setComparison(next); input.onOpen() }
  const wantVariants = useCallback(() => setVariants("wanted"), [])
  function removePage(pageId: string) {
    setPages(previous => previous.filter(page => page.pageId !== pageId))
    setSelectedPage(previous => previous?.pageId === pageId ? null : previous)
    setRetry(value => value + 1)
  }
  const selected = selection?.path ?? null
  const currentRead = selection ? (readState?.key === selection.key ? readState : null) : listReadState
  const phase = currentRead?.scope === readScope ? currentRead.phase : "loading"
  return { ...input, readingKey, boards, damagedBoards, boardId, openBoardId, comparison, compare, wantVariants, variantRows: input.visible ? documents : variantRows, pages, damagedPages, openPage, openPageId, pageVersion, setPageVersion, removePage, selectedPage: pages.find(row => row.pageId === selectedPage?.pageId) ?? selectedPage,
    documents: ordered, selected, selectedKey: selection?.key ?? null, selectedOrigin: selection?.origin,
    activePath: input.visible && selection && selection.key === keyOf(selection.path) ? selection.path : null, file: selection && file?.key === selection.key && file.scope === readScope ? file.document : null,
    phase,
    readFailure: phase === "error" ? currentRead?.failure : undefined,
    openFailure: openAttempt?.scope === readScope ? openAttempt.failure : undefined,
    refresh: () => { setOpenAttempt(null); setRetry(value => value + 1) },
    error: phase === "error", canOpenExternally, unseenCount: ordered.filter(row => !seen.has(workspaceArtifactRecordKey(row))).length, isUnseen: (key: string) => !seen.has(key),
    isOpen: (path: string) => (input.paneOpen ?? input.visible) && tabs.includes(keyOf(path)),
    open, showList,
    openDefault: async (path: string, record?: WorkspaceArtifact) => {
      const scope = !record && path === selection?.path ? selection.origin : fileOrigin(path, record)
      const attempt = { scope: readScope }
      const failed = (cause?: unknown) => {
        const failure = pageFailureKey(cause, "studio.artifacts.error")
        setOpenAttempt(current => current === attempt ? { ...attempt, failure } : current)
      }
      setOpenAttempt(attempt)
      try {
        const response = await requestRouteWithin(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "open", path, ...scope, expectedWorkspaceId: input.workspaceId }),
        })
        const receipt = await pageResult(response)
        if (response.status !== 200 || !ArtifactOpened.safeParse(receipt).success) failed()
      } catch (cause) {
        failed(cause)
      }
    },
  }
}
