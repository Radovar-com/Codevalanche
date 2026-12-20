import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_VOICE_FRAME_MS,
  CODEVALANCHE_VOICE_FRAME_SAMPLES,
  encodeCodevalancheVoicePcm16,
  measureCodevalancheVoicePeak,
  measureCodevalancheVoiceRms,
  type CodevalancheVoiceFrame,
} from "../../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
  CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
  CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS,
  CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS,
  clampCodevalancheVoiceTurnEndSilenceMs,
  isCodevalancheVoiceLoneFragment,
  reduceCodevalancheVoiceConversation,
  type CodevalancheVoiceConversationEffect,
  type CodevalancheVoiceConversationEvent,
  type CodevalancheVoiceConversationOptions,
  type CodevalancheVoiceConversationState,
} from "../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"

/**
 * The turn-taking machine behind voice mode, driven without a microphone.
 *
 * Time only advances by frames arriving (20 ms each), so a whole spoken
 * exchange — calibration, a sentence, a pause, the reply, an interruption —
 * plays in a millisecond and every branch is reachable on purpose rather than
 * by clicking.
 */

const QUIET = 0.001
const LOUD = 0.3
/**
 * What the ASSISTANT's own voice measures at the microphone while it speaks.
 *
 * Not silence, and that is the whole point: the shell speaks through the OS
 * speech stack, which the page's echo canceller has no reference signal for, so
 * the reply is genuinely audible to the capture. 0.02 is well above the
 * detector's absolute speech floor (0.005) and far below a person talking into
 * the same microphone (LOUD), which is exactly the gap barge-in has to resolve.
 */
const ECHO = 0.02

function frameAt(amplitude: number): CodevalancheVoiceFrame {
  const floats = new Float32Array(CODEVALANCHE_VOICE_FRAME_SAMPLES).fill(amplitude)
  return {
    samples: encodeCodevalancheVoicePcm16(floats),
    rms: measureCodevalancheVoiceRms(floats),
    peak: measureCodevalancheVoicePeak(floats),
  }
}

function framesFor(ms: number, amplitude: number): CodevalancheVoiceFrame[] {
  const count = Math.round(ms / CODEVALANCHE_VOICE_FRAME_MS)
  return Array.from({ length: count }, () => frameAt(amplitude))
}

type Run = {
  state: CodevalancheVoiceConversationState
  effects: CodevalancheVoiceConversationEffect[]
  dispatch(event: CodevalancheVoiceConversationEvent): CodevalancheVoiceConversationEffect[]
  play(frames: readonly CodevalancheVoiceFrame[]): CodevalancheVoiceConversationEffect[]
}

function start(
  options: Partial<CodevalancheVoiceConversationOptions> = {},
  enable: { runActive?: boolean; knownReplyIds?: readonly string[] } = {},
): Run {
  const resolved = { ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS, ...options }
  const run: Run = {
    state: CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
    effects: [],
    dispatch(event) {
      const step = reduceCodevalancheVoiceConversation(run.state, event, resolved)
      run.state = step.state
      run.effects.push(...step.effects)
      return [...step.effects]
    },
    play(frames) {
      const produced: CodevalancheVoiceConversationEffect[] = []
      for (const frame of frames) produced.push(...run.dispatch({ kind: "frame", frame }))
      return produced
    },
  }
  run.dispatch({
    kind: "enable",
    runActive: enable.runActive ?? false,
    knownReplyIds: enable.knownReplyIds ?? [],
  })
  return run
}

/** ~300 ms of room noise: enough to calibrate the detector and settle it. */
function settle(run: Run) {
  run.play(framesFor(300, QUIET))
}

function transcribeEffects(effects: readonly CodevalancheVoiceConversationEffect[]) {
  return effects.filter((effect): effect is Extract<CodevalancheVoiceConversationEffect, { kind: "transcribe" }> =>
    effect.kind === "transcribe",
  )
}

// ---------------------------------------------------------------------------
// The loop: listen -> transcribe -> send -> think -> speak -> listen
// ---------------------------------------------------------------------------

test("enabling starts listening, and silence alone never produces work", () => {
  const run = start()
  assert.equal(run.state.phase, "listening")
  const effects = run.play(framesFor(5_000, QUIET))
  assert.deepEqual(effects, [])
  assert.equal(run.state.phase, "listening")
})

test("an utterance is cut only after the configured pause, and carries the pre-roll", () => {
  const run = start({ turnEndSilenceMs: 900 })
  settle(run)
  run.play(framesFor(1_000, LOUD))
  // 800 ms of quiet is less than the pause: still one open utterance. (The
  // pause asks for a partial transcript; nothing is cut.)
  assert.deepEqual(transcribeEffects(run.play(framesFor(800, QUIET))), [])
  assert.equal(run.state.phase, "listening")
  const effects = run.play(framesFor(200, QUIET))
  const cuts = transcribeEffects(effects)
  assert.equal(cuts.length, 1, "exactly one cut once the pause elapses")
  assert.equal(run.state.phase, "transcribing")
  // 1 s of speech = 50 frames, plus the pre-roll before the gate opened, plus
  // the release tail. What must never happen is a clip of only the loud frames:
  // that is the "ood morning" defect.
  assert.ok(cuts[0]!.frames.length > 50, `frames=${cuts[0]!.frames.length}`)
  // The tail is bounded: the whole 900 ms pause is not shipped to the engine.
  assert.ok(cuts[0]!.frames.length < 50 + 25 + 45, `frames=${cuts[0]!.frames.length}`)
})

test("a pause shorter than the setting joins two phrases into one utterance (no half sentences)", () => {
  const run = start({ turnEndSilenceMs: 1_200 })
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(900, QUIET))
  run.play(framesFor(600, LOUD))
  assert.equal(run.state.phase, "listening", "the first pause was too short to end the turn")
  const effects = run.play(framesFor(1_300, QUIET))
  const cuts = transcribeEffects(effects)
  assert.equal(cuts.length, 1)
  // Both phrases and the gap between them: 30 + 45 + 30 frames, plus pre-roll and tail.
  assert.ok(cuts[0]!.frames.length >= 105, `frames=${cuts[0]!.frames.length}`)
})

test("the pause is a setting: a longer pause waits longer", () => {
  const quick = start({ turnEndSilenceMs: 700 })
  settle(quick)
  quick.play(framesFor(500, LOUD))
  assert.equal(transcribeEffects(quick.play(framesFor(720, QUIET))).length, 1)

  const patient = start({ turnEndSilenceMs: 1_800 })
  settle(patient)
  patient.play(framesFor(500, LOUD))
  assert.equal(transcribeEffects(patient.play(framesFor(720, QUIET))).length, 0)
  assert.equal(transcribeEffects(patient.play(framesFor(1_100, QUIET))).length, 1)
})

