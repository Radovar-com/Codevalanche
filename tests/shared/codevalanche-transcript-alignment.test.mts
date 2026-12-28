import assert from "node:assert/strict"
import test from "node:test"
import { asTranscript } from "../../lib/desktop/video/demo.ts"
import type { Caption, SpokenWord } from "../../lib/desktop/video/captions.ts"
import { transcribeRecording } from "../../app/studio/_components/video/media/whisper.ts"
import { NoAudioTrack } from "../../app/studio/_components/video/media/decodeAudio.ts"

function timed(text: string, startMs: number, endMs: number): SpokenWord {
  return { text, startMs, endMs }
}

function align(segments: Caption[]) {
  const result = asTranscript(segments, 9000)
  const words = result.captions.flatMap(c => c.words ?? [])
  assert.equal(words.map(w => w.text).join(" "), segments.map(s => s.text).join(" "))
  return { words, approximate: result.approximate }
}

// The synthetic English Whisper Large v3 Turbo run has six zero-length tokens.
// These are the nonempty word intervals the native route retained.
test("English recording keeps all eight real times and fills only the missing phrase openings", () => {
  const segments = [
    { ...timed("Open the project.", 0, 1000), words: [
      timed("Open", 110, 220), timed("the", 280, 400), timed("project.", 400, 930),
    ] },
    { ...timed("Finish the first task.", 3020, 4280), words: [
      timed("first", 3130, 3170), timed("task.", 3170, 4060),
    ] },
    { ...timed("Now the team can see the progress.", 5860, 8000), words: [
      timed("see", 5970, 6250), timed("the", 6250, 6620), timed("progress.", 6620, 8000),
    ] },
  ]
  const { words, approximate } = align(segments)
  assert.equal(approximate, true)
  assert.equal(words.length, 14)
  assert.deepEqual(words.slice(0, 3), segments[0].words)
  assert.deepEqual(words.slice(5, 7), segments[1].words)
  assert.deepEqual(words.slice(11), segments[2].words)
  assert.deepEqual([words[3].startMs, words[4].endMs], [3020, 3130])
  assert.deepEqual([words[7].startMs, words[10].endMs], [5860, 5970])
})

test("Romanian Supertonic recording retains all measured times, pauses and diacritics", () => {
  const words = [
    timed("Deschidem", 220, 860), timed("proiectul.", 860, 2020),
    timed("Apăsăm", 2020, 2490), timed("pe", 2550, 2630), timed("buton", 2720, 3080),
    timed("și", 3080, 3240), timed("vedem", 3240, 3640), timed("rezultatul.", 3640, 4730),
  ]
  const phrase = timed("Deschidem proiectul. Apăsăm pe buton și vedem rezultatul.", 0, 4740)
  assert.deepEqual(align([{ ...phrase, words }]), { words, approximate: false })
})

test("interior and trailing gaps respect both bounds and ignore invalid word timestamps", () => {
  const left = timed("Vedem", 120, 310)
  const right = timed("clar", 900, 1200)
  const { words, approximate } = align([{
    ...timed("Vedem acum mai clar rezultatul.", 0, 1600),
    words: [left, timed("acum", 400, 400), timed("mai", NaN, 870), right],
  }])
  assert.equal(approximate, true)
  assert.deepEqual(words, [left, timed("acum", 310, words[1].endMs), timed("mai", words[1].endMs, 900),
    right, timed("rezultatul.", 1200, 1600)])
  assert.ok(words[1].endMs > 310 && words[1].endMs < 900)
})

test("an absent interval cannot move adjacent measured boundaries or lose the missing text", () => {
  const { words, approximate } = align([{
    ...timed("A tiny test", 0, 700), words: [timed("A", 0, 320), timed("test", 320, 700)],
  }])
  assert.equal(approximate, true)
  assert.deepEqual(words.map(w => [w.startMs, w.endMs]), [[0, 320], [320, 700]])
})

test("short measured tokens remain valid even in a cue shorter than a frame before padding", () => {
  const word = timed("Da.", 100, 120)
  assert.deepEqual(align([{ ...timed("Da.", 100, 200), words: [word] }]), { words: [word], approximate: false })
  const words = [timed("Acum.", 100, 180), timed("Da.", 180, 200)]
  assert.deepEqual(align([{ ...timed("Acum. Da.", 100, 200), words }]), { words, approximate: false })
})

