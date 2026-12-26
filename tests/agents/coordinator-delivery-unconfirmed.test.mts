import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioOwnerCardRetryOutcome, readCodevalancheStudioOwnerCards } from "../../app/studio/_components/codevalancheStudioOwnerCardAnswers.ts"
import { buildCodevalancheStudioWakeGaveUpCard, codevalancheStudioOwnerCardWaitsForOwner } from "../../app/studio/_components/codevalancheStudioWakeGaveUpCardModel.ts"

test("updates nobody confirmed are said as unconfirmed, apart from a start that failed or was refused", () => {
  const cards = readCodevalancheStudioOwnerCards({ ok: true, cards: [
    { id: 1, kind: "delivery_unconfirmed", eventCount: 2, createdAtMs: 1_000 },
    { id: 2, kind: "wake_failed", eventCount: 1, createdAtMs: 2_000 },
    { id: 3, kind: "wake_refused", eventCount: 1, createdAtMs: 3_000 },
    { id: 4, kind: "something_newer", eventCount: 1, createdAtMs: 4_000 },
  ] })
  assert.deepEqual(cards.map(card => card.kind), ["delivery_unconfirmed", "wake_failed", "wake_refused"])
  const [unconfirmed, failed, refused] = cards.map(buildCodevalancheStudioWakeGaveUpCard)
  assert.equal(unconfirmed.title, "Some updates may not have reached the coordinator")
  assert.equal(unconfirmed.body, "Updates: 2. Try again to send them once more.")
  assert.equal(new Set([unconfirmed.title, failed.title, refused.title]).size, 3)
})

test("Try again pressed twice or in two windows closes the card once and says nothing", () => {
  assert.equal(codevalancheStudioOwnerCardRetryOutcome({ ok: true }), "closed")
  assert.equal(codevalancheStudioOwnerCardRetryOutcome({ ok: false, error: "owner_card_resolved" }), "closed")
  assert.equal(codevalancheStudioOwnerCardRetryOutcome({ ok: false, error: "wake_failed" }), "failed")
  assert.equal(codevalancheStudioOwnerCardRetryOutcome(null), "failed")
})

test("a message an agent may not have got names the agent and its words; updates name whose they are", () => {
  const [message, updates] = readCodevalancheStudioOwnerCards({ ok: true, cards: [
    { id: 1, kind: "delivery_unconfirmed", eventCount: 1, createdAtMs: 1_000, agent: { title: "Invoices", conversationId: "c1" }, words: "Use blue." },
    { id: 2, kind: "delivery_unconfirmed", eventCount: 2, createdAtMs: 1_000, updates: [{ title: "Logo" }, { title: "Docs" }, null] },
  ] })
  assert.deepEqual(message.message, { agent: "Invoices", words: "Use blue." })
  assert.match(buildCodevalancheStudioWakeGaveUpCard(message).body, /Invoices/)
  assert.deepEqual([updates.message, updates.from], [undefined, ["Logo", "Docs"]])
  assert.match(buildCodevalancheStudioWakeGaveUpCard(updates).title, /coordinator/)
})

test("a card of updates already tried again waits for the owner; a first one is tried by the app", () => {
  const cards = readCodevalancheStudioOwnerCards({ ok: true, cards: [
    { id: 1, kind: "wake_failed", eventCount: 1, createdAtMs: 1_000 },
    { id: 2, kind: "wake_failed", eventCount: 1, createdAtMs: 2_000, retried: true },
    { id: 3, kind: "wake_refused", eventCount: 1, createdAtMs: 3_000, retried: "yes" },
    { id: 4, kind: "delivery_unconfirmed", eventCount: 1, createdAtMs: 4_000 },
  ] })
  assert.deepEqual(cards.map(codevalancheStudioOwnerCardWaitsForOwner), [false, true, false, true])
})
