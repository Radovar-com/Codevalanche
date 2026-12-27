import assert from "node:assert/strict"
import test from "node:test"
import { executeCodevalancheAgentProtocolPrompt } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

// This retained non-streaming transport has no Studio sender.
const runId = "r"
const input = { workspaceId: "w", workspaceRoot: "E:/fixture", prompt: "test", selectedModelId: "codex:gpt-5.6" }
const body = { requestId: "req", ok: true, runId, state: { runId, status: "running" } }
const routes = ["runs.start", "runs.input", "runs.execute"].map(key => agentMessageRoutes[key])
async function submit(index, answer) {
  const calls = []
  const replies = await executeCodevalancheAgentProtocolPrompt(input, async (url, init) => {
    const route = routes[calls.length]
    assert.equal(url, calls.length ? route.path(runId) : route.path)
    assert.equal(init.method, route.method)
    calls.push(JSON.parse(init.body))
    return calls.length === index ? answer() : Response.json(body)
  })
  assert.equal(calls[0].acceptedPrompt, input.prompt)
  assert.equal(calls[1].toolCallId, "external_" + runId)
  assert.equal(calls[1].toolInput.prompt, input.prompt)
  if (calls.length > 2) assert.deepEqual(calls[2], {})
  assert.equal(calls.length, replies.length)
  return replies
}

for (const index of [2, 3]) {
  const operation = index === 2 ? "runs.input" : "runs.execute"
  test(operation + " accepts a native receipt and an older adapter with no HTTP metadata", async () => {
    for (const answer of [() => Response.json(body), () => ({ ok: true, json: async () => body })]) {
      assert.deepEqual(await submit(index, answer), [body, body, body])
    }
  })
  for (const [label, answer] of [
    ["partial", () => Response.json(body, { status: 206 })],
    ["accepted only", () => Response.json(body, { status: 202 })],
    ["transport refusal", () => Response.json(body, { status: 503 })],
    ["native refusal", () => Response.json({ ok: false, error: "busy" })],
    ["missing id", () => Response.json({ ...body, runId: undefined })],
    ["foreign id", () => Response.json({ ...body, runId: "other" })],
    ["foreign state", () => Response.json({ ...body, state: { runId: "other" } })],
    ["malformed", () => new Response("{")],
  ]) test(operation + " stops the command chain after " + label, async () => {
    const replies = await submit(index, answer)
    assert.equal(replies.length, index)
    assert.equal(replies.at(-1).ok, false)
  })

  test(operation + " never retries an uncertain transport", async () => {
    await assert.rejects(submit(index, () => { throw new DOMException("deadline", "TimeoutError") }), { name: "TimeoutError" })
  })
}
