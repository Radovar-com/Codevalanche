"use client"

import { useCallback, useSyncExternalStore } from "react"

import type { CodevalancheAgentEvent, CodevalancheAgentRunStatus } from "@/lib/agent/codevalancheAgentWireTypes"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection"
import { studioFetch } from "@/lib/client-runtime/studioRequest"
import { normalizeCodevalancheChatEvent, type CodevalancheChatEvent } from "@/lib/agent/codevalancheChatEvent"
import { createCodevalancheAgentRunStepFold } from "@/lib/agent/codevalancheAgentRunSteps"
import {
  fetchCodevalancheAgentRunSteps,
  type CodevalancheAgentRunStepsFetch,
} from "@/lib/agent/codevalancheAgentRunStepsClient"
import { publishAgentChatRunBoundary } from "./containers/agentChatRunBoundarySignal.ts"
import { acceptCodevalancheSubagentTranscriptLiveEvent } from "./codevalancheSubagentTranscriptStore"
import { acceptCodevalancheGeneratedImageLiveEvent } from "./codevalancheGeneratedImagesStore"
import { readCodevalancheAgentRunServerUrls } from "./codevalancheAgentRunServerUrls"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import {
  EMPTY_STUDIO_RUN_STEPS, ensureStudioEngineRun, evictStudioEngineRuns, notifyStudioEngineRun,
  readStudioEngineRun, resetStudioEngineRunsForTests, scheduleStudioEngineRunNotification,
  studioEngineRuns, subscribeStudioEngineRun, type CodevalancheAgentRunStepsView, type StudioEngineRun,
} from "./codevalancheStudioEngineState.ts"

export type { CodevalancheAgentRunStepsView } from "./codevalancheStudioEngineState.ts"

/**
 * Where a conversation keeps the steps of its agent turns (lane ST).
 *
 * TWO SOURCES, ONE ENTRY PER RUN.
 *   - live: every event the conversation streams is handed to
 *     `acceptCodevalancheAgentRunStepsLiveEvent`, which folds it into the run's
 *     rows (`createCodevalancheAgentRunStepFold`, one read per event). The run
 *     finished in this session then shows its steps without asking anyone.
 *   - fetched: a turn from history asks the steps route ONCE, when a person
 *     opens its steps (`loadCodevalancheAgentRunSteps`) or, since 13 Oct 2026
 *     (lane A), when its message comes near the viewport, to draw its steps
 *     between its words (`CodevalancheAgentTurnActivity.tsx`). Opening a
 *     conversation asks only for the turns on screen.
 *
 * WHY IT IS NOT REACT STATE. A Codex turn streams hundreds of output batches.
 * Folding them into state the chat container owns would re-render the whole
 * transcript per batch. Here only the components that show a run's steps
 * subscribe to that run, and they are told at most every
 * 150 ms while it streams, through the same entry as its subagents.
 */

function readView(entry: StudioEngineRun): CodevalancheAgentRunStepsView {
  const useFetched = entry.fetched !== null && (entry.preferFetched || entry.fold === null)
  const key = `${useFetched ? "f" : entry.fold ? `l${entry.fold.version}` : "-"}:${entry.loadState}`
  if (key === entry.viewKey) return entry.view
  entry.viewKey = key
  entry.view = {
    snapshot: useFetched ? entry.fetched : entry.fold ? entry.fold.snapshot() : null,
    nativeSettlement: entry.fetched?.settled ? entry.fetched : null,
    source: useFetched ? "fetched" : entry.fold ? "live" : null,
    loadState: entry.loadState,
  }
  return entry.view
}

/**
 * One streamed event of a live run. Cheap by construction: the fold reads the
 * event once, and subscribers hear about it on the next notify tick.
 */