test("matching quiet Silero batches count room sound from the capture clock and retain the spoken tail", () => {
  const run = start({ turnEndSilenceMs: 700, acknowledgeTurns: true })
  const withScore = (ms: number, level: number, probability: number) =>
    framesFor(ms, level).map(frame => ({ ...frame, speechProbability: probability }))
  settle(run)
  const speech = withScore(700, LOUD, .98)
  run.play(speech)
  const lastSpeech = speech.at(-1)!
  const firstQuiet = withScore(80, .004, .98)
  const nextQuiet = withScore(80, .004, .01)
  for (const batch of [firstQuiet, nextQuiet]) {
    run.play(batch)
    run.dispatch({ kind: "analyzed-frames", samples: batch.map(frame => frame.samples), probability: .01 })
  }
  assert.deepEqual(transcribeEffects(run.play(withScore(520, .004, .01))), [])
  const end = run.play(withScore(20, .004, .01))
  const [cut] = transcribeEffects(end)
  assert.ok(cut?.frames.includes(lastSpeech), "the entire last spoken frame must reach Whisper")
  assert.equal(end.filter(event => event.kind === "acknowledge").length, 1)
})

test("late quiet Silero results cannot shorten a later spoken phrase", () => {
  const run = start({ turnEndSilenceMs: 700, acknowledgeTurns: true })
  const withScore = (ms: number, level: number, probability: number) =>
    framesFor(ms, level).map(frame => ({ ...frame, speechProbability: probability }))
  settle(run)
  run.play(withScore(700, LOUD, .98))
  const first = withScore(80, .004, .98)
  const second = withScore(80, .004, .01)
  run.play([...first, ...second])
  const continuation = withScore(300, LOUD, .99)
  run.play(continuation)
  for (const batch of [first, second]) {
    run.dispatch({ kind: "analyzed-frames", samples: batch.map(frame => frame.samples), probability: .01 })
  }
  assert.equal(run.state.activity.silenceFramesSinceSpeech, 0)
  assert.deepEqual(transcribeEffects(run.play(withScore(680, .004, .01))), [])
  assert.ok(transcribeEffects(run.play(withScore(20, .004, .01)))[0]?.frames.includes(continuation.at(-1)!))
})

test("a fresh acoustic onset after a 600 ms pause keeps both phrases together while the last Silero batch still says silence", () => {
  const run = start({ acknowledgeTurns: true })
  const neuralFrames = (ms: number, level: number, probability: number) =>
    framesFor(ms, level).map(frame => ({ ...frame, speechProbability: probability }))
  settle(run)
  run.play(neuralFrames(700, LOUD, .98))
  const pause = run.play(neuralFrames(600, .0002, .01)).find(event => event.kind === "transcribe-partial")
  assert.ok(pause?.kind === "transcribe-partial")
  run.dispatch({kind:"partial-transcribed",seq:pause.seq,throughFrame:pause.frames.length,text:"Is that all?",pause:true})
  const sequence = run.state.utterance?.seq
  const startOfContinuation = neuralFrames(120,.009,.01)
  const boundary = run.play(startOfContinuation)
  assert.equal(boundary.some(e => e.kind === "acknowledge" || e.kind === "transcribe" || e.kind === "send"), false)
  assert.equal(run.state.utterance?.seq, sequence)
  assert.equal(run.state.utterance?.partialText, null)
  run.play(neuralFrames(380,.06,.95))
  const end = run.play(neuralFrames(1_300, .0002, .01))
  const [final] = transcribeEffects(end)
  assert.ok(final?.frames.includes(startOfContinuation[0]!))
  assert.notEqual(final.fromPartial?.text,"Is that all?")
  assert.equal(end.filter(e=>e.kind==="acknowledge").length,1)
})

test("a sharp return followed by a much softer syllable survives late speech detection", () => {
  const neural = (ms: number, level: number, speechProbability: number) =>
    framesFor(ms, level).map(frame => ({ ...frame, speechProbability }))
  const run = start({ acknowledgeTurns: true })
  settle(run)
  run.play(neural(700, LOUD, .98))
  run.play(neural(580, .0002, .01))
  const burst = [0.0251, 0.0372, 0.019].flatMap(level => neural(20, level, .01))
  const soft = Array.from({length: 42}, (_, i) => neural(20, i > 30 ? .014 : (i%2 ? .0061 : .0074), .01)[0]!)
  const boundary = run.play([...burst, ...soft])
  assert.equal(boundary.some(e => e.kind === "transcribe" || e.kind === "acknowledge"), false)
  const rest = neural(500, .055, .96)
  run.play(rest)
  const [final] = transcribeEffects(run.play(neural(1300, .0002, .01)))
  assert.ok(final?.frames.includes(burst[0]!) && final.frames.includes(rest.at(-1)!))
})

test("a sustained return survives two delayed neural batches without extending a quiet room or waiting forever on fan noise", () => {
  const neural = (ms: number, level: number, speechProbability: number) =>
    framesFor(ms, level).map(frame => ({ ...frame, speechProbability }))
  for (const sound of ["return", "quiet", "fan"]) {
    const run = start({ acknowledgeTurns: true })
    settle(run)
    run.play(neural(700, LOUD, .98))
    run.play(neural(560, .0002, .01))
    const next = neural(240, sound === "quiet" ? .0002 : .009, .01)
    const boundary = run.play(next)
    if (sound === "quiet") {
      assert.equal(transcribeEffects(boundary).length, 1)
      continue
    }
    assert.equal(boundary.some(e => e.kind === "transcribe" || e.kind === "acknowledge"), false)
    if (sound === "fan") {
      assert.equal(transcribeEffects(run.play(neural(160, .009, .01))).length, 1)
      continue
    }
    const rest = neural(500, .055, .96)
    run.play(rest)
    const [final] = transcribeEffects(run.play(neural(1300, .0002, .01)))
    assert.ok(final?.frames.includes(next[0]!) && final.frames.includes(rest.at(-1)!))
  }
})

test("an early full pause decode can become final once, keeping the configured endpoint clock", () => {
  const opts = { ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS, acknowledgeTurns: true }
  let state = CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE
  const dispatch = (event: CodevalancheVoiceConversationEvent, earlyPause = false) => {
    const step = reduceCodevalancheVoiceConversation(state, event, { ...opts, earlyPause })
    state = step.state
    return step.effects
  }
  dispatch({kind:"enable",runActive:false,knownReplyIds:[]})
  for (const frame of [...framesFor(300, QUIET), ...framesFor(900, LOUD), ...framesFor(80, .0001)]) dispatch({kind:"frame",frame})
  const [look] = dispatch({kind:"frame",frame:frameAt(.0001)},true)
  assert.ok(look?.kind === "transcribe-partial" && look.pause && look.early)
  dispatch({kind:"partial-transcribed",seq:look.seq,throughFrame:look.frames.length,text:"The complete sentence",pause:true,policyAfterQuietMs:740})
  const effects = framesFor(600,.0001).flatMap(frame=>dispatch({kind:"frame",frame}))
  assert.equal(effects.filter(effect=>effect.kind==="transcribe-partial").length,0)
  const [final]=transcribeEffects(effects)
  assert.equal(final?.fromPartial?.text,"The complete sentence")
})

