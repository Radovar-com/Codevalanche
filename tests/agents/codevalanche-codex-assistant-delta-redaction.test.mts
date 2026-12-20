import assert from "node:assert/strict"
import test from "node:test"
import { createCodexRunOutputCoalescer } from "../../lib/desktop/codexCliRunOutputCoalescer.ts"
import { redactSecretLikeJsonLines } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"
import { CodevalancheSecretTextStream } from "../../lib/agent/codevalancheSecretLikeTextStream.ts"
import { CodexRawTextContext } from "../../lib/desktop/codexAssistantTextAssembly.ts"

function producer(knownSecrets?: readonly string[]) {
  const frames: { itemId: string | null; text: string; done: boolean; source: string; format: string }[] = []
  const events: string[] = []
  const answer = { text: "", itemId: null as string | null }
  const input = {
    knownSecrets, streamedAnswer: answer, onEvidence() {}, onError(error: unknown) { throw error },
    emit: { started() {}, stdout(text: string) {
      const parsed = JSON.parse(redactSecretLikeJsonLines(text))
      if (parsed.format === "codevalanche.assistant_delta.v1") { frames.push(parsed); events.push("delta") }
    }, stderr() {}, evidence() {}, approvalRequested() {}, exited() { events.push("exited") } },
  }
  const actual = createCodexRunOutputCoalescer(input)
  return { frames, answer, events,
    safe() { return actual.safeAnswer() },
    push(delta: string, itemId: string | null = "false-item", threadId = "false-thread", turnId = "false-turn") {
      actual.push("item/agentMessage/delta", { threadId, turnId, itemId, delta }); actual.flush()
    }, close() { actual.dispose() },
    turnEnd() { actual.push("turn/completed", { threadId: "false-thread", turnId: "false-turn", status: "completed" }) },
  }
}

test("P18 ordinary text stays immediate with unchanged native envelope and raw assembly", t => {
  const actual = producer(); t.after(actual.close)
  const text = "ordinary prose src/lib/a.ts https://example.test/raw 401 false-id"
  actual.push(text)
  assert.deepEqual(actual.frames, [{ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId: "false-item", text, done: false }])
  assert.equal(actual.answer.text, text)
})

test("P18 unambiguous whitespace and complete ordinary JSON publish in their first frame", () => {
  for (const chunks of [["    ", "ordinary next"], ['{"id":"plain","status":200}', " ", " ordinary next"], ['{"id":"plain",', '"status":200}'], ['{"id":"plain",', ' invalid ordinary']]) {
    const actual = producer()
    for (const chunk of chunks) {
      actual.push(chunk)
      assert.equal(actual.frames.map(frame => frame.text).join(""), actual.answer.text)
    }
    actual.close()
    assert.equal(actual.safe(), chunks.join(""))
  }
})

test("P18 unrelated known context does not delay closed inert JSON prefixes", () => {
  for (const tail of ['"status":200}', ' invalid ordinary']) {
    const actual = producer(["opaque-unrelated-key"]), prefix = '{"id":"plain",'
    actual.push(prefix)
    assert.equal(actual.frames.map(frame => frame.text).join(""), prefix)
    actual.push(tail); actual.close()
    assert.equal(actual.frames.map(frame => frame.text).join(""), prefix + tail)
    assert.equal(actual.answer.text, prefix + tail)
  }
})

test("P18 semantic stdout and evidence project consumed aliases without changing native metadata", () => {
  const text = "ordinary opaque-r08-key 401", safe = "ordinary [REDACTED] 401"
  const rows = [
    { method: "item/started", params: { item: { id: "opaque-r08-key", type: "commandExecution", commandActions: [{ command: text, id: "opaque-r08-key" }] } }, expected: { item: { id: "opaque-r08-key", type: "commandExecution", commandActions: [{ command: safe, id: "opaque-r08-key" }] } } },
    ...["text", "content", "title"].map(key => ({ method: "turn/plan/updated", params: { plan: [{ [key]: text, ordinal: 401 }] }, expected: { plan: [{ [key]: safe, ordinal: 401 }] } })),
    { method: "item/started", params: { item: { type: "todo_list", items: [{ text, id: "opaque-r08-key" }] } }, expected: { item: { type: "todo_list", items: [{ text: safe, id: "opaque-r08-key" }] } } },
    { method: "error", params: { error: { additionalDetails: text, httpStatusCode: 401 } }, expected: { error: { additionalDetails: safe, httpStatusCode: 401 } } },
    { method: "item/started", params: { item: { type: "mcpToolCall", items: [{ text }], commandActions: [{ command: text }] } }, expected: { item: { type: "mcpToolCall", items: [{ text }], commandActions: [{ command: text }] } } },
  ]
  for (const row of rows) {
    const stdout: string[] = [], evidence: string[] = [], written: string[] = [], before = structuredClone(row.params)
    // #139: the semantic line is written once, as evidence marked as the tool's stdout line; `stdout` is what stdout readers take.
    const actual = createCodexRunOutputCoalescer({ knownSecrets: ["opaque-r08-key"], streamedAnswer: { text: "", itemId: null }, onEvidence() {}, onError(error) { throw error },
      emit: { started() {}, stdout(text) { written.push(text) }, stderr() {}, evidence(frame) { evidence.push(frame.content); if (frame.stdoutLine) stdout.push(`${frame.content}\n`) }, approvalRequested() {}, exited() {} } })
    actual.push(row.method, row.params); actual.flush(); actual.dispose()
    assert.deepEqual(written, [], "no second copy on stdout")
    assert.deepEqual(JSON.parse(stdout[0]).raw, { type: row.method, ...row.expected })
    assert.deepEqual(evidence, stdout.map(line => line.trimEnd()))
    assert.deepEqual(row.params, before)
  }
})

