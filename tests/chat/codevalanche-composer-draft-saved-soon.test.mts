// Sabotage probe 1b (27 Nov 2026): a draft reached disk about 1.17 s after the last key, so an app
// killed 0.5 s or 1 s after typing came back with an empty box. The save now leaves 250 ms after the
// last key, and a typist who never pauses is still saved at least once a second.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")

const sent: { at: number; body: string }[] = []
const originalFetch = globalThis.fetch
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  sent.push({ at: Date.now(), body: (JSON.parse(String(init?.body)) as { composerDraft: { body: string } }).composerDraft.body })
  return new Response("{}", { status: 200 })
}) as typeof fetch
test.after(() => { globalThis.fetch = originalFetch })

const draft = (body: string) => client.toStudioUiComposerDraft({ body, modelId: "m", updatedAt: new Date().toISOString() })

test("the draft leaves a quarter of a second after the last key, well inside a second", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  sent.length = 0
  const typedAt = Date.now()
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_a", conversationId: "cwc_a", draft: draft("Ciorna") })
  t.mock.timers.tick(249)
  assert.equal(sent.length, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(sent, [{ at: typedAt + 250, body: "Ciorna" }])
})

test("someone typing without a pause is still saved within about a second", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  sent.length = 0
  const startedAt = Date.now()
  const typeWord = (i: number) => client.saveStudioWorkspaceComposerDraft({
    workspaceId: "cws_b",
    conversationId: "cwc_b",
    draft: draft(`word ${i}`),
  })
  for (let i = 1; i <= 6; i++) {
    typeWord(i)
    t.mock.timers.tick(150)
  }
  typeWord(7)
  t.mock.timers.tick(99)
  assert.equal(sent.length, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(sent, [{ at: startedAt + 1_000, body: "word 7" }], "a write left while the keys kept coming")

  // Let the first mocked response settle before the next keys arrive.
  await setImmediate()
  t.mock.timers.tick(50)
  for (let i = 8; i <= 12; i++) {
    typeWord(i)
    t.mock.timers.tick(150)
  }
  t.mock.timers.tick(100)
  assert.equal(sent.at(-1)!.body, "word 12", "the last words are the ones saved")
})
