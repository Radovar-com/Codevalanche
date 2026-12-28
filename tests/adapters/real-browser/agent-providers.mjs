// Optional offline process probe on Windows. The real provider CLI and the
// packaged MCP executable talk exclusively to synthetic loopback services.
// Run with node --test tests/adapters/real-browser/agent-providers.mjs and supply the
// compiled CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE and the desired test CLI(s).
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { messagesTurn, responsesTurn } from "../../_helpers/nativeRunRepair/fakeCloud.mts"
import { echo, fixture, runClaude, server } from "./provider-fixture.mjs"
import { getEnvironment } from "../../../lib/config/environment.ts"

const bridge = getEnvironment().CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE
const codex = getEnvironment().CODEVALANCHE_TEST_CODEX_EXE
const claude = getEnvironment().CODEVALANCHE_TEST_CLAUDE_EXE

async function codexSession(binary, cwd, env, run) {
  const child = spawn(binary, ["app-server", "--stdio"], { cwd, env, windowsHide: true })
  const pending = new Map()
  const completion = Promise.withResolvers()
  let id = 0
  let diagnostic = ""
  child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-600) })
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n")
  const lines = createInterface({ input: child.stdout })
  lines.on("line", line => {
    const frame = JSON.parse(line)
    if (frame.method === "turn/completed") completion.resolve(frame.params.turn)
    if (frame.method === "item/tool/call" && frame.params.tool === "browser_open") {
      send({ id: frame.id, result: { success: true, contentItems: [{ type: "inputText", text: "synthetic-embedded" }] } })
      return
    }
    if (frame.method === "mcpServer/elicitation/request" && frame.params.serverName === server &&
        frame.params._meta?.codex_approval_kind === "mcp_tool_call") {
      send({ id: frame.id, result: { action: "accept", content: {} } })
      return
    }
    if (frame.method) return
    const waiter = pending.get(frame.id)
    if (!waiter) return
    pending.delete(frame.id)
    if (frame.error) waiter.reject(new Error(JSON.stringify(frame.error)))
    else waiter.resolve(frame.result)
  })
  child.once("exit", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Codex exited " + diagnostic))
  })
  async function rpc(method, params) {
    const waiter = Promise.withResolvers()
    pending.set(++id, waiter)
    const timer = setTimeout(() => waiter.reject(new Error(method + " timed out " + diagnostic)), 45000)
    send({ id, method, params })
    return waiter.promise.finally(() => clearTimeout(timer))
  }
  try {
    const init = await rpc("initialize", { clientInfo: { name: "connected_browser_test", version: "1" }, capabilities: { experimentalApi: true } })
    assert.equal(path.resolve(init.codexHome).toLowerCase(), path.resolve(env.CODEX_HOME).toLowerCase())
    send({ method: "initialized", params: {} })
    await run(rpc, async () => {
      const timer = setTimeout(() => completion.reject(new Error("Missing turn/completed")), 45000)
      return completion.promise.finally(() => clearTimeout(timer))
    })
  } finally {
    const exit = once(child, "exit")
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 6000)
    if (child.exitCode === null && !child.signalCode) await exit
    clearTimeout(timer)
    lines.close()
  }
}

