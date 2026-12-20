import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_TRANSCRIPT_WINDOW_EXTENSION_TURNS,
  CODEVALANCHE_TRANSCRIPT_WINDOW_THRESHOLD_TURNS,
  CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS,
  extendCodevalancheTranscriptWindow,
  resolveCodevalancheTranscriptWindow,
  resolveCodevalancheTranscriptWindowExtensionForTurnIndex,
  splitCodevalancheTranscriptTurns,
} from "../../app/studio/_components/transcript/visibleWindow.ts"
import {
  CODEVALANCHE_FINISHED_MESSAGE_MEMO_BYTE_BUDGET,
  buildCodevalancheFinishedMessageMemoKey,
  createCodevalancheFinishedMessageMemo,
  readCodevalancheFinishedMessageRender,
  rememberCodevalancheFinishedMessageRender,
} from "../../app/studio/_components/transcript/finishedMessageMemo.ts"
import {
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS,
  resolveCodevalancheDeferredChatMountDecision,
} from "../../app/studio/_components/codevalancheDeferredChatMount.ts"

test("a short thread is never windowed, so nothing about a normal conversation changes", () => {
  for (const totalTurns of [0, 1, 12, CODEVALANCHE_TRANSCRIPT_WINDOW_THRESHOLD_TURNS]) {
    const window = resolveCodevalancheTranscriptWindow({ totalTurns, extendedBy: 0 })
    assert.equal(window.windowed, false, `total ${totalTurns}`)
    assert.equal(window.renderedFrom, 0)
    assert.equal(window.renderedCount, totalTurns)
    assert.equal(window.collapsedCount, 0)
  }
})

