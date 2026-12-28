import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

const { noteAgentChatLeavingEdit } = await import("../../app/studio/_components/containers/useAgentChatNewTaskBox.ts")
const { consumePendingLeavingComposerCarry, writePendingLeavingComposerCarry } = await import("../../app/studio/_components/containers/agentChatLeavingComposerCarry.ts")

for (const mode of ["idle", "running", "third", "third-running", "back", "back-running", "side", "new"] as const) {
  test("Enter during a conversation change, " + mode, async t => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
    const location = { search: "?workspaceId=ws&conversationId=b" }
    Object.defineProperty(globalThis, "window", { value: { location }, configurable: true })
    t.after(() => {
      writePendingLeavingComposerCarry(null)
      if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
      else Reflect.deleteProperty(globalThis, "window")
    })
    const conversationId = mode === "new" ? "draft-new" : "a"
    const context = { workspaceId: "ws", conversationId, conversationKey: "ws:" + conversationId, selectedPath: null, projectContext: null }
    const sent: string[] = [], notices: unknown[] = []
    const seed = createAgentChatSubmitFixture({ context })
    const input: typeof seed.ports.input & { preserveConversationModelChoice?: boolean } = {
      ...seed.ports.input, setError: message => { notices.push(message) },
      ...(mode === "side" ? { preserveConversationModelChoice: true } : {}) }
    const before = "earlier draft", body = before + " for B"
    const running = mode.endsWith("running")
    const fixture = createAgentChatSubmitFixture({ context, entry: {
      input, chat: { ...seed.entryPorts.chat, agentPrompt: body, isRunningAgent: running },
      chatInputRef: { current: { value: body } as HTMLTextAreaElement },
      agentChatRunActivity: { isRunning: running },
      readLiveRun: () => ({ isRunning: running, runId: running ? "live" : null }),
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      steerRunningAgent: async attempt => { sent.push(attempt.message); return "delivered" },
      submitDraftAfterPermission: async ({ draft }) => { sent.push(draft.body); return true },
    } })
    noteAgentChatLeavingEdit(input as Parameters<typeof noteAgentChatLeavingEdit>[0], false, before, body)
    // The header picker changes the address again before either history has arrived.
    const back = mode.startsWith("back")
    if (back) location.search = "?workspaceId=ws&conversationId=a"
    if (mode.startsWith("third")) location.search = "?workspaceId=ws&conversationId=c"
    let prevented = false
    const outcome = await fixture.entryActions.handleRunAgentLoop({ preventDefault() { prevented = true } } as never)
    assert.ok(prevented)
    const opened = { workspaceId: "ws", conversationId: "b" }
    if (back || mode === "side" || mode === "new") {
      assert.deepEqual(sent, [body])
      assert.equal(outcome, "accepted")
      assert.equal(consumePendingLeavingComposerCarry(opened, "", Date.now()), null, "sent words cannot reappear in B")
      return
    }
    if (mode.startsWith("third")) assert.equal(consumePendingLeavingComposerCarry({ ...opened, conversationId: "c" }, "", Date.now()), null)
    assert.deepEqual(consumePendingLeavingComposerCarry(opened, "", Date.now()),
      { body: "for B", source: { workspaceId: "ws", conversationId: "a" }, sourceBody: before })
    assert.equal(consumePendingLeavingComposerCarry(opened, "", Date.now()), null)
    assert.deepEqual(sent, [], "the previous conversation must receive nothing")
    assert.equal(outcome, "refused")
    assert.equal(notices.length, 1)
  })
}