export function acceptCodevalancheAgentRunStepsLiveEvent(input: {
  conversationKey: string | null
  /** The native stream can deliver its first projection after its first event. */
  stateSource?: "engine" | "journal"
  event: CodevalancheAgentEvent | CodevalancheChatEvent
  workspaceRoot: string | null
  workspaceId?: string | null
  sessionScope?: string
}): void {
  const normalized = normalizeCodevalancheChatEvent(input.event)
  const event = normalized.recordedEvent
  const runId = typeof event?.runId === "string" ? event.runId : ""
  if (!runId || (input.sessionScope && input.sessionScope !== notificationSessionScope())) return
  const entry = ensureStudioEngineRun(runId)
  const previous = entry.fold
  const fold = previous ?? createCodevalancheAgentRunStepFold({
    workspaceRoot: input.workspaceRoot,
    // null waits for the receipt below. A legacy event-only page has no state source.
    runState: input.stateSource === "engine" ? null : undefined,
  })
  const wasSettled = previous?.settled ?? false
  const eventChanged = fold.accept(normalized)
  const changed = (!previous && entry.engineRunState ? fold.acceptRunState(entry.engineRunState) : false) || eventChanged
  if (!previous && fold.runId !== runId) return
  entry.fold = fold
  entry.workspaceId ??= input.workspaceId || null
  if (input.conversationKey) entry.conversationKey ??= input.conversationKey
  const changedSettlement = wasSettled !== fold.settled
  if (input.conversationKey && input.sessionScope) {
    entry.streamScope ??= { conversationKey: input.conversationKey, sessionScope: input.sessionScope }
  }
  if (changedSettlement && fold.settled) entry.settledAt = event.ts
  if (input.conversationKey && (!previous || changedSettlement)) {
    publishAgentChatRunBoundary({ conversationKey: input.conversationKey, runId, settled: fold.settled })
  }
  // 11 Oct 2026: the same event, for what each subagent of the run did.
  acceptCodevalancheSubagentTranscriptLiveEvent({ event, workspaceRoot: input.workspaceRoot })
  // #200: and for the pictures the run generated, drawn in its turn while it runs.
  acceptCodevalancheGeneratedImageLiveEvent(event)
  if (!changed) return
  // Production probe b6 (9 Oct 2026): a streamed event is newer than any read
  // that came before it. The running list, open from the start since the
  // "exactly like Claude" working area, asks the server while it has no fold
  // yet -- at second 0, when the run has no rows -- and that empty answer used
  // to stay above every step streamed after it, the run's end included
  // ("No steps were recorded"). A server answer still replaces the fold when
  // no later event came: a run that ended unseen by its stream.
  entry.preferFetched = false
  if (changedSettlement) {
    notifyStudioEngineRun(entry)
    evictStudioEngineRuns()
  } else scheduleStudioEngineRunNotification(entry)
}

/**
 * P09 P7: the engine's state of a run, from the projection the conversation
 * shows (the Send stream's receipt and `run_state` frames, every read of the
 * run). It alone closes the run's live steps, stops them at an interruption
 * and reopens them on Continue; lifecycle events in the stream are not read
 * for it. The projection's own `status` is display only with the engine's
 * lifecycle (`projectStudioStatus`), so it stands in for an engine that did not
 * name its status.
 */
export function acceptCodevalancheAgentRunStepsEngineState(
  projection: Pick<CodevalancheAgentStudioProjection, "runId" | "status" | "nativeRunStatus" | "finishedAt"> | null | undefined,
): void {
  const runId = projection?.runId
  if (!runId) return
  const status = readEngineRunStatus(projection)
  const entry = readStudioEngineRun(runId) ?? ensureStudioEngineRun(runId)
  if (entry.engineRunState?.status === status) return
  entry.engineRunState = { status, finishedAt: projection.finishedAt ?? null }
  if (entry.subagents?.fold?.acceptRunState(entry.engineRunState)) scheduleStudioEngineRunNotification(entry)
  const fold = entry.fold
  if (!fold) return
  const wasSettled = fold.settled
  if (!fold.acceptRunState(entry.engineRunState)) return
  entry.preferFetched = false
  if (wasSettled !== fold.settled) {
    if (fold.settled) entry.settledAt = new Date().toISOString()
    const conversationKey = entry.conversationKey
    if (conversationKey) publishAgentChatRunBoundary({ conversationKey, runId, settled: fold.settled })
    notifyStudioEngineRun(entry)
    evictStudioEngineRuns()
  } else scheduleStudioEngineRunNotification(entry)
}

function readEngineRunStatus(projection: Pick<CodevalancheAgentStudioProjection, "status" | "nativeRunStatus">): CodevalancheAgentRunStatus {
  if (projection.nativeRunStatus) return projection.nativeRunStatus
  switch (projection.status) {
    case "running_external_agent":
    case "waiting_remote_approval":
    case "external_diff_ready":
      return "running"
    case "external_diff_decided":
      return "finished"
    default:
      return projection.status
  }
}

/**
 * Ask for a run's steps, once. Nothing is asked when this session folded the
 * run live or read it already -- unless the run has ended and neither saw it
 * end (`runOver`), and then the server's rows replace them. `force` asks again (a
 * running turn that is being watched from history).
 */
export function loadCodevalancheAgentRunSteps(
  runId: string,
  options: { runOver?: boolean; force?: boolean; fetchImpl?: CodevalancheAgentRunStepsFetch } = {},
): Promise<void> {
  const entry = ensureStudioEngineRun(runId)
  if (!options.force) {
    if (entry.fold && (!options.runOver || entry.fold.settled)) return Promise.resolve()
    // A read taken while the run was going does not describe how it ended.
    if (entry.loadState !== "error" && entry.fetched && (!options.runOver || entry.fetched.settled)) return Promise.resolve()
  }
  if (entry.inFlight) return entry.inFlight
  if (!entry.fetched) {
    entry.loadState = "loading"
    notifyStudioEngineRun(entry)
  }
  // studioFetch: a steps read that never answered kept the list on its
  // loading skeleton for good, since every later open joins the read in flight.
  const fetchImpl = options.fetchImpl ?? ((input: string, init?: RequestInit) => studioFetch(input, init))
  const foldVersionAtRead = entry.fold?.version
  entry.inFlight = fetchCodevalancheAgentRunSteps(runId, fetchImpl)
    .then((result) => {
      if (result.ok) {
        entry.fetched = result.snapshot
        entry.viewKey = ""
        // A read made before a streamed delta or Stop must not rewind the live row.
        entry.preferFetched = entry.fold?.version === foldVersionAtRead && (!entry.fold?.settled || result.snapshot.settled)
        entry.loadState = "loaded"
      } else if (result.partial && !entry.fold && !entry.fetched) {
        entry.fetched = result.partial
        entry.viewKey = ""
        entry.loadState = "error"
      } else {
        entry.loadState = entry.fetched && entry.loadState !== "error" ? "loaded" : "error"
      }
    })
    .catch(() => {
      entry.loadState = entry.fetched && entry.loadState !== "error" ? "loaded" : "error"
    })
    .finally(() => {
      entry.inFlight = null
      notifyStudioEngineRun(entry)
      evictStudioEngineRuns()
    })
  return entry.inFlight
}

