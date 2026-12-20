import test from "node:test"
import assert from "node:assert/strict"
import {
  CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE as idle,
  reduceCodevalancheVoiceConversation as step,
  type CodevalancheVoiceConversationState as State,
} from "../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"

test("a complete question can leave under the cue only after a quiet guard, with its original receipt", () => {
  const submission = { turn: 1, submissionToken: "one" }
  const state: State = {
    ...idle, phase: "transcribing", pendingTranscriptions: 1, cue: "playing", cueFrames: 8,
  }
  const ask = (text: string, patch: Partial<State> = {}) =>
    step({ ...state, ...patch }, { kind: "transcribed", text, submission })
  const question = "Cum funcționează cache-ul?"
  const sent = ask(question)
  assert.deepEqual(sent.effects, [{ kind: "send", text: question, submission }])
  assert.deepEqual(step(sent.state, { kind: "cue-ended" }).effects, [])
  for (const patch of [{ cueFrames: 7 }, { loudFrames: 1 }, { pendingTranscriptions: 2 },
    { runActive: true }, { awaitingRun: true }, { cue: "expected" as const }]) {
    assert.deepEqual(ask(question, patch).effects, [])
  }
  for (const text of ["Please check", "Please check.", "Check? And then", "Check…"]) {
    assert.deepEqual(ask(text).effects, [])
  }
})