test("a short unpunctuated early decode cannot replace the ordinary pause that would decide whether to hesitate", () => {
  for (const [ordinaryText, expectedEndMs] of [["It is complete.", 700], ["It is unfinished", 1200]] as const) {
    let state = CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE
    const dispatch = (event: CodevalancheVoiceConversationEvent, earlyPause = false) => {
      const step = reduceCodevalancheVoiceConversation(state, event, {
        ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS, earlyPause, canRecheckPause: true,
      })
      state = step.state
      return step.effects
    }
    dispatch({ kind: "enable", runActive: false, knownReplyIds: [] })
    for (const frame of [...framesFor(300, QUIET), ...framesFor(900, LOUD), ...framesFor(100, .0001)]) dispatch({kind:"frame", frame})
    const [early] = dispatch({ kind: "frame", frame: frameAt(.0001) }, true)
    assert.ok(early?.kind === "transcribe-partial" && early.early)
    assert.equal(early.recheck, undefined)
    for (const frame of framesFor(260, .0001)) dispatch({ kind: "frame", frame })
    dispatch({ kind:"partial-transcribed", seq:early.seq, throughFrame:early.frames.length, text:"It is complete", pause:true, policyAfterQuietMs:600 })
    const [ordinary] = dispatch({ kind:"frame", frame:frameAt(.0001) })
    assert.ok(ordinary?.kind === "transcribe-partial" && ordinary.pause && !ordinary.early, "the ordinary full decode uses the extra microphone samples")
    assert.equal(ordinary.recheck, true, "only the rereading of this same quiet phrase carries its previous language evidence")
    assert.equal(ordinary.frames.length - early.frames.length, 9, "ordinary audio ends at 300 ms of quiet even when the first decode returns at 380 ms")
    for (const frame of framesFor(220, .0001)) assert.equal(dispatch({ kind:"frame", frame }).length, 0)
    dispatch({ kind:"partial-transcribed", seq:ordinary.seq, throughFrame:ordinary.frames.length, text:ordinaryText, pause:true })
    const elapsed = state.activity.silenceFramesSinceSpeech * 20
    for (const frame of framesFor(expectedEndMs - elapsed - 20, .0001)) assert.equal(dispatch({kind:"frame",frame}).length, 0)
    const [final] = transcribeEffects(dispatch({ kind:"frame", frame:frameAt(.0001) }))
    assert.equal(final?.fromPartial?.text, ordinaryText)
  }
})

test("rechecking punctuation keeps a quiet 600 ms continuation before Silero confirms its attack", () => {
  let state = CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE
  const dispatch = (event: CodevalancheVoiceConversationEvent, earlyPause = false) => {
    const step = reduceCodevalancheVoiceConversation(state, event, {
      ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS, canRecheckPause: true, earlyPause,
    })
    state = step.state
    return step.effects
  }
  const pump = (ms: number, level: number, score: number) => framesFor(ms, level)
    .flatMap(frame => dispatch({ kind:"frame", frame:{...frame,speechProbability:score} }))
  dispatch({kind:"enable",runActive:false,knownReplyIds:[]})
  pump(300, .00001, .01)
  pump(900, .12, .97)
  pump(100, .00001, .01)
  const [early] = dispatch({kind:"frame", frame:{...frameAt(.00001),speechProbability:.01}}, true)
  assert.ok(early?.kind === "transcribe-partial" && early.early)
  pump(260, .00001, .01)
  dispatch({kind:"partial-transcribed", seq:early.seq, throughFrame:early.frames.length, text:"What I said", pause:true, policyAfterQuietMs:600})
  const [ordinary] = pump(20, .00001, .01)
  assert.ok(ordinary?.kind === "transcribe-partial" && !ordinary.early)
  pump(200, .00001, .01)
  const returning = pump(120, .0005, .01)
  assert.equal(transcribeEffects(returning).length, 0, "the first word of a quiet continuation still belongs to this turn")
  dispatch({kind:"partial-transcribed", seq:ordinary.seq, throughFrame:ordinary.frames.length, text:"What I said.", pause:true})
  pump(220, .1, .95)
  assert.equal(state.utterance?.seq, early.seq)
  assert.notEqual(state.utterance?.partialText, "What I said.")
})

test("a pending recheck preserves an observed unfinished phrase across the ordinary 700 ms boundary", () => {
  const run = start({canRecheckPause:true,acknowledgeTurns:true})
  settle(run)
  run.play(framesFor(900, LOUD))
  const look = reduceCodevalancheVoiceConversation(run.state,{kind:"frame",frame:frameAt(.00001)},
    {...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,earlyPause:true,canRecheckPause:true,acknowledgeTurns:true})
  run.state = look.state
  const [early] = look.effects
  assert.ok(early?.kind === "transcribe-partial" && early.early)
  run.play(framesFor(500,.00001))
  run.dispatch({kind:"partial-transcribed",seq:early.seq,throughFrame:early.frames.length,text:"Depending on how acidic",pause:true,policyAfterQuietMs:600})
  const [ordinary] = run.play(framesFor(20,.00001))
  assert.ok(ordinary?.kind === "transcribe-partial" && !ordinary.early)
  const waiting = run.play(framesFor(260,.00001))
  assert.equal(waiting.some(effect => effect.kind === "acknowledge" || effect.kind === "transcribe"),false,
    "the earlier unfinished sentence still protects the user's turn while its normal reading is running")
  run.dispatch({kind:"partial-transcribed",seq:ordinary.seq,throughFrame:ordinary.frames.length,text:"The full sentence.",pause:true})
  const [final] = transcribeEffects(run.play(framesFor(20,.00001)))
  assert.equal(final?.fromPartial?.text,"The full sentence.")
})

test("new raw energy disqualifies an early full transcription before a delayed Silero onset", () => {
  const opts = { ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS, acknowledgeTurns:true }
  let state = CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE
  const dispatch = (event: CodevalancheVoiceConversationEvent, earlyPause = false) => {
    const step=reduceCodevalancheVoiceConversation(state,event,{...opts,earlyPause})
    state=step.state
    return step.effects
  }
  dispatch({kind:"enable",runActive:false,knownReplyIds:[]})
  for(const frame of [...framesFor(300,QUIET),...framesFor(800,LOUD),...framesFor(100,.00001)])dispatch({kind:"frame",frame})
  const [look]=dispatch({kind:"frame",frame:frameAt(.00001)},true)
  assert.ok(look?.kind==="transcribe-partial" && look.early)
  for(const frame of framesFor(540,.00001))dispatch({kind:"frame",frame})
  dispatch({kind:"frame",frame:{...frameAt(.0005),speechProbability:.01}})
  dispatch({kind:"partial-transcribed",seq:look.seq,throughFrame:look.frames.length,text:"A false complete sentence.",pause:true})
  assert.notEqual(state.utterance?.partialText,"A false complete sentence.")
  const soft = framesFor(80,.0005).map(frame=>({...frame,speechProbability:.01}))
  const premature = soft.flatMap(frame=>dispatch({kind:"frame",frame}))
  assert.equal(premature.some(effect=>effect.kind==="acknowledge" || effect.kind==="transcribe"), false)
  for(const frame of framesFor(400,.04))dispatch({kind:"frame",frame:{...frame,speechProbability:.95}})
  const end=framesFor(1300,.00001).flatMap(frame=>dispatch({kind:"frame",frame:{...frame,speechProbability:.01}}))
  assert.ok(transcribeEffects(end)[0]?.frames.includes(soft[0]!))
})

