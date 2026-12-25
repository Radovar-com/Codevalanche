/**
 * The window goes away without the ordered Quit: the page only gets `pagehide`,
 * and nobody is left to read an answer. The store applies the rule of the
 * engine (`studio_ui.rs`, pinned there by
 * `the_last_words_of_a_closing_page_survive_its_own_earlier_save`).
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")

type Draft = NonNullable<ReturnType<typeof client.toStudioUiComposerDraft>>
type Patch = { conversationId: string; composerDraft: Draft; expectedDraftRevision?: string | null }
const at = (second: number) => new Date(Date.UTC(2026, 11, 23, 10, 0, second)).toISOString()
const draft = (body: string, second: number) => client.toStudioUiComposerDraft({ body, modelId: "m", updatedAt: at(second) })!
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve)) }

function engine(t: test.TestContext) {
  client.resetStudioComposerDraftWritesForTests()
  t.after(() => client.resetStudioComposerDraftWritesForTests())
  let stored: Draft | null = null
  let cleared: string | null = null
  const revision = () => stored ? `draft:${stored.updatedAt}:${stored.body}` : cleared && `clear:${Date.parse(cleared)}`
  const answer = () => ({ ok: true, composerDrafts: stored ? { chat: stored } : {}, draftRevision: revision() })
  const save = (patch: Patch) => {
    const next = patch.composerDraft
    const clearing = next.body.trim() === ""
    if (Object.hasOwn(patch, "expectedDraftRevision")) {
      if (clearing ? !stored && cleared === next.updatedAt : JSON.stringify(stored) === JSON.stringify(next)) return Response.json(answer())
      const expected = patch.expectedDraftRevision ?? null
      const sawNoDraft = expected === null || expected.startsWith("clear:")
      if (revision() !== expected && !(clearing && !stored) && !(sawNoDraft && !stored)) {
        return Response.json({ code: "studio_composer_draft_conflict", draftRevision: revision(), currentDraft: stored }, { status: 409 })
      }
    }
    if (!(stored && next.updatedAt <= stored.updatedAt) && !(cleared && (clearing ? next.updatedAt < cleared : next.updatedAt <= cleared))) {
      stored = clearing ? null : next
      cleared = clearing ? next.updatedAt : null
    }
    return Response.json(answer())
  }
  const sent: { patch: Patch; keepalive: boolean; arrive: () => Promise<void> }[] = []
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => {
    if (init?.method !== "PATCH") return Promise.resolve(Response.json(answer()))
    const reply = Promise.withResolvers<Response>()
    const patch = JSON.parse(String(init.body)) as Patch
    sent.push({ patch, keepalive: init.keepalive === true, arrive: async () => { reply.resolve(save(patch)); await settle() } })
    return reply.promise
  })
  return {
    sent,
    body: () => stored?.body ?? null,
    /** A save of another window, on the revision the store holds now. */
    elsewhere: (value: Draft) => save({ conversationId: "chat", composerDraft: value, expectedDraftRevision: revision() }),
    type: (value: Draft, immediate = false) => client.saveStudioWorkspaceComposerDraft({ workspaceId: "w", conversationId: "chat", draft: value, immediate }),
    open: () => client.fetchStudioWorkspaceComposerDraft({ workspaceId: "w", conversationId: "chat" }),
    async leave() { client.flushPendingStudioDurableWrites({ leaving: true }); await settle() },
  }
}

for (const order of ["the earlier save first", "the last words first"]) {
  for (const waiting of [false, true]) {
    test(`the last words survive an abrupt close, ${order}${waiting ? ", when they waited behind that save" : ""}`, async (t) => {
      const app = engine(t)
      app.elsewhere(draft("Bună", 0))
      await app.open()
      app.type(draft("Bună ziua", 1), true)
      await settle()
      app.type(draft("Bună ziua, ultima propoziție.", 2), waiting)
      await settle()
      assert.equal(app.sent.length, 1, "one save is on its way")
      await app.leave()
      assert.equal(app.sent.length, 2)
      assert.equal(app.sent[1].keepalive, true)
      // The page is gone: only what already left can arrive.
      const left = [...app.sent]
      for (const request of order === "the earlier save first" ? left : left.reverse()) await request.arrive()
      assert.equal(app.body(), "Bună ziua, ultima propoziție.")
    })
  }
}

test("the only save on its way is sent again as the page goes, since closing may cut it short", async (t) => {
  const app = engine(t)
  app.type(draft("O singură frază", 1), true)
  await settle()
  await app.leave()
  await app.sent[1].arrive()
  assert.equal(app.body(), "O singură frază")
  await app.sent[0].arrive()
  assert.equal(app.body(), "O singură frază")
})

for (const [name, value] of [["a text typed", "de aici"], ["a box emptied", ""]] as const) {
  test(`${name} here never replaces another window's draft this window never saw`, async (t) => {
    const app = engine(t)
    await app.open()
    app.elsewhere(draft("din cealaltă fereastră", 1))
    app.type(draft(value, 2))
    await app.leave()
    const left = [...app.sent]
    assert.equal(left.length, 1)
    await left[0].arrive()
    assert.equal(app.body(), "din cealaltă fereastră")
  })
}

test("behind its own save, an older text never replaces words written later in another window", async (t) => {
  const app = engine(t)
  await app.open()
  app.type(draft("de aici", 1), true)
  await settle()
  app.type(draft("de aici, mai mult", 2))
  await app.leave()
  const [earlier, last] = app.sent
  await earlier.arrive()
  app.elsewhere(draft("mai nou, din cealaltă fereastră", 3))
  await last.arrive()
  assert.equal(app.body(), "mai nou, din cealaltă fereastră")
})

test("a sent message does not come back in the box after an abrupt close", async (t) => {
  const app = engine(t)
  await app.open()
  app.type(draft("mesaj trimis", 1), true)
  await settle()
  app.type(draft("", 2), true)
  await app.leave()
  for (const request of [...app.sent]) await request.arrive()
  assert.equal(app.body(), null)
})

test("nothing is sent again once every draft is confirmed", async (t) => {
  const app = engine(t)
  app.type(draft("salvat", 1), true)
  await settle()
  await app.sent[0].arrive()
  await app.leave()
  assert.equal(app.sent.length, 1)
})

test("the page going away sends everything unconfirmed, a hidden window only what was never sent", async () => {
  const { readFile } = await import("node:fs/promises")
  const hook = await readFile(new URL("../../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url), "utf8")
  assert.match(hook, /const leave = \(\) => flushPendingStudioDurableWrites\(\{ leaving: true \}\)\s+window\.addEventListener\("pagehide", leave\)/u)
  assert.match(hook, /const flush = \(\) => flushPendingStudioDurableWrites\(\)/u)
})
