import assert from "node:assert/strict"
import test from "node:test"
import { buildDeepSeekChatTranscript, DeepSeekChatTranscriptError } from "../../lib/ai/providers/deepseekChatTranscript.ts"
import { buildMetaChatTranscript, MetaChatTranscriptError } from "../../lib/ai/providers/metaChatTranscript.ts"
import { buildMoonshotChatTranscript, MoonshotChatTranscriptError } from "../../lib/ai/providers/moonshotChatTranscript.ts"

const providers = [
  ["DeepSeek", buildDeepSeekChatTranscript, DeepSeekChatTranscriptError, "DeepSeek's chat-completions surface rejects an empty content field."],
  ["Meta", buildMetaChatTranscript, MetaChatTranscriptError, "Codevalanche does not dispatch an empty turn to Meta."],
  ["Moonshot", buildMoonshotChatTranscript, MoonshotChatTranscriptError, "Moonshot documents that content must not be empty."],
] as const

for (const [name, build, TranscriptError, refusal] of providers) {
  test(`${name} preserves the order and authors of a text conversation`, () => {
    const reply = Object.freeze({ role: "assistant", content: "a", reasoning_content: "private" } as const)
    const input: Parameters<typeof build>[0] = {
      systemInstruction: "first",
      prompt: [
        { role: "system", content: "second" },
        reply,
        { role: "assistant", content: " " },
        { role: "tool", toolName: 'a&"<', content: "" },
        { role: "user", content: "last" },
      ],
    }
    Object.freeze(input.prompt)
    assert.deepEqual(build(input), [
      { role: "system", content: "first" },
      { role: "system", content: "second" },
      { role: "assistant", content: "a" },
      { role: "assistant", content: " " },
      { role: "user", content: '<tool_result name="a&amp;&quot;&lt;">\n\n</tool_result>' },
      { role: "user", content: "last" },
    ])
    assert.deepEqual(build({ systemInstruction: "", prompt: "hello" }), [{ role: "user", content: "hello" }])
  })

  test(`${name} keeps the exact typed failures caught by its runtime`, () => {
    const invalid = `The ${name} transcript accepts a text prompt or a text message array only.`
    const cases: [unknown, string][] = [
      [null, invalid],
      [[{ role: "developer", content: "instruction" }], invalid],
      [[{ role: "tool", content: "unattributed" }], invalid],
      [[{ role: "user", content: 3 }], invalid],
      [[], `A ${name} transcript must contain at least one message.`],
      ["", `prompt has empty content; ${refusal}`],
      [[{ role: "user", content: "a" }, { role: "assistant", content: "" }], `prompt[1] has empty content; ${refusal}`],
    ]
    const code = name.toLowerCase() + "_transcript_invalid"
    for (const [prompt, detail] of cases) {
      assert.throws(() => build({ prompt } as Parameters<typeof build>[0]), (error: unknown) => {
        assert.ok(error instanceof TranscriptError)
        assert.equal(error.name, name + "ChatTranscriptError")
        assert.equal(error.code, code)
        assert.equal(error.message, code + ": " + detail)
        return true
      })
    }
  })
}

test("every provider projects exactly the three text roles and two public fields", () => {
  for (const [, build] of providers) {
    type Turn = ReturnType<typeof build>[number]
    const roles = { user: true, assistant: true, system: true } satisfies Record<Turn["role"], true>
    const fields = { role: true, content: true } satisfies Record<keyof Turn, true>
    const result = build({ systemInstruction: "rules", prompt: [
      { role: "assistant", content: "reply" },
      { role: "tool", toolName: "read", content: "data" },
    ] })
    assert.deepEqual(result.map(turn => turn.role).sort(), Object.keys(roles).sort())
    for (const turn of result) assert.deepEqual(Object.keys(turn), Object.keys(fields))
  }
})
