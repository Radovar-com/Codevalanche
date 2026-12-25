// A message that did not get through stood only in this window's memory: closing or killing the app
// lost its words. It is saved beside its conversation's draft, comes back once in the same bubble,
// is never sent by itself, and leaves the disk only when the queue took it or the person gave it up.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test, { type TestContext } from "node:test"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
// Every opening of the app loads these modules anew, as a restarted window does.
let launch = 0
registerHooks({ resolve(specifier, context, next) {
  const found = next(specifier, context)
  return /\/(?:agentChatLostFollowUps|agentChatLostFollowUpStorage|studioDurableUiStateClient)\.ts$/u.test(found.url) ? { ...found, url: `${found.url}?launch=${launch}` } : found
} })
const containers = "../../app/studio/_components/containers"
let client: typeof import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
let app: typeof import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
/** The app opened again: an empty window, the same project file. */
async function openApp() {
  launch += 1
  client = await import(`${containers}/studioDurableUiStateClient.ts`)
  app = await import(`${containers}/agentChatLostFollowUps.ts`)
  await import(`${containers}/agentChatLostFollowUpStorage.ts`)
}

const KEY = "cws_1:conv_1"
const file = { localId: "l1", id: "att_1", batchId: "b1", fileName: "plan.png", mimeType: "image/png", sizeBytes: 3, kind: "image", previewUrl: "blob:x", status: "ready", error: null } as const
const permission = { contractId: "codex", value: ":full", native: { permissions: ":full" } } as never
const send = { sentMessage: "message A\n<figma/>", reason: "queue_not_empty", retryOf: null, fastModeSubmission: null, capturedAt: "2026-12-23T10:00:00.000Z",
  executionContext: undefined, nativePermission: permission, attachments: [file], holdingRunId: "run_gone" }
type Draft = Record<string, unknown> & { body: string; references?: unknown[] }

/** The project's file, as the app answers for it. */
function project(t: TestContext) {
  const drafts: Record<string, Draft> = {}
  const writes: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const { conversationId, composerDraft } = JSON.parse(String(init.body)) as { conversationId: string; composerDraft: Draft | null }
      writes.push(conversationId)
      if (composerDraft?.body) drafts[conversationId] = composerDraft
      else delete drafts[conversationId]
    }
    return new Response(JSON.stringify({ ok: true, workspaceId: "cws_1", composerDrafts: drafts, draftRevision: null }), { status: 200 })
  })
  return { drafts, writes, unsent: () => Object.keys(drafts).filter(key => key !== "conv_1") }
}
const saved = async () => { assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true) }
/** Opening the conversation, through the read the composer itself makes. */
const openConversation = () => client.fetchStudioWorkspaceComposerDraft({ workspaceId: "cws_1", conversationId: "conv_1" })
const bubbles = () => app.readAgentChatLostFollowUps("cws_1", "conv_1")

test("A refused, B in the box, app closed and opened: B is identical, A stands once with its file, nothing is sent", async t => {
  project(t)
  await openApp()
  app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send })
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_1", conversationId: "conv_1", draft: client.toStudioUiComposerDraft({ body: "text B\n\n  exact  " }), immediate: true })
  await saved()
  await openApp()
  const sent: unknown[] = []
  app.registerAgentChatLostFollowUpDoor(KEY, message => { sent.push(message) })
  assert.equal((await openConversation())?.body, "text B\n\n  exact  ")
  await openConversation()
  assert.equal(bubbles().length, 1, "once, however often the conversation is opened")
  const [a] = bubbles()
  assert.equal(a?.words, "message A")
  assert.equal(a?.send.sentMessage, send.sentMessage)
  assert.deepEqual(a?.send.attachments, [{ ...file, previewUrl: null }])
  assert.equal(a?.send.nativePermission, undefined, "a file in the project never grants a permission")
  assert.equal(a?.send.holdingRunId, undefined)
  assert.deepEqual(sent, [])
})

test("the words are on their way to disk before the call returns, so a kill does not lose them", async t => {
  const store = project(t)
  await openApp()
  app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send })
  assert.equal(store.writes.length, 1)
})

test("Send again: saved until the queue answers, gone after it, and it does not come back", async t => {
  const store = project(t)
  await openApp()
  const item = app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send })!
  await saved()
  const answer = Promise.withResolvers<string>()
  let sends = 0
  app.registerAgentChatLostFollowUpDoor(KEY, () => { sends += 1; return answer.promise })
  assert.equal(app.sendAgentChatLostFollowUpAgain(item.id), true)
  assert.equal(store.unsent().length, 1, "a kill before the answer still finds it")
  await openConversation()
  answer.resolve("accepted")
  await new Promise(resolve => setImmediate(resolve))
  await saved()
  assert.equal(sends, 1)
  assert.deepEqual(store.unsent(), [])
  await openApp()
  await openConversation()
  assert.equal(bubbles().length, 0)
})

