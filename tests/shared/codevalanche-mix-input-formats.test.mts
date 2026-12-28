import test from "node:test"
import assert from "node:assert/strict"
import { webmAudio } from "../../app/studio/_components/video/media/webm.ts"
import { decodeAudio, NoAudioTrack } from "../../app/studio/_components/video/media/decodeAudio.ts"
import { acceptsQuickTime, supportedInputs, mp4Only } from "../../app/studio/_components/video/media/inputFormats.ts"
import { muxMp4 } from "../../app/studio/_components/video/mp4.ts"
import { readSequenceIndex } from "../../app/studio/_components/video/media/sequenceIndex.ts"

const join = (...b: Buffer[]) => Buffer.concat(b)
const text = (s: string) => Buffer.from(s)
function box(id: string, ...parts: Buffer[]) {
  const size = Buffer.alloc(4), payload = join(...parts)
  size.writeUInt32BE(0x10000000 + payload.length)
  return join(Buffer.from(id, "hex"), size, payload)
}
const byte = (n: number) => Buffer.from([n])
const track = (n: number, kind: number, codec: string) => box("ae",
  box("d7", byte(n)), box("83", byte(kind)), box("86", text(codec)),
  kind === 2 ? box("63a2", text("OpusHead"), byte(1), byte(1), Buffer.alloc(9)) : Buffer.alloc(0))
const audio = track(2, 2, "A_OPUS")
const block = (n: number, bytes: Buffer) => box("a3", byte(128 + n), Buffer.from([0, 0, 128]), bytes)
const sound = block(2, text("opus-packet"))
const video = block(1, Buffer.alloc(512 * 1024, 45))
const signal = new AbortController().signal
function movie(tracks: Buffer[], packets: Buffer[], doc = "webm") {
  const data = join(box("1a45dfa3", box("4282", text(doc))),
    box("18538067", box("1549a966", box("2ad7b1", Buffer.from([15, 66, 64]))),
      box("1654ae6b", track(1, 1, "V_VP8"), ...tracks),
      box("1f43b675", box("e7", byte(0)), video, ...packets)))
  return new File([Uint8Array.from(data)], "sample.webm", { type: "video/webm" })
}

test("WebM examines headers and extracts only Opus without loading video", async () => {
  const file = movie([audio], [sound])
  let requested = 0
  const slice = file.slice.bind(file)
  file.arrayBuffer = () => { throw Error("entire file") }
  file.slice = (a, b) => { const part = slice(a, b); requested += part.size; return part }
  const isolated = await webmAudio(file, signal)
  assert.ok(isolated && isolated.size < 512 && requested < 2048)
  const data = await isolated.text()
  assert.match(data, /opus-packet/)
  assert.doesNotMatch(data, /V_VP8/)
  assert.equal(await webmAudio(file, signal), isolated)
})

test("only a proved video-only WebM produces NoAudioTrack", async () => {
  await assert.rejects(decodeAudio(movie([], []), signal, 48000), NoAudioTrack)
  for (const bad of [movie([], [sound]), movie([audio], []), movie([track(2, 2, "A_AAC")], [sound]),
    movie([audio, audio], [sound]), movie([audio], [sound, sound]), movie([], [], "matroska"),
    movie([], [block(3, text("unlisted"))]), new File([new Uint8Array([26,69,223,163,0])], "bad.webm")]) {
    await assert.rejects(decodeAudio(bad, signal, 48000), /webm_layout/)
  }
})

test("abort takes priority over cached WebM data", async () => {
  const file = movie([], [])
  assert.equal(await webmAudio(file, signal), null)
  await assert.rejects(webmAudio(file, AbortSignal.abort()), /abort/i)
})

test("QuickTime requires a bounded qt brand, capabilities default to MP4 without media APIs", async () => {
  const header = join(Buffer.from([0, 0, 0, 16]), text("ftypqt  "), Buffer.alloc(4))
  assert.ok(acceptsQuickTime(header))
  assert.equal(acceptsQuickTime(header.subarray(0, 12)), false)
  header[9] = 0
  assert.equal(acceptsQuickTime(header), false)
  assert.deepEqual(await supportedInputs(), mp4Only)
})

test("HEVC index preserves the decoder record and rejects unsupported bit depth", async () => {
  // Metadata fixture only. Actual image decoding is covered by the browser probe.
  const record = Uint8Array.from(Buffer.from("010160000000b000000000003cf000fcfdf8f800000f01a0000100024001", "hex"))
  const file = muxMp4({ width: 320, height: 180, avcC: record,
    frames: [{ key: true, duration: 3000, data: Uint8Array.of(1) }] })
  const bytes = Buffer.from(await file.arrayBuffer())
  bytes.write("hvc1", bytes.lastIndexOf("avc1"))
  const marker = bytes.lastIndexOf("avcC")
  bytes.write("hvcC", marker)
  const source = () => new File([Uint8Array.from(bytes)], "movie.mov")
  const { config } = await readSequenceIndex(source(), signal)
  assert.equal(config.codec, "hvc1.1.6.L60.b0")
  assert.deepEqual(config.description, record)
  bytes[marker + 4 + 17] = 0xfa
  await assert.rejects(readSequenceIndex(source(), signal), /sequence_format/)
})
