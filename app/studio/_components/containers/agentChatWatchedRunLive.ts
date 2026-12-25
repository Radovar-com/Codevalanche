import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunStartedPayload,
} from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentRunObservationOutcome } from "../../../../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { parseCodevalancheAgentPlanEnvelope } from "../../../../lib/agent/codevalancheAgentPlanEnvelope.ts"
import {
  appendCodevalancheAgentStudioRunLedgerEvents,
  createCodevalancheAgentStudioRunEventLedger,
  type CodevalancheAgentStudioRunEventLedger,
} from "../../../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import type { StudioChatLocalEntry, StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import {
  hasCodevalancheAgentRunStatusCapability,
  readCodevalancheAgentRunStatusOutcome,
} from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { WorkspacePromptQueueCanonicalRunRequestSchema } from "../../../../lib/codevalanche/workspace/workspacePromptQueueRunBinding.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { translateCodevalancheSettings } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { projectCodevalancheVisiblePrompt } from "../../../../lib/codevalanche/workspace/codevalancheVisiblePrompt.ts"
import { CODEVALANCHE_HARNESS_TURN_TITLE, isCodevalancheHarnessTurnInput, isCodevalancheHarnessTurnFallbackInput } from "../../../../lib/agent/codevalancheAgentHarnessTurn.ts"
// Lot E — E4 (Q103): a stopped run keeps the turn it showed.
import { formatCodevalancheRunStatusCopy } from "../../../../lib/localization/codevalancheRunStatusCopy.ts"
import { hasNativeWatchedTextSend } from "./agentChatWatchedRun.ts"
import {
  appendAgentChatStoppedTurnSentence,
  buildAgentChatFailedTurnAssistantEntryId,
  buildAgentChatKeptTurnAssistantEntryId,
  buildAgentChatStoppedTurnAssistantEntryId,
  sendAgentChatSettledAnswerSteerCut,
} from "./agentChatRunLifecycleEntries.ts"

/**
 * Lot C — C7 (RC-5, 25 Sep 2026): a run this view only WATCHES streams to it
 * like a run it started.
 *
 * MEASURED BEFORE (lane MB, installed 0.2.7811, the owner's Sample Travel
 * project): a run the prompt queue started -- or one this view re-entered --
 * was followed by `GET .../events` every 5 s, each answer the WHOLE run (14.8
 * MB at the end of a 2,669-event run), and none of its answer text reached the
 * screen until the run had ended: +101 s (T4), +301 s (T5), +61 s (T6).
 *
 * NOW: the view keeps the run's events it has read (a ledger), the 5 s read asks
 * only for what came after them, and a live attachment to the run's own frame
 * pump hands every new event over as it is written. Each event, whichever way it
 * arrives, is applied ONCE, in seq order, through the same handler a run this
 * view started uses (`agentChatRunEventHandlers.ts`), into an answer entry of
 * the same shape. The attachment only reads: it never owns, settles or cancels
 * the run.
 *
 * The network and the run telemetry this logic is wired to live in
 * `agentChatWatchedRunWiring.ts`; this module is pure, so a harness that runs
 * the container's poll effect can load it as shipped.
 */

/**
 * Draws the events a watched run just added, through the started run's own
 * handler (`handleEvent`), into the watched answer entry. When the entry is not
 * on screen yet -- or the events start from the run's first one, i.e. the view
 * is reading the run from its beginning -- the entry is (re)opened empty and the
 * WHOLE run read so far is drawn again, so the text is exactly what a started
 * run streamed, never a partial copy or a second one.
 */