test("a cough is not a turn: speech shorter than the minimum is dropped without transcribing", () => {
  const run = start({ minSpeechMs: 300, turnEndSilenceMs: 700 })
  settle(run)
  run.play(framesFor(100, LOUD))
  const effects = run.play(framesFor(1_000, QUIET))
  assert.deepEqual(effects, [])
  assert.equal(run.state.phase, "listening")
  assert.equal(run.state.lastRefusal, "too-short")
  assert.equal(run.state.utterance, null)
})

test("an utterance that never pauses is cut at the maximum length", () => {
  const run = start({ maxUtteranceMs: 3_000 })
  settle(run)
  const effects = run.play(framesFor(3_200, LOUD))
  assert.equal(transcribeEffects(effects).length, 1)
  assert.equal(run.state.pendingTranscriptions, 1)
  assert.ok(run.state.utterance, "continuous speech after the cut opens the next utterance")
})

test("transcription is serial and new speech needs calibration and a complete pause", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  assert.equal(run.state.phase, "transcribing")
  // Stage 3: two seconds of speech asks for a live partial, never a final transcript.
  assert.deepEqual(transcribeEffects(run.play(framesFor(2_000, LOUD))), [])
  run.dispatch({ kind: "transcribed", text: "make the tests pass" })
  assert.equal(run.state.phase, "listening")
  assert.ok(run.state.utterance, "ASR completion must preserve the next sentence already being spoken")
  assert.equal(transcribeEffects(run.play(framesFor(1_000, QUIET))).length, 1)
})

test("the decoder backlog is bounded to three complete utterances and resumes after a result", () => {
  const run = start(); settle(run)
  for (let index = 0; index < 3; index++) {
    run.play(framesFor(600, LOUD)); run.play(framesFor(1000, QUIET))
  }
  assert.equal(run.state.pendingTranscriptions, 3)
  assert.equal(run.state.utterance, null)
  assert.deepEqual(run.play([...framesFor(600, LOUD), ...framesFor(1000, QUIET)]), [])
  run.dispatch({ kind: "transcribed", text: "First sentence" })
  assert.equal(run.state.pendingTranscriptions, 2)
  run.play(framesFor(600, LOUD))
  assert.ok(run.state.utterance)
})

test("a transcript is sent once, and an empty transcript goes back to listening", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  const sent = run.dispatch({ kind: "transcribed", text: "  make the tests pass \n" })
  assert.deepEqual(sent, [{ kind: "send", text: "make the tests pass" }])
  assert.equal(run.state.phase, "thinking")
  assert.equal(run.state.awaitingRun, true)

  const again = start()
  settle(again)
  again.play(framesFor(600, LOUD))
  again.play(framesFor(1_000, QUIET))
  assert.deepEqual(again.dispatch({ kind: "transcribed", text: "   " }), [])
  assert.equal(again.state.phase, "listening")
  assert.equal(again.state.lastRefusal, "empty-transcript")
})

test("a failed transcription is a visible refusal that resumes listening", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  assert.deepEqual(run.dispatch({ kind: "transcription-failed" }), [])
  assert.equal(run.state.phase, "listening")
  assert.equal(run.state.lastRefusal, "transcription-failed")
})

test("the reply is spoken once the agent answers, then listening resumes", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  run.dispatch({ kind: "transcribed", text: "hello" })
  run.dispatch({ kind: "run-started" })
  assert.equal(run.state.runActive, true)
  assert.equal(run.state.awaitingRun, false)
  run.dispatch({ kind: "run-ended" })
  assert.equal(run.state.phase, "thinking", "the run ended, the reply has not landed yet")
  const spoken = run.dispatch({ kind: "reply", replyId: "r1", text: "Hi there.", canSpeak: true })
  assert.deepEqual(spoken, [{ kind: "speak", replyId: "r1", text: "Hi there.", resume: false }])
  assert.equal(run.state.phase, "speaking")
  assert.deepEqual(run.dispatch({ kind: "speech-ended" }), [])
  assert.equal(run.state.phase, "listening")
})

test("a reply is spoken at most once, and replies known at enable time are never spoken", () => {
  const run = start({}, { knownReplyIds: ["old"] })
  run.dispatch({ kind: "transcribed", text: "x" })
  assert.deepEqual(run.dispatch({ kind: "reply", replyId: "old", text: "yesterday's answer", canSpeak: true }), [])
  assert.equal(run.state.phase, "listening", "an old reply does not even count as the answer")

  const fresh = start()
  settle(fresh)
  fresh.play(framesFor(600, LOUD))
  fresh.play(framesFor(1_000, QUIET))
  fresh.dispatch({ kind: "transcribed", text: "hello" })
  fresh.dispatch({ kind: "reply", replyId: "r1", text: "Hi.", canSpeak: true })
  assert.equal(fresh.state.phase, "speaking")
  // The surface re-derives the newest reply on every render; dispatching it
  // again must not restart speech.
  assert.deepEqual(fresh.dispatch({ kind: "reply", replyId: "r1", text: "Hi.", canSpeak: true }), [])
})

test("without a speech voice the reply stays on screen and listening resumes (honest degradation)", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  run.dispatch({ kind: "transcribed", text: "hello" })
  run.dispatch({ kind: "run-started" })
  run.dispatch({ kind: "run-ended" })
  assert.deepEqual(run.dispatch({ kind: "reply", replyId: "r1", text: "Hi.", canSpeak: false }), [])
  assert.equal(run.state.phase, "listening")
})

test("a reply that lands while the agent is still running is spoken, and thinking resumes after it", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  run.dispatch({ kind: "transcribed", text: "hello" })
  run.dispatch({ kind: "run-started" })
  run.dispatch({ kind: "reply", replyId: "r1", text: "Working on it.", canSpeak: true })
  assert.equal(run.state.phase, "speaking")
  run.dispatch({ kind: "speech-ended" })
  assert.equal(run.state.phase, "thinking", "the run is still live, so the loop waits for it")
  run.dispatch({ kind: "run-ended" })
  run.dispatch({ kind: "reply", replyId: "r2", text: "Done.", canSpeak: true })
  assert.equal(run.state.phase, "speaking")
})

test("a second reply arriving mid-speech is queued and spoken next, not dropped", () => {
  const run = start()
  run.dispatch({ kind: "run-started" })
  run.dispatch({ kind: "reply", replyId: "r1", text: "First.", canSpeak: true })
  assert.deepEqual(run.dispatch({ kind: "reply", replyId: "r2", text: "Second.", canSpeak: true }), [])
  assert.equal(run.state.phase, "speaking")
  const next = run.dispatch({ kind: "speech-ended" })
  assert.deepEqual(next, [{ kind: "speak", replyId: "r2", text: "Second.", resume: false }])
  assert.equal(run.state.phase, "speaking")
})

