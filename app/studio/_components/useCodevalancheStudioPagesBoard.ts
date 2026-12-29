"use client"
import { useEffect, useMemo, useRef, useState } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceArtifactsRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { STUDIO_REQUEST_TIMEOUT_MS, studioRequestSignal } from "@/lib/client-runtime/studioRequest.ts"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient.ts"
import { pageResult } from "./codevalancheStudioPageFailures.ts"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent.ts"
import {
  listCodevalancheStudioPagesBoard, readCodevalancheStudioPagesBoardRows, recordedFiles,
  type CodevalancheStudioPagesBoardRows,
} from "./codevalancheStudioPagesBoardModel.ts"

const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
const PARALLEL_READS = 4
const REFRESH_MS = 10_000

type BoardProject = Parameters<typeof listCodevalancheStudioPagesBoard>[0][number] & {
  readonly tenantId?: string
  readonly ownerId?: string
  readonly createdAt?: string
}
type BoardProjectRows = CodevalancheStudioPagesBoardRows & { mediaRevision?: string }
type BoardProjectKey = [id: string, key: string]
class DamagedListError extends Error {}
const scope = (p: BoardProject) => JSON.stringify([p.id, p.tenantId, p.ownerId, p.rootDir, p.createdAt])
const empty: BoardProjectRows = { pages: [], boards: [], damagedPages: [], damagedBoards: [], changedAt: {} }
const pageContent = ({ pages, boards, damagedPages, damagedBoards, createdAt, changedAt }: BoardProjectRows) =>
  JSON.stringify([pages, boards, damagedPages, damagedBoards, createdAt, changedAt])

/** The project's lists, or why it has none here. `gone`: its folder was moved, replaced or deleted, or it is
 * not this person's. Opening that project says so and offers to choose the folder again; Pages has nothing to add.
 * `locked`: the folder is there, but something keeps it closed. */
async function read(id: string, query: Record<string, string>, signal: AbortSignal) {
  const { path, method } = codevalancheWorkspaceArtifactsRequests.GET(id)
  const response = await requestRouteWithin(`${path}?${new URLSearchParams({ expectedWorkspaceId: id, ...query })}`,
    { method, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, signal), cache: "no-store" })
  // Both lists pass the same workspace admission.
  if ([401, 403, 404].includes(response.status)) return "gone"
  if (response.status === 409 || response.status === 423) {
    const body = await response.json()
    if (body?.ok === false && response.status === 423 && body.code === "folder_access_denied") return "locked"
    if (body?.ok === false && response.status === 409 && (body.code === "folder_replaced" || body.code === "folder_unavailable")) return "gone"
    // The page store itself is damaged. That does not revoke access, and nothing the person presses repairs it.
    if (body?.ok === false && body.code === "page_data_invalid") throw new DamagedListError(body.code)
    throw new Error("artifact_list_unavailable")
  }
  // So is a history the file list cannot read.
  if (response.status === 400) throw new DamagedListError("artifact_path_refused")
  const body = await pageResult(response)
  if (body.workspaceId !== id) throw new Error("artifact_workspace_mismatch")
  return body
}

// Kept for this window, so coming back to the screen shows the lists at once.
// The key carries the owner and the folder; every visit still reads them again.
let remembered: ReadonlyMap<string, BoardProjectRows> = new Map()

/** Read the page store first. The second pass is conditional on the engine's
 * publication and file revisions, never the project's displayed date. */
