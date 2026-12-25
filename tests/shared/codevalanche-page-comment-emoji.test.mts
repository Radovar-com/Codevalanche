import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { relocatePageAnchor } from "../../lib/desktop/codevalanchePageAnchors.ts"
import { PAGE_COMMENT_MAX_LENGTH } from "../../lib/desktop/codevalanchePageCommentTurn.ts"
import { readCodevalanchePageFrameMessage } from "../../lib/desktop/codevalanchePageFrameMessages.ts"
import { readPageThreads } from "../../lib/desktop/codevalanchePageThreads.ts"

const HALF = /[\uD800-\uDFFF]/u
const anchor = { version: 1, anchorId: null, selector: "body > p", quote: null, prefix: null, suffix: null, elementText: "Venituri", htmlExcerpt: "<p>Venituri</p>" }
const thread = (reply: string) => ({
  id: "t1", pageId: "page", tag: "p", anchor, status: "open", resolvedBy: null, sent: null,
  comments: [
    { id: "t1-1", author: "person", text: "Fă-l mai scurt", at: "2026-11-27T01:00:00.000Z" },
    { id: "r1", author: "agent", agentLabel: "Codex", text: reply, at: "2026-11-27T01:01:00.000Z" },
  ],
})

test("a long reply with emoji that the host kept is shown, by the host's own count", () => {
  // The host counts characters; an emoji is one of them and two of JavaScript's units.
  const host = readFileSync(new URL("../../desktop/native/rust/codevalanche-projects/src/pages_threads.rs", import.meta.url), "utf8")
  assert.equal(Number(/const MAX_TEXT: usize = (\d+);/u.exec(host)?.[1]), PAGE_COMMENT_MAX_LENGTH)
  assert.match(host, /s\.chars\(\)\.count\(\) <= MAX_TEXT/u)
  const longest = "😀".repeat(10) + "a".repeat(PAGE_COMMENT_MAX_LENGTH - 10)
  assert.equal(readPageThreads([thread(longest)], "page")[0]?.comments[1]?.text, longest)
  assert.equal(readPageThreads([thread(`${longest}a`)], "page").length, 0)
})

test("a normal reply is shown and one past the limit is not", () => {
  assert.equal(readPageThreads([thread("Am scurtat 👍")], "page")[0]?.comments.length, 2)
  assert.equal(readPageThreads([thread("a".repeat(PAGE_COMMENT_MAX_LENGTH + 1))], "page").length, 0)
})

const packet = (over: Record<string, unknown>) => ({
  type: "cv-page-pick", kind: "selection", tag: "p", anchorId: null, selector: "body > p", quote: "q", prefix: null, suffix: null,
  elementText: "text", html: "<p>text</p>", rect: { x: 0, y: 0, width: 1, height: 1 }, ...over,
})
const pick = (over: Record<string, unknown>) => {
  const read = readCodevalanchePageFrameMessage(packet(over))
  assert.ok(read && "pick" in read && read.pick)
  return read.pick
}

test("a place the page cut through an emoji keeps only whole characters and is still found", () => {
  // The same cuts the page's script makes: the first 300 and 120, the last 40.
  const quote = `${"a".repeat(299)}😀 după`, before = `😀${"b".repeat(39)}`, after = `${"c".repeat(39)}😀`
  const text = `${before}${quote}${after}`
  const read = pick({ quote: quote.slice(0, 300), prefix: before.slice(-40), suffix: after.slice(0, 40),
    elementText: `${"d".repeat(119)}😀`.slice(0, 120), html: `<p>${"e".repeat(1996)}😀`.slice(0, 2000) })
  for (const value of [read.quote, read.prefix, read.suffix, read.elementText, read.html]) assert.doesNotMatch(value!, HALF)
  assert.equal(read.quote, "a".repeat(299))
  assert.equal(read.prefix, "b".repeat(39))
  const place = relocatePageAnchor({ version: 1, anchorId: null, selector: "gone", quote: read.quote, prefix: read.prefix,
    suffix: read.suffix, elementText: read.elementText, htmlExcerpt: read.html },
  { version: 2, elements: [{ anchorId: null, ownAnchor: false, selector: "body > p", text }] })
  assert.equal(place.found && place.by, "quote")
})

test("a place with whole emoji is kept as it is", () => {
  const read = pick({ quote: "😀 Bună 👍🏽", prefix: "😀", suffix: "你好", elementText: "e\u0301 😀", html: "<p>😀</p>" })
  assert.deepEqual([read.quote, read.prefix, read.suffix, read.elementText, read.html], ["😀 Bună 👍🏽", "😀", "你好", "e\u0301 😀", "<p>😀</p>"])
})
