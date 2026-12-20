import type { CodevalancheAgentEvent, CodevalancheAgentToolResolvedPayload } from "./codevalancheAgentPlatformKernel.ts"

// Kept apart from the event-log validator: the run-state reducer runs in the browser,
// and the validator reaches the Node-only Projects control journal.
export function upcastCodevalancheAgentEvent(event: CodevalancheAgentEvent): CodevalancheAgentEvent {
  if (event.kind === "tool.resolved" && event.payloadV === 0) {
    const payload = event.payload as {
      toolCallId: string
      capabilityId?: string
      providerId?: string
      result?: unknown
    }
    return {
      ...event,
      payloadV: 1,
      payload: {
        toolCallId: payload.toolCallId,
        capabilityId: payload.capabilityId || "unknown",
        providerId: payload.providerId || "unknown",
        output: payload.result,
      } satisfies CodevalancheAgentToolResolvedPayload,
    }
  }

  return event
}