test("the run-never-started and reply timeouts return the loop to listening", () => {
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  run.dispatch({ kind: "transcribed", text: "hello" })
  assert.equal(run.state.phase, "thinking")
  // A timeout while the run is genuinely live is ignored: the machine trusts
  // the run signal over a timer.
  run.dispatch({ kind: "run-started" })
  assert.deepEqual(run.dispatch({ kind: "reply-timeout" }), [])
  assert.equal(run.state.phase, "thinking")
  run.dispatch({ kind: "run-ended" })
  run.dispatch({ kind: "reply-timeout" })
  assert.equal(run.state.phase, "listening")
})

test("voice captures follow-ups while a run is active and preserves speech when a run starts", () => {
  const busy = start({}, { runActive: true })
  assert.equal(busy.state.phase, "thinking")
  settle(busy)
  busy.play(framesFor(600, LOUD))
  const effects = busy.play(framesFor(1_000, QUIET))
  assert.equal(effects.filter(effect => effect.kind === "transcribe").length, 1)
  assert.deepEqual(busy.dispatch({ kind: "transcribed", text: "Keep working and check the error" }), [{ kind: "send", text: "Keep working and check the error" }])

  const run = start()
  settle(run)
  run.play(framesFor(300, LOUD))
  const utterance = run.state.utterance
  run.dispatch({ kind: "run-started" })
  assert.equal(run.state.phase, "listening")
  assert.equal(run.state.utterance, utterance, "starting a run must not discard what the user is saying")
  run.play(framesFor(400, LOUD))
  run.play(framesFor(1_000, QUIET))
  run.dispatch({ kind: "run-started" })
  assert.equal(run.state.phase, "transcribing", "run signals cannot discard in-flight transcription")
})

test("a reply while the user is mid-sentence is settled silently rather than spoken over them", () => {
  const run = start()
  settle(run)
  run.play(framesFor(400, LOUD))
  assert.notEqual(run.state.utterance, null)
  assert.deepEqual(run.dispatch({ kind: "reply", replyId: "late", text: "Late answer.", canSpeak: true }), [])
  assert.equal(run.state.phase, "listening")
  assert.ok(run.state.settledReplyIds.includes("late"))

  const idle = start()
  settle(idle)
  const spoken = idle.dispatch({ kind: "reply", replyId: "late", text: "Late answer.", canSpeak: true })
  assert.equal(spoken.length, 1)
  assert.equal(idle.state.phase, "speaking")
})

// ---------------------------------------------------------------------------
// Barge-in
// ---------------------------------------------------------------------------

function speaking(options: Partial<CodevalancheVoiceConversationOptions> = {}): Run {
  const run = start(options)
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  run.dispatch({ kind: "transcribed", text: "tell me about the build" })
  run.dispatch({ kind: "run-started" })
  run.dispatch({ kind: "run-ended" })
  run.dispatch({
    kind: "reply",
    replyId: "r1",
    text: "The build runs the type check first, then the unit suites, then packages the installer.",
    canSpeak: true,
  })
  assert.equal(run.state.phase, "speaking")
  // The room while the assistant talks: its own voice, in the microphone. This
  // is what the loop measures during the echo guard window, and it is the level
  // every later barge-in decision is taken against. Playing silence here (which
  // this helper used to do) is what let the shipped build interrupt itself.
  run.dispatch({ kind: "playback-started" })
  run.play(framesFor(800, ECHO))
  return run
}

function stopSpeakingEffects(effects: readonly CodevalancheVoiceConversationEffect[]) {
  return effects.filter((effect): effect is Extract<CodevalancheVoiceConversationEffect, { kind: "stop-speaking" }> =>
    effect.kind === "stop-speaking",
  )
}

test("barge-in: sustained speech while the reply plays stops it and opens an utterance", () => {
  const run = speaking()
  // Below the barge-in attack window: a door slam does not interrupt.
  assert.deepEqual(run.play(framesFor(100, LOUD)), [])
  assert.equal(run.state.phase, "speaking")
  run.play(framesFor(300, ECHO))
  const effects = run.play(framesFor(400, LOUD))
  const stopped = stopSpeakingEffects(effects)
  assert.equal(stopped.length, 1)
  assert.equal(stopped[0]!.reason, "barge-in")
  // The measurements travel with the decision, because this is the number the
  // integrator needs from the installed binary: what the frame was, and what it
  // had to beat. A barge-in whose level is barely over its threshold is a
  // false alarm waiting to happen, and it can now be seen rather than guessed.
  assert.ok(
    stopped[0]!.level > stopped[0]!.threshold,
    `level=${stopped[0]!.level} threshold=${stopped[0]!.threshold}`,
  )
  assert.ok(stopped[0]!.echoLevel > 0, "the assistant's own level was measured before the interrupt")
  assert.equal(run.state.phase, "listening")
  assert.deepEqual(run.state.interrupted, {
    replyId: "r1",
    text: "The build runs the type check first, then the unit suites, then packages the installer.",
  })
  assert.notEqual(run.state.utterance, null)
})

test("barge-in: what the user said is transcribed and sent, and the abandoned reply is not resumed", () => {
  const run = speaking()
  run.play(framesFor(400, LOUD))
  const cut = transcribeEffects(run.play(framesFor(1_000, QUIET)))
  assert.equal(cut.length, 1)
  const sent = run.dispatch({ kind: "transcribed", text: "stop, just run the unit suites" })
  assert.deepEqual(sent, [{ kind: "send", text: "stop, just run the unit suites" }])
  assert.equal(run.state.interrupted, null)
  assert.equal(run.state.phase, "thinking")
})

test("barge-in: the reply's own words coming back through the microphone resume it instead of being sent", () => {
  const run = speaking()
  run.play(framesFor(400, LOUD))
  run.play(framesFor(1_000, QUIET))
  const effects = run.dispatch({ kind: "transcribed", text: "then the unit suites, then packages the installer" })
  assert.deepEqual(effects, [{
    kind: "speak",
    replyId: "r1",
    text: "The build runs the type check first, then the unit suites, then packages the installer.",
    resume: true,
  }])
  assert.equal(run.state.phase, "speaking")
  assert.equal(run.state.lastRefusal, "self-echo")
})

test("barge-in: a false alarm (too short, or nothing transcribed) resumes the reply", () => {
  const short = speaking({ minSpeechMs: 600 })
  short.play(framesFor(400, LOUD))
  const resumed = short.play(framesFor(1_000, QUIET))
  assert.deepEqual(resumed, [{
    kind: "speak",
    replyId: "r1",
    text: "The build runs the type check first, then the unit suites, then packages the installer.",
    resume: true,
  }])
  assert.equal(short.state.phase, "speaking")

  const empty = speaking()
  empty.play(framesFor(400, LOUD))
  empty.play(framesFor(1_000, QUIET))
  const effects = empty.dispatch({ kind: "transcribed", text: "" })
  assert.equal(effects.length, 1)
  assert.equal(effects[0]!.kind, "speak")
  assert.equal((effects[0] as { resume: boolean }).resume, true)
})

test("barge-in can be turned off, and then speech does not interrupt the reply", () => {
  const run = speaking({ bargeIn: false })
  assert.deepEqual(run.play(framesFor(2_000, LOUD)), [])
  assert.equal(run.state.phase, "speaking")
})