test("a long thread renders its NEWEST turns, because that is the screen a reader opens on", () => {
  const window = resolveCodevalancheTranscriptWindow({ totalTurns: 2000, extendedBy: 0 })
  assert.equal(window.windowed, true)
  assert.equal(window.renderedCount, CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
  assert.equal(window.renderedFrom, 2000 - CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
  assert.equal(window.collapsedCount, 2000 - CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
  // The end of the thread is always rendered: "scroll to bottom on stream" and
  // the anchoring of a submitted turn both address the last message, and a
  // window that could exclude it would break both.
  assert.equal(window.renderedFrom + window.renderedCount, 2000)
})

test("extending the window walks backwards and stops at the start of the thread", () => {
  const total = CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS + CODEVALANCHE_TRANSCRIPT_WINDOW_EXTENSION_TURNS + 5
  const once = resolveCodevalancheTranscriptWindow({
    totalTurns: total,
    extendedBy: extendCodevalancheTranscriptWindow(0),
  })
  assert.equal(once.renderedCount, CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS + CODEVALANCHE_TRANSCRIPT_WINDOW_EXTENSION_TURNS)
  assert.equal(once.collapsedCount, 5)
  const twice = resolveCodevalancheTranscriptWindow({
    totalTurns: total,
    extendedBy: extendCodevalancheTranscriptWindow(extendCodevalancheTranscriptWindow(0)),
  })
  assert.equal(twice.renderedCount, total)
  assert.equal(twice.collapsedCount, 0)
  // Once the whole thread is rendered the surface is no longer windowed, so no
  // collapsed-history region is left claiming to hold nothing.
  assert.equal(twice.windowed, false)
})

test("showing everything is a single decision, not a walk", () => {
  const window = resolveCodevalancheTranscriptWindow({ totalTurns: 2000, extendedBy: 0, showAll: true })
  assert.equal(window.renderedCount, 2000)
  assert.equal(window.collapsedCount, 0)
  assert.equal(window.windowed, false)
})

test("a turn count that is not a usable number renders nothing rather than a negative window", () => {
  for (const totalTurns of [Number.NaN, Number.POSITIVE_INFINITY, -12]) {
    const window = resolveCodevalancheTranscriptWindow({ totalTurns, extendedBy: 0 })
    assert.equal(window.renderedCount, 0, `total ${String(totalTurns)}`)
    assert.equal(window.renderedFrom, 0)
    assert.equal(window.collapsedCount, 0)
  }
  // A corrupt extension cannot shrink the base window either.
  const window = resolveCodevalancheTranscriptWindow({ totalTurns: 500, extendedBy: Number.NaN })
  assert.equal(window.renderedCount, CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS)
})

test("revealing a turn by index extends exactly far enough to include it", () => {
  // Restoring a scroll position, or following a deep link, names a turn that may
  // be behind the window. The window must open to it rather than jump.
  const extendedBy = resolveCodevalancheTranscriptWindowExtensionForTurnIndex({
    totalTurns: 2000,
    turnIndex: 1000,
    extendedBy: 0,
  })
  const window = resolveCodevalancheTranscriptWindow({ totalTurns: 2000, extendedBy })
  assert.ok(window.renderedFrom <= 1000, `renderedFrom ${window.renderedFrom}`)
  // And not further than needed: revealing one old turn must not render the
  // whole thread.
  assert.ok(window.collapsedCount > 0)
})

test("a turn already inside the window needs no extension", () => {
  assert.equal(
    resolveCodevalancheTranscriptWindowExtensionForTurnIndex({ totalTurns: 2000, turnIndex: 1995, extendedBy: 0 }),
    0,
  )
  // An index outside the thread is not a reason to open the whole history.
  assert.equal(
    resolveCodevalancheTranscriptWindowExtensionForTurnIndex({ totalTurns: 2000, turnIndex: -1, extendedBy: 7 }),
    7,
  )
  assert.equal(
    resolveCodevalancheTranscriptWindowExtensionForTurnIndex({ totalTurns: 2000, turnIndex: 9999, extendedBy: 7 }),
    7,
  )
})

test("the split hands back the same turns in the same order, collapsed then rendered", () => {
  const turns = Array.from({ length: 300 }, (_, index) => ({ id: `t${index}` }))
  const split = splitCodevalancheTranscriptTurns(turns, resolveCodevalancheTranscriptWindow({
    totalTurns: turns.length,
    extendedBy: 0,
  }))
  assert.equal(split.collapsed.length + split.rendered.length, 300)
  assert.equal(split.collapsed[0]?.id, "t0")
  assert.equal(split.rendered.at(-1)?.id, "t299")
  assert.deepEqual([...split.collapsed, ...split.rendered], turns)
})

test("a finished message's render is remembered once per content revision", () => {
  const memo = createCodevalancheFinishedMessageMemo()
  const key = buildCodevalancheFinishedMessageMemoKey({
    messageId: "m1",
    workspaceId: "cws_a",
    conversationId: "cwc_a",
    body: "# heading\n\ntext",
  })
  assert.equal(readCodevalancheFinishedMessageRender(memo, key), null)
  assert.equal(memo.misses, 1)
  rememberCodevalancheFinishedMessageRender(memo, key, "<h1>heading</h1>")
  assert.equal(readCodevalancheFinishedMessageRender(memo, key), "<h1>heading</h1>")
  assert.equal(memo.hits, 1)
  // Same message, edited body: a different revision, so the old render can never
  // be shown for new content.
  const edited = buildCodevalancheFinishedMessageMemoKey({
    messageId: "m1",
    workspaceId: "cws_a",
    conversationId: "cwc_a",
    body: "# heading\n\ntext, edited",
  })
  assert.notEqual(edited, key)
  assert.equal(readCodevalancheFinishedMessageRender(memo, edited), null)
})

test("one account's render is never keyed the same as another's", () => {
  const shared = { messageId: "m1", body: "same body" }
  assert.notEqual(
    buildCodevalancheFinishedMessageMemoKey({ ...shared, workspaceId: "cws_a", conversationId: "cwc_a" }),
    buildCodevalancheFinishedMessageMemoKey({ ...shared, workspaceId: "cws_b", conversationId: "cwc_a" }),
  )
  assert.notEqual(
    buildCodevalancheFinishedMessageMemoKey({ ...shared, workspaceId: "cws_a", conversationId: "cwc_a" }),
    buildCodevalancheFinishedMessageMemoKey({ ...shared, workspaceId: "cws_a", conversationId: "cwc_b" }),
  )
})

test("the memo holds a byte budget with least-recently-used eviction", () => {
  const memo = createCodevalancheFinishedMessageMemo({ byteBudget: 1000 })
  for (let index = 0; index < 6; index += 1) {
    rememberCodevalancheFinishedMessageRender(memo, `k${index}`, "x".repeat(200))
  }
  assert.ok(memo.bytes <= 1000, `bytes ${memo.bytes}`)
  assert.ok(memo.evictions > 0)
  // The newest render survives; the oldest is the one that went.
  assert.equal(readCodevalancheFinishedMessageRender(memo, "k5"), "x".repeat(200))
  assert.equal(readCodevalancheFinishedMessageRender(memo, "k0"), null)
})

test("a render larger than the whole budget is refused instead of emptying the memo", () => {
  const memo = createCodevalancheFinishedMessageMemo({ byteBudget: 500 })
  rememberCodevalancheFinishedMessageRender(memo, "small", "kept")
  rememberCodevalancheFinishedMessageRender(memo, "huge", "x".repeat(5000))
  assert.equal(readCodevalancheFinishedMessageRender(memo, "small"), "kept")
  assert.equal(readCodevalancheFinishedMessageRender(memo, "huge"), null)
})

test("the default budget is declared rather than implied", () => {
  assert.equal(CODEVALANCHE_FINISHED_MESSAGE_MEMO_BYTE_BUDGET, 4 * 1024 * 1024)
  assert.equal(createCodevalancheFinishedMessageMemo().byteBudget, CODEVALANCHE_FINISHED_MESSAGE_MEMO_BYTE_BUDGET)
})

test("the deferred transcript mount waits only as long as the windowed render can cost", () => {
  // 500 ms was the ceiling while the transcript could render a whole thread: a
  // 2 000-entry conversation measured 2 224 ms of transcript render spans, so
  // 500 ms was optimistic rather than generous. With the window the same
  // measurement reads 147 ms, with the worst single Markdown subtree at 65 ms
  // and 258 ms at the 500-entry size. The ceiling now covers that, and no more.
  assert.equal(CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS, 150)
  // The protection itself is untouched: an active run still waits less than an
  // idle one, and the floor is still one frame.
  assert.ok(CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS < CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS)
  assert.equal(CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS, 16)
  // And the wait a long thread actually gets is now the ceiling, not a value
  // derived from a thread length the window no longer renders.
  const decision = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: 2000,
    runActive: false,
    userInteracted: false,
  })
  assert.equal(decision.mount, "deferred")
  assert.equal(decision.delayMs, 150)
})

test("the window is what keeps that wait honest: a windowed thread mounts immediately", () => {
  // The mount decision is fed the RENDERED turn count, and the window keeps that
  // under the defer threshold, so a long conversation no longer waits at all.
  const window = resolveCodevalancheTranscriptWindow({ totalTurns: 2000, extendedBy: 0 })
  const decision = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: window.renderedCount,
    runActive: false,
    userInteracted: false,
  })
  assert.equal(decision.mount, "now")
  assert.equal(decision.reasonCode, "transcript_below_defer_threshold")
})

