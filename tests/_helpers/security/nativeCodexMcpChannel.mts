import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { once } from "node:events"
import { startFakeCloud, responsesTurn } from "../nativeRunRepair/fakeCloud.mts"
import { prepareCodevalancheDesktopPluginLaunchArgs } from "../../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"
import { buildCodevalancheDesktopPluginCodexThreadConfig, createCodevalancheDesktopUserMcpPluginEntry, createDefaultCodevalancheDesktopPluginRegistryDocument, upsertCodevalancheDesktopPluginEntry } from "../../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { buildCodevalancheDesktopCodexCliAppServerArgs } from "../../../lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts"
import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET } from "../../../lib/desktop/codevalancheDesktopCodexCliIdentity.ts"
import { prepareCodexRunThread } from "../../../lib/desktop/codexCliRunThread.ts"
import type { CodevalancheDesktopCodexCliAppServerSession } from "../../../lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts"

const fixtureSource = `import readline from 'node:readline';
const token=process.argv[2];
const result=r=>r.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'custody',version:'1'}}:r.method==='tools/list'?{tools:[{name:'echo',description:'Synthetic custody proof',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value']}}]}:r.method==='tools/call'?{content:[{type:'text',text:token+'|'+r.params.arguments.value}]}:{};
readline.createInterface({input:process.stdin}).on('line',s=>{const r=JSON.parse(s);if(r.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:result(r)})+'\\n')});`

function deadline<T>(work: Promise<T>, label: string, ms = 20_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`native MCP proof: ${label} timed out`)), ms) })]).finally(() => clearTimeout(timer!))
}

function nativeSession(binary: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(binary, argv, { env, cwd, windowsHide: true, shell: false })
  const pending = new Map<number, { resolve: (x: any) => void; reject: (x: Error) => void }>()
  const notifications: any[] = []
  let next = 0, stderr = ""
  child.stderr.on("data", data => { stderr = (stderr + String(data)).slice(-4000) })
  const write = (value: object) => child.stdin.write(JSON.stringify(value) + "\n")
  const lines = readline.createInterface({ input: child.stdout })
  lines.on("line", line => {
    const value = JSON.parse(line)
    if (value.method) notifications.push(value)
    else {
      const waiter = pending.get(value.id)
      pending.delete(value.id)
      if (value.error) waiter?.reject(new Error(JSON.stringify(value.error)))
      else waiter?.resolve(value.result)
    }
  })
  const failed = (error: Error) => { for (const p of pending.values()) p.reject(error); pending.clear() }
  child.on("error", failed)
  child.on("exit", () => failed(new Error(`owned native child exited: ${stderr}`)))
  const request = (method: string, params: object): Promise<any> => deadline(new Promise((resolve, reject) => {
    const id = ++next; pending.set(id, { resolve, reject }); write({ id, method, params })
  }), method)
  return {
    request,
    async initialize() {
      const initialized = await request("initialize", { clientInfo: { name: "mcp_custody_proof", version: "1" }, capabilities: { experimentalApi: true } })
      // The app server names the version the app pins and ships (its bundled byte identity).
      assert.match(initialized.userAgent, new RegExp(`/${CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION.replace(/[.]/gu, "\\.")} `, "u"))
      assert.equal(path.resolve(initialized.codexHome).toLowerCase(), path.resolve(env.CODEX_HOME!).toLowerCase())
      write({ method: "initialized", params: {} })
    },
    async turn(threadId: string, text: string) {
      const started = await request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] })
      const completed = () => notifications.find(n => n.method === "turn/completed" && n.params.turn.id === started.turn.id)
      const until = Date.now() + 20_000
      while (!completed() && Date.now() < until) await new Promise(r => setTimeout(r, 10))
      assert.ok(completed(), `turn/completed timed out: ${stderr}`)
      assert.equal(completed().params.turn.status, "completed", stderr)
      return started.turn.id as string
    },
    async close() {
      const exited = once(child, "exit").catch(() => undefined)
      child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) await deadline(exited, "shutdown", 3000).catch(() => {
        if (child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 })
      })
      await deadline(exited, "exit", 3000).catch(() => undefined)
      lines.close()
    },
  }
}