test("repeated words keep their closest occurrence without stealing a later measured word", () => {
  const words = [timed("da", 510, 700), timed("da", 700, 900)]
  const result = align([{ ...timed("da sau da da", 0, 900), words }])
  assert.equal(result.approximate, true)
  assert.deepEqual(result.words.slice(2), words)
  assert.equal(result.words[1].endMs, 510)
})

// Keep the real Studio route client, WAV encoder, splitter and timing projection.
// Only the decoder, desktop window and HTTP peer are fixtures.
async function recording(
  samples: Float32Array, raw: boolean, controller: AbortController,
  upload: (url: string, init: RequestInit) => Response | Promise<Response>,
  options: { probe?: () => void; decode?: () => void; startsOnDemand?: boolean } = {},
) {
  const saved = new Map<string, PropertyDescriptor | undefined>()
  function replace(key: string, value: unknown) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  try {
    replace("window", { codevalancheDesktop: { windowControls: {} }, location: new URL("http://127.42.43.44:43121/studio") })
    replace("OfflineAudioContext", class {
      async decodeAudioData() {
        options.decode?.()
        return { sampleRate: 16000, length: samples.length, numberOfChannels: 1, getChannelData: () => samples }
      }
    })
    let probe = true
    replace("fetch", async (url: string, init: RequestInit) => {
      assert.equal(init.mode, "same-origin")
      assert.equal(init.redirect, "error")
      assert.equal(init.method, "POST")
      if (!probe) return upload(url, init)
      probe = false
      assert.equal(url, "/api/codevalanche-desktop/voice/transcribe")
      assert.deepEqual(JSON.parse(String(init.body)), { action: "probe", route: "local", modelId: "", fallback: false, timestamps: true })
      options.probe?.()
      return Response.json({ ok: true, available: true, destination: "local", engine: "local",
        startsOnDemand: options.startsOnDemand ?? false, ...(raw ? { rawWav: true } : {}) })
    })
    return await transcribeRecording(new File(["fixture"], "fixture.wav"), controller.signal, "en-US")
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

test("local WAV keeps detected speech language and absolute times after trimming silence", async () => {
  const samples = new Float32Array(16000).fill(0.1, 8000)
  let count = 0
  const phrases = await recording(samples, true, new AbortController(), (url, init) => {
    count++
    assert.equal(url, "/api/codevalanche-desktop/voice/transcribe?route=local&fallback=0&timestamps=1")
    assert.equal(new Headers(init.headers).get("content-type"), "audio/wav")
    assert.ok(init.body instanceof ArrayBuffer)
    assert.equal(init.body.byteLength, 19244)
    assert.equal(new TextDecoder().decode(init.body.slice(0, 4)), "RIFF")
    return Response.json({ ok: true, text: "Bonjour", detectedLanguage: "fr",
      segments: [timed("Bonjour", 0, 850)], words: [timed("Bonjour", 120, 550)] })
  })
  assert.equal(count, 1)
  assert.deepEqual(phrases, [{ ...timed("Bonjour", 400, 1000), detectedLanguage: "fr", words: [timed("Bonjour", 520, 950)] }])
})

test("only legacy local hosts get base64, and failed binary requests never replay", async () => {
  const samples = new Float32Array(16000).fill(0.2)
  let count = 0
  await recording(samples, false, new AbortController(), (_, init) => {
    count++
    const body = JSON.parse(String(init.body))
    assert.equal(body.route, "local")
    assert.equal(body.fallback, false)
    assert.equal(body.timestamps, true)
    assert.equal(body.languageTag, undefined)
    assert.equal(atob(body.contentBase64).length, 32044)
    return Response.json({ ok: true, text: "Da" })
  })
  await assert.rejects(recording(samples, true, new AbortController(), (_, init) => {
    count++
    assert.ok(init.body instanceof ArrayBuffer)
    return new Response(null, { status: 415 })
  }), /whisper_failed/)
  assert.equal(count, 2)
})

test("the next window starts at the preceding cut and cancellation stops pending audio", async () => {
  const samples = new Float32Array(16000 * 49).fill(0.2)
  let end = 0
  const starts: number[] = []
  const result = await recording(samples, true, new AbortController(), (_, init) => {
    assert.ok(init.body instanceof ArrayBuffer)
    assert.ok(init.body.byteLength <= 768044)
    starts.push(end)
    end += (init.body.byteLength - 44) / 32
    return Response.json({ ok: true, text: "Da", segments: [timed("Da", 0, 100)] })
  })
  assert.equal(end, 49000)
  assert.equal(starts.length, 3)
  assert.deepEqual(result.map(p => p.startMs), starts)
  const controller = new AbortController()
  let uploads = 0
  let propagated = false
  await assert.rejects(recording(samples, true, controller, (_, init) => {
    uploads++
    controller.abort()
    propagated = init.signal?.aborted === true
    return Response.json({ ok: true, text: "late" })
  }), { name: "AbortError" })
  assert.ok(propagated)
  assert.equal(uploads, 1)
})

test("a stopped engine stays stopped for silence and gets only one audio request for speech", async () => {
  const samples = new Float32Array(16000)
  let probes = 0, uploads = 0
  const options = { startsOnDemand: true, probe: () => { probes++ } }
  const run = () => recording(samples, true, new AbortController(), (_, init) => {
    uploads++
    assert.ok(init.body instanceof ArrayBuffer)
    return Response.json({ ok: true, text: "Da" })
  }, options)
  assert.deepEqual(await run(), [])
  assert.equal(uploads, 0)
  samples.fill(0.1)
  assert.equal((await run())[0]?.text, "Da")
  assert.equal(probes, 2)
  assert.equal(uploads, 1)
})

test("cancelling before the probe, at the probe or during decode never starts Whisper", async () => {
  for (const phase of ["before", "probe", "decode"]) {
    const controller = new AbortController()
    let probes = 0, decodes = 0, uploads = 0
    if (phase === "before") controller.abort()
    await assert.rejects(recording(new Float32Array(16000).fill(0.2), true, controller, () => {
      uploads++
      return Response.json({ ok: true, text: "late" })
    }, {
      startsOnDemand: true,
      probe: () => { probes++; if (phase === "probe") controller.abort() },
      decode: () => { decodes++; if (phase === "decode") controller.abort() },
    }), { name: "AbortError" })
    assert.equal(probes, phase === "before" ? 0 : 1)
    assert.equal(decodes, phase === "decode" ? 1 : 0)
    assert.equal(uploads, 0)
  }
})

test("a missing or unreadable track cannot start an installed model", async () => {
  let requestsAfterProbe = 0
  const run = (error: Error) => recording(new Float32Array(0), true, new AbortController(), () => {
    requestsAfterProbe++
    throw new Error("unexpected request after probe")
  }, { startsOnDemand: true, decode: () => { throw error } })
  assert.deepEqual(await run(new NoAudioTrack()), [])
  await assert.rejects(run(new Error("unsupported")), /whisper_failed/)
  assert.equal(requestsAfterProbe, 0)
})

test("Cancel releases the job even when the transport delivers headers or JSON late", async () => {
  for (const phase of ["headers", "body"]) {
    const controller = new AbortController()
    let announce!: () => void, release!: () => void
    const pending = new Promise<void>(resolve => { announce = resolve })
    const late = new Promise<void>(resolve => { release = resolve })
    let uploads = 0, ended = false
    const task = recording(new Float32Array(16000 * 25).fill(0.1), true, controller, async () => {
      uploads++
      const response = Response.json({ ok: true, text: "late" })
      if (phase === "headers") {
        announce()
        await late
      } else {
        response.json = async () => {
          announce()
          await late
          return { ok: true, text: "late" }
        }
      }
      return response
    }, { startsOnDemand: true })
    const check = assert.rejects(task, { name: "AbortError" }).then(() => { ended = true })
    await pending
    controller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
    const endedBeforeLateResponse = ended
    release()
    await check
    assert.ok(endedBeforeLateResponse, phase)
    assert.equal(uploads, 1)
  }
})
