/**
 * Two things a voice conversation needs to feel alive from its first turn
 * (owner, 11 Nov 2026: "as close as it gets to a live conversation").
 *
 * THE LANGUAGE IT STARTS IN. "Although I was speaking Romanian, I once got an
 * answer in English, something like 'got it'." Voice mode's short sentences
 * are prepared before anyone speaks; they are now prepared in the language the
 * agent last answered in, and that language is trusted for a short first
 * phrase instead of being decoded again in the interface's.
 *
 * WHAT A TURN COSTS. Every step of a turn is already marked in the voice
 * trace, which lives in memory only. The times of each turn, in milliseconds
 * after the person stopped speaking, now go to main.log with the reply's
 * first sound, so the next tuning is read off real conversations.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const {
  CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY,
  readCodevalancheRememberedConversationLanguage,
  rememberCodevalancheConversationLanguage,
} = await import("../../lib/codevalanche/voice/codevalancheVoiceDictationLanguageMemory.ts")
const { createCodevalancheVoiceTrace, summarizeCodevalancheVoiceTurnTimes } = await import("../../lib/codevalanche/voice/codevalancheVoiceTrace.ts")
const {
  languageForCodevalancheVoiceModeClip,
  noteCodevalancheVoiceModeSpeech,
  readCodevalancheVoiceModeStartLanguage,
  rememberCodevalancheVoiceModeReplyLanguage,
  reportCodevalancheVoiceModeTurnTimes,
  settleCodevalancheVoiceModeLanguage,
} = await import("../../app/studio/_components/codevalancheVoiceModeHandsFreeSpeech.ts")
const { listenCodevalancheStudioVoiceReads } = await import("../../app/studio/_components/codevalancheStudioPageHeartbeatModel.ts")

function storage(initial: Record<string, string> = {}) {
  const stored = new Map(Object.entries(initial))
  return { stored, localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  } }
}

/** Runs `body` with the profile's storage standing in for the page's. */
async function withProfile<T>(initial: Record<string, string>, body: (stored: Map<string, string>) => T | Promise<T>): Promise<T> {
  const scope = storage(initial)
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: scope.localStorage })
  try {
    return await body(scope.stored)
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  }
}

test("the language of a voice conversation is remembered as a bare tag, and junk is not", () => {
  const scope = storage()
  assert.equal(readCodevalancheRememberedConversationLanguage(scope), null)
  rememberCodevalancheConversationLanguage(scope, "ro-RO")
  assert.equal(scope.stored.get(CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY), "ro")
  assert.equal(readCodevalancheRememberedConversationLanguage(scope), "ro")
  rememberCodevalancheConversationLanguage(scope, "not a language")
  assert.equal(readCodevalancheRememberedConversationLanguage(scope), "ro", "junk replaced a real language")
  // A profile without storage, or one that throws, changes nothing and breaks nothing.
  assert.equal(readCodevalancheRememberedConversationLanguage(undefined), null)
  const broken = { localStorage: { getItem() { throw new Error("denied") }, setItem() { throw new Error("denied") }, removeItem() {} } }
  assert.equal(readCodevalancheRememberedConversationLanguage(broken), null)
  assert.doesNotThrow(() => rememberCodevalancheConversationLanguage(broken, "ro"))
})

test("voice mode starts in the language the agent last answered in", async () => {
  await withProfile({}, (stored) => {
    assert.equal(readCodevalancheVoiceModeStartLanguage(), null, "nothing remembered: the interface's language is used")
    assert.equal(rememberCodevalancheVoiceModeReplyLanguage(null), null)
    assert.equal(stored.size, 0, "a reply that names no language is not remembered")
    assert.equal(rememberCodevalancheVoiceModeReplyLanguage("ro"), "ro")
    assert.equal(readCodevalancheVoiceModeStartLanguage(), "ro")
  })
})

