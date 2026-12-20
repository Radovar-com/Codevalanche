import type { CodevalancheRunEventEnvelope } from "../codevalanche/run-os/contracts.ts"
import type { CodevalancheAgentLoopStreamEvent } from "../codevalanche/workspace/visual/agentLoopStreamEvents.ts"
import { adaptCurrentEventLikeInputsToCodevalancheRunEvents } from "../codevalanche/run-os/projectionInputAdapter.ts"
import type { CodevalancheRunAdapterDefaults, CodevalancheRunCurrentEventLike } from "../codevalanche/run-os/projectionTypes.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { upcastCodevalancheAgentEvent } from "./codevalancheAgentEventUpcast.ts"
import { decodeCodevalancheAgentChatStreamEvent, type CodevalancheAgentChatStreamOutput } from "./codevalancheAgentChatStreamEvent.ts"
import { readCodevalancheAgentToolOutputText } from "./codevalancheAgentToolOutputText.ts"

/** Lossless internal ingress. Transport payloads stay at the boundary; display readers share its decoded facts. */
export type CodevalancheChatEvent = {
  readonly contract: "codevalanche.chat_event.v1"
  readonly source: "agent"
  readonly event: CodevalancheAgentEvent
  readonly recordedEvent: CodevalancheAgentEvent
  readonly position?: number
  readonly output: CodevalancheAgentChatStreamOutput | null
  readonly wire: unknown
}

export type CodevalancheNormalizedChatEvent = CodevalancheChatEvent | {
  readonly contract: "codevalanche.chat_event.v1"
  readonly source: "run-os"
  readonly runEvent: CodevalancheRunEventEnvelope
} | {
  readonly contract: "codevalanche.chat_event.v1"
  readonly source: "workspace"
  readonly workspaceEvent: CodevalancheAgentLoopStreamEvent
  readonly runEvents: readonly CodevalancheRunEventEnvelope[]
}

export function normalizeCodevalancheRunOsChatEvent(runEvent: CodevalancheRunEventEnvelope): CodevalancheNormalizedChatEvent {
  return { contract: "codevalanche.chat_event.v1", source: "run-os", runEvent }
}

export function normalizeCodevalancheWorkspaceChatEvent(workspaceEvent: CodevalancheAgentLoopStreamEvent, defaults: CodevalancheRunAdapterDefaults): CodevalancheNormalizedChatEvent {
  return { contract: "codevalanche.chat_event.v1", source: "workspace", workspaceEvent,
    runEvents: adaptCurrentEventLikeInputsToCodevalancheRunEvents({ events: [workspaceEvent], defaults }),
  }
}

export function normalizeCodevalancheChatEvent(input: CodevalancheAgentEvent | CodevalancheChatEvent,
  options: { readWire?: boolean; readOutput?: boolean; readHistoricalEvidence?: boolean; readAllEvidence?: boolean } = {},
): CodevalancheChatEvent {
  if ("contract" in input) return input
  const event = upcastCodevalancheAgentEvent(input)
  if (options.readWire === false && options.readOutput === false) return {
    contract: "codevalanche.chat_event.v1", source: "agent", event, recordedEvent: input, wire: null, output: null,
  }
  const payload = event.payload as { kind?: unknown; content?: unknown } | null
  // Historical unmarked evidence is not stdout, but its native frames still own steps.
  const line = options.readHistoricalEvidence !== false && event.kind === "evidence.added" && (options.readAllEvidence || payload?.kind === "stream_json") && typeof payload?.content === "string"
    ? payload.content : readCodevalancheAgentToolOutputText(event)
  let wire: unknown = null
  if (options.readWire !== false && line?.trim()) { try { wire = JSON.parse(line.trim()) } catch { /* Plain stdout is still losslessly retained in event. */ } }
  return { contract: "codevalanche.chat_event.v1", source: "agent", event, recordedEvent: input, wire,
    output: options.readOutput === false ? null : decodeCodevalancheAgentChatStreamEvent(event, { decoded: { value: wire } }),
  }
}

/** Normalize mixed legacy ingress once, retaining workspace identity and canonical seq allocation. */
export function normalizeCodevalancheCurrentChatEvents(input: {
  events: readonly CodevalancheRunCurrentEventLike[]
  defaults: CodevalancheRunAdapterDefaults
}): CodevalancheNormalizedChatEvent[] {
  const normalized: CodevalancheNormalizedChatEvent[] = []
  adaptCurrentEventLikeInputsToCodevalancheRunEvents({ ...input,
    onIgnored(source) {
      if ("type" in source) normalized.push({ contract: "codevalanche.chat_event.v1", source: "workspace", workspaceEvent: source as CodevalancheAgentLoopStreamEvent, runEvents: [] })
    },
    onAdapted(source, runEvent) {
      normalized.push("type" in source
        ? { contract: "codevalanche.chat_event.v1", source: "workspace", workspaceEvent: source as CodevalancheAgentLoopStreamEvent, runEvents: [runEvent] }
        : normalizeCodevalancheRunOsChatEvent(runEvent))
    },
  })
  return normalized
}
