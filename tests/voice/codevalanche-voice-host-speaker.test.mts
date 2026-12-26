// The host speaker with its two ports in the test's hands (contract
// CF14-late-audio): audio that finishes late -- a WAV, a playback start or a
// sentence -- after the person cut in must never be heard.
import assert from "node:assert/strict"
import test from "node:test"
import {
  createCodevalancheVoiceHostSpeaker,
  type CodevalancheVoiceHostPlaybackHandle,
  type CodevalancheVoiceHostSpeakerOptions,
} from "../../lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"
import type { CodevalancheVoiceSpeechRequest } from "../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"

type CodevalancheVoicePlaybackProgress = Parameters<NonNullable<CodevalancheVoiceSpeechRequest["onPlaybackProgress"]>>[0]
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
// An outcome that never settles must fail by name instead of holding the run.
const BOUNDED = { timeout: 5_000 }
const TWO = "First sentence here. Second sentence here."

/** Synthesis and playback answer only when the test says so. */
function host(options: CodevalancheVoiceHostSpeakerOptions = {}) {
  const wavs: Array<{ text: string; signal?: AbortSignal; ready(): void; fail(error: Error): void }> = []
  const plays: Array<{ text: string; signal?: AbortSignal; stops: number; start(): void; end(): void }> = []
  const timers = new Map<number, { run: () => void; ms: number }>()
  let nextTimer = 0
  const speaker = createCodevalancheVoiceHostSpeaker({
    synthesis: {
      listVoices: async () => ({ voices: [{ id: "v1", displayName: "Voice", language: "en-US" }], defaultVoiceId: "v1" }),
      speak: ({ text, signal }) => new Promise((resolve, reject) => {
        wavs.push({ text, signal, ready: () => resolve(new TextEncoder().encode(text)), fail: reject })
      }),
    },
    playback: {
      play: (wav, request) => new Promise(resolve => {
        let finish!: (how: "ended" | "stopped") => void
        const done = new Promise<"ended" | "stopped">(ended => { finish = ended })
        const entry = {
          text: new TextDecoder().decode(wav), signal: request?.signal, stops: 0,
          start: () => resolve({ done, stop: () => { entry.stops += 1; finish("stopped") } } satisfies CodevalancheVoiceHostPlaybackHandle),
          end: () => finish("ended"),
        }
        plays.push(entry)
      }),
    },
  }, {
    ...options,
    clock: {
      setTimeout: (run, ms) => { const id = nextTimer += 1; timers.set(id, { run, ms }); return id },
      clearTimeout: id => { timers.delete(id as number) },
    },
  })
  const progress: CodevalancheVoicePlaybackProgress[] = []
  const playing: boolean[] = []
  const request = {
    voiceURI: null, languageTag: "en-US", rate: 1,
    onPlaybackProgress: (event: CodevalancheVoicePlaybackProgress) => { progress.push(event) },
    onPlaybackStateChange: (now: boolean) => { playing.push(now) },
  }
  return { speaker, wavs, plays, timers, progress, playing, request,
    states: () => progress.map(event => `${event.chunkIndex}:${event.state}`) }
}

test("a WAV finished after the cancel is never played", BOUNDED, async () => {
  const h = host()
  const outcome = h.speaker.speak({ ...h.request, text: TWO })
  await settle()
  assert.deepEqual(h.wavs.map(wav => wav.text), ["First sentence here."])
  h.speaker.cancel()
  assert.equal(h.wavs[0]!.signal?.aborted, true, "the engine is told to stop")
  assert.deepEqual(await outcome, { kind: "cancelled", nextChunk: 0 }, "the cancel does not wait for the engine")
  h.wavs[0]!.ready()
  await settle()
  assert.deepEqual(h.plays, [], "the late WAV stays silent")
  assert.deepEqual(h.progress, [])
})

test("a playback that starts after the cancel is stopped at once and never reported as heard", BOUNDED, async () => {
  const h = host()
  const outcome = h.speaker.speak({ ...h.request, text: TWO })
  await settle()
  h.wavs[0]!.ready()
  await settle()
  assert.equal(h.plays.length, 1)
  h.speaker.cancel()
  assert.deepEqual(await outcome, { kind: "cancelled", nextChunk: 0 })
  assert.equal(h.plays[0]!.signal?.aborted, true)
  h.plays[0]!.start()
  await settle()
  assert.equal(h.plays[0]!.stops, 1, "the late source is stopped by the speaker itself")
  assert.deepEqual([h.progress, h.playing], [[], []])
})

test("a barge-in stops the sentence, keeps the resume point, and the prefetched one is never heard", BOUNDED, async () => {
  const h = host()
  const outcome = h.speaker.speak({ ...h.request, text: TWO })
  await settle()
  h.wavs[0]!.ready()
  await settle()
  h.plays[0]!.start()
  await settle()
  assert.deepEqual(h.wavs.map(wav => wav.text), ["First sentence here.", "Second sentence here."], "the next WAV is made while the first plays")
  h.speaker.cancel()
  assert.equal(h.plays[0]!.stops > 0, true)
  assert.deepEqual(await outcome, { kind: "cancelled", nextChunk: 0 })
  h.wavs[1]!.ready()
  await settle()
  assert.equal(h.plays.length, 1)
  assert.deepEqual(h.states(), ["0:started", "0:interrupted"])
  assert.deepEqual(h.playing, [true, false])
})

