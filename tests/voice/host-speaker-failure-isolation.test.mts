import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheVoiceHostSpeaker } from "../../lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"

const request = { text: "First sentence here. Second sentence here.", languageTag: "en", rate: 1, voiceURI: null }
const synthesis = {
  async listVoices() { return { voices: [], defaultVoiceId: null } },
  async speak() { return new Uint8Array([0]) },
}
const fail = (): never => { throw new Error("private-callback") }

test("a broken observer and cue analysis do not block playback", async () => {
  const speaker = createCodevalancheVoiceHostSpeaker({
    synthesis,
    playback: {
      prepareAcknowledgement: fail,
      async play() { return { done: Promise.resolve("ended" as const), stop: fail } },
    },
  })
  let notified = 0
  speaker.subscribe(fail)
  speaker.subscribe(() => { notified++ })
  try {
    assert.deepEqual(await speaker.speak({
      ...request, onPlaybackProgress: fail, onPlaybackStateChange: fail,
    }), { kind: "finished" })
    assert.equal(notified, 1)
    const cue = await speaker.prepareCue?.({ ...request, acknowledgement: true })
    assert.ok(cue)
    assert.equal(await cue.play({ onStarted: fail }), "ended")
    for (const op of ["voice.voices", "voice.progress", "voice.state", "voice.cue.attack", "voice.cue.start"]) {
      assert.equal(performance.getEntriesByName("codevalanche.fallback." + op).length, 1)
    }
    assert.doesNotMatch(JSON.stringify(performance.getEntriesByType("mark")), /private-|sentence/)
  } finally { speaker.dispose() }
})

for (const cancel of [true, false]) {
  test(`prefetch rejection preserves the real outcome (cancel=${cancel})`, { timeout: 3000 }, async () => {
    let calls = 0
    let stops = 0
    const playing = Promise.withResolvers<"ended" | "stopped">()
    const prefetched = Promise.withResolvers<void>()
    const speaker = createCodevalancheVoiceHostSpeaker({
      synthesis: {
        ...synthesis,
        async speak() {
          if (++calls === 1) return new Uint8Array([0])
          prefetched.resolve()
          throw new Error("prefetch-failed")
        },
      },
      playback: {
        async play() { return { done: playing.promise, stop() { stops++; fail() } } },
      },
    })
    try {
      const outcome = speaker.speak(request)
      await prefetched.promise
      if (cancel) speaker.cancel()
      else playing.resolve("ended")
      assert.deepEqual(await outcome, cancel
        ? { kind: "cancelled", nextChunk: 0 }
        : { kind: "failed", error: "prefetch-failed" })
      assert.equal(stops, cancel ? 1 : 0)
      assert.equal(calls, 2)
    } finally { speaker.dispose() }
  })
}
