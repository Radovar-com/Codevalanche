import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

/** One window: the real queue door over the real composer controller. `taken`: what the queue holds, by identity. */
function openWindow(taken: Map<string, string>, box: { words: string; files: unknown[] }, loseAnswer = false) {
  const f = composerFixture()
  Object.assign(f.chat, { agentPrompt: box.words, pendingChatAttachments: box.files, isRunningAgent: true })
  const agentGot: { body: string; files: string[] }[] = []
  // As the engine's queue: a known key with the same payload is answered from its record, with another
  // payload it is `idempotency_conflict`, which the queue hook reads as admitted for a repeated message.
  f.input.queueAuthority.enqueue = async (draft: any, _priority: string, options?: { repeated?: boolean }) => {
    const payload = JSON.stringify([draft.body, draft.attachments.map((file: any) => file.id)])
    const held = taken.get(draft.id)
    if (held === undefined) { taken.set(draft.id, payload); agentGot.push({ body: draft.body, files: draft.attachments.map((file: any) => file.localId) }) }
    if (loseAnswer) throw new Error("lost answer")
    return held === undefined || held === payload || options?.repeated === true
  }
  const { followUpActions } = createAgentChatSubmitFixture({
    ports: { dispatchChatActionForConversation: (_key: string, action: unknown) => f.input.dispatch(action) },
    followUp: { getConversationChatState: () => f.chat, handleQueueAgentPrompt: (...args: any[]) => f.render().handleQueueAgentPrompt(...args) },
  } as never)
  return { chat: f.chat, agentGot, followUpActions }
}

test("a file added to an unconfirmed message after a restart is sent or stays in the box, never gone", async () => {
  const taken = new Map<string, string>()
  const before = openWindow(taken, { words: "look at this", files: [] }, true)
  assert.equal(await before.followUpActions.queueFollowUpPrompt("run_live", "look at this", null, undefined), "refused")
  assert.equal(taken.size, 1, "the queue took it; only its answer was lost")
  assert.equal(before.chat.agentPrompt, "look at this")

  // Restart: the words are in the box, the person adds the file they forgot and presses Send.
  const after = openWindow(taken, { words: "look at this", files: [readyFile("forgotten")] })
  assert.equal(await after.followUpActions.queueFollowUpPrompt("queue_replay", "look at this", null, undefined), "accepted")
  const sent = after.agentGot.flatMap(item => item.files)
  const inBox = after.chat.pendingChatAttachments.map((file: any) => file.localId)
  assert.deepEqual([...sent, ...inBox], ["forgotten"], "the file is with the agent or still in the box")
})