/**
 * P2 (2026-09-12), units audit: the memo's ceiling is declared in BYTES and was
 * enforced against a CHARACTER count, and the keys it holds were not counted.
 *
 * `rememberCodevalancheFinishedMessageRender` charged `value.length` — UTF-16
 * code units — against a budget named `..._BYTE_BUDGET` whose comment says
 * "four megabytes of rendered Markdown". A key is held for exactly as long as
 * its entry, and a memo key here is ~80 characters of project, conversation,
 * message id and body hash, so on small entries the uncounted keys were a
 * material share of the residency.
 *
 * The declared figure does not move; the accounting becomes convertible, which
 * is what lets this budget be added to the other three.
 */
test("the memo charges bytes, not code units, and counts the key it holds", () => {
  const memo = createCodevalancheFinishedMessageMemo()
  const key = buildCodevalancheFinishedMessageMemoKey({
    messageId: "m-units",
    workspaceId: "w",
    conversationId: "c",
    body: "hello",
  })
  const value = "<p>hello</p>"
  rememberCodevalancheFinishedMessageRender(memo, key, value)
  const [entry] = [...memo.entries.values()]
  assert.equal(entry.bytes, value.length * 2 + key.length * 2 + 64)
  assert.equal(memo.bytes, entry.bytes)
})