test("muting a pending interruption preserves echo rejection without resuming speech", () => {
  const run = speaking()
  const echo = run.state.speaking!.text
  run.play(framesFor(400, LOUD))
  run.play(framesFor(1_000, QUIET))
  assert.equal(run.state.phase, "transcribing")
  run.dispatch({ kind: "speech-muted" })
  const effects = run.dispatch({ kind: "transcribed", text: echo })
  assert.deepEqual(effects, [], "muted assistant audio must be neither sent nor spoken again")
  assert.equal(run.state.phase, "listening")
  assert.equal(run.state.lastRefusal, "self-echo")
  assert.equal(run.state.interrupted, null)
})

test("muting an interruption keeps a real user correction and refuses empty or failed transcription silently", () => {
  for (const event of [
    { kind: "transcribed", text: "Actually run only the lint command" },
    { kind: "transcribed", text: "" },
    { kind: "transcription-failed" },
  ] as const) {
    const run = speaking()
    run.play(framesFor(400, LOUD))
    run.play(framesFor(1_000, QUIET))
    run.dispatch({ kind: "speech-muted" })
    const effects = run.dispatch(event)
    const realCorrection = event.kind === "transcribed" && Boolean(event.text)
    assert.deepEqual(effects, realCorrection ? [{ kind: "send", text: event.text }] : [])
    assert.equal(run.state.phase, realCorrection ? "thinking" : "listening")
    assert.equal(run.state.interrupted, null)
  }
})

test("muting before a false interruption ends does not resume the abandoned reply", () => {
  const run = speaking({ minSpeechMs: 600 })
  run.play(framesFor(400, LOUD))
  run.dispatch({ kind: "speech-muted" })
  const effects = run.play(framesFor(1_000, QUIET))
  assert.deepEqual(effects, [])
  assert.equal(run.state.phase, "listening")
  assert.equal(run.state.lastRefusal, "too-short")
  assert.equal(run.state.interrupted, null)
})

// ---------------------------------------------------------------------------
// Leaving
// ---------------------------------------------------------------------------

test("disabling from any phase stops speech and drops audio", () => {
  const run = speaking()
  const disabled = run.dispatch({ kind: "disable" })
  assert.equal(disabled.length, 1)
  assert.equal(disabled[0]!.kind, "stop-speaking")
  assert.equal((disabled[0] as { reason: string }).reason, "disabled")
  assert.equal(run.state.phase, "idle")
  assert.equal(run.state.utterance, null)
  assert.deepEqual(run.state.preRoll, [])

  const listening = start()
  settle(listening)
  listening.play(framesFor(400, LOUD))
  assert.deepEqual(listening.dispatch({ kind: "disable" }), [])
  assert.equal(listening.state.phase, "idle")
  assert.equal(listening.state.utterance, null)
})

test("events that do not apply return the same state object", () => {
  const run = start()
  const before = run.state
  const step = reduceCodevalancheVoiceConversation(before, { kind: "speech-ended" })
  assert.equal(step.state, before)
  assert.deepEqual(step.effects, [])
  const idle = reduceCodevalancheVoiceConversation(CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE, { kind: "frame", frame: frameAt(LOUD) })
  assert.equal(idle.state, CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE)
})

// ---------------------------------------------------------------------------
// What is actually in the clip
//
// The pause tests above bound the clip's LENGTH, which a wrong implementation
// can satisfy while still cutting the first consonant off. These pin the
// contents: where the clip starts relative to the gate, and where it ends.
// Each was checked against a mutant (pre-roll dropped, tail untrimmed) and
// fails on it.
// ---------------------------------------------------------------------------

/** Frames at the head of a clip that are room noise, not speech. */
function leadingQuietFrames(frames: readonly CodevalancheVoiceFrame[]): number {
  let count = 0
  while (count < frames.length && frames[count]!.rms < LOUD / 2) count += 1
  return count
}

function trailingQuietFrames(frames: readonly CodevalancheVoiceFrame[]): number {
  let count = 0
  while (count < frames.length && frames[frames.length - 1 - count]!.rms < LOUD / 2) count += 1
  return count
}

test("the clip starts BEFORE the gate opened, so the first consonant survives", () => {
  const run = start({ turnEndSilenceMs: 700, preRollMs: 200 })
  settle(run)
  run.play(framesFor(600, LOUD))
  const cut = transcribeEffects(run.play(framesFor(800, QUIET)))[0]!
  // The detector needs ~60 ms of sound before it will call it speech. Those
  // frames plus the buffered room noise in front of them must be in the clip:
  // a clip that begins on the frame the gate opened produces "ood morning".
  assert.ok(leadingQuietFrames(cut.frames) >= 5, `leading quiet frames=${leadingQuietFrames(cut.frames)}`)
})

test("a smaller pre-roll setting really carries fewer frames of room noise", () => {
  const wide = start({ turnEndSilenceMs: 700, preRollMs: 200 })
  settle(wide)
  wide.play(framesFor(600, LOUD))
  const wideCut = transcribeEffects(wide.play(framesFor(800, QUIET)))[0]!

  const narrow = start({ turnEndSilenceMs: 700, preRollMs: 60 })
  settle(narrow)
  narrow.play(framesFor(600, LOUD))
  const narrowCut = transcribeEffects(narrow.play(framesFor(800, QUIET)))[0]!

  assert.ok(
    leadingQuietFrames(wideCut.frames) > leadingQuietFrames(narrowCut.frames),
    `wide=${leadingQuietFrames(wideCut.frames)} narrow=${leadingQuietFrames(narrowCut.frames)}`,
  )
})

test("the clip ends at the last word plus the release tail, not at the end of the pause", () => {
  const run = start({ turnEndSilenceMs: 1_600 })
  settle(run)
  run.play(framesFor(600, LOUD))
  const cut = transcribeEffects(run.play(framesFor(1_700, QUIET)))[0]!
  const tail = trailingQuietFrames(cut.frames)
  // The detector's release window (~600 ms) is kept: it holds the tail of the
  // final word. The remaining second of the configured pause is not shipped —
  // silence is what makes whisper invent subtitle boilerplate.
  assert.ok(tail >= 25, `tail=${tail}`)
  assert.ok(tail <= 40, `tail=${tail}, the whole 1600 ms pause reached the engine`)
})

test("a barge-in clip also starts before the interruption was noticed", () => {
  const run = speaking()
  run.play(framesFor(400, LOUD))
  const cut = transcribeEffects(run.play(framesFor(1_000, QUIET)))[0]!
  // Barge-in deliberately waits for ~240 ms of sustained speech before it
  // stops the reply. Those 240 ms are words the user already said, and they
  // are in the buffer: a clip that begins on the frame the interrupt fired
  // loses the first half of "stop, just run the unit suites".
  const spokenFrames = cut.frames.filter((frame) => frame.rms >= LOUD / 2).length
  assert.ok(spokenFrames >= 14, `spoken frames in the clip=${spokenFrames} of the 18 the user produced`)
})

test("the configurable pause is clamped to a range the loop behaves well in", () => {
  assert.equal(clampCodevalancheVoiceTurnEndSilenceMs(900), 900)
  assert.equal(clampCodevalancheVoiceTurnEndSilenceMs(50), CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS)
  assert.equal(clampCodevalancheVoiceTurnEndSilenceMs(99_000), CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS)
  assert.equal(clampCodevalancheVoiceTurnEndSilenceMs(Number.NaN), CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs)
})

