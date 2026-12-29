"use client"

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"

import { hasCodevalancheAgentRunStatusCapability } from "@/lib/agent/codevalancheAgentRunStatusTable"
import type { CodevalancheAgentEvent } from "@/lib/agent/codevalancheAgentWireTypes"
import { studioFetch } from "@/lib/client-runtime/studioRequest"
import {
  createCodevalancheAgentSubagentTranscriptFold,
  type CodevalancheAgentSubagentSummary,
  type CodevalancheAgentSubagentTranscript,
} from "@/lib/agent/codevalancheAgentSubagentTranscripts"
import {
  fetchCodevalancheAgentSubagentSummaries,
  fetchCodevalancheAgentSubagentTranscript,
  type CodevalancheAgentRunStepsFetch,
} from "@/lib/agent/codevalancheAgentRunStepsClient"
import { scheduleCancellableBrowserTimeout, startCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { watchObservedRunningWork } from "./codevalancheObservedRunningWork"
import {
  EMPTY_STUDIO_SUBAGENTS, ensureStudioEngineRun, ensureStudioEngineSubagents, notifyStudioEngineRun,
  readStudioEngineRun, scheduleStudioEngineRunNotification, studioEngineRuns, subscribeStudioEngineRun,
  type CodevalancheSubagentTranscriptView, type StudioEngineRun,
} from "./codevalancheStudioEngineState.ts"
import { runningWorkStreamEnabled } from "./useCodevalancheRunningWork"

export type { CodevalancheSubagentTranscriptView } from "./codevalancheStudioEngineState.ts"

/**
 * Where the conversation keeps what each subagent did (owner, 11 Oct 2026).
 *
 * The same two sources as the steps (`codevalancheAgentRunStepsStore.ts`, which
 * hands every streamed event here):
 *   - live: the events this session streams are folded per run
 *     (`createCodevalancheAgentSubagentTranscriptFold`), so an agent that is
 *     working shows its words and steps as they arrive;
 *   - fetched: an agent this session did not see start (a conversation opened
 *     from history, or while its run was already going) is asked for once,
 *     when a person opens it. On Desktop the observed run decides when to
 *     refresh. Web Remote keeps its existing periodic refresh.
 * The run and its subagents share the same notifications.
 */

const WATCHED_AGENT_REFRESH_MS = 5_000
// Activity follows step notifications, coalesced into the existing live read window.
const ACTIVITY_SUMMARY_REFRESH_MS = 2_000

const EMPTY_VIEW: CodevalancheSubagentTranscriptView = Object.freeze({ transcript: null, source: null, loadState: "idle" })

/**
 * One streamed event of a live run; only the journal's evidence, the start
 * and -- for a harness that reports its agents on its own stream (Gemini CLI)
 * -- the run's output can change an agent.
 */
export function acceptCodevalancheSubagentTranscriptLiveEvent(input: {
  event: CodevalancheAgentEvent
  workspaceRoot: string | null
}): void {
  const event = input.event
  const runId = typeof event?.runId === "string" ? event.runId : ""
  if (!runId) return
  const kind = event.kind
  if (kind !== "evidence.added" && kind !== "run.started" && kind !== "tool.stdout") return
  const run = readStudioEngineRun(runId)
  const startsObservation = kind === "evidence.added" || kind === "run.started"
  if (!run?.subagents && !startsObservation) return
  const parent = run ?? ensureStudioEngineRun(runId)
  const entry = ensureStudioEngineSubagents(parent)
  entry.fold ??= createCodevalancheAgentSubagentTranscriptFold({ workspaceRoot: input.workspaceRoot })
  if (parent.engineRunState) entry.fold.acceptRunState(parent.engineRunState)
  if (entry.fold.accept(event)) scheduleStudioEngineRunNotification(parent)
}

/** The row names its parent. Without a parent, only an unambiguous live match is usable. */
function resolveCodevalancheSubagentRunId(runId: string | null, childId: string | null): string | null {
  if (runId || !childId) return runId
  let parent: string | null = null
  for (const run of studioEngineRuns()) {
    if (!run.subagents?.fold?.has(childId)) continue
    if (parent) return null
    parent = run.runId
  }
  return parent
}

function liveTranscript(entry: StudioEngineRun["subagents"], childId: string): CodevalancheAgentSubagentTranscript | null {
  const transcript = entry?.fold?.has(childId) ? entry.fold.get(childId) : null
  // Seen from its start (its call named it); an agent first seen mid-way is asked for whole.
  return transcript && (transcript.label || transcript.prompt) ? transcript : null
}

function parentEnded(runId: string | null) {
  const state = runId && readStudioEngineRun(runId)?.engineRunState
  return !!state && hasCodevalancheAgentRunStatusCapability(state.status, "terminal")
}

function readCodevalancheSubagentTranscript(runId: string | null, childId: string | null): CodevalancheSubagentTranscriptView {
  if (!runId || !childId) return EMPTY_VIEW
  const entry = readStudioEngineRun(runId)?.subagents
  if (!entry) return EMPTY_VIEW
  const live = liveTranscript(entry, childId)
  const fetched = entry.transcripts.get(childId)
  // A parked CLI can hand back a result after the main turn's stream has closed.
  const newer = live?.status === "working" && fetched?.value && fetched.value.status !== "working"
  const transcript = newer ? fetched.value : live ?? fetched?.value ?? null
  const source = live && !newer ? "live" as const : fetched?.value ? "fetched" as const : null
  const loadState = live ? "loaded" as const : fetched?.loadState ?? "idle"
  const key = `${source}:${loadState}`
  const cached = entry.views.get(childId)
  if (cached && cached.key === key && cached.view.transcript === transcript) return cached.view
  const view = { transcript, source, loadState }
  entry.views.set(childId, { key, view })
  return view
}

function loadCodevalancheSubagentTranscript(
  runId: string,
  childId: string,
  options: { force?: boolean; fetchImpl?: CodevalancheAgentRunStepsFetch } = {},
): Promise<void> {
  const run = ensureStudioEngineRun(runId)
  const entry = ensureStudioEngineSubagents(run)
  const live = liveTranscript(entry, childId)
  if (live && (!options.force || live.status !== "working")) return Promise.resolve()
  let record = entry.transcripts.get(childId)
  if (!record) {
    record = { value: null, loadState: "idle", inFlight: null }
    entry.transcripts.set(childId, record)
  }
  if (record.inFlight) return record.inFlight
  if (record.value && (!options.force || record.value.status !== "working")) return Promise.resolve()
  const target = record
  if (!target.value) {
    target.loadState = "loading"
    notifyStudioEngineRun(run)
  }
  // studioFetch: 15 s limit, so a hung read cannot hold the in-flight slot for good.
  const fetchImpl = options.fetchImpl ?? ((input: string, init?: RequestInit) => studioFetch(input, init))
  target.inFlight = fetchCodevalancheAgentSubagentTranscript(runId, childId, fetchImpl)
    .then((result) => {
      if (result.ok) target.value = result.transcript
      target.loadState = result.ok || target.value ? "loaded" : result.error === "subagent_not_found" ? "missing" : "error"
    })
    .catch(() => {
      target.loadState = target.value ? "loaded" : "error"
    })
    .finally(() => {
      target.inFlight = null
      if (run.subagents === entry) notifyStudioEngineRun(run)
    })
  return target.inFlight
}

export function loadCodevalancheSubagentSummaries(
  runId: string,
  options: { force?: boolean; live?: boolean } = {},
): Promise<void> {
  const run = ensureStudioEngineRun(runId)
  const entry = ensureStudioEngineSubagents(run)
  const record = entry.summaries
  if (record.inFlight) return record.inFlight
  if (((record.value && record.loadState !== "error") || (entry.fold?.summaries().length ?? 0) > 0) && !options.force) return Promise.resolve()
  if (!record.value) {
    record.loadState = "loading"
    notifyStudioEngineRun(run)
  }
  // studioFetch: 15 s limit, so a hung read cannot hold the in-flight slot for good.
  record.requestedAt = Date.now()
  record.readWhileLive = options.live === true
  record.inFlight = fetchCodevalancheAgentSubagentSummaries(runId, studioFetch)
    .then((result) => {
      if (result.ok) {
        record.value = result.subagents
        record.loadState = "loaded"
      } else if (!record.value || record.loadState === "error") {
        if (result.partial?.length) record.value = result.partial
        record.loadState = "error"
      }
    })
    .catch(() => {
      record.loadState = record.value && record.loadState !== "error" ? "loaded" : "error"
    })
    .finally(() => {
      record.inFlight = null
      if (run.subagents === entry) notifyStudioEngineRun(run)
    })
  return record.inFlight
}

/** Combine native receipts with children still reporting live in this run. */
export function readCodevalancheSubagentSummaries(runId: string | null): ReadonlyMap<string, CodevalancheAgentSubagentSummary> {
  const entry = runId ? readStudioEngineRun(runId)?.subagents : null
  if (!entry) return EMPTY_STUDIO_SUBAGENTS
  const live = entry.fold?.summaries() ?? null
  const fetched = entry.summaries.value
  if (entry.summaryView.live === live && entry.summaryView.fetched === fetched) return entry.summaryView.map
  const map = new Map((live ?? []).map((summary) => [summary.childId, summary]))
  for (const summary of fetched ?? []) {
    // A native terminal verdict beats the same child's older working envelope.
    if (summary.status !== "working" || !map.has(summary.childId)) map.set(summary.childId, summary)
  }
  entry.summaryView = { live, fetched, map }
  return map
}

const NO_SUBSCRIPTION = () => () => {}

/**
 * One agent's transcript. Live when this session saw it start; otherwise asked
 * for on mount and refreshed while the agent is being watched.
 */
export function useCodevalancheSubagentTranscript(
  runId: string | null,
  childId: string | null,
  options: { watching: boolean; parentEnded?: boolean },
): CodevalancheSubagentTranscriptView {
  const resolvedRunId = resolveCodevalancheSubagentRunId(runId, childId)
  const subscribeRun = useCallback(
    (listener: () => void) => resolvedRunId ? subscribeStudioEngineRun(resolvedRunId, listener) : NO_SUBSCRIPTION(),
    [resolvedRunId],
  )
  const read = useCallback(() => readCodevalancheSubagentTranscript(resolvedRunId, childId), [resolvedRunId, childId])
  const view = useSyncExternalStore(subscribeRun, read, read)
  const ended = useSyncExternalStore(subscribeRun, () => parentEnded(resolvedRunId), () => false)
  const live = view.source === "live" && !(view.transcript?.status === "working" && (ended || options.parentEnded))
  useEffect(() => {
    if (!resolvedRunId || !childId || live) return
    if (!options.watching) {
      void loadCodevalancheSubagentTranscript(resolvedRunId, childId, { force: view.transcript?.status === "working" })
      return
    }
    if (runningWorkStreamEnabled) {
      return watchObservedRunningWork(
        resolvedRunId,
        () => loadCodevalancheSubagentTranscript(resolvedRunId, childId, { force: true }),
        {
          readOnMount: true,
          hasWorkingChild: () => readCodevalancheSubagentTranscript(resolvedRunId, childId).transcript?.status === "working",
        },
      )
    }
    return startCompletionScheduledBrowserPoll(
      () => loadCodevalancheSubagentTranscript(resolvedRunId, childId, { force: true }),
      WATCHED_AGENT_REFRESH_MS,
    )
  }, [resolvedRunId, childId, live, options.watching, view.transcript?.status])
  return view
}

/** Every agent's numbers for a run; asked for only while `load` (a list is open) and the session has none. */
export function useCodevalancheSubagentSummaries(
  runId: string | null,
  options: { load: boolean; workingChildren: readonly string[]; parentEnded?: boolean },
): ReadonlyMap<string, CodevalancheAgentSubagentSummary> {
  const subscribeRun = useCallback(
    (listener: () => void) => runId ? subscribeStudioEngineRun(runId, listener) : NO_SUBSCRIPTION(),
    [runId],
  )
  const read = useCallback(() => readCodevalancheSubagentSummaries(runId), [runId])
  const summaries = useSyncExternalStore(subscribeRun, read, read)
  const workingChildren = useRef(options.workingChildren)
  workingChildren.current = options.workingChildren
  const watching = options.workingChildren.some((childId) => (summaries.get(childId)?.status ?? "working") === "working")
  const ended = useSyncExternalStore(subscribeRun, () => parentEnded(runId), () => false)
  const followLate = watching && (ended || options.parentEnded === true)
  const hasLiveSummaries = runId ? (readStudioEngineRun(runId)?.subagents?.fold?.summaries().length ?? 0) > 0 : false
  useEffect(() => {
    if (!runId || (!followLate && (!options.load || hasLiveSummaries))) return
    if (!watching) {
      void loadCodevalancheSubagentSummaries(runId)
      return
    }
    if (runningWorkStreamEnabled) {
      return watchObservedRunningWork(
        runId,
        () => loadCodevalancheSubagentSummaries(runId, { force: true }),
        {
          readOnMount: true,
          hasWorkingChild: () => {
            const current = readCodevalancheSubagentSummaries(runId)
            return workingChildren.current.some(id => current.get(id)?.status === "working")
          },
        },
      )
    }
    return startCompletionScheduledBrowserPoll(() => {
      const at = readStudioEngineRun(runId)?.subagents?.summaries.requestedAt
      const force = at == null || Date.now() - at >= ACTIVITY_SUMMARY_REFRESH_MS
      return loadCodevalancheSubagentSummaries(runId, { force })
    }, WATCHED_AGENT_REFRESH_MS)
  }, [runId, options.load, watching, hasLiveSummaries, followLate])
  return summaries
}

/** Activity reads the same summaries as an expanded transcript, driven by step updates. */
export function useCodevalancheSubagentSummariesForActivity(
  runKey: string,
  settledRunKey: string,
  stepsVersion: number,
) {
  const runIds = useMemo(() => runKey ? runKey.split("|") : [], [runKey])
  const subscribeRuns = useCallback((listener: () => void) => {
    const stops = runIds.map((runId) => subscribeStudioEngineRun(runId, listener))
    return () => { for (const stop of stops) stop() }
  }, [runIds])
  const read = useMemo(() => {
    let previous: readonly ReadonlyMap<string, CodevalancheAgentSubagentSummary>[] | null = null
    let snapshot: { runId: string; subagents: readonly CodevalancheAgentSubagentSummary[] }[] = []
    return () => {
      const maps = runIds.map(readCodevalancheSubagentSummaries)
      if (previous && maps.every((map, index) => previous?.[index] === map)) return snapshot
      previous = maps
      snapshot = maps.map((map, index) => ({ runId: runIds[index], subagents: [...map.values()] }))
      return snapshot
    }
  }, [runIds])
  const summaries = useSyncExternalStore(subscribeRuns, read, read)
  useEffect(() => {
    // Step updates are the refresh trigger; the timeout catches up a skipped update.
    void stepsVersion
    const settledRuns = new Set(settledRunKey.split("|"))
    let observing = true
    const timers: (() => void)[] = []
    for (const runId of runIds) {
      const record = ensureStudioEngineSubagents(ensureStudioEngineRun(runId)).summaries
      const settled = settledRuns.has(runId)
      const refreshSummaries = () => loadCodevalancheSubagentSummaries(runId, { force: true, live: !settled })
      if (settled && record.readWhileLive) {
        // If a live read is about to finish, let it release the single slot
        // before reading the end. A closed panel does not request the catch-up.
        if (record.inFlight) void record.inFlight.then(() => { if (observing && record.readWhileLive) void refreshSummaries() })
        else void refreshSummaries()
        continue
      }
      if (settled && record.value?.every((summary) => summary.status !== "working")) continue
      if (record.inFlight) continue
      const at = record.requestedAt
      const wait = at === null ? 0 : ACTIVITY_SUMMARY_REFRESH_MS - (Date.now() - at)
      if (wait <= 0) void refreshSummaries()
      else timers.push(scheduleCancellableBrowserTimeout(() => {
        if (record.requestedAt === at) void refreshSummaries()
      }, wait))
    }
    return () => {
      observing = false
      for (const cancel of timers) cancel()
    }
  }, [runIds, settledRunKey, stepsVersion])
  return summaries
}
