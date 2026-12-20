import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_VOICE_FRAME_MS,
  CODEVALANCHE_VOICE_FRAME_SAMPLES,
  encodeCodevalancheVoicePcm16,
  measureCodevalancheVoicePeak,
  measureCodevalancheVoiceRms,
  type CodevalancheVoiceFrame,
} from "../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
  CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
  reduceCodevalancheVoiceConversation,
  type CodevalancheVoiceConversationEffect,
  type CodevalancheVoiceConversationEvent,
  type CodevalancheVoiceConversationOptions,
  type CodevalancheVoiceConversationState,
} from "../lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import * as turnEnd from "../lib/codevalanche/voice/codevalancheVoiceTurnEnd.ts"
import { endsWithoutCodevalancheVoiceClosingMark } from "../lib/codevalanche/voice/codevalancheVoiceTurnEnd.ts"

/**
 * Stage 2 of hands-free voice (22 Oct 2026): no dead air, natural turns, real
 * barge-in. Every rule is a frame sequence: 20 ms per frame, nothing else
 * moves time.
 */

const QUIET = 0.001
const LOUD = 0.3
const ECHO = 0.02

function frameAt(amplitude: number, speechProbability: number | null = null): CodevalancheVoiceFrame {
  const floats = new Float32Array(CODEVALANCHE_VOICE_FRAME_SAMPLES).fill(amplitude)
  return {
    samples: encodeCodevalancheVoicePcm16(floats),
    rms: measureCodevalancheVoiceRms(floats),
    peak: measureCodevalancheVoicePeak(floats),
    ...(speechProbability === null ? {} : { speechProbability }),
  }
}

function framesFor(ms: number, amplitude: number, speechProbability: number | null = null): CodevalancheVoiceFrame[] {
  return Array.from({ length: Math.round(ms / CODEVALANCHE_VOICE_FRAME_MS) }, () => frameAt(amplitude, speechProbability))
}

type Run = {
  state: CodevalancheVoiceConversationState
  dispatch(event: CodevalancheVoiceConversationEvent): CodevalancheVoiceConversationEffect[]
  play(frames: readonly CodevalancheVoiceFrame[]): CodevalancheVoiceConversationEffect[]
}

function start(options: Partial<CodevalancheVoiceConversationOptions> = {}, runActive = false): Run {
  const resolved = { ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS, ...options }
  const run: Run = {
    state: CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
    dispatch(event) {
      const step = reduceCodevalancheVoiceConversation(run.state, event, resolved)
      run.state = step.state
      return [...step.effects]
    },
    play(frames) {
      const produced: CodevalancheVoiceConversationEffect[] = []
      for (const frame of frames) produced.push(...run.dispatch({ kind: "frame", frame }))
      return produced
    },
  }
  run.dispatch({ kind: "enable", runActive, knownReplyIds: [] })
  run.play(framesFor(300, QUIET))
  return run
}

const kinds = (effects: readonly CodevalancheVoiceConversationEffect[]) => effects.map(effect => effect.kind)
const ofKind = <K extends CodevalancheVoiceConversationEffect["kind"]>(effects: readonly CodevalancheVoiceConversationEffect[], kind: K) =>
  effects.filter((effect): effect is Extract<CodevalancheVoiceConversationEffect, { kind: K }> => effect.kind === kind)

test("a receipt already playing during the open phrase counts toward its single continuation window", () => {
  for (const quietBeforeReceiptMs of [400, 600]) {
    const run = start({ acknowledgeTurns: false, cueHoldMs: 400 })
    run.play(framesFor(800, LOUD, .9))
    run.play(framesFor(quietBeforeReceiptMs, QUIET, .02))
    assert.ok(run.state.utterance)
    run.dispatch({ kind: "cue-requested" })
    run.dispatch({ kind: "cue-started" })
    const sentAt: number[] = []
    for (let elapsed = 20; elapsed <= 800; elapsed += 20) {
      const effects = run.dispatch({ kind: "frame", frame: frameAt(QUIET, .02) })
      if (ofKind(effects, "transcribe").length) effects.push(...run.dispatch({ kind: "transcribed", text: "Show the project." }))
      sentAt.push(...ofKind(effects, "send").map(() => elapsed))
    }
    assert.deepEqual(sentAt, [400], `receipt started after ${quietBeforeReceiptMs} ms of pause`)
  }
})