// ---------------------------------------------------------------------------
// The 2026-09-06 defect: the assistant interrupting its own reply
// ---------------------------------------------------------------------------

/**
 * Plays a reply the way the machine really hears it: the speech engine takes a
 * moment to make a sound, and then the reply itself is in the microphone.
 */
function replyPlaying(run: Run, echo: number, ms: number) {
  // Windows SAPI through WebView2 takes 150-400 ms to produce audio. Those
  // frames are silence, and they are the ones the old code calibrated on.
  run.play(framesFor(250, QUIET))
  run.dispatch({ kind: "playback-started" })
  return run.play(framesFor(ms, echo))
}

test("delayed real playback gets a fresh echo guard instead of interrupting itself", () => {
  const run = start()
  run.dispatch({ kind: "reply", replyId: "delayed", text: "The assistant is speaking.", canSpeak: true })
  run.play(framesFor(2_000, QUIET))
  run.dispatch({ kind: "playback-started" })
  assert.deepEqual(run.play(framesFor(1_000, ECHO)), [])
  assert.equal(run.state.phase, "speaking")
  run.dispatch({ kind: "playback-stopped" })
  run.play(framesFor(3_000, QUIET))
  run.dispatch({ kind: "playback-started" })
  assert.deepEqual(run.play(framesFor(1_000, ECHO * 4)), [])
  assert.equal(run.state.phase, "speaking")
})

test("the assistant's own voice never interrupts its own reply", () => {
  // The owner's report, 2026-09-06: "the reply is converted to speech but it
  // seems to be interrupted immediately". It was, at 540 ms, every time.
  //
  // The level is swept because the shipped rule was insensitive to it: the only
  // threshold that applied was the detector's ABSOLUTE floor (0.005), so an
  // echo of 0.006 and an echo of 0.3 both cancelled the reply on the same
  // frame. Any leak at all was fatal, which is why it was never intermittent.
  for (const echo of [0.006, 0.01, 0.02, 0.05, 0.1, 0.3]) {
    const run = start()
    settle(run)
    run.dispatch({ kind: "reply", replyId: "r1", text: "A reply that keeps going.", canSpeak: true })
    assert.equal(run.state.phase, "speaking")
    const effects = replyPlaying(run, echo, 6_000)
    assert.deepEqual(effects, [], `echo=${echo} interrupted the reply`)
    assert.equal(run.state.phase, "speaking", `echo=${echo} left phase ${run.state.phase}`)
    assert.equal(run.state.interrupted, null)
  }
})

test("the user is still heard over the assistant, once they are clearly louder", () => {
  const run = start()
  settle(run)
  run.dispatch({ kind: "reply", replyId: "r1", text: "A reply that keeps going for a while.", canSpeak: true })
  const echo = 0.05
  assert.deepEqual(replyPlaying(run, echo, 2_500), [], "the reply survives its own voice")
  // The microphone hears both: the assistant's leak and the person, summed the
  // way uncorrelated sources sum.
  const together = Math.sqrt(echo * echo + LOUD * LOUD)
  const effects = run.play(framesFor(600, together))
  const stopped = stopSpeakingEffects(effects)
  assert.equal(stopped.length, 1, "a person talking over the reply still stops it")
  assert.equal(stopped[0]!.reason, "barge-in")
  assert.ok(
    stopped[0]!.level > stopped[0]!.echoLevel * 2,
    `level=${stopped[0]!.level} was not clearly above the measured echo ${stopped[0]!.echoLevel}`,
  )
  assert.equal(run.state.phase, "listening")
})

test("barge-in still waits for sustained speech, so a cough during the reply is ignored", () => {
  const run = start()
  settle(run)
  run.dispatch({ kind: "reply", replyId: "r1", text: "A reply that keeps going for a while.", canSpeak: true })
  replyPlaying(run, 0.02, 2_000)
  // 200 ms of a person, then back to the reply: under `bargeInSpeechMs`. It
  // only lowers the reply for a moment (stage 2: duck, then stop).
  assert.deepEqual(run.play(framesFor(200, LOUD)), [{ kind: "duck-playback" }])
  assert.equal(run.state.phase, "speaking")
  assert.deepEqual(run.play(framesFor(500, 0.02)), [{ kind: "restore-playback" }])
  assert.equal(run.state.phase, "speaking")
})

test("a reply is spoken exactly once however many times the surface offers it", () => {
  // The surface re-derives "the newest reply" on every render, and a streaming
  // answer grows. None of those re-offers may reach the engine: a second
  // `speak` for the same reply cancels the utterance that is already playing,
  // which is the other way a reply gets cut off after a fraction of a second.
  const run = start()
  settle(run)
  const deltas = [
    "The build",
    "The build runs the type check",
    "The build runs the type check first, then",
    "The build runs the type check first, then the unit suites,",
    "The build runs the type check first, then the unit suites, then packages it.",
  ]
  const produced: CodevalancheVoiceConversationEffect[] = []
  for (const text of deltas) {
    produced.push(...run.dispatch({ kind: "reply", replyId: "same", text, canSpeak: true }))
  }
  // ...and once more after the run completes, which is when the panel commits
  // the final body.
  produced.push(...run.dispatch({ kind: "run-ended" }))
  produced.push(...run.dispatch({ kind: "reply", replyId: "same", text: deltas[4]!, canSpeak: true }))

  const spoke = produced.filter((effect) => effect.kind === "speak")
  assert.equal(spoke.length, 1, "one utterance, not one per delta")
  assert.equal(stopSpeakingEffects(produced).length, 0, "no delta cancelled the utterance in flight")
  assert.equal(run.state.phase, "speaking")
})

test("a reply settled while no voice existed is never spoken again, which is why the surface must wait", () => {
  // Not a wish: a statement of what the machine does, and the reason
  // `useCodevalancheVoiceMode` holds a reply back while the speech engine still
  // says `checking`. `getVoices()` returns [] on the first call in Chromium and
  // fills in later; a reply handed over during that window is marked dealt-with
  // with `canSpeak: false`, and this test pins that it does not come back.
  const run = start()
  settle(run)
  assert.deepEqual(run.dispatch({ kind: "reply", replyId: "r1", text: "Hello.", canSpeak: false }), [])
  assert.equal(run.state.phase, "listening")
  assert.deepEqual(run.state.settledReplyIds, ["r1"])
  // Voices arrive 200 ms later. The same reply is offered again, and is lost.
  assert.deepEqual(run.dispatch({ kind: "reply", replyId: "r1", text: "Hello.", canSpeak: true }), [])
  assert.equal(run.state.phase, "listening")
})