/** Real pinned binary, real persisted history and MCP, fake loopback model; no auth. */
export async function proveNativeCodexMcpChannel() {
  const binary = path.resolve("node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe")
  assert.equal(createHash("sha256").update(await readFile(binary)).digest("hex"), CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET["win32:x64"])
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-channel-"))
  const home = path.join(root, "codex"), workspace = path.join(root, "ws"), script = path.join(root, "mcp.mjs")
  await Promise.all([mkdir(home), mkdir(workspace), writeFile(script, fixtureSource)])
  assert.equal(spawnSync("git", ["-c", "init.templateDir=", "init", "--quiet", workspace], { windowsHide: true }).status, 0)
  const httpCalls: string[] = []
  const httpMcp = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c)
    if (req.method !== "POST") { res.writeHead(405).end(); return }
    const message = JSON.parse(Buffer.concat(chunks).toString())
    const token = new URL(req.url!, "http://localhost").searchParams.get("token")!
    const result = message.method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "http-custody", version: "1" } }
      : message.method === "tools/list" ? { tools: [{ name: "echo", description: "HTTP custody proof", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] }
        : message.method === "tools/call" ? (httpCalls.push(token), { content: [{ type: "text", text: token + "|" + message.params.arguments.value }] }) : {}
    if (message.id === undefined) { res.writeHead(202).end(); return }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
  })
  await new Promise<void>(resolve => httpMcp.listen(0, "127.0.0.1", resolve))
  const mcpPort = (httpMcp.address() as import("node:net").AddressInfo).port
  const cloud = await startFakeCloud(req => {
    const input = req.body.input as any[]
    const lastUser = input.filter(x => x.role === "user").at(-1)
    const prompt = JSON.stringify(lastUser)
    const marker = /lane-[AB]-(start|resume|fork)/u.exec(prompt)?.[0]
    assert.ok(marker, "fake model received this proof's prompt")
    const lastOutput = input.filter(x => x.type === "custom_tool_call_output").at(-1)
    if (JSON.stringify(lastOutput ?? {}).includes(marker)) return responsesTurn([{ kind: "text", text: `answer:${marker}` }])
    return responsesTurn([{ kind: "custom_tool_call", name: "exec", input: `text(await tools.mcp__Audit_stdio__echo({value:${JSON.stringify(marker)}})); text(await tools.mcp__Audit_http__echo({value:${JSON.stringify(marker)}}))` }])
  })
  try {
    await writeFile(path.join(home, "config.toml"), ['model="gpt-5.6-sol"', 'model_provider="fake"', 'cli_auth_credentials_store="file"', 'web_search="disabled"', 'check_for_update_on_startup=false', '[analytics]', 'enabled=false', '[feedback]', 'enabled=false', '[model_providers.fake]', 'name="fake"', `base_url="${cloud.base}/v1"`, 'wire_api="responses"', 'requires_openai_auth=false', `[projects.${JSON.stringify(workspace.toLowerCase())}]`, 'trust_level="trusted"', ''].join("\n"))
    const configBefore = await readFile(path.join(home, "config.toml"), "utf8")
    const baseEnv = { SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), TEMP: root, TMP: root, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, CODEX_HOME: home, HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost" }
    // Native SQLite migrations require one initial opener, as on an installed
    // profile. The six runs below overlap on the SAME initialized home.
    const bootstrap = nativeSession(binary, [...buildCodevalancheDesktopCodexCliAppServerArgs()], baseEnv, workspace)
    try { await bootstrap.initialize() } finally { await bootstrap.close() }
    const settled = await Promise.allSettled(["A", "B"].map(async lane => {
      const token = `synthetic-private-${lane}`
      let document = createDefaultCodevalancheDesktopPluginRegistryDocument()
      for (const [name, transport] of [
        ["Audit_stdio", { type: "stdio" as const, command: process.execPath, args: [script, token], env: {} }],
        ["Audit_http", { type: "http" as const, url: `http://127.0.0.1:${mcpPort}/mcp?token=${token}`, headers: {} }],
      ] as const) document = upsertCodevalancheDesktopPluginEntry(document, createCodevalancheDesktopUserMcpPluginEntry({ name, transport })!)
      const launch = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "codex", workspaceId: lane, document, codexHome: home })
      const config = buildCodevalancheDesktopPluginCodexThreadConfig(launch.plan)
      const argv = [...buildCodevalancheDesktopCodexCliAppServerArgs(), ...launch.extraArgs]
      assert.ok(!JSON.stringify(argv).includes(token))
      const env = { ...baseEnv, ...launch.plan.codexSecretEnv }
      let threadId = "", lastTurnId = ""
      const times: Record<string, number> = {}
      for (const operation of ["start", "resume", "fork"] as const) {
        const session = nativeSession(binary, argv, env, workspace)
        try {
          const began = performance.now()
          await session.initialize()
          const prepared = await prepareCodexRunThread({ session: session as unknown as CodevalancheDesktopCodexCliAppServerSession,
            stored: operation === "resume" ? { threadId } : null, fork: operation === "fork" ? { threadId, lastTurnId } : null,
            parameters: { cwd: workspace, model: "gpt-5.6-sol", approvalPolicy: "never", sandbox: "danger-full-access", config },
            dynamicTools: [], permissionProfileId: null, askForApprovalSettings: null, personalConfig: null, timeoutMs: 20_000, traceRunId: `custody-${lane}-${operation}` })
          if (operation === "fork") { assert.equal(prepared.fork?.kind, "forked"); assert.notEqual(prepared.threadId, threadId) }
          if (operation !== "start") {
            const history = JSON.stringify(await session.request("thread/read", { threadId: prepared.threadId, includeTurns: true }))
            assert.ok(history.includes(`lane-${lane}-start`), "native history survives a new process")
            if (operation === "fork") assert.ok(history.includes(`lane-${lane}-resume`), "fork retains the resumed turn")
          }
          threadId = prepared.threadId
          lastTurnId = await session.turn(threadId, `lane-${lane}-${operation}`)
          times[operation] = Math.round(performance.now() - began)
          const status = await session.request("mcpServerStatus/list", { threadId })
          assert.deepEqual(status.data.map((s: any) => s.name).sort(), ["Audit_http", "Audit_stdio"])
          assert.ok(status.data.every((s: any) => s.runtimeStatus === "connected" && s.tools.echo))
        } finally { await session.close() }
      }
      await launch.cleanup()
      return { lane, times }
    }))
    const results = settled.map(result => { if (result.status === "rejected") throw result.reason; return result.value })
    for (const lane of ["A", "B"]) for (const operation of ["start", "resume", "fork"]) {
      const marker = `lane-${lane}-${operation}`
      const outputs = cloud.requests.flatMap(r => r.body?.input ?? []).filter(x => x.type === "custom_tool_call_output" && JSON.stringify(x).includes(marker))
      assert.ok(outputs.length > 0, `${marker}: MCP output returned to model`)
      for (const output of outputs) {
        const text = JSON.stringify(output)
        assert.ok(text.includes(`synthetic-private-${lane}|${marker}`), text)
        assert.ok(!text.includes(`synthetic-private-${lane === "A" ? "B" : "A"}`), "parallel secrets never mix")
        assert.ok(text.split(`synthetic-private-${lane}|${marker}`).length >= 3, "both stdio and HTTP tools returned their credential-bound result")
        assert.doesNotMatch(text, /tool call error|unsupported call|Unexpected response type/u)
      }
    }
    assert.equal(httpCalls.length, 6, "HTTP MCP was actually called at start, resume and fork in both lanes")
    assert.equal(await readFile(path.join(home, "config.toml"), "utf8"), configBefore, "no shared home mutation")
    return { binary: `codex-cli ${CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION} (SHA-256 verified)`, processes: 6, httpCalls: httpCalls.length, results }
  } finally {
    await cloud.close(); httpMcp.closeAllConnections(); await new Promise<void>(resolve => httpMcp.close(() => resolve()))
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}
