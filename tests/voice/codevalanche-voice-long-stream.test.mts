import test from "node:test"
import assert from "node:assert/strict"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { startCodevalancheVoiceModeStream, continueCodevalancheVoiceModeStream } =
  await import("../../app/studio/_components/codevalancheVoiceModeHandsFreeSpeech.ts")

test("a complete answer and a growing answer reach the speech stream once, beyond the general reading limit", () => {
  const opening = "Keep the latest snapshot."
  const rest = Array.from({ length: 28 }, (_, i) =>
    `Event ${i + 1} contains a change relative to the preceding update.`)
  const ending = "After a gap, request another snapshot before applying further changes."
  const sentences = [opening, ...rest, ending]
  const text = "<voice>" + sentences.join(" ") + "</voice> This is screen only."
  for (const complete of [true, false]) {
    const received: string[] = []
    let finished = 0
    const sink = {
      append: (value: string) => received.push(value), finish: () => { finished++ },
      outcome: new Promise<never>(() => {}),
    }
    const first = complete ? text : "<voice>" + opening + " "
    let stream = startCodevalancheVoiceModeStream("a", sink, { text: first, complete }, "en")
    if (!complete) {
      assert.deepEqual(received, [opening])
      for (let i = first.length; i < text.length; i += 29) {
        stream = continueCodevalancheVoiceModeStream(stream, { text: text.slice(0, i), complete: false }, "en")
      }
    }
    continueCodevalancheVoiceModeStream(stream, { text, complete: true }, "en")
    assert.equal(received.at(-1), ending)
    assert.deepEqual(received, sentences)
    assert.equal(finished, 1)
  }
})