/** Speaks, pauses until the partial is asked for, and answers it with `partial`. */
function speakWithPartial(run: Run, partial: string, language: string | null) {
  run.play(framesFor(800, LOUD, 0.9))
  const asked = ofKind(run.play(framesFor(400, QUIET, 0.02)), "transcribe-partial")
  assert.equal(asked.length, 1, "a pause of 300 ms asks for one partial transcript")
  run.dispatch({ kind: "partial-transcribed", seq: asked[0]!.seq, throughFrame: asked[0]!.frames.length, text: partial, language })
}

// ---------------------------------------------------------------------------
// Turn end: 700 ms, on the neural reading
// ---------------------------------------------------------------------------

test("the default turn ends after 700 ms of silence, not 900", () => {
  assert.equal(CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs, 700)
  const run = start()
  run.play(framesFor(1_000, LOUD, 0.9))
  assert.deepEqual(ofKind(run.play(framesFor(600, QUIET, 0.02)), "transcribe"), [])
  assert.equal(ofKind(run.play(framesFor(300, QUIET, 0.02)), "transcribe").length, 1)
  assert.equal(run.state.phase, "transcribing")
})

test("silence is judged on the speech probability: loud non-speech after the words still ends the turn", () => {
  const run = start()
  run.play(framesFor(1_000, LOUD, 0.9))
  // A fan or music right next to the microphone: loud, but not a voice.
  const cut = ofKind(run.play(framesFor(1_000, LOUD, 0.05)), "transcribe")
  assert.equal(cut.length, 1, "the turn ended although the room stayed loud")
  // And loud non-speech alone never opens a turn.
  const room = start()
  assert.deepEqual(ofKind(room.play(framesFor(3_000, LOUD, 0.05)), "transcribe"), [])
  assert.equal(room.state.utterance, null)
})

// ---------------------------------------------------------------------------
// An unfinished phrase holds the turn open to 1,200 ms, in any language
// ---------------------------------------------------------------------------

test("a partial that stops on a joining word waits 1,200 ms before ending the turn", () => {
  for (const ending of ["Vreau să verifici testele și", "Deci", "Am rulat build-ul, dar", "Păi ăă", "adică"]) {
    const run = start()
    speakWithPartial(run, ending, "ro")
    // 400 ms already played; to 1,000 ms of silence: still listening.
    assert.deepEqual(ofKind(run.play(framesFor(600, QUIET, 0.02)), "transcribe"), [], `"${ending}" ended at 1 s`)
    assert.equal(ofKind(run.play(framesFor(300, QUIET, 0.02)), "transcribe").length, 1, `"${ending}" never ended`)
  }
})

test("a finished sentence ends at 700 ms even if its last word is a conjunction", () => {
  const run = start()
  speakWithPartial(run, "Verifică testele și gata.", "ro")
  assert.equal(ofKind(run.play(framesFor(400, QUIET, 0.02)), "transcribe").length, 1)
})

// CHANGED ON PURPOSE (owner, 11 Nov 2026: "no hardcoding on languages ... users of every nation"). A list of
// Romanian and English joining words stood beside the rule below and decided nothing it did not already decide.
// It is gone: one rule, read off punctuation, the same for every language the engine writes.
test("the same phrase is held or ended the same way in every language: no word list exists", () => {
  for (const [unfinished, finished, language] of [
    ["Check the tests and", "Check the tests and.", "en"],
    ["Verifică testele și", "Verifică testele și gata.", "ro"],
    ["Prüf die Tests und", "Prüf die Tests und.", "de"],
    ["Testleri kontrol et ve", "Testleri kontrol et.", "tr"],
    ["تحقق من الاختبارات و", "تحقق من الاختبارات.", "ar"],
    ["检查一下测试，然后", "检查一下测试。", "zh"],
    ["テストを確認して、それから", "テストを確認して。", "ja"],
    ["परीक्षण जाँचो और", "परीक्षण जाँचो।", "hi"],
  ] as const) {
    const held = start()
    speakWithPartial(held, unfinished, language)
    assert.deepEqual(ofKind(held.play(framesFor(600, QUIET, 0.02)), "transcribe"), [], `"${unfinished}" ended at 1 s`)
    assert.equal(ofKind(held.play(framesFor(300, QUIET, 0.02)), "transcribe").length, 1, `"${unfinished}" never ended`)
    const ended = start()
    speakWithPartial(ended, finished, language)
    assert.equal(ofKind(ended.play(framesFor(400, QUIET, 0.02)), "transcribe").length, 1, `"${finished}" is closed: 700 ms`)
    // The language the engine named changes nothing: the phrase alone decides.
    const unnamed = start()
    speakWithPartial(unnamed, unfinished, null)
    assert.deepEqual(ofKind(unnamed.play(framesFor(600, QUIET, 0.02)), "transcribe"), [], `"${unfinished}" with no language named`)
  }
  assert.deepEqual(Object.keys(turnEnd), ["endsWithoutCodevalancheVoiceClosingMark", "isCodevalancheVoiceShortOpeningPartial"])
  for (const word of ["Practic.", "Basically.", "テスト。", "检查。"]) {
    assert.equal(turnEnd.isCodevalancheVoiceShortOpeningPartial(word), true, word)
  }
})

