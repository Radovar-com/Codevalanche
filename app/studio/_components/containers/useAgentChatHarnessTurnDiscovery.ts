"use client"

import { HarnessTurnRequest, type HarnessTurn } from "../../../../lib/generated/contracts/workspace-routes/workspace-reads.ts"
import { useEffect, useRef, useState } from "react"
import { requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * F3 follow-up (live #14 fidelity, 10 Oct 2026): a turn Claude Code starts by
 * itself — a background command or agent it kept alive ended, and it reacts,
 * as in the terminal — runs on the server as a run of its own. Nothing on this
 * page started it, so the page asks: once after each run of the conversation
 * ends, and then every 5 s (the Studio poll cadence, Lot E — E2) only while the
 * server still keeps a Claude process for this conversation. The answer is read
 * from server memory, never the journal.
 *
 * A running turn is FOLLOWED: it becomes the conversation's run, drawn live
 * through the watched-run path like a run the queue or the phone started, with
 * Stop and approvals as for any run. A turn that already ended is REFRESHED:
 * the conversation is read once, under that run's own refresh key.
 *
 * #171: the same answer says, when no process is kept, what background work a
 * kept process still carried when the app last went away; the hook hands it to
 * the conversation's background-work row (codevalancheStudioBackgroundWorkActions.ts).
 */
const AGENT_CHAT_HARNESS_TURN_POLL_MS = 5_000
const AGENT_CHAT_HARNESS_TURN_STARTUP_RETRIES = 2
const AGENT_CHAT_HARNESS_TURN_RETRY_MS = [AGENT_CHAT_HARNESS_TURN_POLL_MS, 10_000, 20_000, 30_000] as const

type AgentChatHarnessTurnAnswer = Readonly<Omit<HarnessTurn, "ok" | "dropped">>
type Dropped = NonNullable<HarnessTurn["dropped"]>
type LoadedDrop = Omit<Dropped, "reason"> & { reason: AgentChatDroppedWorkReason }

/** Pure: what one answer asks the page to do. */
function planAgentChatHarnessTurnAnswer(input: {
  answer: AgentChatHarnessTurnAnswer
  seenRunIds: ReadonlySet<string>
  projectionRunId: string | null
}): { follow: string | null; refresh: string | null; keepAsking: boolean } {
  const { answer } = input
  const keepAsking = answer.kept || answer.running
  const runId = answer.runId
  if (!runId || runId === input.projectionRunId) return { follow: null, refresh: null, keepAsking }
  if (answer.running) return { follow: runId, refresh: null, keepAsking }
  if (input.seenRunIds.has(runId)) return { follow: null, refresh: null, keepAsking }
  return { follow: null, refresh: runId, keepAsking }
}

function readAgentChatHarnessTurnAnswer(value: unknown): AgentChatHarnessTurnAnswer | null {
  if (typeof value !== "object" || value === null || !("ok" in value) || value.ok !== true) return null
  if (!("kept" in value) || typeof value.kept !== "boolean" ||
      !("running" in value) || typeof value.running !== "boolean") return null
  const runId = "runId" in value ? value.runId : null
  if (runId !== null && typeof runId !== "string") return null
  return { kept: value.kept, runId: runId?.trim() ? runId : null, running: value.running }
}

/** #171: background work the app's last restart ended, for the conversation it was asked for. */
export type AgentChatHarnessTurnDroppedWork = Readonly<LoadedDrop & { conversationKey: string }>

/**
 * n10 M0-8: why kept background work was stopped (contract A-1). No reason (an older server) is the
 * process ending, as before; a reason this version does not know is `other` (RV1 U1: not a restart
 * that did not happen), and its text never reaches the screen. `closureConfirmed` (B-1 round 2) is
 * false only when the server says so; a record written before it has no field and reads as confirmed.
 */
const AGENT_CHAT_DROPPED_WORK_REASONS = ["process_ended", "account_changed", "credentials_missing", "account_unreadable", "access_revoked", "setup_changed", "stopped_on_error"] as const
type AgentChatDroppedWorkReason = typeof AGENT_CHAT_DROPPED_WORK_REASONS[number] | "other"

export function readAgentChatHarnessTurnDroppedWork(value: unknown): LoadedDrop | null {
  if (typeof value !== "object" || value === null || !("ok" in value) || value.ok !== true || !("dropped" in value)) return null
  const dropped = value.dropped
  if (typeof dropped !== "object" || dropped === null) return null
  const { runId, taskCount, reason, closureConfirmed, closureAssumed, resumed } = dropped as Partial<Record<keyof Dropped, unknown>>
  if (typeof runId !== "string" || !runId.trim() || typeof taskCount !== "number" || !Number.isSafeInteger(taskCount) || taskCount <= 0) return null
  const known = AGENT_CHAT_DROPPED_WORK_REASONS.find(candidate => candidate === reason)
  return { runId, taskCount, reason: known ?? (reason === undefined || reason === null ? "process_ended" : "other"), closureConfirmed: closureConfirmed !== false, closureAssumed: closureAssumed === true, resumed: resumed === true }
}

async function readHarnessTurnResponse(response: Response) {
  if (response.status === 405 || response.status === 501) return { kind: "unavailable" } as const
  let body: unknown
  try { body = await response.json() } catch { return { kind: "invalid" } as const }
  if (!response.ok) {
    if (typeof body !== "object" || !body || !("ok" in body) || body.ok !== false ||
        !("error" in body) || typeof body.error !== "string") return { kind: "invalid" } as const
    if (response.status === 404 && "code" in body &&
        (body.code === "route_not_found" || body.code === "engine_route_not_found")) return { kind: "unavailable" } as const
    return { kind: "refused", status: response.status } as const
  }
  if (response.status !== HarnessTurnRequest.status) return { kind: "invalid" } as const
  const answer = readAgentChatHarnessTurnAnswer(body)
  if (!answer) return { kind: "invalid" } as const
  return { kind: "success", answer, dropped: readAgentChatHarnessTurnDroppedWork(body) } as const
}

export function useAgentChatHarnessTurnDiscovery(input: {
  workspaceId: string
  conversationId: string
  conversationKey: string
  /** True while a run of this conversation is live here: it is that run's to show. */
  runActive: boolean
  projectionRunId: string | null
  follow: (runId: string, signal: AbortSignal) => void
  refresh: (runId: string) => void
}): AgentChatHarnessTurnDroppedWork | null {
  const seenByConversationRef = useRef(new Map<string, Set<string>>())
  const [droppedWork, setDroppedWork] = useState<AgentChatHarnessTurnDroppedWork | null>(null)
  const latestRef = useRef(input)
  latestRef.current = input
  useEffect(() => {
    if (input.runActive || !input.workspaceId || !input.conversationId) return
    const seenByConversation = seenByConversationRef.current
    const seen = seenByConversation.get(input.conversationKey) ?? new Set<string>()
    seenByConversation.set(input.conversationKey, seen)
    const { workspaceId, conversationId, conversationKey } = input
    const url = codevalancheRoutePath(HarnessTurnRequest.path, workspaceId, conversationId)
    let cancelled = false
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    let pausedWhileHidden = false
    let hasAnswer = false
    let knownKeptOrRunning = false
    let failures = 0
    const isCurrent = () => {
      const latest = latestRef.current
      return !cancelled && !latest.runActive && latest.workspaceId === workspaceId
        && latest.conversationId === conversationId && latest.conversationKey === conversationKey
    }
    const schedule = (delay = AGENT_CHAT_HARNESS_TURN_POLL_MS) => {
      if (!isCurrent()) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        pausedWhileHidden = true
        return
      }
      timer = setTimeout(() => { void ask() }, Math.max(AGENT_CHAT_HARNESS_TURN_POLL_MS, delay))
    }
    const ask = async () => {
      timer = null
      if (!isCurrent()) return
      // A hidden window asks nothing and parks its timer until visibility returns.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        pausedWhileHidden = true
        return
      }
      pausedWhileHidden = false
      let outcome: Awaited<ReturnType<typeof readHarnessTurnResponse>> | { kind: "transport" }
      try {
        // N26 (13 Oct 2026): low, so the first ask, made as the container mounts,
        // does not take a connection ahead of the first prompt's permission request.
        // What it finds was started outside this page and is already found on a 5 s cadence.
        const response = await requestCodevalancheRoute(url, {
          cache: "no-store", priority: "low", signal: lifetime.signal,
          method: HarnessTurnRequest.method, timeoutMs: HarnessTurnRequest.timeoutMs,
        })
        outcome = await readHarnessTurnResponse(response)
      } catch {
        outcome = { kind: "transport" }
      }
      if (!isCurrent()) return
      if (outcome.kind !== "success") {
        // A failed first read leaves presence unknown. Give it a bounded chance
        // to recover and keep observing a harness the server already confirmed.
        const mayRetryStartup = !hasAnswer && failures < AGENT_CHAT_HARNESS_TURN_STARTUP_RETRIES
        if (knownKeptOrRunning || mayRetryStartup) {
          schedule(AGENT_CHAT_HARNESS_TURN_RETRY_MS[Math.min(failures++, AGENT_CHAT_HARNESS_TURN_RETRY_MS.length - 1)])
        }
        return
      }
      const { answer, dropped } = outcome
      hasAnswer = true
      failures = 0
      knownKeptOrRunning = answer.kept || answer.running
      const next = dropped ? { conversationKey, ...dropped } : null
      setDroppedWork((current) => current?.conversationKey === next?.conversationKey && current?.runId === next?.runId
        && current?.taskCount === next?.taskCount && current?.reason === next?.reason && current?.resumed === next?.resumed ? current : next)
      const plan = planAgentChatHarnessTurnAnswer({ answer, seenRunIds: seen, projectionRunId: latestRef.current.projectionRunId })
      if (plan.refresh) {
        seen.add(plan.refresh)
        latestRef.current.refresh(plan.refresh)
      }
      // Following makes the run this page's live run, which ends these questions; a follow that did not land is asked again.
      if (plan.follow) {
        seen.add(plan.follow)
        latestRef.current.follow(plan.follow, lifetime.signal)
      }
      if (plan.keepAsking) schedule()
    }
    const handleVisibilityChange = () => {
      if (!isCurrent() || document.visibilityState === "hidden" || !pausedWhileHidden) return
      pausedWhileHidden = false
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      void ask()
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange)
    }
    void ask()
    return () => {
      cancelled = true
      pausedWhileHidden = false
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange)
      }
      lifetime.abort()
      if (timer !== null) clearTimeout(timer)
    }
  }, [input.workspaceId, input.conversationId, input.conversationKey, input.runActive, input.projectionRunId])
  return droppedWork
}
