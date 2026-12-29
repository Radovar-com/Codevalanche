"use client"
import { readPrStatistics } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheDiffStatsReason, CodevalancheDiffStatsSnapshot } from "@/lib/codevalanche/workspace/diff-stats/diffStatTypes.ts"
import { readCodevalancheStudioPullRequestFileStatsResponse } from "./codevalancheStudioPullRequestReadClient.ts"
import {
  buildCodevalancheStudioPullRequestDiffStats,
  codevalancheStudioPullRequestDiffStatsIdentityKey,
  codevalancheStudioPullRequestDiffStatsOwnerKey,
  type CodevalancheStudioPullRequestDiffStatsIdentity,
} from "./codevalancheStudioGitPullRequestsModel.ts"

export const CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS = 35_000
type Status = "idle" | "loading" | "ready" | "partial" | "unavailable"
type State = {
  key: string | null
  status: Status
  snapshot: CodevalancheDiffStatsSnapshot | null
  reason: CodevalancheDiffStatsReason
  headerStale: boolean
  lastReadAt: string | null
}
type Input = CodevalancheStudioPullRequestDiffStatsIdentity & {
  detailReadVersion: number
  open: boolean
  onRefreshDetail: () => Promise<void>
}
type Reload = {
  ownerKey: string
  previousVersion: number
  callbackDone: boolean
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
}

function emptyState(key: string | null, status: Status = "idle"): State {
  return { key, status, snapshot: null, reason: null, headerStale: false, lastReadAt: null }
}

