// P3, 28 Nov 2026: after an abrupt stop 1.5 s after Send, the saved draft still held the sent words and the
// restart put them back into the box under their own bubble. A saved draft the transcript already holds as a
// user message, recorded no earlier than the draft was typed, is not restored.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { isDurableDraftAlreadySent, keepUnsentDraftFiles } from "../../app/studio/_components/containers/agentChatDurableDraftAlreadySent.ts"

const typed = "2026-11-28T06:54:40.000Z"
const draft = { body: "Run node tic.cjs here.", updatedAt: typed }
const user = (body: string, createdAt: string) => ({ kind: "user", body, createdAt })

test("the words already sent after they were typed are not a draft", () => {
  assert.equal(isDurableDraftAlreadySent({ draft, entries: [user("Run node tic.cjs here.", "2026-11-28T06:54:40.050Z")] }), true)
  assert.equal(isDurableDraftAlreadySent({ draft, entries: [user("  Run node tic.cjs here.\n", "2026-11-28T06:54:40.050Z")] }), true)
})

test("the same words sent long before this draft was typed do not hide it", () => {
  assert.equal(isDurableDraftAlreadySent({ draft, entries: [user("Run node tic.cjs here.", "2026-11-28T06:50:00.000Z")] }), false)
})

test("other words, an agent message or no transcript leave the draft alone", () => {
  assert.equal(isDurableDraftAlreadySent({ draft, entries: [user("Something else", "2026-11-28T06:54:41.000Z")] }), false)
  assert.equal(isDurableDraftAlreadySent({ draft, entries: [{ kind: "agent", body: draft.body, createdAt: "2026-11-28T06:54:41.000Z" }] }), false)
  assert.equal(isDurableDraftAlreadySent({ draft, entries: null }), false)
  assert.equal(isDurableDraftAlreadySent({ draft: { body: "  ", updatedAt: typed }, entries: [user("x", typed)] }), false)
  assert.equal(isDurableDraftAlreadySent({ draft: null, entries: [user("x", typed)] }), false)
})

test("the hydration checks the transcript before restoring, and again when the transcript arrives", () => {
  const source = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url), "utf8")
  assert.match(source, /isDurableDraftAlreadySent\(\{ draft: durableDraft, entries: latestConversationRef\.current\?\.entries \}\)/u)
  assert.match(source, /durableIsNewerThanClear && !durableAlreadySent/u)
  assert.match(source, /isDurableDraftAlreadySent\(\{ draft: restored, entries: input\.conversation\?\.entries \}\)/u)
})

test("a saved file leaves the draft only when a message has taken it since", () => {
  const files = [{ id: "att_1" }, { id: "att_2" }]
  const entry = (createdAt: string, kind = "user") => ({ kind, body: "Look.", createdAt, attachments: [{ id: "att_1" }] })
  const kept = (entries: Parameters<typeof keepUnsentDraftFiles>[0]["entries"]) => keepUnsentDraftFiles({ files, updatedAt: typed, entries }).map((file) => file.id)
  assert.deepEqual(kept([entry(typed)]), ["att_2"])
  // A failed message put back in the box is saved again after it was sent.
  assert.deepEqual(kept([entry("2020-01-01T00:00:00.000Z")]), ["att_1", "att_2"])
  assert.deepEqual(kept([entry(typed, "agent")]), ["att_1", "att_2"])
  assert.deepEqual(kept(null), ["att_1", "att_2"])
})
