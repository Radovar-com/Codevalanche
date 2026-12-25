// A message waiting behind another on its way to the agent is refused when the person opens another
// conversation. It then went to the queue of whichever conversation was open, which the server refused:
// "Didn't get through", kept in memory only. It belongs to the queue of the conversation it was written in.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { createElement, useState } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { useAgentChatQueueAuthority } from "../../app/studio/_components/containers/agentChatQueueAuthorityHook.ts"

type Authority = ReturnType<typeof useAgentChatQueueAuthority>

/** The queue of conversation A as its message holds it, once `opened` is the conversation on screen. */
function queueOfAWhileOpen(opened: string): Authority {
  const held: Authority[] = []
  function Chat() {
    const [conversationId, open] = useState("A")
    held.push(useAgentChatQueueAuthority({ workspaceId: "w", conversationId, applySnapshot: () => {} }))
    if (conversationId !== opened) open(opened)
    return null
  }
  renderToStaticMarkup(createElement(Chat))
  assert.ok(held[0])
  return held[0]
}

function serverQueue(t: TestContext, answer: (posts: number) => Response | null = () => null) {
  const posts: Array<{ conversationId: string; key: string; words: string }> = []
  t.mock.method(globalThis, "fetch", async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target, "https://queue.invalid")
    const conversationId = init?.method === "POST" ? String(JSON.parse(String(init.body)).conversationId) : url.searchParams.get("conversationId")
    const snapshot = { workspaceId: "w", conversationId, queueGeneration: "pqg_0", sequence: posts.length, rows: [], claims: [], steering: [] }
    if (init?.method !== "POST") return Response.json({ ok: true, snapshot })
    const body = JSON.parse(String(init.body))
    posts.push({ conversationId: body.conversationId, key: body.idempotencyKey, words: body.payload.body })
    // As the native queue answers it.
    if (body.payload.conversationId !== body.conversationId) return Response.json({ ok: false, reason: "conversation_scope_mismatch" }, { status: 422 })
    return answer(posts.length) ?? Response.json({ ok: true, snapshot: { ...snapshot, sequence: posts.length } })
  })
  return posts
}

const message = { ...createAgentChatSubmitFixture().draft, id: "cq_own", conversationId: "A", body: "for conversation A" }

test("a message of A queued while B is open joins A's queue, once", async t => {
  const posts = serverQueue(t)
  assert.equal(await queueOfAWhileOpen("B").enqueue(message, "back"), true)
  assert.deepEqual(posts.map(post => [post.conversationId, post.words]), [["A", "for conversation A"]])
})

test("with A still open it is the same request, through the queue on screen", async t => {
  const posts = serverQueue(t)
  assert.equal(await queueOfAWhileOpen("A").enqueue(message, "back"), true)
  assert.equal(await queueOfAWhileOpen("B").enqueue(message, "back"), true)
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[0], posts[1], "the server answers the second from its record")
})

test("A's own refusal stays a refusal while B is open", async t => {
  const posts = serverQueue(t, () => Response.json({ ok: false, reason: "queue_full" }, { status: 409 }))
  assert.equal(await queueOfAWhileOpen("B").enqueue(message, "back"), false)
  assert.deepEqual(posts.map(post => post.conversationId), ["A"])
})

// Its permission is not saved in the project, so a kept message sent again after a restart can read
// differently from what the queue took. The queue answers a key conflict: it has this message already.
for (const opened of ["A", "B"]) test(`a kept message the queue had already taken is not sent twice, with ${opened} open`, async t => {
  serverQueue(t, () => Response.json({ ok: false, reason: "idempotency_conflict" }, { status: 409 }))
  assert.equal(await queueOfAWhileOpen(opened).enqueue(message, "back", { repeated: true }), true)
  assert.equal(await queueOfAWhileOpen(opened).enqueue(message, "back"), false, "any other conflict stays a refusal")
})
