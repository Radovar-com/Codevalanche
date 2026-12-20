import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true }

test("a PR receipt flushes only its matching draft and leaves a rejected write retryable", async t => {
  const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
  t.after(() => client.resetStudioComposerDraftWritesForTests())
  const sent: string[] = []
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { conversationId, composerDraft } = JSON.parse(String(init?.body))
    sent.push(composerDraft.body)
    if (sent.length === 1) return new Response("", { status: 503 })
    return Response.json({ ok: true, composerDrafts: { [conversationId]: composerDraft } })
  })
  const save = (conversationId: string, body: string) => client.saveStudioWorkspaceComposerDraft({
    workspaceId: "ws", conversationId, debounceMs: 30_000, draft: client.toStudioUiComposerDraft({ body }),
  })
  save("other", "private")
  save("thread", "proposal")
  const flush = () => client.flushStudioPullRequestProposal("ws", "thread", "proposal")
  assert.equal(await flush(), false)
  assert.equal(await flush(), true)
  save("thread", "newer")
  assert.equal(await flush(), false)
  assert.deepEqual(sent, ["proposal", "proposal"])
  await client.flushStudioDurableWritesBeforeQuit()
  assert.deepEqual(sent, ["proposal", "proposal", "private", "newer"])
})

test("a conflicting draft from a different window is not overwritten by a watch receipt", async t => {
  const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
  t.after(() => client.resetStudioComposerDraftWritesForTests())
  let count = 0
  t.mock.method(globalThis, "fetch", async () => {
    count++
    return Response.json({ code: "studio_composer_draft_conflict", draftRevision: "draft:new",
      currentDraft: client.toStudioUiComposerDraft({ body: "other window" }) }, { status: 409 })
  })
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "ws", conversationId: "thread",
    draft: client.toStudioUiComposerDraft({ body: "proposal" }) })
  assert.equal(await client.flushStudioPullRequestProposal("ws", "thread", "proposal"), false)
  assert.equal(count, 1)
})
