import assert from "node:assert/strict"
import test from "node:test"
import { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { normalizeCodevalancheChatEvent } from "../../lib/agent/codevalancheChatEvent.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import { createCodevalancheChatState } from "../../lib/agent/codevalancheChatState.ts"
import { reduceCodevalancheChatLiveEvent } from "../../lib/agent/codevalancheChatLiveState.ts"

test("the live handler consumes the ingress facts without parsing the event again", () => {
  const event = { v: 1, runId: "ingress-run", seq: 1, ts: "2026-10-27T00:00:00Z", kind: "tool.stdout", payloadV: 1,
    payload: { toolCallId: "external", capabilityId: "external_agent.run", chunk: JSON.stringify({
      format: "codevalanche.assistant_delta.v1", source: "claude_cli", text: "Answer", itemId: "answer", done: false,
    }) } } as CodevalancheAgentEvent
  const normalizedEvent = normalizeCodevalancheChatEvent(event)
  const actions: unknown[] = []
  let parses = 0
  const original = JSON.parse
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { parses++; return original(...args) }) as typeof JSON.parse
  try {
    const result = applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "ingress-conversation", assistantEntryId: "ingress-answer", event, normalizedEvent,
      telemetry: createAgentChatHarnessTelemetry(),
      getConversationChatState: () => ({ runningStatusLabel: null, runningElapsedMs: 0 } as StudioChatState),
      dispatchChatActionForConversation: (_key: string, action: unknown) => actions.push(action),
    })
    assert.equal(result?.text, "Answer")
    assert.ok(actions.some(action => (action as { type: string }).type === "chat/appendLocalEntryBody"))
    assert.equal(parses, 0, "already normalized CLI output must be shared with the handler")
  } finally { JSON.parse = original }
})

test("the common state owner projects live chat actions without dispatching UI work", async () => {
  const event = { v: 1, runId: "owner-live", seq: 1, ts: "2026-10-27T00:00:00Z", kind: "tool.stdout", payloadV: 1,
    payload: { capabilityId: "external_agent.run", chunk: JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "claude_cli", text: "Salut", itemId: "answer", done: false }) } } as CodevalancheAgentEvent
  const live = {
    conversationKey: "owner-conversation", assistantEntryId: "owner-answer", telemetry: createAgentChatHarnessTelemetry(),
    getConversationChatState: () => ({ runningStatusLabel: null, runningElapsedMs: 0 } as StudioChatState),
  }
  const owner = createCodevalancheChatState({ live: { input: live, reduce: reduceCodevalancheChatLiveEvent } } as Parameters<typeof createCodevalancheChatState>[0])
  owner.acceptAgentEvent(normalizeCodevalancheChatEvent(event))
  const snapshot = owner.snapshot() as unknown as { live?: { delta: { text: string }; actions: { type: string; text?: string }[] } }
  assert.equal(snapshot.live?.delta.text, "Salut")
  assert.ok(snapshot.live?.actions.some(action => action.type === "chat/appendLocalEntryBody" && action.text === "Salut"))
  const projection = await import("../../lib/agent/codevalancheChatProjection.ts")
  assert.ok("projectCodevalancheChatLiveSnapshot" in projection, "the common projection exposes the reduced live state")
})
