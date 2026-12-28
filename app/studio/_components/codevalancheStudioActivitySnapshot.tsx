"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import type { CodevalancheWorkspaceActivitySnapshotRead } from "@/lib/codevalanche/workspace/workspaceActivitySnapshotTypes.ts"
import { readActivitySnapshot, readSnapshotGit } from "../../../lib/codevalanche/workspace/git/readActivitySnapshot.ts"
import { gitReadMethod, gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { startCodevalancheStudioActivityGitPoll } from "./codevalancheStudioActivityGitModel.ts"
import { composeCodevalancheStudioNativeActivitySnapshot } from "./codevalancheStudioNativeActivitySnapshot.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { CODEVALANCHE_ACTIVITY_PR_POLL_MS } from "./useCodevalancheStudioNativeActivityPullRequest.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer.ts"
import { Button } from "@/components/ui/button"
import { Clock } from "@/components/ui/icons"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow"
import { translateCodevalancheStudio as studioT, readCodevalancheStudioFormattingLocale } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"

type ReadySnapshot = Extract<CodevalancheWorkspaceActivitySnapshotRead, { status: "ready" }>
type CodevalancheStudioActivityFreshness = "loading" | "fresh" | "stale" | "unavailable"
type ActivitySnapshotRecord = {
  workspaceKey: string
  requestNumber: number
  freshness: CodevalancheStudioActivityFreshness
  snapshot: ReadySnapshot | null
  reason: string | null
  nativePullRequest?: boolean
  pullRequestRevision?: number
  pullRequestIntervalMs?: number
}
export type CodevalancheStudioActivitySharedRead = ActivitySnapshotRecord & {
  workspaceId: string
  nextPullRequestCheckAt?: number | null
  refresh: (options?: { force?: boolean; refreshPullRequest?: boolean }) => Promise<void>
}

const ActivitySnapshotContext = createContext<CodevalancheStudioActivitySharedRead | null>(null)
export const CodevalancheStudioActivitySnapshotProvider = ActivitySnapshotContext.Provider
const CODEVALANCHE_ACTIVITY_CLIENT_READ_BUDGET_MS = 9_000

export function useOptionalCodevalancheStudioActivitySnapshot() {
  return useContext(ActivitySnapshotContext)
}

export function CodevalancheStudioActivityStaleRow({ read }: { read: CodevalancheStudioActivitySharedRead }) {
  if (read.freshness !== "stale" || !read.snapshot) return null
  const generatedAt = read.snapshot.generatedAt
  const date = new Date(generatedAt)
  return <div data-testid="activity-read-stale" role="status" className="min-w-0">
    <CodevalancheStudioActivityRow
      icon={<Clock aria-hidden className="size-[var(--cv-icon)]" />}
      label={<span title={studioT("studio.activity.read.stale")}>{studioT("studio.activity.read.stale")}</span>}
      value={Number.isFinite(date.getTime()) ? <time className="whitespace-nowrap" dateTime={generatedAt}>{new Intl.DateTimeFormat(readCodevalancheStudioFormattingLocale(), { hour: "2-digit", minute: "2-digit" }).format(date)}</time> : null}
      action={<Button variant="native" size="unstyled" className="h-6 shrink-0 whitespace-nowrap rounded-[var(--cv-radius-control)] px-1 text-platform-caption font-normal" onClick={() => void read.refresh()}>{studioT("studio.remaining.retry")}</Button>}
    />
  </div>
}

/** One read owner for Environment, Git controls and the current PR summary. */
export function useCodevalancheStudioActivitySnapshot(input: {
  workspaceId: string
  workspaceRoot: string
  enabled: boolean
}): CodevalancheStudioActivitySharedRead {
  // SOL-24n 0010: an agent's conversation reads its own copy, so opening another conversation reads again.
  const copyConversation = useCodevalancheStudioAgentCopyConversation(input.workspaceId)
  const workspaceKey = JSON.stringify([input.workspaceId, input.workspaceRoot, copyConversation])
  const [state, setState] = useState<ActivitySnapshotRecord>(() => emptyState(workspaceKey))
  const [nextCheck, setNextCheck] = useState<{ workspaceKey: string; at: number } | null>(null)
  const activeScope = useRef({ workspaceKey, enabled: input.enabled })
  activeScope.current = { workspaceKey, enabled: input.enabled }
  const sequence = useRef(0)
  const inFlight = useRef<{
    workspaceKey: string
    requestNumber: number
    controller: AbortController
    promise: Promise<void>
    refreshPullRequest: boolean
  } | null>(null)

  const refresh = useCallback((options: { force?: boolean; refreshPullRequest?: boolean } = {}): Promise<void> => {
    if (!input.enabled || !input.workspaceId || !activeScope.current.enabled || activeScope.current.workspaceKey !== workspaceKey) return Promise.resolve()
    const previous = inFlight.current
    const refreshPullRequest = options.refreshPullRequest !== false
    if (previous?.workspaceKey === workspaceKey && !options.force && (!refreshPullRequest || previous.refreshPullRequest)) return previous.promise
    previous?.controller.abort()
    const requestNumber = ++sequence.current
    const controller = new AbortController()
    const current = () => activeScope.current.workspaceKey === workspaceKey
      && activeScope.current.enabled && sequence.current === requestNumber
    setState((value) => {
      const matching = value.workspaceKey === workspaceKey ? value : emptyState(workspaceKey)
      return { ...matching, requestNumber, freshness: matching.snapshot ? matching.freshness : "loading" }
    })
    let timeout: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    let nativePullRequest = false
    const promise = (async () => {
      try {
        const read = async () => {
          const response = await requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.activitySummary}${refreshPullRequest ? "&refreshPullRequest=1" : ""}`, {
            method: gitReadMethod, cache: "no-store", signal: controller.signal, headers: { accept: "application/json" },
          })
          const payload = readActivitySnapshot(await response.json(), input.workspaceId, response.ok)
          if (!payload) throw new CodevalancheStudioError("git_unavailable")
          // The desktop routes serve Activity and the current forge request separately.
          nativePullRequest = payload.status === "native"
          if (payload.status === "native") {
            // 1.1.73.11 (owner, 23 Nov 2026: "changes aren't available" on a normal project): the
            // desktop serves the folder's activity and its Git state as two reads, never a combined
            // snapshot, so every desktop Activity read used to end as "unavailable".
            const gitResponse = await requestCodevalancheWorkspace(input.workspaceId, `/git?view=${gitViews.activity}`, {
              method: gitReadMethod, cache: "no-store", signal: controller.signal, headers: { accept: "application/json" },
            })
            const git = readSnapshotGit(await gitResponse.json().catch(() => null), input.workspaceId, gitResponse.ok)
            const composed = composeCodevalancheStudioNativeActivitySnapshot({
              workspaceId: input.workspaceId, activity: payload.activity, git,
            })
            if (!composed) throw new CodevalancheStudioError("git_unavailable")
            return composed
          }
          return payload
        }
        const deadline = new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            timedOut = true
            controller.abort()
            reject(new Error("slow"))
          }, CODEVALANCHE_ACTIVITY_CLIENT_READ_BUDGET_MS)
        })
        const snapshot = await Promise.race([read(), deadline])
        if (!current()) return
        if (snapshot.workspaceId !== input.workspaceId) throw new CodevalancheStudioError("git_unavailable")
        if (snapshot.status !== "ready") throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.activitySnapshotNotReady, snapshot.reason)
        // Publish an explicit PR refresh only after its Git snapshot has arrived.
        setState(previous => ({
          workspaceKey, requestNumber, freshness: "fresh", snapshot, nativePullRequest, reason: null,
          pullRequestIntervalMs: CODEVALANCHE_ACTIVITY_PR_POLL_MS,
          pullRequestRevision: refreshPullRequest || previous.workspaceKey !== workspaceKey
            ? requestNumber : previous.pullRequestRevision ?? requestNumber,
        }))
      } catch (error) {
        if (!current() || (controller.signal.aborted && !timedOut)) return
        const reason = timedOut ? "slow" : error instanceof Error ? error.message : "git_unavailable"
        setState((value) => {
          const matching = value.workspaceKey === workspaceKey ? value : emptyState(workspaceKey)
          return { ...matching, requestNumber, freshness: matching.snapshot ? "stale" : "unavailable", reason,
            nativePullRequest: nativePullRequest || matching.nativePullRequest }
        })
      } finally {
        if (timeout !== undefined) clearTimeout(timeout)
        if (inFlight.current?.requestNumber === requestNumber) inFlight.current = null
      }
    })()
    inFlight.current = { workspaceKey, requestNumber, controller, promise, refreshPullRequest }
    return promise
  }, [input.enabled, input.workspaceId, workspaceKey])

  useEffect(() => {
    if (!input.enabled) return
    let firstRead = true
    const stop = startCodevalancheStudioActivityGitPoll(() => {
      const refreshPullRequest = firstRead
      firstRead = false
      return refresh({ refreshPullRequest })
    })
    return () => {
      stop()
      ++sequence.current
      inFlight.current?.controller.abort()
      inFlight.current = null
    }
  }, [input.enabled, refresh])

  // The render itself fences a changed project; an effect one frame later is
  // too late to stop the previous repository's values flashing in the new one.
  const displayed = state.workspaceKey === workspaceKey ? state : emptyState(workspaceKey)
  const scheduleSharedPr = input.enabled && displayed.snapshot !== null && !displayed.nativePullRequest
  useEffect(() => {
    if (!scheduleSharedPr) return
    let first = true
    let active = true
    const stop = startVisibleCompletionScheduledBrowserPoll(async () => {
      if (first) {
        // Opening Activity already refreshes the PR with the initial snapshot.
        first = false
      } else {
        setNextCheck(null)
        await refresh({ refreshPullRequest: true })
      }
      if (active) setNextCheck({ workspaceKey, at: Date.now() + CODEVALANCHE_ACTIVITY_PR_POLL_MS })
    }, CODEVALANCHE_ACTIVITY_PR_POLL_MS)
    return () => {
      active = false
      stop()
    }
  }, [refresh, scheduleSharedPr, workspaceKey])

  const nextPullRequestCheckAt = scheduleSharedPr && nextCheck?.workspaceKey === workspaceKey ? nextCheck.at : null
  return useMemo(() => ({ ...displayed, workspaceId: input.workspaceId, nextPullRequestCheckAt, refresh }),
    [displayed, input.workspaceId, nextPullRequestCheckAt, refresh])
}

function emptyState(workspaceKey: string): ActivitySnapshotRecord {
  return { workspaceKey, requestNumber: 0, freshness: "loading", snapshot: null, reason: null }
}
