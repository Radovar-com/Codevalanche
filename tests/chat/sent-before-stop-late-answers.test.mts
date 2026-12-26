// Answers that arrive after Stop for messages sent before it.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createAgentChatSubmitEntryActions, createAgentChatFollowUpQueueActions, createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { useAgentChatQueueAuthority } from "../../app/studio/_components/containers/agentChatQueueAuthorityHook.ts"
const lost = await import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
const { createAgentChatSteerPresentation } = await import("../../app/studio/_components/containers/agentChatSteerPresentation.ts")
const { noteAgentChatPersonStop: pressStop } = await import("../../app/studio/_components/containers/agentChatReturnedFollowUp.ts")
const turn = async (n = 20) => { for (let i = 0; i < n; i += 1) await new Promise(r => setImmediate(r)) }
const KEY = "ws:conv"
const permission = { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } } as const

/** Real submit entry over the real queue door; the queue takes everything. `stopAgentRun` counts as the real handler does. */
function conversation() {
  let prompt = ""
  const box = { get value() { return prompt } }
  const queued: string[] = [], log: string[] = []
  const answers: Array<{ words: string; mode?: string; answer: (d: string) => void }> = []
  const seed = createAgentChatSubmitFixture()
  const chat = { ...seed.entryPorts.chat, isRunningAgent: true, get agentPrompt() { return prompt } }
  const setPrompt = (_key: string, action: { type: string; prompt?: string }) => { if (action.type === "chat/setPrompt") prompt = action.prompt ?? "" }
  const fixture = createAgentChatSubmitFixture({
    ports: { dispatchChatActionForConversation: setPrompt as never },
    followUp: { chatInputRef: { current: box as never }, getConversationChatState: () => chat as never,
      handleQueueAgentPrompt: async (_f, words) => { queued.push(words ?? ""); log.push(`queue:${words}`); return true } },
    entry: {
      chat: chat as never, chatInputRef: { current: box as never }, agentChatRunActivity: { isRunning: true }, selectedHarnessId: "codex",
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      readLiveRun: () => ({ isRunning: true, runId: "run_1" }), readNativePermissionForSubmit: () => permission as never,
      steerRunningAgent: ((attempt: { message: string; mode?: string }) => new Promise(resolve => { answers.push({ words: attempt.message, mode: attempt.mode, answer: resolve as never }) })) as never,
      stopAgentRun: () => { log.push("stop"); pressStop(KEY) },
      steerPresentation: createAgentChatSteerPresentation({ conversationKey: KEY, conversationId: "conv", modelId: "m", chatInputRef: { current: box },
        getConversationChatState: () => ({ agentPrompt: prompt, localEntries: [] }), dispatchChatActionForConversation: setPrompt as never,
        patchStoredComposerDraft: () => undefined, setReceipts: () => undefined }),
    },
  })
  const actions = createAgentChatSubmitEntryActions(fixture.entryPorts)
  return { queued, log, answers, box: () => prompt,
    send: (words: string, redirect = false) => { prompt = words
      return actions.handleRunAgentLoop({ preventDefault() {} } as never, null, redirect ? { redirect: true, stopPressedAt: new Date().toISOString() } as never : undefined) } }
}

test("Esc with other words in the box while a message is on its way: the new words stay, the earlier one is not queued", async () => {
  const c = conversation()
  const before = c.send("sent before the press"); await turn()
  await c.send("typed, then Esc", true)
  assert.deepEqual(c.log, ["stop"], "today no harness takes stop-and-redirect: Stop only stops")
  c.answers[0]!.answer("refused")
  await before
  assert.deepEqual([c.queued, c.box()], [[], "typed, then Esc"])
  assert.equal(lost.readAgentChatLostFollowUps("ws", "conv").filter(x => x.words === "sent before the press").length, 1)
})

test("sent after Stop while an earlier message is still in flight: it goes, the earlier one does not", async () => {
  const c = conversation()
  const before = c.send("earlier"); await turn()
  pressStop(KEY)
  const later = c.send("later"); await turn()
  c.answers[1]!.answer("refused"); await turn()
  c.answers[0]!.answer("refused")
  await Promise.all([before, later])
  assert.deepEqual([c.queued, c.box()], [["later"], "earlier"])
})

test("the queue request overtaken by Stop is not offered again after it", async t => {
  // The native queue: pause on an empty queue moves the sequence and leaves no pause (unpause_orphan).
  let sequence = 0, posts = 0; const rows: string[] = []
  let arrive = () => {}
  const onItsWay = new Promise<void>(r => { arrive = r })
  const snap = () => ({ workspaceId: "w", conversationId: "A", queueGeneration: "pqg_0", sequence, dispatchPaused: false, rows: [], claims: [], steering: [] })
  t.mock.method(globalThis, "fetch", async (_u: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ ok: true, snapshot: snap() })
    const body = JSON.parse(String(init.body)); posts += 1
    if (posts === 1) await onItsWay
    if (body.expectedSequence !== sequence) return Response.json({ ok: false, reason: "stale_sequence", snapshot: snap() }, { status: 409 })
    rows.push(body.payload.body); sequence += 1
    return Response.json({ ok: true, snapshot: snap() })
  })
  const held: ReturnType<typeof useAgentChatQueueAuthority>[] = []
  renderToStaticMarkup(createElement(function Chat() { held.push(useAgentChatQueueAuthority({ workspaceId: "w", conversationId: "A", applySnapshot: () => {} })); return null }))
  const draft = { ...createAgentChatSubmitFixture().draft, id: "cq_a", conversationId: "A", body: "sent before Stop" }
  const sending = held[0]!.enqueue(draft, "back").catch(() => "unknown")
  while (posts === 0) await turn(1)
  pressStop("w:A"); sequence += 1 // Stop reaches the queue first
  arrive()
  const outcome = await sending
  assert.deepEqual(rows, [], `posts=${posts} outcome=${outcome}: the row stands in an unpaused queue after Stop`)
  assert.equal(outcome, false)
})

test("the queue's answer lost beside newer words: the message's file goes with its bubble, not with the newer words", async () => {
  const seed = createAgentChatSubmitFixture()
  const file = { id: "att_1", batchId: "b", localId: "local_1", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 2, status: "ready", kind: "document" } as const
  const chat = { ...seed.entryPorts.chat, agentPrompt: "typed since", pendingChatAttachments: [file] as (typeof file)[] }
  const { followUpActions, draft } = createAgentChatSubmitFixture({
    ports: { dispatchChatActionForConversation: (_k, a) => { if (a.type === "chat/removePendingAttachments") chat.pendingChatAttachments = chat.pendingChatAttachments.filter(x => !a.localIds.includes(x.localId)) } },
    followUp: { getConversationChatState: () => chat, handleQueueAgentPrompt: async (_f, words, _c, o) => {
      o?.onAttempted?.({ ...draft, body: words ?? "", attachments: [file] } as never); throw new Error("lost answer") } } })
  await followUpActions.queueFollowUpPrompt("run_live", "maybe queued with a file", null, undefined)
  const bubble = lost.readAgentChatLostFollowUps("ws", "conv").find(x => x.words === "maybe queued with a file")
  assert.ok(bubble, "the message is still visible")
  assert.deepEqual(bubble.send.attachments?.map(f => f.localId), ["local_1"])
  assert.deepEqual(chat.pendingChatAttachments, [])
})