test("resuming from the reported chunk says only what was left", BOUNDED, async () => {
  const h = host()
  const outcome = h.speaker.speak({ ...h.request, text: TWO, startChunk: 1 })
  await settle()
  assert.deepEqual(h.wavs.map(wav => wav.text), ["Second sentence here."])
  h.wavs[0]!.ready()
  await settle()
  h.plays[0]!.start()
  await settle()
  h.plays[0]!.end()
  assert.deepEqual(await outcome, { kind: "finished" })
})

test("a new reply silences the old one, whose late audio cannot be heard over it", BOUNDED, async () => {
  const h = host()
  const old = h.speaker.speak({ ...h.request, text: "Old answer." })
  await settle()
  const fresh = h.speaker.speak({ ...h.request, text: "New answer." })
  assert.deepEqual(await old, { kind: "cancelled", nextChunk: 0 })
  await settle()
  h.wavs.find(wav => wav.text === "New answer.")!.ready()
  h.wavs.find(wav => wav.text === "Old answer.")!.ready()
  await settle()
  assert.deepEqual(h.plays.map(play => play.text), ["New answer."])
  h.plays[0]!.start()
  await settle()
  h.plays[0]!.end()
  assert.deepEqual(await fresh, { kind: "finished" }, "the old reply's end does not end the new one")
})

test("the reply is finished only when the last sentence has been heard to its end", BOUNDED, async () => {
  const h = host()
  let ended = false
  const stream = h.speaker.speakStream!(h.request)
  void stream.outcome.then(() => { ended = true })
  stream.append("First sentence here.")
  await settle()
  h.wavs[0]!.ready()
  await settle()
  h.plays[0]!.start()
  await settle()
  stream.append("Second sentence here.")
  stream.finish()
  h.wavs[1]!.ready()
  await settle()
  assert.equal(h.plays.length, 1, "a ready WAV waits for the sentence before it")
  h.plays[0]!.end()
  await settle()
  h.plays[1]!.start()
  await settle()
  assert.equal(ended, false, "sent to the output is not heard")
  h.plays[1]!.end()
  assert.deepEqual(await stream.outcome, { kind: "finished" })
  assert.deepEqual(h.states(), ["0:started", "0:completed", "1:started", "1:completed"])
})

test("an engine that never answers ends as a named failure, and its late WAV stays silent", BOUNDED, async () => {
  const h = host({ synthesisTimeoutMs: 1_234 })
  const outcome = h.speaker.speak({ ...h.request, text: "Hello there." })
  await settle()
  const [timer] = [...h.timers.values()]
  assert.equal(timer?.ms, 1_234)
  timer!.run()
  assert.deepEqual(await outcome, { kind: "failed", error: "voice_synthesis_timeout" })
  h.wavs[0]!.ready()
  await settle()
  assert.deepEqual(h.plays, [])
})

test("an output that never says it ended is stopped and reported as interrupted", BOUNDED, async () => {
  const h = host({ playbackTimeoutMs: 4_321 })
  const outcome = h.speaker.speak({ ...h.request, text: "Hello there." })
  await settle()
  h.wavs[0]!.ready()
  await settle()
  h.plays[0]!.start()
  await settle()
  const timer = [...h.timers.values()].find(entry => entry.ms === 4_321)
  assert.ok(timer, "a playing sentence has a deadline")
  timer.run()
  assert.deepEqual(await outcome, { kind: "failed", error: "voice_playback_timeout" })
  assert.equal(h.plays[0]!.stops, 1)
  assert.deepEqual(h.states(), ["0:started", "0:interrupted"])
  assert.deepEqual(h.playing, [true, false])
})

test("closing the speaker silences everything and refuses new speech", BOUNDED, async () => {
  const h = host()
  const outcome = h.speaker.speak({ ...h.request, text: "Hello there." })
  await settle()
  h.speaker.dispose()
  assert.deepEqual(await outcome, { kind: "cancelled", nextChunk: 0 })
  h.wavs[0]!.ready()
  await settle()
  assert.deepEqual(h.plays, [])
  assert.deepEqual(await h.speaker.speak({ ...h.request, text: "Again." }), { kind: "failed", error: "voice_speaker_disposed" })
})

test("a stopped acknowledgement whose sound starts late is stopped, and can be played again", BOUNDED, async () => {
  const h = host()
  const preparing = h.speaker.prepareCue!({ text: "Okay.", voiceURI: null, languageTag: "en-US", rate: 1 })
  await settle()
  h.wavs[0]!.ready()
  const cue = await preparing
  assert.ok(cue)
  let heard = 0
  const first = cue.play({ onStarted: () => { heard += 1 } })
  cue.stop()
  assert.equal(await first, "stopped")
  h.plays[0]!.start()
  await settle()
  assert.deepEqual([h.plays[0]!.stops, heard], [1, 0])
  const second = cue.play({ onStarted: () => { heard += 1 } })
  h.plays[1]!.start()
  await settle()
  h.plays[1]!.end()
  assert.equal(await second, "ended")
  assert.equal(heard, 1)
})
