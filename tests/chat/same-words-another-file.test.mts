// Two messages with the same words and different files are two messages. The composer used to match a
// message the queue had refused by its words alone, so the second one left with the first one's file.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { composerFixture, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { readAgentChatLostFollowUps, sendAgentChatLostFollowUpAgain } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"

const WORDS = "summarize"
type Answer = "taken" | "refused" | "lost"

/** One conversation with the agent at work: the real Send, queue door and composer; only the queue's answers are scripted. */
function conversation(id: string, answers: Answer[], steer?: () => Promise<"refused">) {
  const f = composerFixture()
  Object.assign(f.chat, { agentPrompt: "", isRunningAgent: true })
  const asked: { id: string; body: string; files: string[]; references: string[] }[] = []
  let whileAsked = () => {}
  f.input.queueAuthority.enqueue = async (draft: any) => {
    asked.push({ id: draft.id, body: draft.body, files: draft.attachments.map((file: any) => file.localId), references: [...(draft.references ?? [])] })
    whileAsked()
    const answer = answers.shift() ?? "taken"
    if (answer === "lost") throw new Error("lost answer")
    return answer === "taken"
  }
  const context = { workspaceId: "ws", conversationId: id, conversationKey: `ws:${id}`, selectedPath: null, projectContext: null }
  // Kept by the container across renders.
  const { unconfirmedFollowUpsRef, failedSendRetryMarkersRef, queueHandOverChainRef } = createAgentChatSubmitFixture().followUpPorts
  const render = () => createAgentChatSubmitFixture({
    context,
    model: { ...f.input.selectedChatModel, provider: "openai", providerStatus: "ready", tier: "advanced", reasoningEfforts: ["medium"] },
    ports: { dispatchChatActionForConversation: (_key: string, action: unknown) => f.input.dispatch(action) },
    entry: { chat: { ...createAgentChatSubmitFixture().entryPorts.chat, ...f.chat }, agentChatRunActivity: { isRunning: true },
      ...(steer ? {
        followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
        readLiveRun: () => ({ isRunning: true, runId: "run_1" }), steerRunningAgent: steer,
      } : {}) },
    followUp: { getConversationChatState: () => f.chat, unconfirmedFollowUpsRef, failedSendRetryMarkersRef, queueHandOverChainRef,
      agentChatRunActivity: { isRunning: true },
      handleQueueAgentPrompt: (...args: any[]) => f.render().handleQueueAgentPrompt(...args) },
  } as never)
  return {
    chat: f.chat, asked, render,
    boxFiles: () => f.chat.pendingChatAttachments.map((file: any) => file.localId),
    bubbles: () => readAgentChatLostFollowUps("ws", id),
    whileAsked: (run: () => void) => { whileAsked = run },
    /** What the person sees in the box when they press Send. */
    send: async (words: string, files: unknown[], references: string[] = []) => {
      Object.assign(f.chat, { agentPrompt: words, pendingChatAttachments: files, composerReferences: references })
      return await render().entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null)
    },
  }
}

for (const next of ["second", "first"]) {
  test(`a late live refusal cannot queue the next draft's file or clear its words (${next})`, async () => {
    const answer = Promise.withResolvers<"refused">()
    let started = false
    const c = conversation(`late-refusal-${next}`, ["taken"], () => { started = true; return answer.promise })
    const first = c.send("first", [])
    assert.equal(started, true)
    assert.equal(c.chat.agentPrompt, "")
    Object.assign(c.chat, { agentPrompt: next, pendingChatAttachments: [readyFile("second")] })
    answer.resolve("refused")
    assert.equal(await first, "accepted")
    assert.deepEqual(c.asked.map(({ body, files }) => [body, files]), [["first", []]])
    assert.deepEqual([c.chat.agentPrompt, c.boxFiles()], [next, ["second"]])
  })
}

test("refused with file A, then the same words with file B: B goes, as its own message, and A keeps its bubble", async () => {
  const c = conversation("refused", ["refused", "taken", "taken"])
  assert.equal(await c.send(WORDS, [readyFile("A")]), "refused")
  assert.deepEqual([c.chat.agentPrompt, c.boxFiles()], ["", []], "the refused message left the box with its file")

  assert.equal(await c.send(WORDS, [readyFile("B")]), "accepted")
  assert.deepEqual(c.asked.map(({ body, files }) => [body, files]), [[WORDS, ["A"]], [WORDS, ["B"]]])
  assert.notEqual(c.asked[1]!.id, c.asked[0]!.id)
  assert.deepEqual(c.boxFiles(), [], "B left the box with the message it was sent with")

  const [bubble] = c.bubbles()
  assert.equal(sendAgentChatLostFollowUpAgain(bubble!.id), true)
  await c.render().followUpPorts.queueHandOverChainRef.current.get("ws:refused")
  assert.deepEqual([c.asked[2]!.id, c.asked[2]!.files], [c.asked[0]!.id, ["A"]], "Send again is still about the first message")
})

