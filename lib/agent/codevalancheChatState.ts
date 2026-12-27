import { createCodevalancheChatPresentationState } from "./codevalancheChatPresentationState.ts"
import type { CodevalancheChatWorkspaceProjection } from "./codevalancheChatWorkspaceModel.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState } from "./codevalancheAgentRunStateHelpers.ts"
import { createCodevalancheChatStepsState } from "./codevalancheChatStepsState.ts"
import { normalizeCodevalancheChatEvent, normalizeCodevalancheRunOsChatEvent, normalizeCodevalancheWorkspaceChatEvent, type CodevalancheChatEvent, type CodevalancheNormalizedChatEvent } from "./codevalancheChatEvent.ts"
import { createCodevalancheChatRunOsState } from "../codevalanche/run-os/projectionState.ts"
import { adaptCodevalancheAgentEventToCodevalancheRunEvent } from "../codevalanche/run-os/projectionInputAdapter.ts"
import type { CodevalancheAgentLoopStreamEvent } from "../codevalanche/workspace/visual/agentLoopStreamEvents.ts"
import type { CodevalancheRunEventEnvelope } from "../codevalanche/run-os/contracts.ts"
import type { CodevalancheRunActiveProjectionContext, CodevalancheRunAdapterDefaults } from "../codevalanche/run-os/projectionTypes.ts"

/**
 * The live slice is opaque here: its types and reducer stay in codevalancheChatLiveState.ts,
 * which reads the browser localization runtime. The prompt path and server-side projections
 * reach this owner, so it must not import that module, not even for types.
 */
type CodevalancheChatLiveSlice = { input: unknown; reduce(input: unknown, event: CodevalancheChatEvent): unknown }

type CodevalancheChatStateOptions = {
  presentation?: { state?: CodevalancheAgentRunState; harnessId?: string | null; full?: boolean }
  // The live slice is supplied by the Studio adapter, so restored and server-side
  // projections never load the browser localization runtime it depends on.
  live?: CodevalancheChatLiveSlice
  steps?: boolean
  /** P09 P6: the engine's state at the head of the events; the steps slice closes the turn from it. */
  stepsRunState?: CodevalancheAgentRunState | null
  workspaceRoot?: string | null
  /** P09 P10: `runState` is the engine's state (the run read); Run-OS takes the run's lifecycle from it. */
  runOs?: { defaults?: CodevalancheRunAdapterDefaults; activeContext?: CodevalancheRunActiveProjectionContext; runState?: CodevalancheAgentRunState | null }
}

/**
 * One owner and one event reduction entry point. Authority, activity and Run-OS
 * are state slices with different products; none replays another slice's log.
 * Compatibility adapters select only the slices their callers request.
 */