export function drawAgentChatWatchedRunEvents(input: {
  runId: string
  ledger: CodevalancheAgentStudioRunEventLedger
  /** Just appended to the ledger, in seq order. */
  events: readonly CodevalancheAgentEvent[]
  hasEntry: (entryId: string) => boolean
  /** A direct lifecycle may already have this run's user under its draft id. */
  hasUserEntryForRun?: (runId: string) => boolean
  /**
   * 1.1.73.10 (measured in the installed app, 23 Nov 2026): the run this view
   * STARTED settles its own answer under the draft's id with the run id on it;
   * the watcher, picking the run up as it ends, drew a second copy under its own
   * id and the reply stood on screen twice. An answer of this run already shown
   * under another id is the one; the watcher draws nothing.
   */
  hasAssistantEntryForRun?: (runId: string, watchedEntryId: string) => boolean
  /** Adds or replaces the entry (by id). */
  putEntry: (entry: StudioChatRunLocalEntry) => void
  /** Forget what the previous drawing of this run said about itself (item seam, labels). */
  resetRunTelemetry: () => void
  handleEvent: (entryId: string, event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) => void
  fallbackModelId: string
  nowIso?: string
}): void {
  if (input.events.length === 0 || input.ledger.runId !== input.runId) return
  // Lot E — E4 (Q103): this view stopped the run itself and keeps the turn it
  // showed (`buildAgentChatLifecycleStoppedEntries`); drawn here too, the turn
  // would be on screen twice until the run ended.
  if (input.hasEntry(buildAgentChatStoppedTurnAssistantEntryId(input.runId))) return
  if (input.hasEntry(buildAgentChatFailedTurnAssistantEntryId(input.runId))) return
  // Lot fidelity F-C: the turn a followed run ended with, kept as it was read.
  if (input.hasEntry(buildAgentChatKeptTurnAssistantEntryId(input.runId))) return
  if (input.hasAssistantEntryForRun?.(input.runId, buildAgentChatWatchedRunAssistantEntryId(input.runId))) return
  if (!input.hasEntry(`desktop-run-user:${input.runId}`) && !input.hasUserEntryForRun?.(input.runId)) {
    const userEntry = buildAgentChatWatchedRunUserEntry({ runId: input.runId, events: input.ledger.events })
    if (userEntry) input.putEntry(userEntry)
  }
  const entryId = buildAgentChatWatchedRunAssistantEntryId(input.runId)
  const redraw = input.events[0]!.seq === 1 || !input.hasEntry(entryId)
  if (redraw) {
    input.resetRunTelemetry()
    const assistantEntry = buildAgentChatWatchedRunAssistantEntry({
      runId: input.runId,
      events: input.ledger.events,
      fallbackModelId: input.fallbackModelId,
      nowIso: input.nowIso ?? new Date().toISOString(),
    })
    if (!assistantEntry) return
    input.putEntry(assistantEntry)
  }
  for (const event of redraw ? input.ledger.events : input.events) {
    // The exact observer read owns the approval label for a marked text Send.
    const skipApprovalWaitingLabel = event.kind === "approval.requested" && hasNativeWatchedTextSend(input.runId, input.ledger.events[0])
    input.handleEvent(entryId, event, skipApprovalWaitingLabel ? true : undefined)
  }
}

/**
 * A queue's explicit display turn, never the composed prompt sent to a model;
 * or, for a turn Claude Code started by itself (F3 follow-up), its notice,
 * under the title that says it is not the person's.
 */
export function buildAgentChatWatchedRunUserEntry(input: {
  runId: string
  events: readonly CodevalancheAgentEvent[]
}): StudioChatLocalEntry | null {
  const started = input.events[0]
  if (!started || started.kind !== "run.started" || started.runId !== input.runId || started.seq !== 1 || started.payloadV !== 1) return null
  const payload = started.payload as CodevalancheAgentRunStartedPayload | null | undefined
  const request = WorkspacePromptQueueCanonicalRunRequestSchema.safeParse(payload?.workspace?.queueRequest)
  if (!request.success) return buildAgentChatWatchedHarnessTurnUserEntry(input.runId, input.events, payload)
  if (isCodevalancheAgentDefaultRunChoice(request.data.modelChoice)) return null
  if (typeof request.data.modelId !== "string") return null
  const body = projectCodevalancheVisiblePrompt({ displayPrompt: request.data.displayPrompt })
  if (!body) return null
  const modelId = typeof payload?.engine?.selectedModelId === "string" && payload.engine.selectedModelId.trim()
    ? payload.engine.selectedModelId : request.data.modelId
  return {
    id: `desktop-run-user:${input.runId}`, role: "user", title: "You", body,
    createdAt: request.data.submittedAt, modelId, runId: input.runId,
    ...(payload?.workspace?.queueClaim ? { queueRowId: payload.workspace.queueClaim.rowId } : {}),
  }
}