for (const answer of ["refused", "lost", "taken"] as const) {
  test(`replacing the file while the queue answers keeps the original message intact (${answer})`, async () => {
    const id = `replace-before-${answer}`
    const c = conversation(id, [answer, "taken"])
    let before: unknown
    c.whileAsked(() => {
      // The words have gone but the chip can still be removed to prepare the next message.
      before = [c.chat.agentPrompt, c.boxFiles()]
      Object.assign(c.chat, { agentPrompt: "next", pendingChatAttachments: [readyFile("B")] })
    })
    const result = await c.send(WORDS, [readyFile("A")])
    c.whileAsked(() => {})
    assert.deepEqual(before, ["", ["A"]])
    assert.equal(result, answer === "taken" ? "accepted" : "refused")
    assert.deepEqual(c.asked[0]!.files, ["A"])
    assert.deepEqual([c.chat.agentPrompt, c.boxFiles()], ["next", ["B"]])
    if (answer === "taken") return assert.deepEqual(c.bubbles(), [])
    const [bubble] = c.bubbles()
    assert.ok(bubble)
    assert.equal(sendAgentChatLostFollowUpAgain(bubble.id), true)
    await c.render().followUpPorts.queueHandOverChainRef.current.get(`ws:${id}`)
    assert.deepEqual(c.asked[1], c.asked[0], "the retry has the original files and identity")
    assert.deepEqual(bubble.send.attachments?.map(file => file.localId), ["A"], "the bubble retains the file for storage")
    assert.deepEqual([c.chat.agentPrompt, c.boxFiles()], ["next", ["B"]])
  })
}

for (const original of [[], ["file://src/a.ts"]]) {
  test(`Send again keeps a refused message's own references (${original.length}) apart from the next draft`, async () => {
    const id = `refused-references-${original.length}`
    const c = conversation(id, ["refused", "taken"])
    const newer = ["file://src/b.ts"]
    c.whileAsked(() => Object.assign(c.chat, { agentPrompt: "next", composerReferences: newer }))
    assert.equal(await c.send(WORDS, [], original), "refused")
    c.whileAsked(() => {})
    const [bubble] = c.bubbles()
    assert.ok(bubble)
    assert.equal(sendAgentChatLostFollowUpAgain(bubble.id), true)
    await c.render().followUpPorts.queueHandOverChainRef.current.get(`ws:${id}`)
    assert.deepEqual(c.asked[1], c.asked[0], "the retry has the same payload and identity")
    assert.deepEqual([c.chat.agentPrompt, c.chat.composerReferences], ["next", newer])
  })
}

test("the queue's answer lost, the file swapped for another, the same words: a new message with the new file", async () => {
  const c = conversation("swapped", ["lost", "taken"])
  assert.equal(await c.send(WORDS, [readyFile("A")]), "refused")
  assert.deepEqual([c.chat.agentPrompt, c.boxFiles()], [WORDS, ["A"]], "it is back in the box as it was")
  assert.equal(await c.send(WORDS, [readyFile("B")]), "accepted")
  assert.deepEqual(c.asked.map(({ files }) => files), [["A"], ["B"]])
  assert.notEqual(c.asked[1]!.id, c.asked[0]!.id)
  assert.equal(c.render().followUpActions.readUnconfirmedFollowUp(), undefined)
})

test("the queue's answer lost, another reference chosen, the same words: a new message with that reference", async () => {
  const c = conversation("references", ["lost", "taken"])
  assert.equal(await c.send(WORDS, [], ["@one"]), "refused")
  assert.equal(await c.send(WORDS, [], ["@two"]), "accepted")
  assert.deepEqual(c.asked.map(({ references }) => references), [["@one"], ["@two"]])
  assert.notEqual(c.asked[1]!.id, c.asked[0]!.id)
})

test("the queue's answer lost and the message kept as a bubble: the same words with another file are a new message", async () => {
  const c = conversation("bubble", ["lost", "taken"])
  c.whileAsked(() => { c.chat.agentPrompt = "typed since" })
  assert.equal(await c.send(WORDS, [readyFile("A")]), "refused")
  c.whileAsked(() => {})
  assert.deepEqual(c.bubbles().map(item => item.send.attachments?.map(file => file.localId)), [["A"]])
  assert.equal(await c.send(WORDS, [readyFile("B")]), "accepted")
  assert.deepEqual(c.asked.map(({ files }) => files), [["A"], ["B"]])
  assert.notEqual(c.asked[1]!.id, c.asked[0]!.id)
  assert.equal(c.bubbles().length, 1, "the first one still waits for the person")
})

test("the queue's answer lost, the same message sent again: one identity, one file, also with a file added since", async () => {
  for (const added of [false, true]) {
    const c = conversation(`again-${added}`, ["lost", "taken"])
    await c.send(WORDS, [readyFile("A")], ["@one"])
    assert.equal(await c.send(WORDS, [readyFile("A"), ...(added ? [readyFile("later")] : [])], ["@one"]), "accepted")
    assert.equal(c.asked.length, 2)
    assert.deepEqual(c.asked[1], c.asked[0], "the queue is asked about the very message it may already hold")
    assert.deepEqual(c.boxFiles(), added ? ["later"] : [])
  }
})
