import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES,
  createCodevalancheTranscriptScrollPositionStore,
  forgetCodevalancheTranscriptScrollPositions,
  readCodevalancheTranscriptScrollPosition,
  rememberCodevalancheTranscriptScrollPosition,
  resolveCodevalancheTranscriptScrollRestore,
} from "../../app/studio/_components/transcript/scrollRestore.ts"
import {
  publishCodevalancheTranscriptRevealRequest,
  subscribeCodevalancheTranscriptRevealRequests,
} from "../../app/studio/_components/transcript/revealRequest.ts"

const KEY_A = "cws_a:cwc_a"
const KEY_B = "cws_a:cwc_b"

function position(overrides: Partial<Parameters<typeof rememberCodevalancheTranscriptScrollPosition>[2]> = {}) {
  return {
    scrollTop: 1200,
    distanceFromBottom: 4000,
    anchorMessageId: "m500",
    totalTurns: 2000,
    followingEnd: false,
    ...overrides,
  }
}

test("a position is remembered and read back per conversation key", () => {
  const store = createCodevalancheTranscriptScrollPositionStore()
  assert.equal(readCodevalancheTranscriptScrollPosition(store, KEY_A), null)
  rememberCodevalancheTranscriptScrollPosition(store, KEY_A, position())
  rememberCodevalancheTranscriptScrollPosition(store, KEY_B, position({ scrollTop: 40, anchorMessageId: "m2" }))
  assert.equal(readCodevalancheTranscriptScrollPosition(store, KEY_A)?.scrollTop, 1200)
  assert.equal(readCodevalancheTranscriptScrollPosition(store, KEY_B)?.anchorMessageId, "m2")
})

test("the store is bounded, oldest first, so fifty switches cannot grow it without limit", () => {
  const store = createCodevalancheTranscriptScrollPositionStore({ maxEntries: 4 })
  for (let index = 0; index < 10; index += 1) {
    rememberCodevalancheTranscriptScrollPosition(store, `k${index}`, position({ scrollTop: index }))
  }
  assert.equal(store.entries.size, 4)
  assert.equal(readCodevalancheTranscriptScrollPosition(store, "k9")?.scrollTop, 9)
  assert.equal(readCodevalancheTranscriptScrollPosition(store, "k0"), null)
  assert.equal(CODEVALANCHE_TRANSCRIPT_SCROLL_POSITION_MAX_ENTRIES, 48)
})

test("a position that is not a usable measurement is not remembered", () => {
  const store = createCodevalancheTranscriptScrollPositionStore()
  rememberCodevalancheTranscriptScrollPosition(store, KEY_A, position({ scrollTop: Number.NaN }))
  assert.equal(readCodevalancheTranscriptScrollPosition(store, KEY_A), null)
})

test("forgetting a project's positions leaves other projects alone", () => {
  const store = createCodevalancheTranscriptScrollPositionStore()
  rememberCodevalancheTranscriptScrollPosition(store, "cws_a:cwc_1", position())
  rememberCodevalancheTranscriptScrollPosition(store, "cws_b:cwc_1", position())
  forgetCodevalancheTranscriptScrollPositions(store, (key) => key.startsWith("cws_a:"))
  assert.equal(readCodevalancheTranscriptScrollPosition(store, "cws_a:cwc_1"), null)
  assert.ok(readCodevalancheTranscriptScrollPosition(store, "cws_b:cwc_1"))
})

test("with no remembered position the transcript follows the end, as it always has", () => {
  const decision = resolveCodevalancheTranscriptScrollRestore({
    position: null,
    anchorRendered: false,
    anchorTurnIndex: null,
    totalTurns: 2000,
  })
  assert.equal(decision.action, "follow-end")
})

test("a reader who was at the end goes back to the end, not to a stale offset", () => {
  const decision = resolveCodevalancheTranscriptScrollRestore({
    position: position({ followingEnd: true }),
    anchorRendered: false,
    anchorTurnIndex: 10,
    totalTurns: 2000,
  })
  assert.equal(decision.action, "follow-end")
})

test("an anchor that is on screen is restored by the anchor, not by the pixel offset", () => {
  const decision = resolveCodevalancheTranscriptScrollRestore({
    position: position(),
    anchorRendered: true,
    anchorTurnIndex: 500,
    totalTurns: 2000,
  })
  assert.equal(decision.action, "restore-anchor")
  assert.equal(decision.revealTurnIndex, null)
})

test("an anchor the thread HAS but the window does not show opens the window to it", () => {
  const decision = resolveCodevalancheTranscriptScrollRestore({
    position: position(),
    anchorRendered: false,
    anchorTurnIndex: 500,
    totalTurns: 2000,
  })
  assert.equal(decision.action, "restore-anchor")
  assert.equal(decision.revealTurnIndex, 500)
})