test("a partial with no closing mark waits 1,200 ms in any language", () => {
  for (const [ending, language] of [["My function is", "en"], ["Prüf die Tests und", "de"], ["e poi,", "it"], ["Deci...", "ro"]] as const) {
    const run = start()
    speakWithPartial(run, ending, language)
    assert.deepEqual(ofKind(run.play(framesFor(600, QUIET, 0.02)), "transcribe"), [], `"${ending}" ended at 1 s`)
    assert.equal(ofKind(run.play(framesFor(300, QUIET, 0.02)), "transcribe").length, 1, `"${ending}" never ended`)
  }
})

test("speech after the partial makes it stale: the next pause asks again and the old one is ignored", () => {
  const run = start()
  run.play(framesFor(800, LOUD, 0.9))
  const first = ofKind(run.play(framesFor(400, QUIET, 0.02)), "transcribe-partial")[0]!
  run.play(framesFor(400, LOUD, 0.9))
  // The answer to the first question lands after new words: it says nothing about the new tail.
  run.dispatch({ kind: "partial-transcribed", seq: first.seq, throughFrame: first.frames.length, text: "și", language: "ro" })
  assert.equal(run.state.utterance?.partialText ?? null, null)
  const second = ofKind(run.play(framesFor(400, QUIET, 0.02)), "transcribe-partial")
  assert.equal(second.length, 1)
  assert.equal(ofKind(run.play(framesFor(400, QUIET, 0.02)), "transcribe").length, 1, "no hesitation known: 700 ms")
})

test("finished or not is read off the closing mark", () => {
  assert.equal(endsWithoutCodevalancheVoiceClosingMark("uite, că"), true)
  assert.equal(endsWithoutCodevalancheVoiceClosingMark("so, um"), true)
  assert.equal(endsWithoutCodevalancheVoiceClosingMark("and?"), false)
  assert.equal(endsWithoutCodevalancheVoiceClosingMark("Ce model ești?"), false)
  assert.equal(endsWithoutCodevalancheVoiceClosingMark("and call it a little bit"), true)
  assert.equal(endsWithoutCodevalancheVoiceClosingMark("Wait…"), true)
  assert.equal(endsWithoutCodevalancheVoiceClosingMark(""), false)
})

test("sentence terminals from other scripts give the same pause as a period in the conversation", () => {
  for (const mark of ["։", "።", "፧", "။", "។", "៕", "᙮"]) {
    const run = start()
    speakWithPartial(run, `«✓${mark}»`, null)
    assert.equal(ofKind(run.play(framesFor(300, QUIET, .02)), "transcribe").length, 1, `sentence end ${mark}`)
  }
  for (const mark of [",", "،", "၊", "፣", "៖", ":", ";", "…"]) {
    assert.equal(endsWithoutCodevalancheVoiceClosingMark(`✓${mark}`), true, `continuation ${mark}`)
  }
})

test("spoken quotations keep the same end-of-turn timing as their unquoted words", () => {
  const endedAfterMs = (text: string) => {
    const run = start()
    speakWithPartial(run, text, null)
    for (let pause = 420; pause <= 1_400; pause += 20) {
      if (ofKind(run.play(framesFor(20, QUIET, 0.02)), "transcribe").length) return pause
    }
    throw Error("utterance did not settle")
  }
  for (const [plain, quoted] of [
    ["C’est prêt.", "« C’est prêt.\u00a0»"],
    ["Bereit?", "„Bereit?“"],
    ["いい？", "（「いい？」）"],
    ["はい。", "「はい｡」"],
    ["Done.", "“Done．”"],
    ["نعم؟", "«نعم؟»"],
    ["まだ…", "「まだ…」"],
    ["Wait...", "“Wait...”"],
    ["und dann,", "„und dann,“"],
    ["言いかけ", "「言いかけ」"],
  ] as const) assert.equal(endedAfterMs(quoted), endedAfterMs(plain), quoted)
})

