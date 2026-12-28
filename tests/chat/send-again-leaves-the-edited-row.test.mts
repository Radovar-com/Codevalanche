// A message that did not get through stands as its own bubble with Send again. Pressed while a waiting
// message was being edited, it used to rewrite that waiting message with the bubble's words.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, queuedRow, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { keepAgentChatLostFollowUp, readAgentChatLostFollowUps, sendAgentChatLostFollowUpAgain } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"

type Answer = "taken" | "refused" | "lost"

/** One conversation holding bubble A and the paused row B: real queue door and composer, scripted queue. */
function conversation(id: string, answer: Answer) {
  const f = composerFixture()
  const asked: { id: string; body: string; files: string[] }[] = []
  const references: string[][] = []
  f.input.queueAuthority.enqueue = async (draft: any) => {
    references.push(draft.references ?? [])
    asked.push({ id: draft.id, body: draft.body, files: draft.attachments.map((file: any) => file.localId) })
    if (answer === "lost") throw new Error("lost answer")
    return answer === "taken"
  }
  const rowB = queuedRow({ id: "row-B", body: "B", queueDelivery: { state: "paused", pauseReason: "stopped" } })
  f.rows.current = [rowB]
  const context = { workspaceId: "ws", conversationId: id, conversationKey: `ws:${id}`, selectedPath: null, projectContext: null }
  const controller = f.render()
  // Drawing the conversation is what gives its bubbles a way to the queue.
  const { followUpPorts } = createAgentChatSubmitFixture({ context,
    ports: { dispatchChatActionForConversation: (_key: string, action: unknown) => f.input.dispatch(action) },
    followUp: { getConversationChatState: () => f.chat, isEditingQueuedPrompt: controller.isEditingQueuedPrompt,
      handleQueueAgentPrompt: (...args: any[]) => f.render().handleQueueAgentPrompt(...args) },
  } as never)
  const bubbles = () => readAgentChatLostFollowUps("ws", id)
  const kept = keepAgentChatLostFollowUp({ conversationKey: context.conversationKey, words: "A", send: { sentMessage: "A", reason: "run_live",
    retryOf: null, fastModeSubmission: null, capturedAt: undefined, executionContext: undefined, attachments: [readyFile("file-A")] } })!
  return { ...f, controller, rowB, asked, bubbles, references, identity: kept.send.draftId,
    sendAgain: async () => {
      assert.equal(sendAgentChatLostFollowUpAgain(kept.id), true)
      await followUpPorts.queueHandOverChainRef.current.get(context.conversationKey)
      await new Promise(resolve => setImmediate(resolve))
    } }
}

for (const answer of ["taken", "refused", "lost"] as const) {
  // "A": the edit reads exactly like the bubble. "": the person emptied it before typing again.
  for (const typed of ["B2", "A", ""]) {
    test(`Send again on A while B is edited as "${typed}", the queue's answer ${answer}: A goes alone, B and its edit stay`, async () => {
      const c = conversation(`${answer}-${typed || "empty"}`, answer)
      c.controller.handleEditQueuedPrompt("row-B")
      c.chat.agentPrompt = typed
      c.chat.pendingChatAttachments = [readyFile("file-B")]
      await c.sendAgain()

      assert.deepEqual(c.edited, [], "no waiting message was changed")
      assert.deepEqual(c.rows.current, [c.rowB])
      assert.deepEqual(c.asked, [{ id: c.identity, body: "A", files: ["file-A"] }])
      assert.deepEqual([c.chat.agentPrompt, c.chat.pendingChatAttachments.map((file: any) => file.localId)], [typed, ["file-B"]])
      assert.equal(c.render().isEditingQueuedPrompt(), true, "the edit is still open")
      assert.deepEqual(c.bubbles().map(item => item.send.draftId), answer === "taken" ? [] : [c.identity])
    })
  }
}

test("Send again on an older bubble without a reference list leaves the next draft's references alone", async () => {
  const c = conversation("legacy-bubble", "taken")
  c.chat.composerReferences = ["file://other.md"]
  await c.sendAgain()
  assert.deepEqual(c.references, [[]])
  assert.deepEqual(c.chat.composerReferences, ["file://other.md"])
})

test("Send again while the box holds the same words with another file: the box keeps both", async () => {
  const c = conversation("same-words", "taken")
  c.chat.agentPrompt = "A"
  c.chat.pendingChatAttachments = [readyFile("another")]
  await c.sendAgain()
  assert.deepEqual(c.asked, [{ id: c.identity, body: "A", files: ["file-A"] }])
  assert.deepEqual([c.chat.agentPrompt, c.chat.pendingChatAttachments.map((file: any) => file.localId)], ["A", ["another"]])
})