test("an anchor in a page that has not loaded yet WAITS instead of jumping", () => {
  // The first page of a switch is bounded and the rest of the thread follows.
  // A position taken at 2 000 turns, read back while only 120 have arrived, must
  // not be resolved by scrolling somewhere arbitrary: the reader would be thrown
  // to a random point and then thrown again when the history landed.
  const decision = resolveCodevalancheTranscriptScrollRestore({
    position: position(),
    anchorRendered: false,
    anchorTurnIndex: null,
    totalTurns: 120,
  })
  assert.equal(decision.action, "wait-for-history")
  assert.equal(decision.revealTurnIndex, null)
})

test("an anchor the thread no longer contains, with the history complete, follows the end", () => {
  // Same missing anchor, but the thread is not short any more: the message is
  // gone (pruned, or the conversation was rewritten). Waiting forever would
  // leave the transcript unscrolled.
  const decision = resolveCodevalancheTranscriptScrollRestore({
    position: position({ totalTurns: 2000 }),
    anchorRendered: false,
    anchorTurnIndex: null,
    totalTurns: 2000,
  })
  assert.equal(decision.action, "follow-end")
})

test("a position with no anchor at all restores the offset only while the thread is unchanged", () => {
  const unchanged = resolveCodevalancheTranscriptScrollRestore({
    position: position({ anchorMessageId: null, totalTurns: 300 }),
    anchorRendered: false,
    anchorTurnIndex: null,
    totalTurns: 300,
  })
  assert.equal(unchanged.action, "restore-offset")
  assert.equal(unchanged.scrollTop, 1200)
  const grown = resolveCodevalancheTranscriptScrollRestore({
    position: position({ anchorMessageId: null, totalTurns: 300 }),
    anchorRendered: false,
    anchorTurnIndex: null,
    totalTurns: 340,
  })
  assert.equal(grown.action, "follow-end")
})

test("a reveal request reaches only the conversation it names", () => {
  const seen: { conversationKey: string; messageId: string }[] = []
  const unsubscribe = subscribeCodevalancheTranscriptRevealRequests((request) => { seen.push(request) })
  publishCodevalancheTranscriptRevealRequest({ conversationKey: KEY_A, messageId: "m500" })
  publishCodevalancheTranscriptRevealRequest({ conversationKey: KEY_B, messageId: "m2" })
  unsubscribe()
  publishCodevalancheTranscriptRevealRequest({ conversationKey: KEY_A, messageId: "ignored" })
  assert.deepEqual(seen, [
    { conversationKey: KEY_A, messageId: "m500" },
    { conversationKey: KEY_B, messageId: "m2" },
  ])
})

test("one listener throwing does not stop the others", () => {
  const seen: string[] = []
  const first = subscribeCodevalancheTranscriptRevealRequests(() => { throw new Error("listener refused") })
  const second = subscribeCodevalancheTranscriptRevealRequests((request) => { seen.push(request.messageId) })
  publishCodevalancheTranscriptRevealRequest({ conversationKey: KEY_A, messageId: "m1" })
  first()
  second()
  assert.deepEqual(seen, ["m1"])
})

test("a newest page that moved on (same length, other messages) waits for the older page holding the anchor (6 Dec 2026)", () => {
  // Saved: 80 loaded of 120, the reader on the thread's 45th message. Back: still 80 loaded, but
  // three turns arrived, so 46 older ones are unread and the anchor is among them.
  const saved = position({ anchorMessageId: "m45", anchorThreadIndex: 45, totalTurns: 80 })
  assert.equal(resolveCodevalancheTranscriptScrollRestore({
    position: saved, anchorRendered: false, anchorTurnIndex: null, totalTurns: 80, olderHistoryRemaining: 46,
  }).action, "wait-for-history")
  // 1.1.80 behaviour, kept when the host does not say how much is unread.
  assert.equal(resolveCodevalancheTranscriptScrollRestore({
    position: saved, anchorRendered: false, anchorTurnIndex: null, totalTurns: 80,
  }).action, "follow-end")
  // The anchor's place is within what is loaded and it is not there: it is really gone.
  assert.equal(resolveCodevalancheTranscriptScrollRestore({
    position: saved, anchorRendered: false, anchorTurnIndex: null, totalTurns: 80, olderHistoryRemaining: 10,
  }).action, "follow-end")
  // A position saved before this build (no thread index) keeps the length rule.
  assert.equal(resolveCodevalancheTranscriptScrollRestore({
    position: position({ anchorMessageId: "m45", totalTurns: 80 }), anchorRendered: false, anchorTurnIndex: null, totalTurns: 80, olderHistoryRemaining: 46,
  }).action, "follow-end")
})