export function createCodevalancheChatState(options: CodevalancheChatStateOptions = {}) {
  const state = {
    presentation: options.presentation ? createCodevalancheChatPresentationState(options.presentation) : null,
    live: null as unknown,
    steps: options.steps ? createCodevalancheChatStepsState({ workspaceRoot: options.workspaceRoot, runState: options.stepsRunState }) : null,
    runOs: options.runOs ? createCodevalancheChatRunOsState(options.runOs.activeContext, options.runOs.runState) : null,
    stepRunId: null as string | null,
    stepSeq: Number.NEGATIVE_INFINITY,
    workspace: null as CodevalancheChatWorkspaceProjection | null,
    workspaceContextRejected: false,
    runOsSeq: new Map<string, number>(),
  }
  type Snapshot = {
    presentation: ReturnType<NonNullable<typeof state.presentation>["snapshot"]> | null
    live: unknown
    steps: ReturnType<NonNullable<typeof state.steps>["snapshot"]> | null
    runOs: ReturnType<NonNullable<typeof state.runOs>["snapshot"]> | null
    workspace: CodevalancheChatWorkspaceProjection | null
  }
  let snapshot: Snapshot | null = null

  function reduce(normalized: CodevalancheNormalizedChatEvent): boolean {
    let stepsChanged = false
    let runEvent: CodevalancheRunEventEnvelope | null = "runEvent" in normalized ? normalized.runEvent : null
    if ("event" in normalized) {
      const event = normalized.event
      state.presentation?.apply(normalized)
      if (options.live) state.live = options.live.reduce(options.live.input, normalized)
      if (state.steps && typeof event.seq === "number" && Number.isFinite(event.seq)
        && (state.stepRunId === null || event.runId === state.stepRunId) && event.seq > state.stepSeq) {
        state.stepRunId ??= event.runId
        state.stepSeq = event.seq
        stepsChanged = state.steps.apply(normalized)
      }
      if (state.runOs && options.runOs?.defaults) {
        runEvent = adaptCodevalancheAgentEventToCodevalancheRunEvent(normalized.recordedEvent, options.runOs.defaults)
        if (!runEvent) state.runOs.passOver(normalized.recordedEvent)
      }
    }
    const applyRunEvent = (event: CodevalancheRunEventEnvelope) => {
      state.runOsSeq.set(event.runId, Math.max(state.runOsSeq.get(event.runId) ?? 0, event.seq))
      state.runOs?.apply(event)
    }
    if (normalized.source === "workspace") {
      const event = normalized.workspaceEvent
      const next = { ...(state.workspace ?? {
        revision: 0, droppedEvents: [], session: null, intent: null, plan: null, tools: [], operations: [], files: [], preview: null,
        messages: [], quota: null, errors: [], result: null,
      }) }
      next.revision += 1
      // The legacy mixed Run-OS boundary accepts loose event-like values.
      // Keep its mapped output while recording malformed workspace state data.
      if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
        next.droppedEvents = [...next.droppedEvents, { type: event.type, reason: "invalid_payload" }]
        state.workspace = next
        for (const mapped of normalized.runEvents) applyRunEvent(mapped)
        snapshot = null
        return false
      }
      const expected = options.runOs?.activeContext
      if (event.type === "session_started") {
        state.workspaceContextRejected = Boolean((expected?.workspaceId && expected.workspaceId !== event.data.workspaceId)
          || (expected?.conversationId && event.data.conversationId && expected.conversationId !== event.data.conversationId)
          || (expected?.runId && event.data.driverRunId && expected.runId !== event.data.driverRunId))
      }
      const wrongMessageRun = event.type === "assistant_message" && Boolean(expected?.runId && event.data.runId && expected.runId !== event.data.runId)
      if (state.workspaceContextRejected || wrongMessageRun) {
        next.droppedEvents = [...next.droppedEvents, { type: event.type, reason: "stale_context" }]
        state.workspace = next
        snapshot = null
        return false
      }
      switch (event.type) {
        case "session_started": next.session = event.data; break
        case "intent_parsed": next.intent = event.data; break
        case "plan_ready": next.plan = event.data; break
        case "tool_completed": next.tools = [...next.tools, event.data]; break
        case "operation_applied": next.operations = [...next.operations, event.data]; break
        case "file_updated": next.files = [...next.files, event.data.path]; break
        case "preview_rerendered": next.preview = event.data; break
        case "assistant_delta": {
          const previous = next.messages.find(message => message.messageId === event.data.messageId)
          const message = { ...previous, messageId: event.data.messageId, text: (previous?.text ?? "") + event.data.text, completed: false }
          next.messages = previous ? next.messages.map(item => item === previous ? message : item) : [...next.messages, message]
          break
        }
        case "assistant_message": {
          const messageId = event.data.messageId ?? `assistant:${event.data.runId ?? next.session?.driverRunId ?? "workspace"}`
          const message = { ...event.data, messageId, completed: true }
          const previous = next.messages.find(item => item.messageId === messageId)
          next.messages = previous ? next.messages.map(item => item === previous ? message : item) : [...next.messages, message]
          break
        }
        case "subscription_quota_paused": next.quota = event.data; break
        case "error": next.errors = [...next.errors, event.data]; break
        case "final_result": next.result = event.data; break
        default: {
          const unknownEvent = event as { type: string }
          next.droppedEvents = [...next.droppedEvents, { type: unknownEvent.type, reason: "unsupported_event_type" }]
        }
      }
      state.workspace = next
      for (const event of normalized.runEvents) applyRunEvent(event)
    }
    if (runEvent) applyRunEvent(runEvent)
    if (state.presentation || stepsChanged || runEvent || options.live || normalized.source === "workspace") snapshot = null
    return stepsChanged
  }

  return {
    accept: reduce,
    acceptAgentEvent(event: CodevalancheAgentEvent | CodevalancheChatEvent, position?: number): boolean {
      const raw = "contract" in event ? event.recordedEvent : event
      const presentationWire = Boolean(state.presentation) && (raw.kind === "tool.stdout" || (raw.kind === "evidence.added" && (options.presentation?.full || !options.presentation?.harnessId || options.presentation.harnessId === "codex")))
      const normalized = normalizeCodevalancheChatEvent(event, { readWire: Boolean(state.steps || options.live || presentationWire), readOutput: Boolean(options.live), readAllEvidence: Boolean(options.presentation?.full) })
      return reduce(position === undefined ? normalized : { ...normalized, position })
    },
    acceptRunEvent(event: CodevalancheRunEventEnvelope): void {
      reduce(normalizeCodevalancheRunOsChatEvent(event))
    },
    acceptWorkspaceEvent(event: CodevalancheAgentLoopStreamEvent, defaults: CodevalancheRunAdapterDefaults): void {
      const normalized = normalizeCodevalancheWorkspaceChatEvent(event, defaults)
      if (normalized.source !== "workspace") return
      reduce({ ...normalized, runEvents: normalized.runEvents.map(event => ({ ...event,
        seq: (state.runOsSeq.get(event.runId) ?? 0) + 1,
      })) })
    },
    snapshot(): Snapshot {
      if (!snapshot) {
        snapshot = { presentation: state.presentation?.snapshot(options.presentation?.state ?? createEmptyCodevalancheChatKernelState()) ?? null, live: state.live, steps: state.steps?.snapshot() ?? null, runOs: state.runOs?.snapshot() ?? null, workspace: state.workspace }
      }
      return snapshot
    },
    get stepsVersion() { return state.steps?.version ?? 0 },
  }
}
