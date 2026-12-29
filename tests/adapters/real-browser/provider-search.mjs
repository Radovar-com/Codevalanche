// Test-only scripted Messages provider. It obtains refs and the three answers
// from the actual MCP messages Claude sent back, never from the browser driver.
import assert from "node:assert/strict"
import { messagesTurn } from "../../_helpers/nativeRunRepair/fakeCloud.mts"
import { fixture, runClaude } from "./provider-fixture.mjs"

const steps = ["tab_open", "read_page", "type", "click", "get_text"]
const prefix = "mcp__codevalanche_permission__browser_user_"
const done = () => messagesTurn([{ kind: "text", text: "done" }])

export async function providerSearch({ origin, call }) {
  const local = new URL(origin)
  assert.equal(local.hostname, "127.0.0.1")
  assert.equal(local.origin, origin)
  const url = origin + "/"
  const cleanup = [], issued = [], calls = []
  let title, results, problem
  function model(req) {
    const history = req.body?.messages ?? []
    if (!JSON.stringify(history).includes("ask-browser") || problem || results) return done()
    try {
      const blocks = history.flatMap(m => Array.isArray(m.content) ? m.content : [])
      const replies = blocks.filter(b => b.type === "tool_result" && b.tool_use_id.startsWith("toolu_search_")).map(b => {
        assert.ok(!b.is_error)
        const text = typeof b.content === "string" ? b.content : b.content.find(part => part.type === "text").text
        const data = JSON.parse(text)
        assert.equal(data.untrusted, true)
        return data.result
      })
      const index = replies.length
      assert.equal(index, issued.length)
      if (index >= 1) title = replies[0].title
      if (index === steps.length) {
        const match = replies.at(-1).text.match(/Lund, Łódź, Visby/u)
        assert.ok(match, "Missing town results")
        results = match[0].split(", ")
        return messagesTurn([{ kind: "text", text: results.join(", ") }])
      }
      const ref = name => {
        const node = replies[1].nodes.find(n => n.name === name && n.ref)
        assert.ok(node, "Missing " + name)
        return node.ref
      }
      const action = steps[index]
      const input = {
        tab_open: () => ({ url }),
        type: () => ({ ref: ref("Search"), text: "town" }),
        click: () => ({ ref: ref("Search towns") }),
      }[action]?.() ?? {}
      issued.push({ action, input })
      return messagesTurn([{ kind: "tool_use", id: "toolu_search_" + index, name: prefix + action, input }])
    } catch (error) {
      problem = error
      return done()
    }
  }
  async function route(tool, args) {
    const { action, input } = issued[calls.length]
    assert.equal(tool, "browser_user_" + action)
    assert.deepEqual(args, input)
    calls.push(action)
    const result = await call(action, args)
    return JSON.stringify({ untrusted: true, result })
  }
  try {
    const ctx = await fixture({ after: fn => cleanup.push(fn) }, "claude", model, route)
    await runClaude(ctx, steps.map(action => prefix + action))
    if (ctx.errors.length) throw ctx.errors[0]
    if (problem) throw problem
    assert.deepEqual(calls, steps)
    assert.ok(results, "Claude must send the last result to the local model")
    return { title, results, calls }
  } finally {
    for (const close of cleanup.reverse()) await close()
  }
}
