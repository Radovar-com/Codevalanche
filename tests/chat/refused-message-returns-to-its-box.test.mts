// A message typed while the agent works leaves the box at once. When the agent then refuses it (its
// run had just ended) and another conversation was opened or the model settings changed meanwhile,
// the submit ended without queueing it or putting it back: the words were gone.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitEntryActions, createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

const { noteAgentChatPersonStop, readAgentChatPersonStops } = await import("../../app/studio/_components/containers/agentChatReturnedFollowUp.ts")
const { readAgentChatLostFollowUps, sendAgentChatLostFollowUpAgain } = await import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
const { createAgentChatSteerPresentation } = await import("../../app/studio/_components/containers/agentChatSteerPresentation.ts")

const OWN = "ws:conv", OTHER = "ws:other"
const PERMISSION = { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } } as const
const ownBubbles = () => readAgentChatLostFollowUps("ws", "conv")
type Delivery = "delivered" | "refused" | "indeterminate"

/** Two conversations over the production presentation: one box on screen, one saved prompt each. */
function chatWithTwoConversations(options: { slotHeld?: boolean } = {}) {
  const prompts: Record<string, string> = { [OWN]: "", [OTHER]: "" }
  const drafts: Record<string, string> = {}
  const open = { current: OWN }
  const box = { get value() { return prompts[open.current] ?? "" } }
  const state = { ticket: true, running: true }
  const queued: string[] = [], started: string[] = [], permissions: unknown[] = [], stopsAtSend: unknown[] = []
  const rechecks: Array<() => void> = []
  const answers: Array<(delivery: Delivery) => void> = []
  const seed = createAgentChatSubmitFixture()
  const fixture = createAgentChatSubmitFixture({ entry: {
    chat: { ...seed.entryPorts.chat, isRunningAgent: true },
    chatInputRef: { current: box as never },
    agentChatRunActivity: { isRunning: true },
    followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
    readLiveRun: () => ({ isRunning: state.running, runId: state.running ? "run_1" : null }),
    isModelAuthorityTicketCurrent: () => state.ticket,
    scheduleSteerRecheck: (check: () => void) => { rechecks.push(check); return () => undefined },
    // As the container reads it: the permission of the conversation on screen, none for another.
    readNativePermissionForSubmit: () => open.current === OWN ? PERMISSION : null,
    steerRunningAgent: () => new Promise(resolve => { answers.push(resolve as (delivery: Delivery) => void) }),
    queueFollowUpPrompt: async (_reason, message, _fast, _at, _context, _task, permission, _steer, _files, _place, sent) => {
      queued.push(message); permissions.push(permission); stopsAtSend.push(sent?.stopsAtSend)
      return "accepted"
    },
    submitDraftAfterPermission: async ({ draft }) => {
      if (options.slotHeld) return false
      started.push(draft.body)
      return true
    },
    steerPresentation: createAgentChatSteerPresentation({
      conversationKey: OWN, conversationId: "conv", modelId: "m", activeConversationKeyRef: open,
      chatInputRef: { current: box },
      getConversationChatState: key => ({ agentPrompt: prompts[key] ?? "", localEntries: [] }),
      dispatchChatActionForConversation: (key, action) => { if (action.type === "chat/setPrompt") prompts[key] = action.prompt },
      patchStoredComposerDraft: (id, patch) => { drafts[id] = patch.body },
      setReceipts: () => undefined,
    }),
  } })
  const actions = createAgentChatSubmitEntryActions(fixture.entryPorts)
  return {
    prompts, drafts, open, state, queued, started, permissions, stopsAtSend, rechecks, slots: fixture.entryPorts.isSubmittingRef.current,
    send: (words: string) => {
      prompts[OWN] = words
      return actions.handleRunAgentLoop({ preventDefault() {} } as never, null)
    },
    answer: async (delivery: Delivery) => {
      while (answers.length === 0) await new Promise(resolve => setImmediate(resolve))
      answers.shift()?.(delivery)
    },
  }
}

