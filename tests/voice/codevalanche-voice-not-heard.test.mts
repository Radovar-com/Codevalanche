import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_VOICE_FRAME_MS, CODEVALANCHE_VOICE_FRAME_SAMPLES, encodeCodevalancheVoicePcm16, measureCodevalancheVoicePeak,
  measureCodevalancheVoiceRms, type CodevalancheVoiceFrame,
} from "../../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS as OPTIONS, CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE as IDLE,
  type CodevalancheVoiceConversationEffect, type CodevalancheVoiceConversationEvent,
} from "../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import { isCodevalancheOwnVoiceFaint, reduceCodevalancheVoiceOwnVoiceTurns } from "../../lib/codevalanche/voice/codevalancheVoiceOwnVoice.ts"
import { watchCodevalancheVoicePreparing } from "../../app/studio/_components/codevalancheVoicePreparing.ts"

// Maintainer, 23 Dec 2026: voice mode was started on a busy computer; for a minute nothing on screen said why.
test("an engine that takes long to load is said, one that is ready is not", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const said: boolean[] = []
  const answers: (() => void)[] = []
  const watch = watchCodevalancheVoicePreparing(() => new Promise<void>(resolve => { answers.push(resolve) }), value => { said.push(value) })
  const settled = () => new Promise<void>(resolve => { setImmediate(resolve) })

  watch.warm()
  t.mock.timers.tick(1_199)
  answers.shift()!()
  await settled()
  t.mock.timers.tick(10_000)
  assert.ok(!said.includes(true), "ready in time: nothing is said")

  watch.warm()
  t.mock.timers.tick(1_200)
  assert.equal(said.at(-1), true)
  // The next warm call, 45 s later, waits for the same engine.
  watch.warm()
  answers.shift()!()
  await settled()
  assert.equal(said.at(-1), true)
  answers.shift()!()
  await settled()
  assert.equal(said.at(-1), false)

  watch.warm()
  watch.stop()
  t.mock.timers.tick(60_000)
  assert.equal(said.at(-1), false, "voice mode stopped: nothing is said afterwards")
})

function frame(amplitude: number): CodevalancheVoiceFrame {
  const floats = new Float32Array(CODEVALANCHE_VOICE_FRAME_SAMPLES).fill(amplitude)
  return { samples: encodeCodevalancheVoicePcm16(floats), rms: measureCodevalancheVoiceRms(floats), peak: measureCodevalancheVoicePeak(floats) }
}
const SPEECH = frame(0.3), ROOM = frame(0.001)

/** Voice mode without a microphone: `say` is a sentence judged as told, then the pause that ends it. */
function conversation() {
  let state = IDLE
  const dispatch = (event: CodevalancheVoiceConversationEvent): readonly CodevalancheVoiceConversationEffect[] => {
    const step = reduceCodevalancheVoiceOwnVoiceTurns(state, event, OPTIONS)
    state = step.state
    return step.effects
  }
  const play = (ms: number, sound: CodevalancheVoiceFrame) => {
    let transcribed = false
    for (let at = 0; at < ms; at += CODEVALANCHE_VOICE_FRAME_MS) transcribed = dispatch({ kind: "frame", frame: sound }).some(effect => effect.kind === "transcribe") || transcribed
    return transcribed
  }
  dispatch({ kind: "enable", runActive: false, knownReplyIds: [] })
  play(1_000, ROOM)
  return {
    refusal: () => state.lastRefusal,
    room: (ms: number) => play(ms, ROOM),
    talk: (ms: number) => play(ms, SPEECH),
    dispatch,
    say(verdict: "own" | "other", faint = false) {
      play(500, ROOM)
      play(1_500, SPEECH)
      const utterance = state.utterance
      assert.ok(utterance?.seq !== undefined, "the sentence opened a turn")
      dispatch({ kind: "voice-checked", seq: utterance.seq, verdict, coveredSpeechFrames: utterance.speechFrames, faint })
      const transcribed = play(4_000, ROOM)
      assert.equal(transcribed, verdict === "own")
    },
  }
}

// Maintainer, 23 Dec 2026: he spoke twice, both sentences were left out, and all that said so was a line that went away.
test("two sentences left out in a row: the line stays while they try again, and goes once they are heard", () => {
  const voice = conversation()
  voice.say("other")
  assert.equal(voice.refusal(), "other-voice")
  voice.talk(1_000)
  assert.equal(voice.refusal(), null, "one alone gives way to the next words, as before")
  voice.room(4_000)
  voice.dispatch({ kind: "transcribed", text: "", capturedAt: 0 } as unknown as CodevalancheVoiceConversationEvent)

  voice.say("other")
  voice.say("other")
  voice.room(30_000)
  assert.equal(voice.refusal(), "other-voice", "still there after the ordinary fifteen seconds")
  voice.talk(1_000)
  assert.equal(voice.refusal(), "other-voice", "and while they try again")
  voice.room(4_000)
  voice.dispatch({ kind: "transcribed", text: "", capturedAt: 0 } as unknown as CodevalancheVoiceConversationEvent)
  assert.equal(voice.refusal(), "other-voice", "a cough is not being heard")

  voice.say("own")
  voice.dispatch({ kind: "transcribed", text: "Add a dark theme to the settings page", capturedAt: 0 } as unknown as CodevalancheVoiceConversationEvent)
  assert.equal(voice.refusal(), null)
  voice.room(1_000)
  assert.equal(voice.refusal(), null, "heard: it does not come back")
})

test("a voice that barely reached the microphone says so at once, and never for ever", () => {
  const voice = conversation()
  voice.say("other", true)
  voice.room(30_000)
  voice.talk(1_000)
  assert.equal(voice.refusal(), "other-voice")
  voice.room(130_000)
  assert.equal(voice.refusal(), null)

  const profile = { sum: [1], sentences: 3, confirmed: true, level: 0.12 }
  assert.equal(isCodevalancheOwnVoiceFaint(profile, 0.008), true)
  assert.equal(isCodevalancheOwnVoiceFaint(profile, 0.028), true)
  assert.equal(isCodevalancheOwnVoiceFaint(profile, 0.1), false)
  assert.equal(isCodevalancheOwnVoiceFaint({ ...profile, level: null }, 0.008), false, "not known is not faint")
})