// ---------------------------------------------------------------------------
// Barge-in: duck at 150 ms, stop at 350 ms, recover from a short sound
// ---------------------------------------------------------------------------

function speakingReply(): Run {
  const run = start()
  run.dispatch({ kind: "reply", replyId: "r1", text: "A reply that keeps going for a while.", canSpeak: true })
  run.play(framesFor(250, QUIET))
  run.dispatch({ kind: "playback-started" })
  run.play(framesFor(1_500, ECHO, 0.9))
  assert.equal(run.state.phase, "speaking")
  return run
}

test("150 ms of the person over the reply lowers it; 350 ms stops it", () => {
  const run = speakingReply()
  const duck = run.play(framesFor(160, LOUD, 0.9))
  assert.deepEqual(kinds(duck), ["duck-playback"])
  assert.equal(run.state.ducked, true)
  assert.equal(run.state.phase, "speaking")
  const stop = run.play(framesFor(200, LOUD, 0.9))
  assert.deepEqual(kinds(stop), ["stop-speaking"])
  assert.equal(run.state.phase, "listening")
  assert.equal(run.state.ducked, false)
  // The stopped words are in the clip: pre-roll plus the whole detection window.
  const cut = ofKind(run.play(framesFor(900, QUIET, 0.02)), "transcribe")[0]!
  const spoken = cut.frames.filter(frame => frame.rms >= LOUD / 2).length
  assert.ok(spoken >= 17, `spoken frames in the clip=${spoken} of 18`)
})

test("stage 5: a person who starts talking as the reply's next sentence begins still stops it (the echo guard runs once per reply)", () => {
  const run = speakingReply()
  // The natural voice plays sentence by sentence: a gap, then the next WAV.
  run.dispatch({ kind: "playback-stopped" })
  run.play(framesFor(200, QUIET))
  run.dispatch({ kind: "playback-started" })
  // The person talks from the first frame of the new sentence. A fresh guard
  // used to learn their voice as the speaker's echo, and nothing stopped.
  const heard = run.play(framesFor(400, LOUD, 0.9))
  assert.deepEqual(kinds(heard), ["duck-playback", "stop-speaking"])
  assert.equal(run.state.phase, "listening")
})

test("stage 5: the speech detector's first late frames over the reply do not raise the bar over the person", () => {
  const run = speakingReply()
  // Silero needs a few frames to call a voice speech: loud, not yet "speech".
  assert.deepEqual(kinds(run.play(framesFor(80, LOUD, 0.1))), [])
  const heard = run.play(framesFor(400, LOUD, 0.9))
  assert.deepEqual(kinds(heard), ["duck-playback", "stop-speaking"])
})

test("stage 5: a new reply still opens its own guard, so its first syllable is not a barge-in", () => {
  const run = speakingReply()
  run.dispatch({ kind: "reply", replyId: "r2", text: "A second reply.", canSpeak: true })
  run.dispatch({ kind: "speech-ended" })
  run.play(framesFor(100, QUIET))
  run.dispatch({ kind: "playback-started" })
  assert.deepEqual(kinds(run.play(framesFor(600, ECHO * 5, 0.9))), [])
})

test("stage 5: a person's syllable dips under the bar do not reset the count, so a real sentence stops the reply", () => {
  const run = speakingReply()
  // Words over the reply with 140 ms gaps the speech model still calls speech (measured in the app).
  const effects = []
  for (let i = 0; i < 4; i++) effects.push(...run.play(framesFor(120, LOUD, 0.9)), ...run.play(framesFor(140, ECHO, 0.9)))
  assert.deepEqual(kinds(effects), ["duck-playback", "stop-speaking"])
  assert.equal(run.state.phase, "listening")
})

test("stage 5: a pause longer than 200 ms still resets the count", () => {
  const run = speakingReply()
  assert.deepEqual(kinds(run.play(framesFor(200, LOUD, 0.9))), ["duck-playback"])
  run.play(framesFor(220, ECHO, 0.9))
  assert.deepEqual(kinds(run.play(framesFor(200, LOUD, 0.9))), [])
  assert.equal(run.state.phase, "speaking")
})

test("stage 5: a dip the speech model calls silence resets the count at once", () => {
  const run = speakingReply()
  run.play(framesFor(200, LOUD, 0.9))
  run.play(framesFor(40, QUIET, 0.1))
  assert.deepEqual(kinds(run.play(framesFor(200, LOUD, 0.9))), [])
  assert.equal(run.state.phase, "speaking")
})