test("P18 assignment lookbehind retains indices instead of raw bare-secret suffix bytes", () => {
  const source = new CodexRawTextContext(), stream = new CodevalancheSecretTextStream(source, [])
  const text = "sk-r08falsevalue"
  source.add(text, ""); stream.push(0, text)
  const assignment = Reflect.get(stream, "assignment")
  assert.equal(Object.values(assignment).filter(value => typeof value === "string").some(value => value.includes("falsevalue")), false)
  assert.equal(Object.hasOwn(assignment, "suffix"), false)
  assert.deepEqual(Reflect.get(assignment, "suffixIndices"), Array.from({ length: 9 }, (_, index) => text.length - 9 + index))
  stream.finish(); stream.release()
})

test("P18 split named values and bare prefixes use the existing whole-text rule at EOF", () => {
  for (const [chunks, expected] of [
    [["OPENAI_API_KEY=", "false-r08-", "value", "\nPORT=3000"], "OPENAI_API_KEY=[REDACTED]\nPORT=3000"],
    [["PASSWORD=\"false-value ordinary-tail", "\"\nPORT=3000"], 'PASSWORD="[REDACTED]"\nPORT=3000'],
    [["PASSWORD=\"false-value ordinary-tail"], 'PASSWORD="[REDACTED] ordinary-tail'],
    [["sk-", "r08fal", "se-value"], "[REDACTED]"],
    [["ghp_", "r08fal", "se-value"], "[REDACTED]"],
    [["sk-", "etch of src/lib/a.ts"], "sk-etch of src/lib/a.ts"],
    [["sk-"], "sk-"],
  ] as const) {
    const actual = producer()
    for (const chunk of chunks) actual.push(chunk)
    actual.close()
    assert.equal(actual.frames.map(frame => frame.text).join(""), expected, "literal reference result must survive real batch boundaries")
    assert.equal(actual.answer.text, chunks.join(""), "the existing authorized raw assembly is exact")
  }
})

test("P18 known credential context hides only JSON string values and preserves raw numeric/key tokens", () => {
  const actual = producer(["401"])
  const first = '{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"cred '
  actual.push(first); actual.push('401 rejected","escaped":"\\u0034\\u0030\\u0031"}')
  actual.close()
  assert.equal(actual.frames.map(frame => frame.text).join(""), '{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"cred [REDACTED] rejected","escaped":"[REDACTED]"}')
  assert.equal(actual.answer.text, first + '401 rejected","escaped":"\\u0034\\u0030\\u0031"}')
})

test("P18 item/thread/turn and independent run contexts never consume each other's fragments", () => {
  const actual = producer(), other = producer()
  actual.push('PASSWORD="false-value ordinary-tail', "a")
  actual.push("ordinary neighbour", "b")
  assert.equal(actual.frames.filter(frame => frame.itemId === "b").map(frame => frame.text).join(""), "ordinary neighbour")
  actual.push('"\nPORT=3000', "a")
  actual.push("ordinary next turn", "a", "false-thread", "next-turn")
  other.push("ordinary other run", "a")
  actual.close(); other.close()
  assert.equal(actual.frames.filter(frame => frame.itemId === "a").map(frame => frame.text).join(""), 'PASSWORD="[REDACTED]"\nPORT=3000ordinary next turn')
  assert.equal(other.frames.map(frame => frame.text).join(""), "ordinary other run")
  assert.equal(actual.answer.text, 'PASSWORD="false-value ordinary-tail\n\nordinary neighbour\n\n"\nPORT=3000ordinary next turn')
  assert.equal(actual.safe(), 'PASSWORD="[REDACTED]\n\nordinary neighbour\n\n"\nPORT=3000ordinary next turn', "safe projection preserves original item chronology without reexposing the ambiguous tail")
})

test("P18 safe terminal projection masks known context once without changing numeric JSON syntax", () => {
  for (const [key, source, expected] of [
    ["401", '{"401":"ordinary","n":401,"big":900719925474099312345,"text":"\\u0034\\u0030\\u0031"}', '{"401":"ordinary","n":401,"big":900719925474099312345,"text":"[REDACTED]"}'],
    ["API_KEY", "API_KEY=false-value", "[REDACTED]=false-value"],
    ["abc", "abcdef", "[REDACTED]def"],
  ] as const) {
    const actual = producer([key]); for (const char of source) actual.push(char)
    assert.equal(actual.safe(), expected)
    actual.close(); assert.equal(actual.safe(), expected)
    assert.equal(actual.answer.text, source)
  }
})

