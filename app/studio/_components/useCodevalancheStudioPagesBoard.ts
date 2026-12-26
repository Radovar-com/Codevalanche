"use client"
import { useEffect, useMemo, useRef, useState } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceArtifactsRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { STUDIO_REQUEST_TIMEOUT_MS, studioRequestSignal } from "@/lib/client-runtime/studioRequest.ts"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient.ts"
import { pageResult } from "./codevalancheStudioPageFailures.ts"
import {
  listCodevalancheStudioPagesBoard, readCodevalancheStudioPagesBoardRows,
  type CodevalancheStudioPagesBoardRows,
} from "./codevalancheStudioPagesBoardModel.ts"

const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
const PARALLEL_READS = 4
/** While agents work, one round of reads at most this often. */
const REFRESH_MS = 10_000

// Kept for this window, so coming back to the screen shows the list at once.
let remembered: ReadonlyMap<string, CodevalancheStudioPagesBoardRows> = new Map()

async function readProject(workspaceId: string, signal: AbortSignal) {
  const { path, method } = codevalancheWorkspaceArtifactsRequests.GET(workspaceId)
  const response = await requestRouteWithin(`${path}?${new URLSearchParams({ expectedWorkspaceId: workspaceId, includePages: "only" })}`,
    { method, signal: studioRequestSignal(STUDIO_REQUEST_TIMEOUT_MS, signal), cache: "no-store" })
  return readCodevalancheStudioPagesBoardRows(await pageResult(response), workspaceId)
}

/** The pages and boards of every given project; a project that fails keeps what it showed before. */
export function useCodevalancheStudioPagesBoard(projects: Parameters<typeof listCodevalancheStudioPagesBoard>[0]) {
  const [rows, setRows] = useState(remembered)
  /** null until every project has answered once. */
  const [outcome, setOutcome] = useState<"complete" | "incomplete" | null>(null)
  const refreshRef = useRef<() => void>(() => {})
  const ids = JSON.stringify(projects.map(project => project.id))

  useEffect(() => {
    const lifetime = new AbortController()
    const { signal } = lifetime
    let reading = false, again = false, startedAt = -Infinity
    let timer: number | undefined

    async function refresh() {
      window.clearTimeout(timer)
      timer = undefined
      if (signal.aborted) return
      if (reading) { again = true; return }
      reading = true
      startedAt = performance.now()
      const queue: string[] = JSON.parse(ids)
      let failed = false
      await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
        for (let id = queue.shift(); id !== undefined && !signal.aborted; id = queue.shift()) {
          const workspaceId = id
          const answer = await readProject(workspaceId, signal).catch(() => null)
          if (signal.aborted) return
          if (!answer) { failed = true; continue }
          remembered = new Map(remembered).set(workspaceId, answer)
          setRows(remembered)
        }
      }))
      reading = false
      if (signal.aborted) return
      setOutcome(failed ? "incomplete" : "complete")
      if (again) { again = false; schedule() }
    }
    function schedule() {
      if (signal.aborted || timer !== undefined || document.visibilityState === "hidden") return
      if (reading) { again = true; return }
      timer = window.setTimeout(() => void refresh(), Math.max(0, startedAt + REFRESH_MS - performance.now()))
    }

    refreshRef.current = () => void refresh()
    void refresh()
    // An agent that just finished may have made a page.
    const unsubscribe = getStateNotificationClient().subscribe("running", schedule)
    document.addEventListener("visibilitychange", schedule)
    return () => {
      lifetime.abort()
      window.clearTimeout(timer)
      unsubscribe()
      document.removeEventListener("visibilitychange", schedule)
    }
  }, [ids])

  const items = useMemo(() => listCodevalancheStudioPagesBoard(projects, rows), [projects, rows])
  return { items, loading: outcome === null, incomplete: outcome === "incomplete", retry: () => refreshRef.current() }
}