export function subscribeCodevalancheAgentRunSteps(runId: string, listener: () => void): () => void {
  return subscribeStudioEngineRun(runId, listener)
}

/** The most recent settled fold bridges Activity until its transcript report arrives. */
export function readCodevalancheAgentRunStepsRecentSettlement(conversationKey: string, sessionScope: string): string | null {
  let latestRunId: string | null = null
  let latestSettlement = ""
  for (const entry of studioEngineRuns()) {
    if (!entry.fold?.settled || !entry.settledAt
      || entry.streamScope?.conversationKey !== conversationKey || entry.streamScope.sessionScope !== sessionScope) continue
    if (entry.settledAt > latestSettlement) {
      latestSettlement = entry.settledAt
      latestRunId = entry.runId
    }
  }
  return latestRunId
}

export function readCodevalancheAgentRunSteps(runId: string | null): CodevalancheAgentRunStepsView {
  const entry = runId ? readStudioEngineRun(runId) : undefined
  return entry ? readView(entry) : EMPTY_STUDIO_RUN_STEPS
}

/**
 * The local addresses this project's recent agent turns printed, newest first
 * (`codevalancheAgentRunServerUrls.ts`). Read when the Browser's local-servers
 * list polls, never per streamed event.
 */
export function listCodevalancheAgentRunServerUrls(workspaceId: string, limit = 8): string[] {
  const urls: string[] = []
  for (const entry of [...studioEngineRuns()].reverse()) {
    if (urls.length >= limit) break
    if (!workspaceId || entry.workspaceId !== workspaceId) continue
    for (const url of readCodevalancheAgentRunServerUrls(readView(entry).snapshot, limit)) {
      if (!urls.includes(url) && urls.length < limit) urls.push(url)
    }
  }
  return urls
}

const NO_SUBSCRIPTION = () => () => {}

/** One run's steps, re-rendering only this subscriber when they change. */
export function useCodevalancheAgentRunSteps(runId: string | null): CodevalancheAgentRunStepsView {
  const subscribe = useCallback(
    (listener: () => void) => runId ? subscribeCodevalancheAgentRunSteps(runId, listener) : NO_SUBSCRIPTION(),
    [runId],
  )
  const read = useCallback(() => readCodevalancheAgentRunSteps(runId), [runId])
  return useSyncExternalStore(subscribe, read, read)
}

/** Generated images track the native boundary without redrawing per step. */
export function useCodevalancheAgentRunStepsSettled(runId: string | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => runId ? subscribeCodevalancheAgentRunSteps(runId, listener) : NO_SUBSCRIPTION(),
    [runId],
  )
  const read = useCallback(() => Boolean(runId && readStudioEngineRun(runId)?.fold?.settled), [runId])
  return useSyncExternalStore(subscribe, read, read)
}

/**
 * 13 Oct 2026 (lane A): a running turn whose steps are drawn inside its own
 * answer, between its words (`CodevalancheAgentTurnActivity.tsx`), says so
 * here, and the list under the status line stands down for that run, so the
 * same steps are never on screen twice.
 */
const inlineClaims = new Map<string, number>()
const inlineListeners = new Set<() => void>()

export function claimCodevalancheAgentRunStepsInline(runId: string): () => void {
  inlineClaims.set(runId, (inlineClaims.get(runId) ?? 0) + 1)
  for (const listener of [...inlineListeners]) listener()
  let released = false
  return () => {
    if (released) return
    released = true
    const count = (inlineClaims.get(runId) ?? 1) - 1
    if (count > 0) inlineClaims.set(runId, count)
    else inlineClaims.delete(runId)
    for (const listener of [...inlineListeners]) listener()
  }
}

function subscribeInlineClaims(listener: () => void): () => void {
  inlineListeners.add(listener)
  return () => {
    inlineListeners.delete(listener)
  }
}

/** True while some answer draws this run's steps between its words. */
export function useCodevalancheAgentRunStepsShownInline(runId: string | null): boolean {
  const read = useCallback(() => runId !== null && inlineClaims.has(runId), [runId])
  return useSyncExternalStore(subscribeInlineClaims, read, () => false)
}

/** Tests only: forget every run. */
export function resetCodevalancheAgentRunStepsStoreForTests(): void {
  resetStudioEngineRunsForTests()
  inlineClaims.clear()
}