test("the loop always ends up listening again without anyone pressing anything", () => {
  // Hands-free means every exit lands back on the microphone. Walk the whole
  // turn and assert the resting phase after each terminal event.
  const run = start()
  settle(run)
  run.play(framesFor(600, LOUD))
  run.play(framesFor(1_000, QUIET))
  assert.equal(run.state.phase, "transcribing")
  run.dispatch({ kind: "transcribed", text: "how does the build work" })
  assert.equal(run.state.phase, "thinking")
  run.dispatch({ kind: "run-started" })
  run.dispatch({ kind: "run-ended" })
  run.dispatch({ kind: "reply", replyId: "r1", text: "It runs the type check first.", canSpeak: true })
  assert.equal(run.state.phase, "speaking")
  run.dispatch({ kind: "speech-ended" })
  assert.equal(run.state.phase, "listening", "after speaking, the microphone comes back on its own")

  // And the turn that produces nothing speakable: the run ends, no reply
  // arrives, and `reply-timeout` is the surface's short settle timer.
  const silent = start()
  settle(silent)
  silent.play(framesFor(600, LOUD))
  silent.play(framesFor(1_000, QUIET))
  silent.dispatch({ kind: "transcribed", text: "run the tests" })
  silent.dispatch({ kind: "run-started" })
  silent.dispatch({ kind: "run-ended" })
  assert.equal(silent.state.phase, "thinking")
  silent.dispatch({ kind: "reply-timeout" })
  assert.equal(silent.state.phase, "listening", "a turn with no spoken reply does not leave the loop deaf")
})

test("a short fragment of the reply coming back through the microphone is not sent as a prompt", () => {
  // The barge-in defect produced these by the hundred: a third of a second of
  // the reply's own opening words, transcribed and sent back to the agent,
  // which then answered itself. Too short for the fuzzy echo rule (four words),
  // so it needs the exact one.
  const run = start()
  settle(run)
  run.dispatch({
    kind: "reply",
    replyId: "r1",
    text: "Here is the answer you asked for.",
    canSpeak: true,
  })
  replyPlaying(run, 0.02, 1_500)
  run.play(framesFor(500, LOUD))
  run.play(framesFor(1_200, QUIET))
  assert.equal(run.state.phase, "transcribing")
  const effects = run.dispatch({ kind: "transcribed", text: "Here is" })
  assert.equal(effects.length, 1)
  assert.equal(effects[0]!.kind, "speak", "the fragment resumed the reply instead of being sent")
  assert.equal(run.state.lastRefusal, "self-echo")

  // A real two-word interjection still gets through.
  const real = start()
  settle(real)
  real.dispatch({ kind: "reply", replyId: "r2", text: "Here is the answer you asked for.", canSpeak: true })
  replyPlaying(real, 0.02, 1_500)
  real.play(framesFor(500, LOUD))
  real.play(framesFor(1_200, QUIET))
  const sent = real.dispatch({ kind: "transcribed", text: "stop that" })
  assert.deepEqual(sent, [{ kind: "send", text: "stop that" }])
})


test("a reply queued during ASR is spoken when the last clip settles", () => {
  const run = start(); settle(run)
  run.play(framesFor(600, LOUD)); run.play(framesFor(1000, QUIET))
  assert.equal(run.state.pendingTranscriptions, 1)
  run.dispatch({kind:"reply",replyId:"during-asr",text:"I finished the earlier task.",canSpeak:true})
  const effects = run.dispatch({kind:"transcribed",text:"Now check the tests"})
  assert.equal(effects.filter(e=>e.kind==="send").length,1)
  assert.equal(effects.filter(e=>e.kind==="speak").length,1)
  assert.equal(run.state.speaking?.replyId,"during-asr")
  assert.equal(run.state.pendingReplies.length,0)
})

test("muting ordinary playback preserves its text as echo evidence without replay", () => {
  const run = start(); settle(run)
  run.dispatch({kind:"reply",replyId:"ordinary",text:"The project build completed successfully.",canSpeak:true})
  run.dispatch({kind:"playback-started"}); run.play(framesFor(900,ECHO))
  run.dispatch({kind:"speech-muted"})
  assert.equal(run.state.interrupted?.replyId,"ordinary")
  run.play(framesFor(400,QUIET)); run.play(framesFor(600,LOUD)); run.play(framesFor(1000,QUIET))
  const effects = run.dispatch({kind:"transcribed",text:"The project build completed successfully."})
  assert.equal(effects.some(e=>e.kind==="send"||e.kind==="speak"),false)
  assert.equal(run.state.lastRefusal,"self-echo")
})

test("a gap between TTS chunks retains the acoustic tail guard and learned echo floor", () => {
  const run = start(); settle(run)
  run.dispatch({kind:"reply",replyId:"chunks",text:"First sentence. Second sentence.",canSpeak:true})
  run.dispatch({kind:"playback-started"});run.play(framesFor(1200,ECHO))
  run.dispatch({kind:"playback-stopped"})
  const tail=run.play(framesFor(1000,ECHO))
  assert.equal(tail.some(e=>e.kind==="stop-speaking"),false)
  assert.equal(run.state.phase,"speaking")
  run.dispatch({kind:"playback-started"});run.play(framesFor(1000,ECHO))
  const user=run.play(framesFor(600,LOUD))
  assert.equal(user.some(e=>e.kind==="stop-speaking"),true)
})

// Owner, 9 Nov 2026: single stray words went out on their own ("MyResponse",
// "Accommodation"). Each came from a short burst the decoder named. No word
// list: a lone word longer than the speech heard could hold is not sent.
test("a lone word the heard speech could not hold is not sent; real short answers are", () => {
  const run = start()
  settle(run)
  run.play(framesFor(340, LOUD))
  const [clip] = transcribeEffects(run.play(framesFor(1_000, QUIET)))
  assert.ok(clip, "the short burst is transcribed")
  assert.ok(typeof clip.speechMs === "number" && clip.speechMs >= 300 && clip.speechMs <= 400, `the clip says how long speech was heard (${clip.speechMs})`)
  const sent = run.dispatch({ kind: "transcribed", text: "Accommodation.", speechMs: clip.speechMs })
  assert.deepEqual(sent.filter(effect => effect.kind === "send"), [], "a stray word went out")
  assert.equal(run.state.lastRefusal, "lone-fragment")
  assert.equal(run.state.phase, "listening")

  // The same short burst saying a short real answer goes out.
  settle(run)
  run.play(framesFor(340, LOUD))
  const [answer] = transcribeEffects(run.play(framesFor(1_000, QUIET)))
  assert.deepEqual(run.dispatch({ kind: "transcribed", text: "Yes.", speechMs: answer!.speechMs }).filter(effect => effect.kind === "send"),
    [{ kind: "send", text: "Yes." }])

  // The rule, language-free: letters against time heard.
  assert.equal(isCodevalancheVoiceLoneFragment("MyResponse", 340), true)
  assert.equal(isCodevalancheVoiceLoneFragment("Accommodation", 900), false, "said slowly enough, it is a word")
  assert.equal(isCodevalancheVoiceLoneFragment("Mulțumesc", 600), false)
  assert.equal(isCodevalancheVoiceLoneFragment("da", 300), false)
  assert.equal(isCodevalancheVoiceLoneFragment("make the tests pass", 300), false, "more than one word is a sentence, not a fragment")
  assert.equal(isCodevalancheVoiceLoneFragment("Accommodation", undefined), false, "without a measure nothing is refused")
})
