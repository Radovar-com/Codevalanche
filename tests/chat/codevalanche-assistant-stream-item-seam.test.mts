/**
 * codevalanche-assistant-stream-item-seam.test.mts
 *
 * A run that answers, runs a tool and answers again streams TWO assistant
 * items. Their deltas used to be concatenated blindly, so the transcript read
 * "...done.Now I will..." with no break (B4, 2026-09-09). The delta line
 * carries `itemId`; the handler now keeps it and prefixes a paragraph break
 * on the first delta of a NEW item when the entry already holds text.
 *
 * Pinned here:
 *   1. The parser keeps `itemId` (and yields null when the emitter omitted it).
 *   2. Deltas of ONE item stay glued: a token boundary is not a paragraph.
 *   3. Two items render with exactly one "\n\n" between them, and the reducer
 *      sees the same bytes the handler returns (the lifecycle mirror relies on it).
 *   4. The first item of an empty entry gets no leading break.
 *   5. A new run resets the seam, so the next turn's first item is not
 *      treated as a continuation of the previous run's last item.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  applyAgentChatDesktopProtocolStreamEvent,
  applyAssistantStreamItemSeam,
  createAgentChatHarnessTelemetry,
  parseCodevalancheAssistantDeltaLine,
  resetAgentChatHarnessTelemetryForRun,
} from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { studioReducer } from "../../app/studio/_state/studioReducer.ts"
import type { StudioAction, StudioChatState, StudioState } from "../../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

function deltaLine(text: string, itemId: string | null, done = false): string {
  return JSON.stringify({
    format: "codevalanche.assistant_delta.v1",
    source: "claude_cli",
    ...(itemId === null ? {} : { itemId }),
    text,
    done,
  })
}

function deltaEvent(runId: string, seq: number, chunk: string): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq,
    ts: "2026-09-09T10:00:00.000Z",
    kind: "tool.stdout",
    payloadV: 1,
    payload: { capabilityId: "external_agent.run", chunk },
  } as CodevalancheAgentEvent
}

test("the parser keeps the item id and reports null when the emitter omitted it", () => {
  assert.deepEqual(parseCodevalancheAssistantDeltaLine(deltaLine("hi", "msg-1")), { text: "hi", done: false, itemId: "msg-1" })
  assert.deepEqual(parseCodevalancheAssistantDeltaLine(deltaLine("hi", null, true)), { text: "hi", done: true, itemId: null })
  assert.deepEqual(parseCodevalancheAssistantDeltaLine(deltaLine("hi", "")), { text: "hi", done: false, itemId: null })
})

test("deltas of one item stay glued; the first delta of a new item opens a paragraph", () => {
  const seam = { entryId: "assistant-1", itemId: null, hasText: false }
  assert.equal(applyAssistantStreamItemSeam(seam, { text: "Hel", itemId: "a" }), "Hel", "no break on an empty entry")
  assert.equal(applyAssistantStreamItemSeam(seam, { text: "lo.", itemId: "a" }), "lo.", "same item: glued")
  assert.equal(applyAssistantStreamItemSeam(seam, { text: "Now", itemId: "b" }), "\n\nNow", "new item: paragraph break")
  assert.equal(applyAssistantStreamItemSeam(seam, { text: " on.", itemId: "b" }), " on.", "same item again: glued")
  assert.equal(applyAssistantStreamItemSeam(seam, { text: "x", itemId: null }), "x", "an id-less delta never opens a break")
  assert.equal(applyAssistantStreamItemSeam(seam, { text: "y", itemId: "b" }), "y", "and does not forget the current item")
})

test("two items render with a paragraph break and the reducer receives the same bytes", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const dispatched: StudioAction[] = []
  let state = {
    chat: {
      runningElapsedMs: 0,
      runningStatusLabel: "",
      localEntries: [{ id: "assistant-1", role: "assistant", title: "Codevalanche", body: "", createdAt: "", modelId: "m" }],
    },
  } as unknown as StudioState
  const chatState = () => state.chat as StudioChatState
  let mirrored = ""
  const deliver = (seq: number, chunk: string) => {
    const delta = applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "conversation-1",
      assistantEntryId: "assistant-1",
      telemetry,
      event: deltaEvent("run-1", seq, chunk),
      getConversationChatState: chatState,
      dispatchChatActionForConversation: (_key, action) => {
        dispatched.push(action)
        state = studioReducer(state, action)
      },
    })
    // The lifecycle keeps its own copy of the streamed body from the returned delta.
    if (delta?.text) mirrored += delta.text
  }

  deliver(1, deltaLine("I read the file", "msg-1"))
  deliver(2, deltaLine(" and it is fine.", "msg-1"))
  deliver(3, deltaLine("", "msg-1", true))
  deliver(4, deltaLine("Now I will", "msg-2"))
  deliver(5, deltaLine(" edit it.", "msg-2"))

  const body = chatState().localEntries[0].body
  assert.equal(body, "I read the file and it is fine.\n\nNow I will edit it.")
  assert.equal(mirrored, body, "the lifecycle mirror and the transcript entry hold the same bytes")
  const appended = dispatched.filter((action) => action.type === "chat/appendLocalEntryBody")
  assert.deepEqual(appended.map((action) => (action as { text: string }).text), [
    "I read the file",
    " and it is fine.",
    "\n\nNow I will",
    " edit it.",
  ])
})

test("a new run resets the seam so its first item does not continue the previous run", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const seamText: string[] = []
  const deliver = (runId: string, seq: number, chunk: string, entryId: string) => {
    applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "conversation-1",
      assistantEntryId: entryId,
      telemetry,
      event: deltaEvent(runId, seq, chunk),
      getConversationChatState: () => ({ runningElapsedMs: 0, runningStatusLabel: "" }) as StudioChatState,
      dispatchChatActionForConversation: (_key, action) => {
        if (action.type === "chat/appendLocalEntryBody") seamText.push(action.text)
      },
    })
  }
  deliver("run-1", 1, deltaLine("First run.", "msg-1"), "assistant-1")
  assert.equal(telemetry.assistantStream?.itemId, "msg-1")
  resetAgentChatHarnessTelemetryForRun(telemetry, "run-2")
  assert.equal(telemetry.assistantStream, null, "the reset forgets the previous run's item")
  deliver("run-2", 1, deltaLine("Second run.", "msg-9"), "assistant-2")
  assert.deepEqual(seamText, ["First run.", "Second run."], "no stray paragraph break at the start of the next turn")
})

test("without a telemetry ref the seam is still tracked per assistant entry", () => {
  const appended: string[] = []
  const deliver = (seq: number, chunk: string) => {
    applyAgentChatDesktopProtocolStreamEvent({
      conversationKey: "conversation-detached",
      assistantEntryId: `assistant-detached-${process.pid}`,
      event: deltaEvent("run-d", seq, chunk),
      getConversationChatState: () => ({ runningElapsedMs: 0, runningStatusLabel: "" }) as StudioChatState,
      dispatchChatActionForConversation: (_key, action) => {
        if (action.type === "chat/appendLocalEntryBody") appended.push(action.text)
      },
    })
  }
  deliver(1, deltaLine("One.", "i-1"))
  deliver(2, deltaLine("Two.", "i-2"))
  assert.deepEqual(appended, ["One.", "\n\nTwo."])
})