function buildAgentChatWatchedHarnessTurnUserEntry(
  runId: string,
  events: readonly CodevalancheAgentEvent[],
  payload: CodevalancheAgentRunStartedPayload | null | undefined,
): StudioChatLocalEntry | null {
  const requested = events.find((event) => event.kind === "tool.requested" && event.runId === runId)
  const toolInput = (requested?.payload as { capabilityId?: unknown; input?: unknown } | undefined)
  if (toolInput?.capabilityId !== "external_agent.run" || !isCodevalancheHarnessTurnInput(toolInput.input)) return null
  if (isCodevalancheHarnessTurnFallbackInput(toolInput.input)) return null
  const displayPrompt = (toolInput.input as { displayPrompt?: unknown }).displayPrompt
  const body = projectCodevalancheVisiblePrompt({ displayPrompt: typeof displayPrompt === "string" ? displayPrompt : null })
  if (!body) return null
  const modelId = typeof payload?.engine?.selectedModelId === "string" ? payload.engine.selectedModelId : ""
  return {
    id: `desktop-run-user:${runId}`, role: "user", title: CODEVALANCHE_HARNESS_TURN_TITLE, body,
    createdAt: events[0]!.ts, modelId, runId,
  }
}

/**
 * The watched answer entry at the run's end (`planAgentChatWatchedRunAssistantEntryEnd`).
 * Returns whether anything changed, so the caller also clears the working label
 * the live events left behind.
 */
export function settleAgentChatWatchedRunAssistantEntry(input: {
  runId: string
  status: string | null | undefined
  findEntry: (entryId: string) => StudioChatRunLocalEntry | undefined
  putEntry: (entry: StudioChatRunLocalEntry) => void
  removeEntry: (entryId: string) => void
  /** #75: sends the settled answer, steer cut included, to the server; called only for an answer a steer cut. */
  sendSteerCut?: (entries: StudioChatLocalEntry[]) => void
}): boolean {
  const plan = planAgentChatWatchedRunAssistantEntryEnd(input.status)
  if (plan === "keep") return false
  const entryId = buildAgentChatWatchedRunAssistantEntryId(input.runId)
  const entry = input.findEntry(entryId)
  if (!entry) return false
  if (plan === "remove") {
    input.removeEntry(entryId)
    return true
  }
  // Lot E — E4 (Q103): a stopped run keeps what it had shown, the stop said under it.
  const settled: StudioChatRunLocalEntry = plan === "stop"
    ? {
      ...entry,
      body: appendAgentChatStoppedTurnSentence(entry.body, formatCodevalancheRunStatusCopy("studio.runStatus.runStopped")),
      status: undefined,
    }
    : { ...entry, status: plan === "finish" ? "done" : undefined }
  input.putEntry(settled)
  sendAgentChatSettledAnswerSteerCut((entries) => {
    const exact = entries.filter((candidate): candidate is StudioChatLocalEntry => typeof candidate.modelId === "string")
    if (exact.length > 0) input.sendSteerCut?.(exact)
  }, entry, settled)
  return true
}

/**
 * P09 P5: the watch of a run ends on the engine's verdict in the read
 * (`nativeRunStatus` terminal), never on lifecycle events seen in a page of
 * the journal -- a page can hold `run.cancelled` while the engine still says
 * `cancel_requested`, and a read can carry the verdict with no terminal event.
 */
