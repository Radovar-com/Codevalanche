// Isolated real provider processes, a loopback model and a test-only MCP
// callback. No application profile, signed-in session or account is used.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { startFakeCloud } from "../../_helpers/nativeRunRepair/fakeCloud.mts"
import { isolatedEnv } from "../../_helpers/nativeRunRepair/realHarness.mts"
import { getEnvironment } from "../../../lib/config/environment.ts"

const bridge = getEnvironment().CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE
const claude = getEnvironment().CODEVALANCHE_TEST_CLAUDE_EXE
export const echo = "synthetic-browser-available"
export const server = "studio_user_browser"

export async function fixture(t, name, model, route) {
  assert.ok(bridge && path.isAbsolute(bridge), "Set CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE")
  const root = await mkdtemp(path.join(os.tmpdir(), "connected-browser-" + name + "-"))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const env = { ...isolatedEnv(root), PATH: path.dirname(process.execPath) }
  const cwd = path.join(root, "workspace")
  const dir = path.join(root, "codevalanche-claude-permission-run-fixture")
  await Promise.all([mkdir(cwd), mkdir(dir)])
  const cloud = await startFakeCloud(model)
  t.after(() => cloud.close())
  const token = randomUUID()
  const calls = [], errors = []
  const endpoint = http.createServer(async (req, res) => {
    const bytes = []
    for await (const chunk of req) bytes.push(chunk)
    let body
    try { body = JSON.parse(Buffer.concat(bytes)) } catch { res.writeHead(400).end(); return }
    if (req.url !== "/permission" || req.headers.authorization !== "Bearer " + token ||
        body.kind !== "user_browser" || (!route && body.tool !== "browser_status")) {
      res.writeHead(403).end()
      return
    }
    calls.push(body.tool)
    try {
      const text = route ? await route(body.tool, body.arguments) : echo
      res.end(JSON.stringify({ content: [{ type: "text", text }] }))
    } catch (error) {
      res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: "test route failed" }] }))
      errors.push(error)
    }
  })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  t.after(() => new Promise(resolve => { endpoint.closeAllConnections(); endpoint.close(resolve) }))
  const file = path.join(dir, "mcp.json")
  const settings = { command: bridge, args: [], env: {
    CODEVALANCHE_PERMISSION_TOKEN: token,
    CODEVALANCHE_PERMISSION_URL: "http://127.0.0.1:" + endpoint.address().port + "/permission",
    CODEVALANCHE_USER_BROWSER_TOOLS_ENABLED: "1",
    CODEVALANCHE_USER_BROWSER_SCREENSHOT_ENABLED: "1",
  } }
  await writeFile(file, JSON.stringify({ mcpServers: { [name === "codex" ? server : "codevalanche_permission"]: settings } }))
  return { env, cwd, cloud, calls, file, errors }
}

export async function runClaude({ env, cwd, cloud, file }, names) {
  assert.ok(claude && path.isAbsolute(claude), "Set CODEVALANCHE_TEST_CLAUDE_EXE")
  Object.assign(env, {
    ANTHROPIC_BASE_URL: cloud.base,
    ANTHROPIC_AUTH_TOKEN: "synthetic-loopback-only",
    CLAUDE_CONFIG_DIR: path.join(env.HOME, "claude"),
    CLAUDE_CODE_GIT_BASH_PATH: getEnvironment().CLAUDE_CODE_GIT_BASH_PATH ?? "C:\\Program Files\\Git\\bin\\bash.exe",
    ENABLE_TOOL_SEARCH: "false",
  })
  await mkdir(env.CLAUDE_CONFIG_DIR)
  const child = spawn(claude, [
    "--print", "--verbose", "--output-format", "stream-json", "--model", "sonnet",
    "--mcp-config", file, "--strict-mcp-config", "--allowedTools", ...names, "--", "ask-browser",
  ], { env, cwd, windowsHide: true, timeout: 90000 })
  child.stdin.end()
  let out = "", error = ""
  child.stdout.on("data", chunk => { out += chunk })
  child.stderr.on("data", chunk => { error += chunk })
  const [code] = await once(child, "close")
  assert.equal(code, 0, error.slice(-600))
  const init = out.split("\n").filter(Boolean).map(s => JSON.parse(s)).find(f => f.subtype === "init")
  return init
}