test("refused after another conversation was opened: the words go back to their own conversation's box", async () => {
  const chat = chatWithTwoConversations()
  const sent = chat.send("also update the README")
  assert.equal(chat.prompts[OWN], "", "the words leave the box at once")
  chat.open.current = OTHER
  chat.state.ticket = false
  chat.prompts[OTHER] = "words of the other conversation"
  await chat.answer("refused")
  assert.equal(await sent, "refused")
  assert.deepEqual(chat.queued, [])
  assert.equal(chat.prompts[OWN], "also update the README")
  assert.equal(chat.drafts.conv, "also update the README", "and into its saved draft")
  assert.equal(chat.prompts[OTHER], "words of the other conversation")
})

test("refused while the model settings changed: newer typing stays letter for letter, the message is its own bubble", async () => {
  const chat = chatWithTwoConversations()
  const sent = chat.send("first message")
  const typed = "typed since\n\n  second line  \n"
  chat.prompts[OWN] = typed
  chat.state.ticket = false
  await chat.answer("refused")
  assert.equal(await sent, "refused")
  assert.equal(chat.prompts[OWN], typed)
  assert.equal(chat.drafts.conv, "", "nothing was written over the saved draft")
  const kept = ownBubbles().filter(item => item.words === "first message")
  assert.equal(kept.length, 1)
  assert.deepEqual(kept[0]?.send.nativePermission, PERMISSION, "Send again starts it with its own permission")
})

test("an unconfirmed message sent again and then refused is not lost either", async () => {
  const chat = chatWithTwoConversations()
  const first = chat.send("same words")
  await chat.answer("indeterminate")
  assert.equal(await first, "refused")
  assert.equal(chat.prompts[OWN], "", "its bubble holds it while nobody can say")
  const again = chat.send("same words")
  chat.state.ticket = false
  await chat.answer("refused")
  assert.equal(await again, "refused")
  assert.equal(chat.prompts[OWN], "same words")
})

