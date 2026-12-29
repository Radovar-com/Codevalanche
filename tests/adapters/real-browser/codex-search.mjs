// A local Responses model drives the real Codex CLI. Only the resumed turn
// has the browser MCP server. All page data comes back through tool outputs.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { lastUserTexts, responsesTurn } from "../../_helpers/nativeRunRepair/fakeCloud.mts"
import { fixture, server } from "./provider-fixture.mjs"
import { getEnvironment } from "../../../lib/config/environment.ts"

const steps = ["tab_open", "read_page", "type", "click", "get_text"]
const prompt = "Search for town in the local catalogue and return the first three results."
const modelName = "gpt-5.6-sol"
const done = (text = "ok") => responsesTurn([{ kind: "text", text }])

// One app-server process per turn, as in agent-providers.mjs. Closing the
// first process makes resume depend on the persisted temporary conversation.
async function codexTurn({ env, cwd, file }, threadId) {
  const binary = getEnvironment().CODEVALANCHE_TEST_CODEX_EXE
  assert.ok(binary && path.isAbsolute(binary), "Set CODEVALANCHE_TEST_CODEX_EXE")
  const child = spawn(binary, ["app-server", "--stdio"], { cwd, env, windowsHide: true })
  const lines = createInterface({ input: child.stdout })
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n")
  const completion = Promise.withResolvers()
  let id = 0, pending, diagnostic = ""
  child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-600) })
  const closed = new Promise(resolve => child.once("close", resolve))
  child.on("error", error => pending?.reject(error))
  child.stdin.on("error", error => pending?.reject(error))
  child.once("close", () => pending?.reject(new Error("Codex exited " + diagnostic)))
  lines.on("line", line => {
    let frame
    try { frame = JSON.parse(line) } catch (error) { pending?.reject(error); return }
    if (frame.method === "turn/completed") completion.resolve(frame.params.turn)
    if (threadId && frame.method === "mcpServer/elicitation/request" &&
        frame.params.serverName === server && frame.params._meta?.codex_approval_kind === "mcp_tool_call") {
      send({ id: frame.id, result: { action: "accept", content: {} } })
    }
    if (frame.method || frame.id !== id) return
    if (frame.error) pending.reject(new Error(JSON.stringify(frame.error)))
    else pending.resolve(frame.result)
  })
  function wait(method, waiter) {
    pending = waiter
    const timer = setTimeout(() => waiter.reject(new Error(method + " timed out " + diagnostic)), 45000)
    return waiter.promise.finally(() => clearTimeout(timer))
  }
  function rpc(method, params) {
    const reply = wait(method, Promise.withResolvers())
    send({ id: ++id, method, params })
    return reply
  }
  try {
    const init = await rpc("initialize", {
      clientInfo: { name: "connected_browser_search", version: "1" }, capabilities: { experimentalApi: true },
    })
    assert.equal(path.resolve(init.codexHome).toLowerCase(), path.resolve(env.CODEX_HOME).toLowerCase())
    send({ method: "initialized", params: {} })
    const params = { cwd, model: modelName, approvalPolicy: "on-request", approvalsReviewer: "user", permissions: ":read-only" }
    const { thread } = threadId
      ? await rpc("thread/resume", { ...params, threadId, config: {
          [`mcp_servers.${server}.enabled`]: true,
          [`mcp_servers.${server}.command`]: getEnvironment().CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE,
          [`mcp_servers.${server}.args`]: ["--codevalanche-user-browser-config", file],
          [`mcp_servers.${server}.env_vars`]: [],
          [`mcp_servers.${server}.tool_timeout_sec`]: 240,
        } })
      : await rpc("thread/start", { ...params, ephemeral: false })
    if (threadId) {
      assert.equal(thread.id, threadId)
      const history = await rpc("thread/read", { threadId, includeTurns: true })
      assert.match(JSON.stringify(history.thread.turns), /before-search/u)
    }
    const text = threadId ? prompt : "before-search"
    const { turn } = await rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text, text_elements: [] }] })
    const finished = await wait("turn/completed", completion)
    assert.equal(finished.id, turn.id)
    assert.equal(finished.status, "completed", JSON.stringify(finished.error))
    const history = await rpc("thread/read", { threadId: thread.id, includeTurns: true })
    const last = history.thread.turns.at(-1)
    assert.equal(last.id, turn.id)
    return { threadId: thread.id, answer: last.items.findLast(item => item.type === "agentMessage")?.text }
  } finally {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 6000)
    try { await closed } finally { clearTimeout(timer); lines.close() }
  }
}

