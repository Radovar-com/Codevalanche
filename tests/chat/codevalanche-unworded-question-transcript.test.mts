import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatDesktopRunTranscript } from "../../app/studio/_components/containers/agentChatDesktopRunTranscript.ts"

// A harness can ask without wording its question (`promptCode: "unworded"`): the row it leaves in the
// conversation has to say so, as the question card does, instead of standing there empty.
test("a question without words leaves a row that says so", () => {
  const saved: { body: string }[] = []
  const transcript = createAgentChatDesktopRunTranscript({
    runContext: { conversationKey: "w1:c1", conversationId: "c1" },
    workspaceName: "Project",
    handleStreamEvent: () => null,
    dispatchChatActionForConversation: () => {},
    checkpointLocalChatEntries: (entries: { body: string }[]) => { saved.push(...entries) },
  } as unknown as Parameters<typeof createAgentChatDesktopRunTranscript>[0],
  {} as Parameters<typeof createAgentChatDesktopRunTranscript>[1], "assistant-1")
  transcript.publishQuestion("run-1", {
    requestId: "q1", requestedAt: "2026-12-23T08:00:00.000Z",
    questions: [{ prompt: "", promptCode: "unworded" }, { prompt: "Which color?" }],
  } as unknown as Parameters<typeof transcript.publishQuestion>[1])
  assert.equal(saved.length, 1)
  const [unworded, worded] = saved[0]!.body.split("\n\n")
  assert.ok(unworded!.trim().length > 0, "the row was empty")
  assert.equal(worded, "Which color?")
})