// The queue starts a message only with a permission of its own: without it the row said "Did not start" for good.
test("checked again with another conversation open, then refused: it is queued with the permission it was sent with", async () => {
  const chat = chatWithTwoConversations()
  const sent = chat.send("also update the README")
  await chat.answer("indeterminate")
  await sent
  chat.open.current = OTHER
  assert.equal(chat.rechecks.length, 1)
  chat.rechecks[0]?.()
  await chat.answer("refused")
  for (let turn = 0; turn < 50 && chat.queued.length === 0; turn += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(chat.queued, ["also update the README"])
  assert.deepEqual(chat.permissions, [PERMISSION])
})

test("the refused message finds the run ended and the conversation's send slot taken: back in the box", async () => {
  const chat = chatWithTwoConversations({ slotHeld: true })
  const first = chat.send("same words")
  await chat.answer("indeterminate")
  await first
  const again = chat.send("same words")
  chat.state.running = false
  const slot = chat.slots.get(OWN)
  assert.ok(slot, "the message on its way holds the slot")
  slot.admissionToken = Symbol()
  await chat.answer("refused")
  assert.equal(await again, "refused")
  assert.equal(chat.prompts[OWN], "same words")
})

test("a message the queue or the agent took does not come back", async () => {
  const chat = chatWithTwoConversations()
  const refused = chat.send("to the queue")
  await chat.answer("refused")
  assert.equal(await refused, "accepted")
  assert.deepEqual(chat.queued, ["to the queue"])
  assert.equal(chat.prompts[OWN], "")
  const taken = chat.send("to the agent")
  chat.state.ticket = false
  await chat.answer("delivered")
  assert.equal(await taken, "accepted")
  assert.equal(chat.prompts[OWN], "")
})

// Stop with nothing waiting leaves no pause behind: a message queued after it started by itself.
test("Stop pressed while the message was on its way, then refused: back in the box, neither queued nor started", async () => {
  for (const running of [true, false]) {
    const chat = chatWithTwoConversations()
    const sent = chat.send("sent before Stop")
    noteAgentChatPersonStop(OWN)
    chat.state.running = running
    await chat.answer("refused")
    assert.equal(await sent, "refused")
    assert.deepEqual([chat.queued, chat.started], [[], []])
    assert.equal(chat.prompts[OWN], "sent before Stop")
    const next = chat.send("sent after Stop")
    if (running) await chat.answer("refused")
    assert.equal(await next, "accepted")
    assert.deepEqual([...chat.queued, ...chat.started], ["sent after Stop"])
  }
})

test("Stop pressed after other words were typed: they stay as typed and the refused message waits beside them", async () => {
  const chat = chatWithTwoConversations()
  const sent = chat.send("sent before Stop, first")
  chat.prompts[OWN] = "typed since  "
  noteAgentChatPersonStop(OWN)
  await chat.answer("refused")
  assert.equal(await sent, "refused")
  assert.deepEqual(chat.queued, [])
  assert.equal(chat.prompts[OWN], "typed since  ")
  assert.equal(ownBubbles().filter(item => item.words === "sent before Stop, first").length, 1)
})

/** The conversation's real queue door over one box; the queue itself takes everything it is given. */
function realQueueDoor(answer: "taken" | "lost answer" | "refused" = "taken") {
  const seed = createAgentChatSubmitFixture()
  const file = { id: "att_1", batchId: "b", localId: "local_1", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 2, status: "ready", kind: "document" } as const
  const newer = { ...file, id: "att_2", localId: "local_2" }
  const chat = { ...seed.entryPorts.chat, agentPrompt: "", pendingChatAttachments: [file, newer] as (typeof file | typeof newer)[] }
  const queued: string[] = [], identities: (string | undefined)[] = []
  const chain = { current: new Map<string, Promise<void>>() }
  const { followUpActions } = createAgentChatSubmitFixture({
    ports: { dispatchChatActionForConversation: (_key, action) => {
      if (action.type === "chat/setPrompt") chat.agentPrompt = action.prompt
      if (action.type === "chat/setComposerReferences") chat.composerReferences = action.references
      if (action.type === "chat/removePendingAttachments") chat.pendingChatAttachments = chat.pendingChatAttachments.filter(item => !action.localIds.includes(item.localId))
    } },
    followUp: { getConversationChatState: () => chat, queueHandOverChainRef: chain,
      handleQueueAgentPrompt: async (_fast, words, _at, observe) => { queued.push(words ?? ""); identities.push(observe?.draftId); if (answer === "lost answer") throw new Error(answer); return answer === "taken" } },
  })
  return { chat, queued, identities, chain, followUpActions }
}

test("a message waiting behind another when Stop is pressed is not queued after it either", async () => {
  const { chat, queued, chain, followUpActions } = realQueueDoor()
  let release = () => {}
  chain.current.set(OWN, new Promise<void>(resolve => { release = resolve }))
  const waiting = followUpActions.queueFollowUpPrompt("queue_not_empty", "behind another", null, undefined)
  noteAgentChatPersonStop(OWN)
  release()
  assert.equal(await waiting, "refused")
  assert.deepEqual(queued, [])
  assert.equal(chat.agentPrompt, "behind another")
  chat.agentPrompt = ""
  assert.equal(await followUpActions.queueFollowUpPrompt("run_live", "after Stop", null, undefined), "accepted")
  assert.deepEqual(queued, ["after Stop"])
})

test("kept beside newer words, the message takes its own files and leaves the newer ones in the box", async () => {
  const { chat, followUpActions } = realQueueDoor()
  chat.agentPrompt = "typed since"
  assert.equal(await followUpActions.queueFollowUpPrompt("run_live", "with a file", null, undefined, undefined, undefined, null,
    undefined, undefined, undefined, { stopsAtSend: -1, fileIds: ["local_1"] }), "refused")
  const kept = ownBubbles().filter(item => item.words === "with a file")
  assert.deepEqual(kept.map(item => item.send.attachments?.map(file => file.localId)), [["local_1"]])
  assert.deepEqual(chat.pendingChatAttachments.map(file => file.localId), ["local_2"])
  assert.equal(chat.agentPrompt, "typed since")
})

test("checked again by itself after a Stop and refused: the queue door knows it is older than the Stop", async () => {
  const chat = chatWithTwoConversations()
  const sent = chat.send("nobody could confirm")
  await chat.answer("indeterminate")
  await sent
  noteAgentChatPersonStop(OWN)
  chat.rechecks[0]?.()
  await chat.answer("refused")
  for (let turn = 0; turn < 50 && chat.queued.length === 0; turn += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(chat.stopsAtSend.at(-1), readAgentChatPersonStops(OWN) - 1, "the door is told the message is older than the Stop")
})

test("sent while New task becomes a conversation, and Stop pressed meanwhile: in that conversation's box, not its queue", async () => {
  const { chat, queued, followUpActions } = realQueueDoor()
  // The files in the box are the first message's.
  Object.assign(chat, { pendingPrompt: { id: "first", attachments: chat.pendingChatAttachments } })
  let created: (value: { conversationKey: string; conversationId: string }) => void = () => {}
  const waiting = followUpActions.queueFollowUpForMaterializingConversation(new Promise(resolve => { created = resolve }), "second message", null, undefined)
  noteAgentChatPersonStop(OWN)
  chat.pendingChatAttachments = []
  created({ conversationKey: OWN, conversationId: "conv" })
  assert.equal(await waiting, "refused")
  assert.deepEqual(queued, [])
  assert.equal(chat.agentPrompt, "second message")
})

test("the queue's answer lost while other words were typed: both stay, and the message is not called undelivered", async () => {
  const { chat, queued, followUpActions } = realQueueDoor("lost answer")
  chat.agentPrompt = "typed since"
  assert.equal(await followUpActions.queueFollowUpPrompt("run_live", "maybe queued", null, undefined), "refused")
  assert.deepEqual(queued, ["maybe queued"])
  assert.equal(chat.agentPrompt, "typed since")
  assert.deepEqual(ownBubbles().filter(item => item.words === "maybe queued").map(item => item.send.unconfirmed), [true])
})

test("the queue's answer lost over an empty box: after a restart the same words are the same message, other words are not", async () => {
  const before = realQueueDoor("lost answer")
  assert.equal(await before.followUpActions.queueFollowUpPrompt("run_live", "maybe taken", null, undefined), "refused")
  assert.equal(before.chat.agentPrompt, "maybe taken")
  assert.deepEqual(ownBubbles().filter(item => item.words === "maybe taken"), [], "the words stand once, in the box")
  // A reopened app has none of the window's own records left, only what was saved.
  const after = realQueueDoor()
  const asked = after.followUpActions.readUnconfirmedFollowUp()
  assert.equal(asked?.body, "maybe taken")
  assert.equal(await after.followUpActions.queueFollowUpPrompt("queue_replay", "maybe taken", null, undefined), "accepted")
  assert.equal(await after.followUpActions.queueFollowUpPrompt("run_live", "maybe taken", null, undefined), "accepted")
  assert.deepEqual(after.identities, [asked?.id, undefined], "taken once under its identity; typed again later it is a new message")

  await before.followUpActions.queueFollowUpPrompt("run_live", "maybe taken", null, undefined)
  after.followUpActions.noteBoxEdit("maybe taken, edited")
  assert.equal(after.followUpActions.readUnconfirmedFollowUp(), undefined)
})

test("the queue's answer lost: the message keeps its file, and one added for the next message stays in the box", async () => {
  const { chat, queued, followUpActions } = realQueueDoor("lost answer")
  const [file, newer] = chat.pendingChatAttachments
  chat.pendingChatAttachments = [file!]
  const sent = followUpActions.queueFollowUpPrompt("run_live", "with its file", null, undefined)
  chat.agentPrompt = "typed since"
  chat.pendingChatAttachments = [file!, newer!]
  assert.equal(await sent, "refused")
  assert.deepEqual(queued, ["with its file"])
  const kept = ownBubbles().filter(item => item.words === "with its file")
  assert.deepEqual(kept.map(item => item.send.attachments?.map(own => own.localId)), [["local_1"]])
  assert.deepEqual(chat.pendingChatAttachments.map(own => own.localId), ["local_2"])
  assert.equal(chat.agentPrompt, "typed since")
})

test("Send again from the bubble, the box empty and the queue's answer lost: the message still has its file", async () => {
  const { chat, followUpActions } = realQueueDoor("lost answer")
  const file = chat.pendingChatAttachments[0]!
  // The bubble took the file out of the box when it was kept.
  chat.pendingChatAttachments = []
  assert.equal(await followUpActions.queueFollowUpPrompt("run_live", "again with its file", null, undefined, undefined, undefined, null, undefined, [file]), "refused")
  const kept = ownBubbles().filter(item => item.words === "again with its file")
  assert.deepEqual(kept.map(item => item.send.attachments?.map(own => own.localId)), [["local_1"]])
  assert.equal(chat.agentPrompt, "", "in one place only")
})

test("an unconfirmed bubble sent again asks about the same message, also after the box was typed in and emptied", async () => {
  const seed = createAgentChatSubmitFixture()
  const chat = { ...seed.entryPorts.chat, agentPrompt: "typed since", pendingChatAttachments: [] }
  const unconfirmed = { current: new Map<string, never>() }
  const asked: Array<string | undefined> = []
  createAgentChatSubmitFixture({ followUp: { getConversationChatState: () => chat, unconfirmedFollowUpsRef: unconfirmed,
    handleQueueAgentPrompt: async (_fast, words, _at, options) => {
      asked.push(options?.reuseDraft?.id)
      if (asked.length > 1) return true
      options?.onAttempted?.({ ...options, id: "draft_1", body: words, attachments: [], references: [] } as never)
      throw new Error("lost answer")
    } } })
    .followUpActions.queueFollowUpPrompt("run_live", "ask once", null, undefined)
  for (let turn = 0; turn < 50 && !ownBubbles().some(item => item.words === "ask once"); turn += 1) await new Promise(resolve => setImmediate(resolve))
  // What the editor does when the person empties the box.
  unconfirmed.current.clear()
  const kept = ownBubbles().find(item => item.words === "ask once")!
  assert.equal(sendAgentChatLostFollowUpAgain(kept.id), true)
  for (let turn = 0; turn < 50 && asked.length < 2; turn += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(asked, [undefined, "draft_1"])
})

test("sent while New task becomes a conversation: its own file and reference go with it, the first message's stay, and Stop gives them back", async () => {
  const { chat, queued, followUpActions } = realQueueDoor()
  const [first, second] = chat.pendingChatAttachments
  const references: string[][] = []
  Object.assign(chat, { composerReferences: ["@first", "@second"], pendingPrompt: { id: "first", attachments: [first], references: ["@first"] } })
  const seen = () => { references.push([...chat.composerReferences]) }
  let created: (value: { conversationKey: string; conversationId: string }) => void = () => {}
  const waiting = followUpActions.queueFollowUpForMaterializingConversation(new Promise(resolve => { created = resolve }), "its file and reference", null, undefined)
  seen()
  assert.deepEqual(chat.pendingChatAttachments, [first])
  noteAgentChatPersonStop(OWN)
  created({ conversationKey: OWN, conversationId: "conv" })
  assert.equal(await waiting, "refused")
  seen()
  assert.deepEqual(queued, [])
  assert.deepEqual(references, [["@first"], ["@first"]], "the first message's box gets nothing of the second")
  assert.deepEqual(ownBubbles().filter(item => item.words === "its file and reference").map(item => [item.send.attachments, item.send.references]), [[[second], ["@second"]]])
})

test("a bubble keeps its own references when the queue refuses Send again, and a refused start's bubble has them too", async () => {
  const { buildAgentChatRefusedStartSend } = await import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
  assert.deepEqual(buildAgentChatRefusedStartSend({ body: "first", createdAt: "2026-12-23T00:00:00.000Z", attachments: [], references: ["@a"] }).references, ["@a"])
  assert.deepEqual(buildAgentChatRefusedStartSend({ body: "first", createdAt: "2026-12-23T00:00:00.000Z", attachments: [] }).references, [], "none, never the box's")

  const { chat, queued, followUpActions } = realQueueDoor("refused")
  Object.assign(chat, { agentPrompt: "other words", composerReferences: ["@other"], pendingChatAttachments: [] })
  assert.equal(await followUpActions.queueFollowUpPrompt("run_live", "sent again", null, undefined, undefined, undefined, null,
    undefined, [], undefined, { stopsAtSend: readAgentChatPersonStops(OWN), references: ["@own"] }), "refused")
  assert.deepEqual(queued, ["sent again"])
  assert.deepEqual(chat.composerReferences, ["@other"])
  assert.deepEqual(ownBubbles().filter(item => item.words === "sent again").map(item => item.send.references), [["@own"]])
})