test("a door that breaks gives the bubble back", async t => {
  const store = project(t)
  await openApp()
  const item = app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send })!
  app.registerAgentChatLostFollowUpDoor(KEY, async () => { throw new Error("broken") })
  app.sendAgentChatLostFollowUpAgain(item.id)
  await new Promise(resolve => setImmediate(resolve))
  await saved()
  assert.equal(bubbles().length, 1)
  assert.equal(store.unsent().length, 1)
})

test("given up: it leaves the conversation and the disk, and the draft in the box stays", async t => {
  const store = project(t)
  await openApp()
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_1", conversationId: "conv_1", draft: client.toStudioUiComposerDraft({ body: "text B" }), immediate: true })
  const item = app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send })!
  await saved()
  app.discardAgentChatLostFollowUp(item.id)
  await saved()
  assert.equal(bubbles().length, 0)
  assert.deepEqual(Object.keys(store.drafts), ["conv_1"])
})

test("another conversation's message stays there, and one an older build rewrote keeps its words", async t => {
  const store = project(t)
  await openApp()
  store.drafts["conv_10#unsent:x"] = { body: "elsewhere", updatedAt: "2026-12-23T10:00:00.000Z" }
  store.drafts["conv_1#unsent:y"] = { body: "only words", modelId: "", updatedAt: "2026-12-23T10:00:00.000Z" }
  await openConversation()
  assert.deepEqual(bubbles().map(item => [item.words, item.send.sentMessage, item.send.attachments]), [["only words", "only words", []]])
})

for (const how of ["Send again", "Delete"]) test(`${how} pressed before the conversation's saved messages were read: the bubble does not come back`, async t => {
  const store = project(t)
  await openApp()
  const item = app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send })!
  await saved()
  // The answer that was already on its way still lists it.
  const stale = structuredClone(store.drafts)
  app.registerAgentChatLostFollowUpDoor(KEY, async () => "accepted")
  if (how === "Send again") assert.equal(app.sendAgentChatLostFollowUpAgain(item.id), true)
  else app.discardAgentChatLostFollowUp(item.id)
  await new Promise(resolve => setImmediate(resolve))
  await saved()
  Object.assign(store.drafts, stale)
  await openConversation()
  assert.deepEqual(bubbles().map(kept => kept.words), [])
})

test("the bubble keeps one identity for the queue, the same after every opening and in every window", async t => {
  const { drafts } = project(t)
  await openApp()
  app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "taken, answer lost", send: { ...send, draftId: "cq_taken", unconfirmed: true } })
  app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "never asked", send })
  await saved()
  const identities = () => Object.fromEntries(bubbles().map(item => [item.words, item.send.draftId]))
  const kept = identities()
  assert.equal(kept["taken, answer lost"], "cq_taken")
  assert.match(String(kept["never asked"]), /^cq_[A-Za-z0-9_-]+$/u)
  for (const _window of ["first", "second"]) {
    await openApp()
    await openConversation()
    assert.deepEqual(identities(), kept)
  }
  // Saved by 1.1.90.5, which kept no identity: still one, the same in both windows.
  for (const draft of Object.values(drafts)) delete (draft.unsentMessage as { draftId?: string }).draftId
  await openApp()
  await openConversation()
  const derived = identities()
  await openApp()
  await openConversation()
  assert.deepEqual(identities(), derived)
  assert.equal(new Set(Object.values(derived)).size, 2)
})

test("an unconfirmed message in the box keeps its identity over a restart, and stands as a bubble if the box lost it", async t => {
  const { drafts, unsent } = project(t)
  await openApp()
  const box = (body: string) => client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_1", conversationId: "conv_1", draft: client.toStudioUiComposerDraft({ body }), immediate: true })
  box("message A")
  app.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "message A", send: { ...send, unconfirmed: true, inBox: true, draftId: "cq_a" } })
  await saved()
  await openApp()
  await openConversation()
  assert.equal(bubbles().length, 0, "its words are in the box, once")
  assert.equal(app.readAgentChatMessageInBox(KEY)?.send.draftId, "cq_a")

  drafts.conv_1 = { ...drafts.conv_1!, body: "other words" }
  await openApp()
  await openConversation()
  assert.deepEqual(bubbles().map(item => [item.words, item.send.unconfirmed, item.send.draftId]), [["message A", true, "cq_a"]])
  assert.equal(app.readAgentChatMessageInBox(KEY), undefined)

  drafts.conv_1 = { ...drafts.conv_1!, body: "message A" }
  await openApp()
  await openConversation()
  app.forgetAgentChatMessageInBox(KEY, "message A")
  assert.equal(unsent().length, 1)
  app.forgetAgentChatMessageInBox(KEY, "message A, edited")
  await saved()
  assert.equal(unsent().length, 0, "edited, it is a new message")
})