export function isAgentChatWatchedRunReadComplete(result: { ok: boolean; nativeRunStatus?: string | null }): boolean {
  return result.ok && hasCodevalancheAgentRunStatusCapability(result.nativeRunStatus, "terminal")
}

/** The answer entry a watched run streams into; bound to the run from the start. */
export function buildAgentChatWatchedRunAssistantEntryId(runId: string): string {
  return `desktop-watched-assistant-${runId}`
}

/**
 * The same entry a started run opens with (`buildAgentChatLifecycleInitialEntries`:
 * the model as title, empty, "thinking"), carrying the run id from the first
 * moment -- the id is what joins it to the server's copy of the answer
 * (`run:<runId>:assistant`), which replaces it on screen once written.
 */
function buildAgentChatWatchedRunAssistantEntry(input: {
  runId: string
  events: readonly CodevalancheAgentEvent[]
  fallbackModelId: string
  nowIso: string
}): StudioChatRunLocalEntry | null {
  const started = input.events[0]?.kind === "run.started" ? input.events[0] : null
  const engine = (started?.payload as CodevalancheAgentRunStartedPayload | undefined)?.engine
  const createdAt = typeof started?.ts === "string" && started.ts ? started.ts : input.nowIso
  // Automatic names no exact model: the answer is drawn under the choice itself,
  // as the run started in this window draws it, never under a guessed model.
  if (isCodevalancheAgentDefaultRunChoice(engine?.modelChoice)) {
    return {
      id: buildAgentChatWatchedRunAssistantEntryId(input.runId), role: "assistant",
      title: translateCodevalancheSettings("settings.aiConnections.automatic"), body: "", createdAt,
      modelChoice: structuredClone(engine.modelChoice), runId: input.runId, status: "thinking",
    }
  }
  const modelId = engine?.selectedModelId?.trim() || input.fallbackModelId
  if (!modelId) return null
  return {
    id: buildAgentChatWatchedRunAssistantEntryId(input.runId),
    role: "assistant",
    title: modelId,
    body: "",
    createdAt,
    modelId,
    runId: input.runId,
    status: "thinking",
  }
}

/**
 * What the watched answer entry becomes when the run stops being live, as the
 * started run's own end does it: a finished run keeps its streamed text as a
 * finished answer (until the server's copy, joined by run id, takes its place);
 * a failed run keeps its exact partial words until the server's closing turn
 * replaces it; a run that paused for a person (interrupted) keeps the
 * text without the "still writing" state. A live run keeps it as is.
 *
 * Lot E — E4 (Q103): a STOPPED run keeps its text too, with "The run was
 * stopped." under it -- what the server's copy says (`_runtimeTranscript.ts`).
 * Dropping it left a bare "Canceled 0s" row on the installed 0.2.7823 until
 * the server's copy was read, and it was read too early to be there.
 */
export function planAgentChatWatchedRunAssistantEntryEnd(
  status: string | null | undefined,
): "finish" | "remove" | "settle" | "keep" | "stop" {
  // The one status table (`lib/agent/codevalancheAgentRunStatusTable.ts`):
  // how the turn ended, else whether the run still holds the turn.
  const outcome = readCodevalancheAgentRunStatusOutcome(status)
  if (outcome === "succeeded") return "finish"
  // Lot E — E4 (Q103).
  if (outcome === "stopped") return "stop"
  if (outcome === null && hasCodevalancheAgentRunStatusCapability(status, "occupiesTurn")) return "keep"
  return "settle"
}

/**
 * The events after which what the projection shows -- an approval, a question,
 * a diff, a Stop, the tool's result, the end -- has to be read again now rather
 * than at the next periodic read. A handful per run. Everything else (output,
 * evidence, progress, budget) waits for the periodic read; the text and the
 * working label travel in the live events themselves.
 */