test("a short sound over the reply restores the volume and the reply never stops", () => {
  const run = speakingReply()
  assert.deepEqual(kinds(run.play(framesFor(240, LOUD, 0.9))), ["duck-playback"])
  const after = run.play(framesFor(400, ECHO, 0.9))
  assert.deepEqual(kinds(after), ["restore-playback"])
  assert.equal(run.state.phase, "speaking")
  assert.equal(run.state.speaking?.replyId, "r1")
})

test("loud frames the speech model calls non-speech never duck the reply", () => {
  const run = speakingReply()
  assert.deepEqual(run.play(framesFor(1_000, LOUD, 0.1)), [])
  assert.equal(run.state.phase, "speaking")
})

// ---------------------------------------------------------------------------
// The acknowledgement
// ---------------------------------------------------------------------------

const ACK = { acknowledgeTurns: true } as const

test("the turn's end asks for an acknowledgement, and the words go out once it has sounded", () => {
  const run = start(ACK)
  run.play(framesFor(1_000, LOUD, 0.9))
  const ended = run.play(framesFor(800, QUIET, 0.02))
  assert.deepEqual(kinds(ended).filter(kind => kind !== "transcribe-partial"), ["transcribe", "acknowledge"])
  assert.deepEqual(ofKind(ended, "acknowledge")[0], { kind: "acknowledge", runActive: false })
  run.dispatch({ kind: "cue-started" })
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Ce face package.json?" }), [], "held while the cue sounds")
  assert.deepEqual(run.dispatch({ kind: "cue-ended" }), [{ kind: "send", text: "Ce face package.json?" }])
  assert.equal(run.state.phase, "thinking")
  assert.equal(run.state.awaitingRun, true)
})

test("a cue that will not play releases the words at once", () => {
  const run = start(ACK)
  run.play(framesFor(1_000, LOUD, 0.9))
  run.play(framesFor(800, QUIET, 0.02))
  run.dispatch({ kind: "cue-ended" })
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Rulează testele." }), [{ kind: "send", text: "Rulează testele." }])
})

test("a final transcript keeps its original submission through an acknowledgement hold", () => {
  const run = start(ACK)
  const submission = { turn: 7, submissionToken: "seventh-turn" }
  run.play(framesFor(1_000, LOUD, 0.9)); run.play(framesFor(800, QUIET, 0.02))
  run.dispatch({ kind: "cue-started" })
  run.dispatch({ kind: "transcribed", text: "Read the file.", submission })
  const [sent] = ofKind(run.dispatch({ kind: "cue-ended" }), "send")
  assert.equal(sent?.submission, submission, "routing uses the same object as the early acknowledgement")
})

test("the acknowledgement's own echo never opens a turn", () => {
  for (const echo of [0.006, 0.02, 0.05, 0.1]) {
    const run = start(ACK)
    run.play(framesFor(1_000, LOUD, 0.9))
    run.play(framesFor(800, QUIET, 0.02))
    run.dispatch({ kind: "cue-started" })
    // The speech model hears the cue as speech: it is speech.
    assert.deepEqual(run.play(framesFor(900, echo, 0.9)), [], `echo=${echo}`)
    assert.equal(run.state.utterance, null)
    // 900 ms into the cue, past the 400 ms hold: the words go out at once.
    assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Ce face package.json?" }), [{ kind: "send", text: "Ce face package.json?" }], `echo=${echo}`)
    assert.deepEqual(run.dispatch({ kind: "cue-ended" }), [])
  }
})

test("the words wait at most 400 ms under the acknowledgement, and longer only while the person is talking", () => {
  const run = start(ACK)
  run.play(framesFor(1_000, LOUD, 0.9))
  run.play(framesFor(800, QUIET, 0.02))
  run.dispatch({ kind: "cue-started" })
  run.play(framesFor(100, ECHO, 0.9))
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Rulează testele." }), [], "held while the person may go on")
  assert.deepEqual(run.play(framesFor(260, ECHO, 0.9)), [])
  // Nobody talked: sent while the acknowledgement is still sounding.
  assert.deepEqual(run.play(framesFor(60, ECHO, 0.9)), [{ kind: "send", text: "Rulează testele." }])
  assert.equal(run.state.cue, "playing")

  const talking = start(ACK)
  talking.play(framesFor(1_000, LOUD, 0.9))
  talking.play(framesFor(800, QUIET, 0.02))
  talking.dispatch({ kind: "cue-started" })
  talking.play(framesFor(100, ECHO, 0.9))
  talking.dispatch({ kind: "transcribed", text: "Vreau să verifici" })
  talking.play(framesFor(240, ECHO, 0.9))
  // The person starts again at 340 ms; the hold point passes mid-onset.
  const onset = talking.play(framesFor(100, Math.sqrt(ECHO * ECHO + LOUD * LOUD), 0.9))
  assert.deepEqual(ofKind(onset, "send"), [], "never sent while an onset is building")
})

