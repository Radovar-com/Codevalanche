import assert from "node:assert/strict"
import test from "node:test"
import { analyze, ClipMediaError } from "../../app/studio/_components/video/media/analyze.ts"
import { acceptsQuickTime } from "../../app/studio/_components/video/media/inputFormats.ts"
import {
  checkClipMetadata,
  hasMp4Header,
  isQuiet,
  isStill,
  pauseCandidates,
} from "../../app/studio/_components/video/media/activity.ts"

const header = Uint8Array.of(0, 0, 0, 20, ...Buffer.from("ftypisom\0\0\0\0mp42"))
const controller = new AbortController()

test("local MP4, MOV and WebM require matching container headers and valid browser metadata", async () => {
  assert.equal(hasMp4Header(header), true)
  assert.equal(hasMp4Header(header.subarray(0, 10)), false)
  const qt = Buffer.from("\0\0\0\x14ftypqt  \0\0\0\0qt  ")
  assert.equal(hasMp4Header(qt), false)
  assert.equal(acceptsQuickTime(qt), true)
  assert.equal(acceptsQuickTime(header), false)
  for (const file of [
    new File(["renamed text"], "fake.mp4", { type: "video/mp4" }),
    new File([header], "movie.mov"),
    new File([header, new Uint8Array(64)], "renamed.mov", { type: "video/quicktime" }),
    new File([header, new Uint8Array(64)], "renamed.webm", { type: "video/webm" }),
    new File([qt, new Uint8Array(64)], "renamed.mp4", { type: "video/mp4" }),
    new File([qt], "truncated.mov"),
    new File([header], "truncated.mp4"),
    new File([Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3)], "truncated.webm"),
    new File([header, new Uint8Array(64)], "raw.hevc"),
    new File(["renamed text"], "fake.mov", { type: "video/quicktime" }),
    new File(["renamed text"], "fake.webm", { type: "video/webm" }),
    new File([], "empty.webm"),
    new File([], "empty.mov"),
    new File([], "empty.mp4"),
  ]) {
    await assert.rejects(analyze(file, controller.signal), { name: "ClipMediaError", code: "format" })
  }
  checkClipMetadata(300, 1080, 1920)
  for (const invalid of [-1, 0, Infinity, NaN, 300.001]) {
    assert.throws(() => checkClipMetadata(invalid, 1920, 1080),
      error => error instanceof ClipMediaError && error.code === "duration")
  }
  assert.throws(() => checkClipMetadata(8, 0, 0), { code: "decode" })
})

test("aborting before metadata does not open the video or retain a blob URL", async () => {
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(analyze(new File([header], "clip.mp4"), abort.signal), { name: "AbortError" })
})

test("a brief click on a single audio channel protects the entire interval", () => {
  const left = new Float32Array(4000)
  const right = new Float32Array(4000)
  assert.equal(isQuiet([left, right], 0, 4000), true)
  right[2000] = 0.35
  assert.equal(isQuiet([left, right], 0, 4000), false)
  assert.equal(isQuiet([left, right], 0, 2000), true)
  assert.equal(isQuiet([], 0, 4000), false)
  assert.equal(isQuiet([left], 0, 5000), false)
  left.fill(0.02)
  assert.equal(isQuiet([left], 0, 4000), false)
})

test("motion alone vetoes a pause, even on a silent clip", () => {
  const base = new Uint8ClampedArray(4000).fill(60)
  const next = base.slice()
  assert.equal(isStill(base, next), true)
  next.fill(200, 0, 80)
  assert.equal(isStill(base, next), false)
})

test("candidate times refer to source seconds and never suggest removing the entire recording", () => {
  const samples = Array.from({ length: 32 }, (_, i) => (i >= 8 && i < 20) || i === 27)
  assert.deepEqual(pauseCandidates(samples, 0.25), [{ startMs: 2000, endMs: 5000 }])
  assert.deepEqual(pauseCandidates(samples.map(() => true), 0.25), [])
  assert.deepEqual(pauseCandidates([], 0.25), [])
  samples[12] = false
  assert.deepEqual(pauseCandidates(samples, 0.25), [{ startMs: 2000, endMs: 3000 }, { startMs: 3250, endMs: 5000 }])
})