export async function codexSearch({ origin, call }) {
  const local = new URL(origin)
  assert.equal(local.hostname, "127.0.0.1")
  assert.equal(local.origin, origin)
  const cleanup = [], issued = [], calls = []
  let title, results, problem
  function model(req) {
    if (!lastUserTexts(req.body).includes(prompt) || problem || results) return done()
    try {
      const replies = req.body.input.filter(i => i.type === "custom_tool_call_output" && i.call_id.startsWith("call_search_"))
        .map((item, index) => {
          assert.equal(item.call_id, "call_search_" + index)
          // Codex prefixes the script output with a separate timing block.
          const output = typeof item.output === "string" ? item.output : item.output.findLast(p => p.type === "input_text").text
          const data = JSON.parse(output)
          assert.equal(data.untrusted, true)
          return data.result
        })
      const index = replies.length
      assert.equal(index, issued.length)
      if (index === 1) title = replies[0].title
      if (index === steps.length) {
        const match = replies.at(-1).text.match(/(\p{L}+),\s*(\p{L}+),\s*(\p{L}+)/u)
        assert.ok(match, "Missing town results")
        results = match.slice(1)
        return done(results.join(", "))
      }
      const ref = name => {
        const node = replies[1].nodes.find(n => n.name === name && n.ref)
        assert.ok(node, "Missing " + name)
        return node.ref
      }
      const action = steps[index]
      const args = {
        tab_open: () => ({ url: origin + "/" }),
        type: () => ({ ref: ref("Search"), text: "town" }),
        click: () => ({ ref: ref("Search towns") }),
      }[action]?.() ?? {}
      issued.push({ action, args })
      const tool = `mcp__${server}__browser_user_${action}`
      const input = `text((await tools.${tool}(${JSON.stringify(args)})).content[0].text)`
      return responsesTurn([{ kind: "custom_tool_call", name: "exec", callId: "call_search_" + index, input }])
    } catch (error) {
      problem = error
      return done()
    }
  }
  async function route(tool, args) {
    const expected = issued[calls.length]
    assert.equal(tool, "browser_user_" + expected.action)
    assert.deepEqual(args, expected.args)
    calls.push(expected.action)
    const result = await call(expected.action, args)
    return JSON.stringify({ untrusted: true, result })
  }
  try {
    const ctx = await fixture({ after: fn => cleanup.push(fn) }, "codex", model, route)
    const { env, cwd, cloud } = ctx
    env.CODEX_HOME = path.join(env.HOME, "codex")
    await mkdir(env.CODEX_HOME)
    await writeFile(path.join(env.CODEX_HOME, "config.toml"), [
      `model="${modelName}"`, 'model_provider="fixture"', 'cli_auth_credentials_store="file"',
      'web_search="disabled"', 'check_for_update_on_startup=false', '[analytics]', 'enabled=false',
      '[feedback]', 'enabled=false', '[model_providers.fixture]', 'name="fixture"',
      `base_url="${cloud.base}/v1"`, 'wire_api="responses"', 'requires_openai_auth=false',
      `[projects.${JSON.stringify(cwd.toLowerCase())}]`, 'trust_level="trusted"', '',
    ].join("\n"))
    const { threadId } = await codexTurn(ctx)
    assert.ok(threadId)
    const { answer } = await codexTurn(ctx, threadId)
    if (ctx.errors.length) throw ctx.errors[0]
    if (problem) throw problem
    assert.deepEqual(calls, steps)
    assert.ok(results, "Codex must send the last result to the local model")
    assert.equal(answer, results.join(", "))
    return { title, results, calls }
  } finally {
    for (const close of cleanup.reverse()) await close()
  }
}
