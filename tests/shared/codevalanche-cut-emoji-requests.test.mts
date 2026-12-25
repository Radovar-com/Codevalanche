import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheRouteFetch } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { buildGoalConversationTitle } from "../../app/studio/_components/containers/agentChatCommandAndRunHelpers.ts"
import { sendCodevalancheAgentApprovalAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"
import { buildFallbackCommitMessage } from "../../app/studio/_components/codevalancheStudioPullRequestFormDefaults.ts"

// A text cut through an emoji keeps half of it. JavaScript writes that half as `\ud83d`, and the
// app's Rust routes refuse the whole request for it ("Invalid request body").
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u

async function sent(t: { mock: typeof test.mock }, send: () => Promise<unknown>) {
  const bodies: unknown[] = []
  const mock = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(init?.body)
    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
  })
  await send()
  mock.mock.restore()
  assert.equal(bodies.length, 1)
  return bodies[0]
}
const post = (body: BodyInit) => () => codevalancheRouteFetch("/api/x", { method: "POST", body })

test("half an emoji never leaves in a request", async t => {
  for (const value of ["a\ud83d", "\ude00b", "x\ud83d…y", "\ud83d\ud83d\ude00"]) {
    const body = await sent(t, post(JSON.stringify({ text: value, [value]: [value] }))) as string
    assert.doesNotMatch(body, /\\ud[89a-f]/u, body)
    assert.deepEqual(JSON.parse(body), { text: value.toWellFormed(), [value.toWellFormed()]: [value.toWellFormed()] })
  }
})

test("every other request leaves exactly as it was written", async t => {
  const whole = [
    JSON.stringify({ text: "Bună 😀 ți-am scris İ ß 你好 e\u0301" }),
    // Words that only look like an escape: a path, and JSON kept inside a JSON string.
    JSON.stringify({ path: "C:\\ud83d\\x", kept: JSON.stringify({ a: "\ud83d" }) }),
    String.raw`{"pair":"\ud83d\ude00"}`,
    String.raw`plain \ud83d text`,
  ]
  for (const body of whole) assert.equal(await sent(t, post(body)), body)
  const form = new FormData()
  assert.equal(await sent(t, post(form)), form)
})

test("Allow, a goal's title and a commit message are cut before an emoji, not through it", async t => {
  const command = (length: number) => `echo ${"a".repeat(length)}😀😀 && npm test`
  for (let length = 60; length < 100; length++) {
    const card = { approvalId: "a1", scope: "terminal.exec", commandPreview: command(length), cwd: null, timeoutMs: null }
    const body = JSON.parse(await sent(t, () => sendCodevalancheAgentApprovalAnswer({
      projection: { runId: "r1", pendingApproval: card, pendingRemoteApproval: null, pendingUserQuestion: null } as never,
      approvalId: "a1", scope: "terminal.exec", choice: "once",
    })) as string) as { resumePrompt: string }
    assert.doesNotMatch(body.resumePrompt, /\ufffd/u, `length ${length}`)
    assert.match(body.resumePrompt, /echo a+/u)
  }
  assert.equal(buildGoalConversationTitle(`${"x".repeat(66)}😀😀😀 rest`), `Goal: ${"x".repeat(66)}...`)
  assert.equal(buildFallbackCommitMessage({ changedPaths: [], conversationTitle: `${"y".repeat(71)}🚀 launch` }), "y".repeat(71))
  assert.equal(HALF.test(buildFallbackCommitMessage({ changedPaths: [`${"z".repeat(64)}🚀.ts`] })), false)
  assert.equal(buildFallbackCommitMessage({ changedPaths: [], conversationTitle: `${"y".repeat(70)}🚀 launch` }), `${"y".repeat(70)}🚀`)
})
