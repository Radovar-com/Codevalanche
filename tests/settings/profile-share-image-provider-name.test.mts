import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const share = await import("../../app/studio/settings/_components/codevalancheProfileShare.ts")

/** The real card drawing; the canvas records its texts and measures 9 px a character. */
async function textsOf(label: string, percent: number | null) {
  const texts: Array<{ text: string; x: number; y: number }> = []
  const context = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => key === "fillText" ? (text: string, x: number, y: number) => { texts.push({ text, x, y }) }
      : key === "measureText" ? (text: string) => ({ width: text.length * 9 })
        : target[key] ?? (() => undefined),
    set: (target, key: string, value) => { target[key] = value; return true },
  })
  const canvas = { getContext: () => context, toBlob: (done: (blob: Blob) => void) => done(new Blob(["png"])) }
  const card = share.createCodevalancheProfileShareCardData({ snapshot: { kind: "loading" } as never })
  const blob = await share.renderCodevalancheProfileSharePng(
    { ...card, topProvider: { driverId: "claude-code", label, percent } },
    { createCanvas: () => canvas as never, resolveAvatarColor: () => "#000000" },
  )
  assert.ok(blob)
  return texts
}

for (const label of ["Claude Code", "OpenAI Codex"]) {
  test(`the shared image names ${label} in full, as its preview does`, async () => {
    const texts = await textsOf(label, 63)
    assert.deepEqual(texts.filter(({ x, y }) => x === 682 && y === 386).map(({ text }) => text), [`${label} 63%`])
  })
}

test("a name too long for the image ends with … and keeps its share", async () => {
  const drawn = (await textsOf("Local OpenAI-Compatible", 100)).find(({ x, y }) => x === 682 && y === 386)!.text
  assert.match(drawn, /^Local .*… 100%$/u)
  assert.ok(682 + drawn.length * 9 <= 860 - 24)
})