test("a token ending its line keeps the line break in the saved answer as it did live", () => {
  // Independent review 3 Oct 2026: safeAnswer() glued the next line onto the
  // marker ("[REDACTED]- restart") while the live frames kept "\n".
  for (const [text, chunks] of [
    ["- export the key sk-abcdefghijklmnop\n- restart the server", 1],
    ["- export the key sk-abcdefghijklmnop\n- restart the server", 7],
    ["key ghp_abcdefghijklmnop\n\nParagraph two", 1],
    ["key ghp_abcdefghijklmnop\n\nParagraph two", 5],
  ] as const) {
    const actual = producer()
    for (let offset = 0; offset < text.length; offset += chunks) actual.push(text.slice(offset, offset + chunks))
    actual.turnEnd()
    const live = actual.frames.map(frame => frame.text).join("")
    const saved = actual.safe()
    actual.close()
    assert.ok(live.includes("[REDACTED]\n"), `live keeps the break: ${JSON.stringify(live)}`)
    assert.equal(saved, live, `saved answer must equal what was shown live (${chunks}-char chunks)`)
  }
})

test("the live stream applies the owner's literal-value rule exactly as the whole text does, chunk by chunk", async () => {
  const { redactSecretLikePlainText } = await import("../../lib/agent/codevalancheSecretLikeRedaction.ts")
  const samples = [
    // Code and operators: never altered (owner decision, 4 Oct 2026).
    'if token == "abc":', "token = await getToken()", "token = getToken()", "api_key = self.api_key",
    "SECRET = None", "API_KEY=$OPENAI_API_KEY", "const pick = (token) => token", "assert TOKEN <= limit",
    'password = os.environ["PW"]', "TOKEN = config.auth.token", "token=>token", "TOKEN =~ /x/",
    // Literal values: hidden, brackets and symbols inside included.
    "API_KEY=r08-false-value", "DB_PASSWORD=Xy7{kq]9Lm", "PASSWORD=p@ss(w0rd)2026", "API_KEY=$3cr3tV4lue",
    "PASSWORD=!ChangeMe123 tail", "PASSWORD=john.doe1985", "TOKEN=*hunter2*", "STRIPE_SECRET=whsec.live.abc;x",
  ]
  for (const text of samples) {
    const expected = redactSecretLikePlainText(text)
    for (const chunked of [[text], [...text]]) {
      const source = new CodexRawTextContext(), stream = new CodevalancheSecretTextStream(source, [])
      let streamed = "", offset = 0
      for (const chunk of chunked) { source.add(chunk, ""); streamed += stream.push(offset, chunk); offset += chunk.length }
      streamed += stream.finish(); stream.release()
      assert.equal(streamed, expected, `${JSON.stringify(text)} in ${chunked.length} chunk(s)`)
    }
  }
})

test("a name passed through under its own name, or an expression that goes on, is code live and in the whole text", async () => {
  const { redactSecretLikePlainText } = await import("../../lib/agent/codevalancheSecretLikeRedaction.ts")
  const code = [
    'PASSWORD=~hunter2', 'TOKEN==fixtureEqualsValue', 'SECRET=>fixtureGreaterValue', 'PASSWORD=`hunter2Secret`',
    // AC3: these same bytes are strict on diagnostic surfaces, but keep the owner's model-output policy here.
    'PASSWORD=hunter2 (rejected by server)', 'TOKEN=abc123xyz - expired',
    'export GITHUB_TOKEN=hunter2token && git push', 'API_KEY=$Summer2026', 'SECRET=user.s3cr3tvalue',
    "self.password = password", "this.token = token;", "api_key = apiKey", "OPENAI_API_KEY = openai_api_key",
    "token = isAdmin ? adminToken : userToken", "password = a + b", "secret = left == right", "token = first || second",
  ]
  const literal = ["password = hunter2", "password = hunter2 # note", "PASSWORD=hunter2;x", "token = abc123 tail"]
  for (const text of [...code, ...literal]) {
    const expected = code.includes(text) ? text : redactSecretLikePlainText(text)
    assert.equal(redactSecretLikePlainText(text), expected, `whole text: ${text}`)
    if (literal.includes(text)) assert.ok(expected.includes("[REDACTED]"), `a literal stays hidden: ${text}`)
    for (const chunked of [[text], [...text]]) {
      const source = new CodexRawTextContext(), stream = new CodevalancheSecretTextStream(source, [])
      let streamed = "", offset = 0
      for (const chunk of chunked) { source.add(chunk, ""); streamed += stream.push(offset, chunk); offset += chunk.length }
      streamed += stream.finish(); stream.release()
      assert.equal(streamed, expected, `${JSON.stringify(text)} in ${chunked.length} chunk(s)`)
    }
  }
})