test("a short first phrase in the remembered language is kept, not decoded again in the interface's", async () => {
  const phrase = { text: "Salut, mă auzi?", detectedLanguage: "ro", detectedLanguageConfidence: 0.95 }
  const settle = async () => {
    const refs = { language: { current: null as string | null }, trusted: { current: null as Set<string> | null }, partial: { current: null as string | null } }
    const redecoded: string[] = []
    const result = await settleCodevalancheVoiceModeLanguage({
      refs, result: phrase, partial: false, durationMs: 1_500, current: () => true,
      redecode: async (language: string) => { redecoded.push(language); return { ...phrase, text: "Salute, my ouzo?" } },
    })
    return { text: result?.text, language: refs.language.current, redecoded }
  }
  // The last voice conversation was in Romanian.
  assert.deepEqual(await withProfile({ [CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY]: "ro" }, settle),
    { text: "Salut, mă auzi?", language: "ro", redecoded: [] })
  // With nothing remembered the old rule holds: a short phrase in a language nobody spoke here is decoded again in
  // the interface's (this is the phrase the memory protects).
  const fresh = await withProfile({}, settle)
  assert.equal(fresh.redecoded.length, 1)
  assert.notEqual(fresh.redecoded[0], "ro")
})

test("a phrase too short to tell a language from is sent in the conversation's language; a long one lets the engine detect", () => {
  // Measured 11 Nov 2026 on the bundled engine: with the language given a decode is one encoder pass, left to
  // detect it is two (8.0 s against 15.9 s on a busy CPU), and detection is weakest exactly on short phrases
  // (0.587 for "Ce oră este?", 0.998 for a five second sentence).
  assert.deepEqual(languageForCodevalancheVoiceModeClip("ro", 1_400), { languageTag: "ro" })
  assert.deepEqual(languageForCodevalancheVoiceModeClip("ro", 2_999), { languageTag: "ro" })
  // From three seconds on the engine can tell: a person who changed language is followed.
  assert.deepEqual(languageForCodevalancheVoiceModeClip("ro", 3_000), {})
  assert.deepEqual(languageForCodevalancheVoiceModeClip("ro", 12_000), {})
  // Before the agent has answered, with no earlier voice conversation remembered: the engine detects.
  assert.deepEqual(languageForCodevalancheVoiceModeClip(null, 900), {})
  assert.deepEqual(languageForCodevalancheVoiceModeClip(null, 900, null), {})
})

test("owner incident 12 Nov 2026: before the agent answers, a short phrase is heard in the last voice conversation's language", async () => {
  // "Fonctionnaient": the first short Romanian phrases were left to the engine, came back German and French, and
  // the agent's French answer then forced every short phrase into French. Whatever the remembered language is.
  for (const remembered of ["ro", "it", "ja"]) {
    await withProfile({ [CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY]: remembered }, () => {
      const start = readCodevalancheVoiceModeStartLanguage()
      assert.deepEqual(languageForCodevalancheVoiceModeClip(null, 1_200, start), { languageTag: remembered })
      // A long phrase is still left to the engine: a person who changed language is followed.
      assert.deepEqual(languageForCodevalancheVoiceModeClip(null, 4_000, start), {})
      // Once the agent has answered, the conversation's own language wins.
      assert.deepEqual(languageForCodevalancheVoiceModeClip("de", 1_200, start), { languageTag: "de" })
    })
  }
})

function trace() {
  let now = 1_000
  const recorder = createCodevalancheVoiceTrace({ now: () => now })
  return { recorder, at(ms: number) { now = 1_000 + ms }, mark(kind: string, at?: number) { recorder.record(kind, {}, at === undefined ? undefined : 1_000 + at) } }
}

test("a turn's times are measured from the moment the person stopped speaking", () => {
  const t = trace()
  t.at(10_700); t.mark("speech_end", 10_000) // the last voiced frame is only known once the turn has ended
  t.mark("turn_end")
  t.at(10_720); t.mark("ack_audio_start")
  t.at(10_900); t.mark("transcript_final")
  t.at(11_150); t.mark("send"); t.mark("sent")
  t.at(12_600); t.mark("agent_first_text")
  t.at(12_900); t.mark("spoken_block_ready")
  t.at(13_150); t.mark("first_audio_out")
  assert.deepEqual(summarizeCodevalancheVoiceTurnTimes(t.recorder.entries()), {
    turnEndMs: 700, ackMs: 720, transcriptMs: 900, sentMs: 1_150, agentTextMs: 2_600, spokenReadyMs: 2_900, audioMs: 3_150,
    pauses: 0, longestPauseMs: null, turnEnds: 1,
  })
})

