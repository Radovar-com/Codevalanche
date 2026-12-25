"use client"

import { useBrowserRemoteSurface } from "../../../lib/browser-remote/BrowserRemoteSurfaceContext.tsx"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useRef, useState } from "react"

import type { CodevalancheStudioGitChangesSnapshot } from "./codevalancheStudioGitChangesModel.ts"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent.ts"
import { readCodevalancheStudioAgentCopyConversation, useCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import { requestCodevalancheWorkspaceBranchRead } from "./codevalancheStudioWorkspaceBranchEvent.ts"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"

/** The files a snapshot lists as changed, each counted once (a file staged and edited again is one file). */
export function countCodevalancheStudioChangedFiles(
  snapshot: Pick<CodevalancheStudioGitChangesSnapshot, "staged" | "unstaged" | "untracked">,
): number {
  return new Set([...snapshot.staged, ...snapshot.unstaged, ...snapshot.untracked].map((change) => change.path)).size
}

/** Asks the badge to read the repository again (a run ended). */
const CODEVALANCHE_STUDIO_CHANGED_FILES_READ_EVENT = "codevalanche:studio-changed-files-read"

/**
 * The Changes pane changed the repository itself (a commit, stage, discard):
 * the badge reads it again. Before this a commit left the old "2" on the
 * Changes button (1.1.72.11 probe, 21 Nov 2026).
 */
export function requestCodevalancheStudioChangedFileCountRead(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_CHANGED_FILES_READ_EVENT))
}

/** Calls `onRead` when the repository should be read again (a run ended, another surface committed); returns the unsubscribe. */
export function subscribeCodevalancheStudioChangedFilesRead(onRead: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  window.addEventListener(CODEVALANCHE_STUDIO_CHANGED_FILES_READ_EVENT, onRead)
  return () => window.removeEventListener(CODEVALANCHE_STUDIO_CHANGED_FILES_READ_EVENT, onRead)
}

/** A burst of saves or a run's last edits read the repository once. */
const CODEVALANCHE_STUDIO_CHANGED_FILE_COUNT_DEBOUNCE_MS = 1200

/**
 * The Changes button's badge (owner, 14 Oct 2026): how many files of the
 * project differ from its last commit, from the same Git status entries as the
 * Changes pane. The remote browser keeps its existing full-read contract.
 *
 * No polling: it reads when the project is shown, when the Studio says the
 * project's files changed (a save, a create, a restore), and when `refreshKey`
 * moves (the shell passes which runs are live, so a run that ends is read
 * after its edits), and when the person comes back to the window (a commit or a
 * branch switch made in another program). The last two can move the checkout,
 * so the project's branch name is read again too. Null when the project is not a repository or could not be
 * read: no badge is better than a wrong one.
 */
export function useCodevalancheStudioChangedFileCount(input: {
  workspaceId: string | null
  refreshKey?: string
}): number | null {
  const workspaceId = input.workspaceId
  const conversation = useCodevalancheStudioAgentCopyConversation(workspaceId ?? "")
  const remote = useBrowserRemoteSurface()
  const key = JSON.stringify([workspaceId, conversation, remote])
  const [state, setState] = useState<{ key: string; count: number } | null>(null)
  const sequence = useRef(0)

  useEffect(() => {
    setState(null)
    if (!workspaceId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    const { signal } = controller
    const read = async () => {
      // The pane can set the scope in a layout effect after this render.
      if (readCodevalancheStudioAgentCopyConversation(workspaceId) !== conversation) return
      const current = ++sequence.current
      try {
        const response = await requestCodevalancheWorkspace(workspaceId, remote ? "/git?view=changes" : "/git?view=changes-count", {
          method: "GET", cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, signal,
        })
        const body = await response.json() as { ok?: boolean; changedFileCount?: number; changes?: CodevalancheStudioGitChangesSnapshot } | null
        if (signal.aborted || current !== sequence.current) return
        const count = remote && body?.changes ? countCodevalancheStudioChangedFiles(body.changes) : body?.changedFileCount
        setState(response.ok && body?.ok === true && typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? { key, count } : null)
      } catch {
        if (!signal.aborted && current === sequence.current) setState(null)
      }
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { void read() }, CODEVALANCHE_STUDIO_CHANGED_FILE_COUNT_DEBOUNCE_MS)
    }
    void read()
    const unsubscribe = subscribeCodevalancheStudioWorkspaceFilesChanged((changed) => {
      if (changed === null || changed === workspaceId) schedule()
    })
    const onRead = () => schedule()
    const onFocus = () => {
      schedule()
      requestCodevalancheWorkspaceBranchRead(workspaceId)
    }
    window.addEventListener(CODEVALANCHE_STUDIO_CHANGED_FILES_READ_EVENT, onRead)
    window.addEventListener("focus", onFocus)
    return () => {
      controller.abort()
      unsubscribe()
      window.removeEventListener("focus", onFocus)
      window.removeEventListener(CODEVALANCHE_STUDIO_CHANGED_FILES_READ_EVENT, onRead)
      clearTimeout(timer)
    }
  }, [workspaceId, conversation, remote, key])

  const refreshKey = input.refreshKey ?? ""
  const firstKey = useRef(true)
  useEffect(() => {
    if (firstKey.current) {
      firstKey.current = false
      return
    }
    requestCodevalancheStudioChangedFileCountRead()
    if (workspaceId) requestCodevalancheWorkspaceBranchRead(workspaceId)
  }, [refreshKey])

  return state?.key === key ? state.count : null
}