export function useCodevalancheStudioPagesBoard(projects: readonly BoardProject[]) {
  const [rows, setRows] = useState(remembered)
  const retained = useRef(rows)
  /** The projects whose lists could not be read, though reading again can help; null until every project answered. */
  const [unread, setUnread] = useState<readonly string[] | null>(null)
  const refreshRef = useRef<() => void>(() => {})
  const ids = JSON.stringify(projects.map(project => [project.id, scope(project)]))

  useEffect(() => {
    const lifetime = new AbortController()
    const { signal } = lifetime
    const entries: BoardProjectKey[] = JSON.parse(ids)
    const active = new Set(entries.map(([, key]) => key))
    // Drop removed projects. A new profile or replacement at the same id
    // starts with its own results, even while the first request is in flight.
    const current = new Map([...retained.current].filter(([key]) => active.has(key)))
    function publish() {
      retained.current = remembered = new Map(current)
      setRows(retained.current)
    }
    if (current.size !== retained.current.size) publish()
    setUnread(null)
    let reading = false, readingMedia = false, startedAt = -Infinity
    let timer: number | undefined
    const pendingPages = new Set<BoardProjectKey>()
    const pendingMedia = new Set<BoardProjectKey>()
    const unsettled = new Set(active)
    const pageFailures = new Set<string>()
    const mediaFailures = new Set<string>()
    const denied = new Set<string>()
    const pageGeneration = new Map<string, number>()

    async function pass(media: boolean, batch: BoardProjectKey[]) {
      const failures = media ? mediaFailures : pageFailures
      let next = 0
      await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
        while (!signal.aborted && next < batch.length) {
          const pair = batch[next++]
          const [id, key] = pair
          if (media) pendingMedia.delete(pair)
          if (media && denied.has(key)) continue
          const generation = pageGeneration.get(key) ?? 0
          const before = current.get(key)
          const revision = before?.mediaRevision
          const query: Record<string, string> = media ? { recordedMedia: "1" } : { includePages: "only" }
          if (media && revision) query.ifMediaRevision = revision
          try {
            const answer = await read(id, query, signal)
            const refused = answer === "gone" || answer === "locked"
            // Reconfirming identical pages must not starve a slow file list.
            // A replacement or denial always retires it. An old refusal never
            // overrides a later successful workspace check, even on equal pages.
            if (signal.aborted || (media && (denied.has(key) || before !== current.get(key)
              || (refused && generation !== (pageGeneration.get(key) ?? 0))))) continue
            if (media || refused) unsettled.delete(key)
            if (refused) {
              pageFailures.delete(key)
              mediaFailures.delete(key)
              if (answer === "locked") failures.add(key)
              if (!media) pageGeneration.set(key, generation + 1)
              denied.add(key)
              if (!current.delete(key)) continue
            } else if (!media) {
              const pages = readCodevalancheStudioPagesBoardRows(answer, id)
              if (!pages) { failures.add(key); continue }
              failures.delete(key)
              pageGeneration.set(key, generation + 1)
              denied.delete(key)
              const prior = current.get(key)
              if (prior && pageContent(prior) === pageContent(pages)) continue
              // A new page set, including re-entry after a refusal, still needs its own media decision.
              unsettled.add(key)
              current.set(key, { ...pages, documents: prior?.documents, mediaRevision: prior?.mediaRevision })
            } else if (answer.unchanged === true) {
              if (revision && answer.mediaRevision === revision) failures.delete(key)
              else failures.add(key)
              continue
            } else if (Array.isArray(answer.documents)) {
              const token = answer.mediaRevision
              current.set(key, { ...(before ?? empty), documents: recordedFiles(answer.documents),
                mediaRevision: typeof token === "string" && token.length <= 64 ? token : undefined })
              failures.delete(key)
            } else { failures.add(key); continue }
            publish()
          } catch (error) {
            // A broken history must not replace good pages or last known files.
            if (signal.aborted || (media && (denied.has(key) || before !== current.get(key)))) continue
            if (media) unsettled.delete(key)
            if (error instanceof DamagedListError) failures.delete(key)
            else failures.add(key)
          }
        }
      }))
    }

    async function mediaPass() {
      if (readingMedia) return
      readingMedia = true
      do {
        await pass(true, [...pendingMedia])
        if (signal.aborted) return
        if (!unsettled.size) setUnread(entries.filter(([, key]) => pageFailures.has(key) || mediaFailures.has(key)).map(([id]) => id))
      } while (pendingMedia.size)
      readingMedia = false
    }
    async function refresh() {
      window.clearTimeout(timer)
      timer = undefined
      if (signal.aborted || reading) return
      const batch = [...pendingPages]
      pendingPages.clear()
      reading = true
      startedAt = performance.now()
      await pass(false, batch)
      reading = false
      if (signal.aborted) return
      // Even if a previous media read is slow, a new page refresh is independent.
      for (const pair of batch) pendingMedia.add(pair)
      void mediaPass()
      schedule()
    }
    function schedule() {
      if (!pendingPages.size || signal.aborted || reading || timer !== undefined || document.visibilityState === "hidden") return
      timer = window.setTimeout(() => void refresh(), Math.max(0, startedAt + REFRESH_MS - performance.now()))
    }
    function enqueue(id?: string | null) {
      for (const pair of entries) if (!id || pair[0] === id) pendingPages.add(pair)
    }
    const all = () => { enqueue(); schedule() }
    refreshRef.current = () => { enqueue(); void refresh() }
    refreshRef.current()
    const unsubscribe = getStateNotificationClient().subscribe("running", all)
    const files = subscribeCodevalancheStudioWorkspaceFilesChanged(id => {
      enqueue(id)
      schedule()
    })
    document.addEventListener("visibilitychange", all)
    return () => {
      lifetime.abort()
      window.clearTimeout(timer)
      unsubscribe()
      files()
      document.removeEventListener("visibilitychange", all)
    }
  }, [ids])

  const items = useMemo(() => {
    const visible = new Map<string, BoardProjectRows>()
    for (const project of projects) {
      const row = rows.get(scope(project))
      if (row) visible.set(project.id, row)
    }
    return listCodevalancheStudioPagesBoard(projects, visible)
  }, [projects, rows])
  const unreadProjects = useMemo(() => projects.filter(project => unread?.includes(project.id)).map(project => project.name), [projects, unread])
  return { items, loading: unread === null, unreadProjects, retry: () => refreshRef.current() }
}