test("the person continues 300 ms after the turn ended, during the acknowledgement: it stops, and both parts go out as one message", () => {
  const run = start(ACK)
  run.play(framesFor(1_000, LOUD, 0.9))
  run.play(framesFor(800, QUIET, 0.02))
  run.dispatch({ kind: "cue-started" })
  run.play(framesFor(300, ECHO, 0.9))
  const over = run.play(framesFor(600, Math.sqrt(ECHO * ECHO + LOUD * LOUD), 0.9))
  assert.deepEqual(kinds(over).filter(kind => kind === "stop-cue"), ["stop-cue"], "the cue is silenced")
  assert.equal(run.state.cue, "none")
  assert.equal(run.state.joining, true)
  assert.equal(run.state.phase, "listening")
  // The first part's transcript is held, not sent.
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Vreau să verifici" }), [])
  const second = run.play(framesFor(900, QUIET, 0.02))
  const cut = ofKind(second, "transcribe")
  assert.equal(cut.length, 1)
  // The continuation's opening is in its clip (pre-roll covers the detection).
  assert.ok(cut[0]!.frames.filter(frame => frame.rms >= LOUD / 2).length >= 28)
  run.dispatch({ kind: "cue-ended" })
  const sent = run.dispatch({ kind: "transcribed", text: "testele din proiect." })
  assert.deepEqual(sent, [{ kind: "send", text: "Vreau să verifici testele din proiect." }])
})

test("talking again before the acknowledgement sounded also joins the turn", () => {
  const run = start(ACK)
  run.play(framesFor(1_000, LOUD, 0.9))
  run.play(framesFor(800, QUIET, 0.02))
  const over = run.play(framesFor(500, LOUD, 0.9))
  assert.ok(kinds(over).includes("stop-cue"))
  assert.equal(run.state.joining, true)
  run.dispatch({ kind: "transcribed", text: "Fă commit" })
  run.play(framesFor(900, QUIET, 0.02))
  run.dispatch({ kind: "cue-ended" })
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "și push." }), [{ kind: "send", text: "Fă commit și push." }])
})

test("a continuation that turns out to be a cough releases the first part alone", () => {
  const run = start({ ...ACK, minSpeechMs: 400 })
  run.play(framesFor(1_000, LOUD, 0.9))
  run.play(framesFor(800, QUIET, 0.02))
  run.dispatch({ kind: "cue-started" })
  // After the cue's short echo-learning window (`cueGuardMs`).
  run.play(framesFor(120, ECHO, 0.9))
  run.play(framesFor(320, LOUD, 0.9))
  assert.equal(run.state.joining, true)
  run.dispatch({ kind: "transcribed", text: "Ce face package.json?" })
  const refused = run.play(framesFor(900, QUIET, 0.02))
  assert.deepEqual(ofKind(refused, "send"), [{ kind: "send", text: "Ce face package.json?" }])
  assert.equal(run.state.joining, false)
})

test("words spoken while the agent works are acknowledged as such", () => {
  const run = start(ACK, true)
  assert.equal(run.state.phase, "thinking")
  run.play(framesFor(1_000, LOUD, 0.9))
  const ended = run.play(framesFor(800, QUIET, 0.02))
  assert.deepEqual(ofKind(ended, "acknowledge"), [{ kind: "acknowledge", runActive: true }])
  run.dispatch({ kind: "cue-ended" })
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Și rulează lint." }), [{ kind: "send", text: "Și rulează lint." }])
})

test("a reply arriving during the acknowledgement takes over from it", () => {
  const run = start(ACK)
  run.play(framesFor(1_000, LOUD, 0.9))
  run.play(framesFor(800, QUIET, 0.02))
  run.dispatch({ kind: "cue-started" })
  run.dispatch({ kind: "transcribed", text: "Salut" })
  // The earlier reply finished right now; speaking it ends the cue and the
  // held words still go out.
  const effects = run.dispatch({ kind: "reply", replyId: "r0", text: "Bună!", canSpeak: true })
  assert.deepEqual(kinds(effects), ["speak", "send"])
  assert.equal(run.state.cue, "none")
})