test("the pauses inside the person's words are counted with the turn, for tuning the silence that ends it", () => {
  // "Deschide fișierul ... [0.4 s] ... și spune-mi versiunea ... [0.62 s] ... te rog.": two pauses they went on after.
  const t = trace()
  t.at(1_000); noteCodevalancheVoiceModeSpeech(t.recorder, null, 1_000 + 1_000) // the utterance opens: no pause before it
  noteCodevalancheVoiceModeSpeech(t.recorder, 1_000 + 2_000, 1_000 + 2_020)      // the next frame of the same word
  noteCodevalancheVoiceModeSpeech(t.recorder, 1_000 + 3_000, 1_000 + 3_400)
  noteCodevalancheVoiceModeSpeech(t.recorder, 1_000 + 5_000, 1_000 + 5_620)
  assert.equal(noteCodevalancheVoiceModeSpeech(t.recorder, 1_000 + 5_620, 1_000 + 5_919), 1_000 + 5_919, "under 300 ms is the gap between two words")
  t.at(6_900); t.mark("speech_end", 6_200); t.mark("turn_end")
  t.at(9_000); t.mark("first_audio_out")
  const times = summarizeCodevalancheVoiceTurnTimes(t.recorder.entries())!
  assert.deepEqual({ pauses: times.pauses, longestPauseMs: times.longestPauseMs, turnEnds: times.turnEnds }, { pauses: 2, longestPauseMs: 620, turnEnds: 1 })

  // The next turn starts its own count; and a person who went on after their turn had ended shows as two ends.
  t.at(12_000); noteCodevalancheVoiceModeSpeech(t.recorder, 1_000 + 11_000, 1_000 + 11_350)
  t.at(12_700); t.mark("speech_end", 12_000); t.mark("turn_end")
  t.at(13_500); t.mark("speech_end", 13_000); t.mark("turn_end")
  t.at(15_000); t.mark("first_audio_out")
  const next = summarizeCodevalancheVoiceTurnTimes(t.recorder.entries())!
  assert.deepEqual({ pauses: next.pauses, longestPauseMs: next.longestPauseMs, turnEnds: next.turnEnds }, { pauses: 0, longestPauseMs: null, turnEnds: 2 })
})

test("only a reply's first sound after the words is a turn: later parts, unasked replies and stale ones are not", () => {
  assert.equal(summarizeCodevalancheVoiceTurnTimes([]), null)
  // A reply nobody asked for by voice (voice mode started while the agent was answering).
  const unasked = trace()
  unasked.at(500); unasked.mark("first_audio_out")
  assert.equal(summarizeCodevalancheVoiceTurnTimes(unasked.recorder.entries()), null)
  // The second spoken part of the same answer ("I'll look", then the result).
  const parts = trace()
  parts.at(700); parts.mark("speech_end", 0); parts.mark("turn_end")
  parts.at(2_000); parts.mark("first_audio_out")
  assert.equal(summarizeCodevalancheVoiceTurnTimes(parts.recorder.entries())?.audioMs, 2_000)
  parts.at(9_000); parts.mark("first_audio_out")
  assert.equal(summarizeCodevalancheVoiceTurnTimes(parts.recorder.entries()), null)
  // No acknowledgement (muted cues): the step is null, the turn is still measured.
  const quiet = trace()
  quiet.at(700); quiet.mark("speech_end", 0); quiet.mark("turn_end")
  quiet.at(1_900); quiet.mark("first_audio_out")
  assert.equal(summarizeCodevalancheVoiceTurnTimes(quiet.recorder.entries())?.ackMs, null)
  // Words from long ago are not this sound's turn.
  const stale = trace()
  stale.at(700); stale.mark("speech_end", 0)
  stale.at(400_000); stale.mark("first_audio_out")
  assert.equal(summarizeCodevalancheVoiceTurnTimes(stale.recorder.entries()), null)
})

test("the times go to main.log through the page heartbeat, as whole numbers and nothing else", () => {
  const reads: unknown[] = []
  const stop = listenCodevalancheStudioVoiceReads(read => reads.push(read))
  try {
    const t = trace()
    t.at(700.4); t.mark("speech_end", 0); t.mark("turn_end")
    t.at(1_234.6); t.mark("transcript_final")
    t.at(2_000.2); t.mark("first_audio_out")
    reportCodevalancheVoiceModeTurnTimes(t.recorder)
    // A sound that is not a turn's first reports nothing.
    reportCodevalancheVoiceModeTurnTimes(createCodevalancheVoiceTrace())
  } finally {
    stop()
  }
  assert.deepEqual(reads, [{ turn: { turnEndMs: 700, ackMs: null, transcriptMs: 1_235, sentMs: null, agentTextMs: null, spokenReadyMs: null, audioMs: 2_000, pauses: 0, longestPauseMs: null, turnEnds: 1 } }])
})