/** No polling. A file read is owned by an open, exact displayed PR comparison. */
export function useCodevalancheStudioPullRequestDiffStats(input: Input) {
  const key = codevalancheStudioPullRequestDiffStatsIdentityKey(input)
  const ownerKey = codevalancheStudioPullRequestDiffStatsOwnerKey(input)
  const latest = useRef({ input, key, ownerKey })
  latest.current = { input, key, ownerKey }
  const [state, setState] = useState<State>(() => emptyState(key))
  const [readEpoch, setReadEpoch] = useState(0)
  const acceptedEpoch = useRef(readEpoch)
  acceptedEpoch.current = readEpoch
  const minimumReadEpoch = useRef(0)
  const sequence = useRef(0)
  const flight = useRef<{ key: string; sequence: number; controller: AbortController; timer: ReturnType<typeof setTimeout> | null } | null>(null)
  const cache = useRef<State | null>(null)
  const pendingReload = useRef<Reload | null>(null)

  const retireRead = useCallback(() => {
    sequence.current += 1
    const current = flight.current
    flight.current = null
    if (current?.timer) clearTimeout(current.timer)
    current?.controller.abort()
  }, [])

  const settleReload = useCallback(() => {
    const pending = pendingReload.current, current = latest.current
    if (!pending) return
    if (!current.input.open || current.ownerKey !== pending.ownerKey) {
      pendingReload.current = null
      if (pending.timer) clearTimeout(pending.timer)
      pending.resolve()
      return
    }
    if (!pending.callbackDone || current.input.detailReadVersion === pending.previousVersion) return
    pendingReload.current = null
    if (pending.timer) clearTimeout(pending.timer)
    setState(emptyState(current.key, current.key ? "loading" : "unavailable"))
    // A changed header and this epoch can commit separately. Do not start once
    // for the new key and again when the refresh-release state is committed.
    minimumReadEpoch.current = acceptedEpoch.current + 1
    setReadEpoch(minimumReadEpoch.current)
    pending.resolve()
  }, [])

  useEffect(() => { settleReload() }, [input.detailReadVersion, input.open, key, ownerKey, settleReload])
  useEffect(() => () => {
    retireRead()
    const pending = pendingReload.current
    pendingReload.current = null
    if (pending?.timer) clearTimeout(pending.timer)
    pending?.resolve()
  }, [retireRead])

  useEffect(() => {
    retireRead()
    if (cache.current?.key !== key) cache.current = null
    if (!input.open || !key) {
      setState(previous => ({ ...emptyState(key, input.open ? "unavailable" : "idle"),
        reason: input.open && !key ? "invalid_input" : previous.key === key ? previous.reason : null,
        headerStale: previous.key === key && previous.headerStale }))
      return
    }
    if (pendingReload.current || readEpoch < minimumReadEpoch.current) return
    if (cache.current?.key === key) {
      setState(cache.current)
      return
    }
    const identity: CodevalancheStudioPullRequestDiffStatsIdentity = { ...latest.current.input, sourceTotals: { ...latest.current.input.sourceTotals } }
    const request = sequence.current
    const controller = new AbortController()
    const current = () => latest.current.key === key && latest.current.input.open && sequence.current === request
    const read = { key, sequence: request, controller, timer: null as ReturnType<typeof setTimeout> | null }
    flight.current = read
    setState(previous => ({ ...emptyState(key, "loading"), headerStale: previous.key === key && previous.headerStale }))
    let timedOut = false
    void (async () => {
      try {
        const data = async () => {
          const response = await readCodevalancheStudioPullRequestFileStatsResponse({ ...identity, signal: controller.signal })
          const payload = await readPrStatistics(response)
          if (!payload.ok) throw Object.assign(new Error(studioT("studio.diffStats.unavailable")), { code: payload.code })
          return payload.statistics
        }
        const statistics = await Promise.race([data(), new Promise<never>((_resolve, reject) => {
          read.timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error(studioT("studio.diffStats.unavailable"))) }, CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS)
        })])
        if (!current()) return
        const snapshot = buildCodevalancheStudioPullRequestDiffStats({ identity, statistics })
        if (snapshot.state === "unavailable") {
          setState(previous => ({ ...emptyState(key, "unavailable"), reason: snapshot.reason,
            headerStale: snapshot.reason === "snapshot_changed" || (previous.key === key && previous.headerStale) }))
          return
        }
        const accepted: State = { key, status: snapshot.state === "partial" ? "partial" : "ready", snapshot,
          reason: snapshot.reason, headerStale: false, lastReadAt: new Date().toISOString() }
        cache.current = accepted
        setState(accepted)
      } catch (error) {
        if (!current() || (controller.signal.aborted && !timedOut)) return
        const reason = (error as { code?: unknown })?.code === "snapshot_changed" ? "snapshot_changed" : "source_unavailable"
        setState(previous => ({ ...emptyState(key, "unavailable"), reason,
          headerStale: reason === "snapshot_changed" || (previous.key === key && previous.headerStale) }))
      } finally {
        if (read.timer) clearTimeout(read.timer)
        if (flight.current?.sequence === request) flight.current = null
      }
    })()
    return retireRead
  }, [key, input.open, readEpoch, retireRead])

  const reload = useCallback((): Promise<void> => {
    const current = latest.current
    if (!key || !ownerKey || current.key !== key || current.ownerKey !== ownerKey || !current.input.open) return Promise.resolve()
    if (pendingReload.current?.ownerKey === ownerKey) return pendingReload.current.promise
    retireRead()
    cache.current = null
    setState(previous => ({ ...emptyState(key, "loading"), headerStale: previous.key === key && previous.headerStale }))
    let resolve!: () => void, reject!: (error: unknown) => void
    const promise = new Promise<void>((success, failure) => { resolve = success; reject = failure })
    const pending: Reload = { ownerKey, previousVersion: current.input.detailReadVersion, callbackDone: false, promise, resolve, reject, timer: null }
    pendingReload.current = pending
    const fail = (error: unknown) => {
      if (pendingReload.current !== pending) return
      pendingReload.current = null
      if (pending.timer) clearTimeout(pending.timer)
      const active = latest.current
      if (!active.input.open || active.ownerKey !== ownerKey) { resolve(); return }
      setState(previous => ({ ...emptyState(active.key, "unavailable"), reason: "source_unavailable", headerStale: previous.key === active.key && previous.headerStale }))
      reject(error)
    }
    pending.timer = setTimeout(() => fail(new Error(studioT("studio.git.pr.readUnreachable"))), CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS)
    void Promise.resolve().then(() => current.input.onRefreshDetail()).then(() => {
      if (pendingReload.current !== pending) return
      pending.callbackDone = true
      settleReload()
    }).catch(fail)
    return promise
  }, [key, ownerKey, retireRead, settleReload])

  // Fence in render, before effects: no previous comparison can flash in a
  // freshly selected PR, and a closed popup exposes no retained file snapshot.
  const displayed = state.key === key ? state : emptyState(key, input.open ? key ? "loading" : "unavailable" : "idle")
  return useMemo(() => ({ ...displayed, status: input.open ? displayed.status : "idle" as const,
    snapshot: input.open ? displayed.snapshot : null, reload }), [displayed, input.open, reload])
}