const AGENT_CHAT_WATCHED_RUN_PROJECTION_EVENT_KINDS: ReadonlySet<string> = new Set([
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.batched",
  "user_question.requested",
  "user_question.answered",
  "user_question.resume_started",
  "user_question.cancelled",
  "user_question.timed_out",
  "external_diff.decision_requested",
  "external_diff.decided",
  "plan.proposed",
  "tool.resolved",
  "tool.failed",
  "run.cancel.requested",
  "run.recovery.decision",
  "run.finished",
  "run.failed",
  "run.cancelled",
])

function isAgentChatWatchedRunProjectionEvent(event: CodevalancheAgentEvent): boolean {
  return AGENT_CHAT_WATCHED_RUN_PROJECTION_EVENT_KINDS.has(event.kind)
}

/**
 * Plan in chat, in a window that only watches the run (an agent the Coordinator started, 1.1.81.5 probe,
 * 8 Dec 2026): the plan the agent publishes is drawn from the projection, so a plan line whose steps changed
 * (the list arrived, a task added or ticked) asks for it at once instead of waiting up to ~15 s for the
 * periodic read. The same steps again with only the activity under way are not a change. Returns the steps'
 * signature after this event, or null when the event is not a plan line.
 */
function readAgentChatWatchedRunPlanSteps(event: CodevalancheAgentEvent): string | null {
  if (event.kind !== "tool.stdout") return null
  const chunk = (event.payload as { chunk?: unknown } | null)?.chunk
  if (typeof chunk !== "string" || !chunk.includes("codevalanche.agent_plan.v1")) return null
  const plan = parseCodevalancheAgentPlanEnvelope(chunk)
  return plan ? JSON.stringify(plan.steps.map(step => [step.id, step.title, step.state])) : null
}

/** One ledger per watched run, kept across re-renders; a new run starts a new one. */
export function resolveAgentChatWatchedRunLedger(
  holder: { current: CodevalancheAgentStudioRunEventLedger | null },
  runId: string,
): CodevalancheAgentStudioRunEventLedger {
  const trimmed = runId.trim()
  if (holder.current?.runId !== trimmed) holder.current = createCodevalancheAgentStudioRunEventLedger(trimmed)
  return holder.current
}

/**
 * Serializes reads of the run: a read asked for while one is in flight runs once
 * more after it (an approval arriving mid-read must not be answered by a read
 * that started before it), and callers that asked meanwhile share that one.
 */
export function createAgentChatWatchedRunSerialRead(read: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null
  let queued: Promise<void> | null = null
  const run = (): Promise<void> => {
    running = read().catch(() => undefined).finally(() => { running = null })
    return running
  }
  return () => {
    if (!running) return run()
    if (!queued) {
      queued = running.then(() => {
        queued = null
        return run()
      })
    }
    return queued
  }
}

/**
 * How long the view waits before attaching again after an attachment that did
 * not end with the run (lagged, a hole, closed, refused): never sooner than the
 * Studio's I/O floor of 5 s (tests/gate/codevalanche-studio-poll-intervals).
 * While it waits the 5 s cursor read keeps drawing the text, so a failed
 * attachment costs a few seconds of liveness, not text. A failure backs off
 * further (10 s after the second); the third in a row ends the attempts.
 */
const AGENT_CHAT_WATCHED_RUN_LIVE_RETRY_MS = 5_000
const AGENT_CHAT_WATCHED_RUN_LIVE_MAX_FAILURES = 3

export type AgentChatWatchedRunLiveEnd = "settled" | "stopped" | "unavailable"

/**
 * Keeps one live attachment to the watched run open until the run ends or the
 * caller lets go: catch up (a cursor read), attach from the ledger's last seq,
 * append and hand over what arrives. An attachment renewed by the server (every
 * 10 minutes) is made again at once; any other end without the run ending waits
 * `AGENT_CHAT_WATCHED_RUN_LIVE_RETRY_MS` (x the failures in a row) before the
 * next catch-up and attachment. After three failed attachments in a row it
 * gives up and the periodic cursor read carries the run on its own.
 */
