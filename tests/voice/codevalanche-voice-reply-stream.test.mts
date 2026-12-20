import assert from "node:assert/strict"
import test from "node:test"

import {
  holdCodevalancheVoiceStreamingMarkdown,
  planCodevalancheVoiceReplyAppend,
  readyCodevalancheVoiceReplySentences,
} from "../../lib/codevalanche/voice/codevalancheVoiceReplyStream.ts"
import { prepareCodevalancheVoiceSpeechText } from "../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"

/**
 * Which sentences of a reply still being written may be spoken, and which are
 * new. The whole point of streaming is the first sentence being heard early;
 * the whole risk is speaking a fragment the model has not finished.
 */

test("an unfinished reply yields only its ended sentences", () => {
  assert.deepEqual(readyCodevalancheVoiceReplySentences("Da, merge. Acum verific fiș", false), ["Da, merge."])
  assert.deepEqual(readyCodevalancheVoiceReplySentences("Da, merge. Acum verific.", false), ["Da, merge.", "Acum verific."])
  assert.deepEqual(readyCodevalancheVoiceReplySentences("Acum verific fiș", false), [])
  assert.deepEqual(readyCodevalancheVoiceReplySentences("", false), [])
})

test("a complete reply yields everything, terminator or not", () => {
  assert.deepEqual(readyCodevalancheVoiceReplySentences("Da, merge. Gata", true), ["Da, merge.", "Gata"])
})

test("streamed replies retain s sounds in ready sentences and the final tail", () => {
  const first = readyCodevalancheVoiceReplySentences("Success stays. Systems still", false)
  assert.deepEqual(first, ["Success stays."])
  const plan = planCodevalancheVoiceReplyAppend(first, readyCodevalancheVoiceReplySentences("Success stays. Systems still speak!", true))
  assert.deepEqual(plan, { append: ["Systems still speak!"], consumed: ["Success stays.", "Systems still speak!"], rewritten: false })
})

test("the first sentence in a growing multilingual reply is ready while the next sentence is still arriving", () => {
  for (const [first, tail] of [
    ["已经查好了。", "结果还"],
    ["「確認しました。」", "次の"],
    ["هل تريد التفاصيل؟", " سأعرض"],
    ["जाँच पूरी हुई।", " शेष"],
    ["끝났습니다！", "다음"],
  ] as const) {
    assert.deepEqual(readyCodevalancheVoiceReplySentences(first + tail, false), [first])
    assert.deepEqual(readyCodevalancheVoiceReplySentences(first + tail, true), [first, tail.trim()])
  }
  assert.deepEqual(readyCodevalancheVoiceReplySentences("値は３．１４です。次", false), ["値は３．１４です。"])
  assert.deepEqual(readyCodevalancheVoiceReplySentences("値は３．", false), [])
  assert.deepEqual(readyCodevalancheVoiceReplySentences("الحد هو ٣.", false), [])
})

test("the append plan hands over only the tail and notices a rewrite", () => {
  assert.deepEqual(planCodevalancheVoiceReplyAppend([], ["A."]), { append: ["A."], consumed: ["A."], rewritten: false })
  assert.deepEqual(planCodevalancheVoiceReplyAppend(["A."], ["A.", "B.", "C."]), {
    append: ["B.", "C."],
    consumed: ["A.", "B.", "C."],
    rewritten: false,
  })
  assert.deepEqual(planCodevalancheVoiceReplyAppend(["A.", "B."], ["A.", "B."]), { append: [], consumed: ["A.", "B."], rewritten: false })
  assert.deepEqual(planCodevalancheVoiceReplyAppend(["A.", "X."], ["A.", "B.", "C."]), {
    append: ["B.", "C."],
    consumed: ["A.", "B.", "C."],
    rewritten: true,
  })
})

test("an open code fence holds everything after it until it closes", () => {
  const open = "Uite codul.\n\n```ts\nconst a = 1\n"
  assert.equal(holdCodevalancheVoiceStreamingMarkdown(open, false), "Uite codul.\n")
  const closed = `${open}\`\`\`\n\nGata.`
  assert.equal(holdCodevalancheVoiceStreamingMarkdown(closed, false), closed)
  // A complete reply is never held: the preparer says "Code block" and moves on.
  assert.equal(holdCodevalancheVoiceStreamingMarkdown(open, true), open)
})

test("streaming through the preparer speaks the same sentences the finished reply would", () => {
  const full = "Am găsit problema. Bucla se întrerupea singură.\n\n- ecoul nu era anulat\n- vocea pornea târziu\n\nAcum repar."
  const finished = readyCodevalancheVoiceReplySentences(prepareCodevalancheVoiceSpeechText(full), true)
  let consumed: readonly string[] = []
  const spoken: string[] = []
  for (let cut = 1; cut <= full.length; cut += 7) {
    const partial = full.slice(0, cut)
    const complete = cut >= full.length
    const held = holdCodevalancheVoiceStreamingMarkdown(partial, complete)
    const ready = readyCodevalancheVoiceReplySentences(prepareCodevalancheVoiceSpeechText(held), complete)
    const plan = planCodevalancheVoiceReplyAppend(consumed, ready)
    assert.equal(plan.rewritten, false, `rewrite at cut ${cut}: ${JSON.stringify(consumed)} vs ${JSON.stringify(ready)}`)
    spoken.push(...plan.append)
    consumed = plan.consumed
  }
  const last = holdCodevalancheVoiceStreamingMarkdown(full, true)
  const plan = planCodevalancheVoiceReplyAppend(consumed, readyCodevalancheVoiceReplySentences(prepareCodevalancheVoiceSpeechText(last), true))
  spoken.push(...plan.append)
  assert.deepEqual(spoken, finished)
})
