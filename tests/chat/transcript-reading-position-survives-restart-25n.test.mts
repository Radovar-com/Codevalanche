// Maintainer, 25 Nov 2026 (drum-30 step 4 on 1.1.75): after closing and reopening the app the same
// conversation came back, but the place he was reading did not (row 200 before, row 378 after).
// Every boot has a new origin, so the positions are a durable renderer preference.
import assert from "node:assert/strict"
import test from "node:test"
import { isStudioDurableRendererPreferenceKey } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"

class MemoryStorage {
  readonly map = new Map<string, string>()
  getItem(key: string) { return this.map.get(key) ?? null }
  setItem(key: string, value: string) { this.map.set(key, String(value)) }
  removeItem(key: string) { this.map.delete(key) }
}

const local = new MemoryStorage()
const announced: Array<{ key: string, value: string | null }> = []
const pageHide: Array<() => void> = []
Object.assign(globalThis, {
  window: {
    localStorage: local,
    addEventListener: (type: string, listener: () => void) => { if (type === "pagehide") pageHide.push(listener) },
  },
  dispatchEvent: (event: CustomEvent) => { announced.push(event.detail); return true },
})
if (typeof globalThis.CustomEvent !== "function") {
  Object.assign(globalThis, { CustomEvent: class<T> extends Event { detail: T; constructor(type: string, init: { detail: T }) { super(type); this.detail = init.detail } } })
}

const durable = await import("../../app/studio/_components/transcript/readingPositionsDurable.ts")
const { readCodevalancheTranscriptScrollPosition } = await import("../../app/studio/_components/transcript/scrollRestore.ts")
const KEY = durable.CODEVALANCHE_TRANSCRIPT_READING_POSITIONS_STORAGE_KEY
const middle = { scrollTop: 5324, distanceFromBottom: 5336, anchorMessageId: "msg-200", anchorOffsetTop: -12, totalTurns: 2, followingEnd: false }

test("the reading positions are one of the durable renderer preferences", () => {
  assert.equal(isStudioDurableRendererPreferenceKey(KEY), true)
})

test("a place kept in one boot is where the next boot's transcript starts", () => {
  durable.keepCodevalancheReadingPosition("w:c", middle)
  assert.equal(local.getItem(KEY), null, "written a moment after the reader stops, not on every scroll event")
  for (const listener of pageHide) listener()
  assert.match(local.getItem(KEY) ?? "", /msg-200/, "the window going away writes it at once")
  assert.equal(announced.at(-1)?.key, KEY, "and announces it, so the mirror keeps it past the restart")

  // Next boot: the mirror has put the value back into localStorage.
  const store = durable.createDurableCodevalancheTranscriptScrollPositionStore()
  assert.deepEqual(readCodevalancheTranscriptScrollPosition(store, "w:c"), middle)
})

test("a second transcript pane keeps its own entries; a value this build cannot read is no positions", () => {
  durable.keepCodevalancheReadingPosition("w:other", { ...middle, anchorMessageId: "msg-9" })
  durable.flushCodevalancheReadingPositions()
  const kept = durable.parseCodevalancheReadingPositions(local.getItem(KEY))
  assert.deepEqual(kept.map(([key]) => key), ["w:c", "w:other"])
  assert.deepEqual(durable.parseCodevalancheReadingPositions("{not json"), [])
  assert.deepEqual(durable.parseCodevalancheReadingPositions(JSON.stringify([["w:x", { scrollTop: "a" }], ["w:y", middle]])).map(([key]) => key), ["w:y"])
})

test("the kept value stays under the durable cap, dropping the oldest first", () => {
  const many = Array.from({ length: 48 }, (_, index) => [`w:${"c".repeat(600)}${index}`, middle] as [string, typeof middle])
  const text = durable.serializeCodevalancheReadingPositions(many)
  assert.ok(text.length <= 30_000)
  const back = durable.parseCodevalancheReadingPositions(text)
  assert.equal(back.at(-1)?.[0], many.at(-1)?.[0], "the newest stays")
})

test("a pane mounted before the delayed write reads the place taken a moment ago, not an older kept one (6 Dec 2026)", () => {
  // Kept from earlier: the reader was at the end of this agent's conversation.
  durable.keepCodevalancheReadingPosition("w:agent", { ...middle, anchorMessageId: "msg-1", followingEnd: true })
  durable.flushCodevalancheReadingPositions()
  // They scroll up to read; the Coordinator's agent pane is closed and opened again at once.
  durable.keepCodevalancheReadingPosition("w:agent", { ...middle, anchorMessageId: "msg-150" })
  assert.doesNotMatch(local.getItem(KEY) ?? "", /msg-150/, "not written yet: the write waits for the reader to stop")
  const reopened = durable.createDurableCodevalancheTranscriptScrollPositionStore()
  assert.equal(readCodevalancheTranscriptScrollPosition(reopened, "w:agent")?.anchorMessageId, "msg-150")
  assert.equal(readCodevalancheTranscriptScrollPosition(reopened, "w:agent")?.followingEnd, false)
  durable.flushCodevalancheReadingPositions()
})

test("the anchor's place in the whole thread survives the restart; a value without it still reads", () => {
  const withIndex = durable.parseCodevalancheReadingPositions(JSON.stringify([["w:i", { ...middle, anchorThreadIndex: 412 }]]))
  assert.equal(withIndex[0]?.[1].anchorThreadIndex, 412)
  const older = durable.parseCodevalancheReadingPositions(JSON.stringify([["w:o", middle]]))
  assert.equal("anchorThreadIndex" in (older[0]?.[1] ?? {}), false)
})
