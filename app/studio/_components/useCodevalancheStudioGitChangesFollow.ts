import { readGitStatus } from "../../../lib/codevalanche/workspace/git/readGitStatus.ts"
import { gitReadMethod } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react"

import type { CodevalancheStudioGitChangesSnapshot } from "./codevalancheStudioGitChangesModel"
import { requestCodevalancheWorkspaceBranchRead } from "./codevalancheStudioWorkspaceBranchEvent.ts"
import { dispatchCodevalancheStudioWorkspaceFilesChanged, subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent.ts"
import { requestCodevalancheStudioChangedFileCountRead, subscribeCodevalancheStudioChangedFilesRead } from "./useCodevalancheStudioChangedFileCount.ts"

/** A run's last edits read the repository once. */
const QUIET_READ_DELAY_MS = 600

type CodevalancheStudioGitChangesAnnounced = ReturnType<typeof useCodevalancheStudioGitChangesAnnounced>

/** What Changes tells the rest of the window. Its own news never makes it read again. */
export function useCodevalancheStudioGitChangesAnnounced(enabled: boolean) {
  const announcing = useRef(false)
  const shownToken = useRef<string | null>(null)
  return useMemo(() => {
    const announce = (change: () => void) => {
      if (!enabled) return
      announcing.current = true
      change()
      announcing.current = false
    }
    return {
      enabled,
      isAnnouncing: () => announcing.current,
      /** The badge on the Changes button follows a list that turned out to be newer. */
      listShown(changes: CodevalancheStudioGitChangesSnapshot) {
        const newer = shownToken.current !== null && shownToken.current !== changes.statusToken
        shownToken.current = changes.statusToken
        if (newer) announce(requestCodevalancheStudioChangedFileCountRead)
      },
      /** The panel changed the repository itself and shows the answer already. */
      changed(changes: CodevalancheStudioGitChangesSnapshot | undefined) {
        if (changes) shownToken.current = changes.statusToken
        announce(requestCodevalancheStudioChangedFileCountRead)
      },
      branchSwitched(workspaceId: string) {
        requestCodevalancheWorkspaceBranchRead(workspaceId)
        announce(() => dispatchCodevalancheStudioWorkspaceFilesChanged(workspaceId))
      },
    }
  }, [enabled])
}

/**
 * An agent, the editor or another program changed the files while the list
 * was open. It is read again without a word, but never under a choice the
 * person is making: what they chose stays with the version it was made on, and
 * the list follows after it.
 */
export function useCodevalancheStudioGitChangesFollow(input: {
  readonly workspaceId: string | null
  readonly request: typeof fetch
  readonly url: (workspaceId: string) => string
  readonly announced: CodevalancheStudioGitChangesAnnounced
  /** The panel's own count of list reads: the newest one wins. */
  readonly requestSeq: MutableRefObject<number>
  readonly fragmentEditor: { readonly current: HTMLDivElement | null }
  readonly undisturbed: boolean
  readonly onNewer: (changes: CodevalancheStudioGitChangesSnapshot) => void
}): void {
  const { workspaceId, request, url, announced, requestSeq, fragmentEditor, undisturbed } = input
  /** Something changed while the person was choosing. */
  const newerOnDisk = useRef(false)
  const latest = useRef(input)
  latest.current = input
  const readQuietly = useCallback(async () => {
    if (!workspaceId) return
    const disturbed = () => !latest.current.undisturbed || fragmentEditor.current !== null
    newerOnDisk.current = disturbed()
    if (newerOnDisk.current) return
    const seq = ++requestSeq.current
    try {
      const response = await request(
        url(workspaceId),
        { method: gitReadMethod, cache: "no-store" },
      )
      const body = readGitStatus(await response.json())
      if (seq !== requestSeq.current || !response.ok || !body.ok || !body.changes) return
      if (disturbed()) { newerOnDisk.current = true; return }
      latest.current.onNewer(body.changes)
      announced.listShown(body.changes)
    } catch {
      // The list on screen stays, and is read again after the next choice; Refresh says what is wrong.
      newerOnDisk.current = true
    }
  }, [announced, fragmentEditor, request, requestSeq, url, workspaceId])
  useEffect(() => {
    if (!workspaceId || !announced.enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      if (announced.isAnnouncing()) return
      clearTimeout(timer)
      timer = setTimeout(() => void readQuietly(), QUIET_READ_DELAY_MS)
    }
    const unsubscribeFiles = subscribeCodevalancheStudioWorkspaceFilesChanged((changed) => {
      if (changed === null || changed === workspaceId) schedule()
    })
    const unsubscribeRead = subscribeCodevalancheStudioChangedFilesRead(schedule)
    window.addEventListener("focus", schedule)
    return () => {
      clearTimeout(timer)
      unsubscribeFiles()
      unsubscribeRead()
      window.removeEventListener("focus", schedule)
    }
  }, [announced, readQuietly, workspaceId])
  useEffect(() => {
    if (undisturbed && newerOnDisk.current) void readQuietly()
  }, [undisturbed, readQuietly])
}
