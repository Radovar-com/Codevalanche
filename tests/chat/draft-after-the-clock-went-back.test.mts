/** The computer's clock went back (a wrong date put right, a time server). The store orders the edits
 * of a draft by time, so it turned down what was typed after a Send made "in the future": the words
 * were never on disk and every close said the text was not saved. The other way round, a Send could
 * not empty a draft typed "in the future", and its words came back in the box. */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")

type Draft = { body: string; updatedAt: string }
const PLACE = { workspaceId: "cws_clock", conversationId: "cwc_clock" }
const later = (ms: number) => new Date(Date.now() + ms).toISOString()
const HOUR = 3_600_000

/** The rules of `studio_ui.rs` for one conversation: an edit not later than what is kept changes nothing. */
function store(t: test.TestContext, kept: { draft?: Draft; clearedAt?: string }) {
  const revision = () => kept.draft ? `draft:${kept.draft.body}@${kept.draft.updatedAt}` : kept.clearedAt ? `clear:${Date.parse(kept.clearedAt)}` : null
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const { composerDraft: next } = JSON.parse(String(init.body)) as { composerDraft: Draft }
      const at = Date.parse(next.updatedAt)
      const older = kept.draft ? at < Date.parse(kept.draft.updatedAt) : kept.clearedAt ? at <= Date.parse(kept.clearedAt) : false
      if (!older && next.body) { kept.draft = next; delete kept.clearedAt }
      if (!older && !next.body) { delete kept.draft; kept.clearedAt = next.updatedAt }
    }
    return new Response(JSON.stringify({ ok: true, workspaceId: PLACE.workspaceId, draftRevision: revision(),
      composerDrafts: kept.draft ? { [PLACE.conversationId]: kept.draft } : {} }), { status: 200 })
  })
  return kept
}
const type = (body: string, updatedAt = later(0)) => client.saveStudioWorkspaceComposerDraft({ ...PLACE,
  draft: body ? client.toStudioUiComposerDraft({ body, modelId: "m", updatedAt }) : null })

test("words typed after a Send from before the clock went back are saved, and the app closes", async t => {
  client.resetStudioComposerDraftWritesForTests()
  const kept = store(t, { clearedAt: later(HOUR) })
  await client.fetchStudioWorkspaceComposerDraft(PLACE)
  type("the next message")
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.equal(kept.draft?.body, "the next message")
  type("the next message, longer")
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.equal(kept.draft?.body, "the next message, longer")
})

test("a Send after the clock went back empties the saved draft", async t => {
  client.resetStudioComposerDraftWritesForTests()
  const kept = store(t, { draft: client.toStudioUiComposerDraft({ body: "sent words", modelId: "m", updatedAt: later(HOUR) })! })
  await client.fetchStudioWorkspaceComposerDraft(PLACE)
  type("")
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.equal(kept.draft, undefined)
})

test("with the clock right, or over a revision this page never read, an old text stays behind a Send", async t => {
  for (const [clearedAt, read] of [[later(-HOUR), true], [later(HOUR), false]] as const) {
    client.resetStudioComposerDraftWritesForTests()
    const kept = store(t, { clearedAt })
    if (read) await client.fetchStudioWorkspaceComposerDraft(PLACE)
    type("already sent", later(-2 * HOUR))
    assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false)
    assert.equal(kept.draft, undefined)
    t.mock.restoreAll()
  }
})