export function startAgentChatWatchedRunLive(input: {
  ledger: CodevalancheAgentStudioRunEventLedger
  /** A cursor read that merges into the same ledger (and applies what it added). */
  catchUp: () => Promise<void>
  observe: (
    afterSeq: number,
    onEvent: (event: CodevalancheAgentEvent) => void,
    signal: AbortSignal,
  ) => Promise<CodevalancheAgentRunObservationOutcome>
  /** The live events appended to the ledger, in seq order, each once. */
  onEvents: (events: readonly CodevalancheAgentEvent[]) => void
  onProjectionEvent: () => void
  sleep?: (ms: number) => Promise<void>
  retryDelayMs?: number
  maxConsecutiveFailures?: number
}): { stop(): void; done: Promise<AgentChatWatchedRunLiveEnd> } {
  const stopping = new AbortController()
  // The default wait ends early when the caller lets go, so no timer outlives the view.
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    stopping.signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  }))
  const retryDelayMs = Math.max(AGENT_CHAT_WATCHED_RUN_LIVE_RETRY_MS, input.retryDelayMs ?? AGENT_CHAT_WATCHED_RUN_LIVE_RETRY_MS)
  const maxFailures = input.maxConsecutiveFailures ?? AGENT_CHAT_WATCHED_RUN_LIVE_MAX_FAILURES
  let attachment: AbortController | null = null
  let planSteps = JSON.stringify([])
  const changesPlan = (event: CodevalancheAgentEvent) => {
    const steps = readAgentChatWatchedRunPlanSteps(event)
    if (steps === null || steps === planSteps) return false
    planSteps = steps
    return true
  }
  const follow = async (): Promise<AgentChatWatchedRunLiveEnd> => {
    let failures = 0
    while (!stopping.signal.aborted) {
      await input.catchUp()
      if (stopping.signal.aborted) return "stopped"
      const controller = new AbortController()
      attachment = controller
      let holeSeen = false
      const outcome = await input.observe(input.ledger.events.length, (event) => {
        if (stopping.signal.aborted || holeSeen) return
        const { appended, gap } = appendCodevalancheAgentStudioRunLedgerEvents(input.ledger, [event])
        if (appended.length > 0) {
          input.onEvents(appended)
          // Every appended plan line is read, so the last signature is the newest one.
          const planChanged = appended.reduce((changed, next) => changesPlan(next) || changed, false)
          if (planChanged || appended.some(isAgentChatWatchedRunProjectionEvent)) input.onProjectionEvent()
        }
        if (gap) {
          // An event whose predecessor this view does not hold: let go of this
          // attachment; the catch-up read before the next one closes the hole.
          holeSeen = true
          controller.abort()
        }
      }, controller.signal)
      attachment = null
      if (stopping.signal.aborted) return "stopped"
      if (!holeSeen && outcome.kind === "aborted") return "stopped"
      if (!holeSeen && outcome.kind === "settled") {
        await input.catchUp()
        return "settled"
      }
      // Renewed by the server: attach again at once (it happens every 10 minutes).
      if (!holeSeen && outcome.kind === "renew") {
        failures = 0
        continue
      }
      failures = !holeSeen && (outcome.kind === "unavailable" || outcome.kind === "closed") ? failures + 1 : 0
      if (failures >= maxFailures) return "unavailable"
      await sleep(retryDelayMs * Math.max(1, failures))
    }
    return "stopped"
  }
  // Nothing here may surface as an unhandled rejection: the periodic read is
  // still carrying the run whatever happens to the live attachment.
  const done = follow().catch((): AgentChatWatchedRunLiveEnd => "unavailable")
  return {
    stop() {
      stopping.abort()
      attachment?.abort()
    },
    done,
  }
}
