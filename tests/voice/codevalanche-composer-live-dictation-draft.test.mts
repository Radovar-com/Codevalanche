/**
 * Where live dictation writes in the draft (owner, 11 Oct 2026): one region,
 * opened at the caret, rewritten as words arrive; the user's own text on either
 * side is never touched, and typing inside the region makes it the user's.
 */

import assert from "node:assert/strict"
import test from "node:test"

import {
  beginCodevalancheLiveDictationDraft,
  discardCodevalancheLiveDictationDraft,
  joinCodevalancheLiveDictationText,
  renderCodevalancheLiveDictationDraft,
} from "../../app/studio/_components/codevalancheComposerLiveDictationDraft.ts"

const view = (committed: string[], provisional: string[] = []) => ({ committed, provisional })

test("words land at the caret with one space either side, settled first, provisional after", () => {
  const state = beginCodevalancheLiveDictationDraft("Fix the bug.Thanks", 12)
  const first = renderCodevalancheLiveDictationDraft(state, state.value, view(["in the composer"], ["and the"]), { start: 12, end: 12 })
  assert.equal(first.value, "Fix the bug. in the composer and the Thanks")
  assert.equal(first.value.slice(first.provisionalStart, first.provisionalEnd), "and the")
  assert.deepEqual(first.selection, { start: first.provisionalEnd, end: first.provisionalEnd }, "the caret follows the words")
  const second = renderCodevalancheLiveDictationDraft(first.state, first.value, view(["in the composer", "and the send button."]), first.selection)
  assert.equal(second.value, "Fix the bug. in the composer and the send button. Thanks")
  assert.equal(second.provisionalStart, second.provisionalEnd)
})

test("an empty draft takes the words as they are; no caret means the end", () => {
  const state = beginCodevalancheLiveDictationDraft("", null)
  const rendered = renderCodevalancheLiveDictationDraft(state, "", view(["Salut"], ["lume"]), null)
  assert.equal(rendered.value, "Salut lume")
  assert.equal(rendered.selection, null)
  assert.equal(beginCodevalancheLiveDictationDraft("abc", 99).start, 3)
})

test("scripts written without spaces and closing punctuation join tight", () => {
  assert.equal(joinCodevalancheLiveDictationText("今日は", "いい天気"), "今日はいい天気")
  assert.equal(joinCodevalancheLiveDictationText("hello", ", world"), "hello, world")
  assert.equal(joinCodevalancheLiveDictationText("ăsta e", "ultimul"), "ăsta e ultimul")
  const state = beginCodevalancheLiveDictationDraft("前の文。", 4)
  assert.equal(renderCodevalancheLiveDictationDraft(state, state.value, view(["次の文"]), null).value, "前の文。次の文")
})

test("typing before the region moves it; typing after it leaves it; the words stay whole", () => {
  const state = beginCodevalancheLiveDictationDraft("A B", 1)
  const first = renderCodevalancheLiveDictationDraft(state, state.value, view(["spoken"]), null)
  assert.equal(first.value, "A spoken B")
  const typedBefore = `X${first.value}`
  const moved = renderCodevalancheLiveDictationDraft(first.state, typedBefore, view(["spoken", "more"]), null)
  assert.equal(moved.value, "XA spoken more B")
  const typedAfter = `${moved.value}!`
  const kept = renderCodevalancheLiveDictationDraft(moved.state, typedAfter, view(["spoken", "more", "words"]), null)
  assert.equal(kept.value, "XA spoken more words B!")
  assert.equal(kept.settled, false)
})

test("typing at an empty region's place goes before it, as the batch append always did", () => {
  const state = beginCodevalancheLiveDictationDraft("typed", 5)
  const rendered = renderCodevalancheLiveDictationDraft(state, "typed X", view(["spoken"]), null)
  assert.equal(rendered.value, "typed X spoken")
})

test("editing inside the dictated words makes them the user's and starts a fresh region after the edit", () => {
  const state = beginCodevalancheLiveDictationDraft("", 0)
  const first = renderCodevalancheLiveDictationDraft(state, "", view(["the quick"], ["brown fox"]), null)
  assert.equal(first.value, "the quick brown fox")
  const edited = "the slow brown fox"
  const settled = renderCodevalancheLiveDictationDraft(first.state, edited, view(["the quick"], ["brown fox jumps"]), null)
  assert.equal(settled.settled, true)
  assert.equal(settled.value, edited, "nothing is rewritten over the user's edit")
  const next = renderCodevalancheLiveDictationDraft(settled.state, edited, view([], ["jumps"]), null)
  assert.equal(next.value, "the slow brown fox jumps")
})

test("× takes the dictated words out and keeps what the user typed meanwhile", () => {
  const state = beginCodevalancheLiveDictationDraft("Hello world", 5)
  const first = renderCodevalancheLiveDictationDraft(state, state.value, view(["there"], ["my"]), null)
  assert.equal(first.value, "Hello there my world")
  assert.equal(discardCodevalancheLiveDictationDraft(first.state, first.value), "Hello world")
  assert.equal(discardCodevalancheLiveDictationDraft(first.state, `${first.value}!`), "Hello world!")
})

test("a caret after the region shifts with it; one before it stays", () => {
  const state = beginCodevalancheLiveDictationDraft("ab cd", 2)
  const after = renderCodevalancheLiveDictationDraft(state, state.value, view(["xy"]), { start: 4, end: 5 })
  assert.equal(after.value, "ab xy cd")
  assert.deepEqual(after.selection, { start: 7, end: 8 })
  const before = renderCodevalancheLiveDictationDraft(state, state.value, view(["xy"]), { start: 0, end: 1 })
  assert.equal(before.selection, null)
})