test("Codex can enable the connected browser only on resume then restore an ordinary turn", {
  skip: !bridge || !codex,
}, async t => {
  const issued = new Set()
  const { env, cwd, cloud, calls, file } = await fixture(t, "codex", req => {
    const prompt = JSON.stringify(req.body.input.filter(i => i.role === "user").at(-1))
    const stage = /test-(before|active|after)/u.exec(prompt)?.[1]
    if (stage && !issued.has(stage)) {
      issued.add(stage)
      const name = stage === "active" ? "mcp__studio_user_browser__browser_status" : "browser_open"
      return responsesTurn([{ kind: "custom_tool_call", name: "exec", input: "text(await tools." + name + "({}))" }])
    }
    return responsesTurn([{ kind: "text", text: "ok" }])
  })
  env.CODEX_HOME = path.join(env.HOME, "codex")
  await mkdir(env.CODEX_HOME)
  const settings = path.join(env.CODEX_HOME, "config.toml")
  const original = [
    'model="gpt-5.6-sol"', 'model_provider="fixture"', 'cli_auth_credentials_store="file"',
    'web_search="disabled"', 'check_for_update_on_startup=false', '[analytics]', 'enabled=false',
    '[feedback]', 'enabled=false', '[model_providers.fixture]', 'name="fixture"',
    'base_url="' + cloud.base + '/v1"', 'wire_api="responses"', 'requires_openai_auth=false',
    '[projects.' + JSON.stringify(cwd.toLowerCase()) + ']', 'trust_level="trusted"', '',
  ].join("\n")
  await writeFile(settings, original)
  let threadId
  for (const stage of ["before", "active", "after"]) {
    await codexSession(codex, cwd, env, async (rpc, completed) => {
      const config = stage === "active" ? {
        "mcp_servers.studio_user_browser.enabled": true,
        "mcp_servers.studio_user_browser.command": bridge,
        "mcp_servers.studio_user_browser.args": ["--codevalanche-user-browser-config", file],
        "mcp_servers.studio_user_browser.env_vars": [],
        "mcp_servers.studio_user_browser.tool_timeout_sec": 240,
      } : {}
      const params = { cwd, model: "gpt-5.6-sol", approvalPolicy: "on-request", approvalsReviewer: "user", permissions: ":read-only", config }
      const result = threadId
        ? await rpc("thread/resume", { ...params, threadId })
        : await rpc("thread/start", { ...params, ephemeral: false, dynamicTools: [{
            name: "browser_open", description: "Synthetic embedded browser", inputSchema: { type: "object", properties: {} },
          }] })
      if (threadId) {
        assert.equal(result.thread.id, threadId)
        const history = JSON.stringify(await rpc("thread/read", { threadId, includeTurns: true }))
        assert.ok(history.includes("test-before"))
        if (stage === "after") assert.ok(history.includes("test-active"))
      }
      threadId = result.thread.id
      const start = cloud.requests.length
      const { turn } = await rpc("turn/start", { threadId, input: [{ type: "text", text: "test-" + stage, text_elements: [] }] })
      const done = await completed()
      assert.equal(done.id, turn.id)
      assert.equal(done.status, "completed", JSON.stringify(done.error))
      const outputs = cloud.requests.slice(start).flatMap(r => r.body?.input ?? []).filter(i => i.type === "custom_tool_call_output")
      const output = JSON.stringify(outputs.at(-1) ?? null)
      assert.ok(output.includes(stage === "active" ? echo : "synthetic-embedded"), stage + " " + output.slice(0, 400))
      const status = await rpc("mcpServerStatus/list", { threadId })
      const current = status.data.find(s => s.name === server)
      if (stage === "active") {
        assert.equal(current?.runtimeStatus, "connected")
        assert.equal(Object.keys(current.tools).length, 28)
        assert.ok(current.tools.browser_user_screenshot)
      } else {
        assert.equal(current, undefined)
      }
    })
  }
  assert.deepEqual(calls, ["browser_status"])
  assert.equal(await readFile(settings, "utf8"), original)
})

test("Claude Code discovers the MCP catalog and calls browser_status without an account", {
  skip: !bridge || !claude,
}, async t => {
  const name = "mcp__codevalanche_permission__browser_status"
  const { env, cwd, cloud, calls, file } = await fixture(t, "claude", req => {
    const prompt = JSON.stringify(req.body?.messages ?? [])
    if (prompt.includes("ask-browser") && !prompt.includes("tool_result")) {
      return messagesTurn([{ kind: "tool_use", name, input: {} }])
    }
    return messagesTurn([{ kind: "text", text: "done" }])
  })
  const init = await runClaude({ env, cwd, cloud, file }, [name])
  assert.ok(init?.tools?.includes(name))
  assert.ok(init.tools.includes("mcp__codevalanche_permission__browser_user_screenshot"))
  assert.ok(!init.tools.includes("mcp__codevalanche_permission__browser_open"))
  assert.deepEqual(calls, ["browser_status"])
  assert.ok(cloud.requests.some(r => JSON.stringify(r.body?.messages ?? []).includes(echo)))
})

test("Claude search uses the accessible references returned to the model", {
  skip: !bridge || !claude,
}, async () => {
  const { providerSearch } = await import("./provider-search.mjs")
  const origin = "http://127.0.0.1:12345"
  const expected = [
    ["tab_open", { url: origin + "/" }, { title: "Catalogue" }],
    ["read_page", {}, { nodes: [{ name: "Search", ref: "input-5" }, { name: "Search towns", ref: "button-4" }] }],
    ["type", { ref: "input-5", text: "town" }, { changed: true }],
    ["click", { ref: "button-4" }, { clicked: true }],
    ["get_text", {}, { text: "Results\nLund, Łódź, Visby\nNext" }],
  ]
  const result = await providerSearch({ origin, call: async (action, args) => {
    const [name, data, reply] = expected.shift()
    assert.equal(action, name)
    assert.deepEqual(args, data)
    return reply
  } })
  assert.equal(result.title, "Catalogue")
  assert.deepEqual(result.results, ["Lund", "Łódź", "Visby"])
  assert.equal(expected.length, 0)
})
