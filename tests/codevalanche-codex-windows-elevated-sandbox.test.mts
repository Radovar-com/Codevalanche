// Owner, 19 Oct 2026 (option 1): an approved edit/delete in a SUBFOLDER failed
// under Codex's unelevated restricted-token sandbox ("cannot enforce split
// writable root sets directly"). Codex's own ELEVATED Windows sandbox enforces
// them. These pin how a run adopts it: only on Windows, only when the
// person's own Codex selects it and Codex itself says its setup is ready, and
// never by changing anything otherwise. No real CLI, UAC prompt or model runs.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import {
  CODEX_WINDOWS_ELEVATED_SANDBOX_THREAD_CONFIG,
  probeCodevalancheCodexWindowsElevatedSandbox,
  projectCodexWindowsElevatedSandboxStatus,
  readCodevalancheCodexWindowsElevatedSandboxStatus,
  readCodexWindowsElevatedSandboxStatus,
  resolveCodexWindowsElevatedSandboxThreadConfig,
  shareCodexWindowsElevatedSandboxSetup,
  startCodevalancheCodexWindowsElevatedSandboxSetup,
} from "../lib/desktop/codexCliWindowsElevatedSandbox.ts"

type Handler = (message: Record<string, unknown>, reply: (result: unknown) => void, notify: (method: string, params: unknown) => void) => void

class ScriptedCodexAppServer extends EventEmitter {
  pid = 7419
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  readonly requests: Record<string, unknown>[] = []
  private input = ""
  private readonly handler: Handler
  constructor(handler: Handler) {
    super()
    this.handler = handler
    this.stdin.on("data", (chunk) => {
      this.input += String(chunk)
      let newline = this.input.indexOf("\n")
      while (newline >= 0) {
        const line = this.input.slice(0, newline)
        this.input = this.input.slice(newline + 1)
        if (line.trim()) this.handle(JSON.parse(line) as Record<string, unknown>)
        newline = this.input.indexOf("\n")
      }
    })
  }
  kill() { queueMicrotask(() => this.emit("close", 0, null)); return true }
  private send(value: unknown) { this.stdout.write(`${JSON.stringify(value)}\n`) }
  private handle(message: Record<string, unknown>) {
    if (!("id" in message)) return
    this.requests.push(message)
    const id = message.id
    this.handler(message, (result) => this.send({ id, result }), (method, params) => this.send({ method, params }))
  }
}

test("a generated home (local model, API key) follows the person's own Codex and shares its setup", async () => {
  const shared: Array<{ sourceHome: string; home: string }> = []
  const asked: string[] = []
  const config = await resolveCodexWindowsElevatedSandboxThreadConfig({
    platform: "win32", runHome: "C:\\data\\codex-local-homes\\scope", sourceHome: "C:\\Users\\p\\.codex", generatedHome: true,
    probe: async (home) => { asked.push(home); return true },
    share: async (input) => { shared.push(input); return true },
  })
  assert.deepEqual(config, CODEX_WINDOWS_ELEVATED_SANDBOX_THREAD_CONFIG)
  assert.deepEqual(asked, ["C:\\Users\\p\\.codex"])
  assert.deepEqual(shared, [{ sourceHome: "C:\\Users\\p\\.codex", home: "C:\\data\\codex-local-homes\\scope" }])
})

test("nothing changes when the probe says no, fails, or the setup cannot be shared", async () => {
  const base = { platform: "win32" as const, runHome: "C:\\data\\codex-local-homes\\scope", sourceHome: "C:\\Users\\p\\.codex", generatedHome: true }
  let shares = 0
  assert.equal(await resolveCodexWindowsElevatedSandboxThreadConfig({ ...base, probe: async () => false, share: async () => { shares++; return true } }), null)
  assert.equal(shares, 0, "no junction is made for a setup that is not ready")
  assert.equal(await resolveCodexWindowsElevatedSandboxThreadConfig({ ...base, probe: async () => { throw new Error("spawn failed") } }), null)
  assert.equal(await resolveCodexWindowsElevatedSandboxThreadConfig({ ...base, probe: async () => true, share: async () => false }), null)
})

test("Settings status follows Codex's own config mode and readiness verdict", async () => {
  assert.equal(projectCodexWindowsElevatedSandboxStatus("elevated", "ready").state, "ready")
  assert.equal(projectCodexWindowsElevatedSandboxStatus("elevated", "updateRequired").state, "updateNeeded")
  assert.equal(projectCodexWindowsElevatedSandboxStatus(null, "notConfigured").state, "setupNeeded")
  // Codex answers "ready" for an unelevated config: that is not the elevated sandbox.
  assert.equal(projectCodexWindowsElevatedSandboxStatus("unelevated", "ready").state, "setupNeeded")
  const calls: string[] = []
  const status = await readCodexWindowsElevatedSandboxStatus({
    request: (async (method: string) => {
      calls.push(method)
      return method === "config/read" ? { config: { windows: { sandbox: "elevated" } } } : { status: "ready" }
    }) as never,
  })
  assert.deepEqual(status, { mode: "elevated", readiness: "ready", state: "ready" })
  assert.deepEqual(calls, ["config/read", "windowsSandbox/readiness"])
})

test("the run-time probe asks nothing when the setup files are absent", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-ws-probe-"))
  try {
    let spawned = 0
    const ready = await probeCodevalancheCodexWindowsElevatedSandbox({
      home, executablePath: process.execPath, env: {}, cwd: home, platform: "win32",
      spawnImpl: (() => { spawned++; throw new Error("must not spawn") }) as never,
    })
    assert.equal(ready, false)
    assert.equal(spawned, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the run-time probe asks Codex, in the home it names, once per unchanged setup", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-ws-probe-"))
  try {
    mkdirSync(path.join(home, ".sandbox")); mkdirSync(path.join(home, ".sandbox-secrets"))
    writeFileSync(path.join(home, ".sandbox", "setup_marker.json"), "{}")
    writeFileSync(path.join(home, ".sandbox-secrets", "sandbox_users.json"), "{}")
    const homes: string[] = []
    const spawnImpl = ((_exe: string, _args: string[], options: { env: Record<string, string> }) => {
      homes.push(options.env.CODEX_HOME)
      return new ScriptedCodexAppServer((message, reply) => {
        if (message.method === "initialize") return reply({ userAgent: "codex-cli/0.162.1" })
        if (message.method === "config/read") return reply({ config: { windows: { sandbox: "elevated" } } })
        if (message.method === "windowsSandbox/readiness") return reply({ status: "ready" })
        reply(null)
      }) as never
    }) as never
    const input = { home, executablePath: process.execPath, env: { CODEX_HOME: "elsewhere" }, cwd: home, platform: "win32" as const, spawnImpl, terminateProcessTree: () => false }
    assert.equal(await probeCodevalancheCodexWindowsElevatedSandbox(input), true)
    assert.equal(await probeCodevalancheCodexWindowsElevatedSandbox(input), true)
    assert.deepEqual(homes, [home], "asked once, in the probed home")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("Settings' setup action is Codex's own windowsSandbox/setupStart and waits for its completion", async () => {
  let server!: ScriptedCodexAppServer
  const spawnImpl = (() => {
    server = new ScriptedCodexAppServer((message, reply, notify) => {
      switch (message.method) {
        case "initialize": return reply({ userAgent: "codex-cli/0.162.1" })
        case "windowsSandbox/setupStart":
          reply({ started: true })
          return void setImmediate(() => notify("windowsSandbox/setupCompleted", { mode: "elevated", success: true, error: null }))
        case "config/read": return reply({ config: { windows: { sandbox: "elevated" } } })
        case "windowsSandbox/readiness": return reply({ status: "ready" })
        default: return reply(null)
      }
    })
    return server as never
  }) as never
  const result = await startCodevalancheCodexWindowsElevatedSandboxSetup({ executablePath: process.execPath, env: { CODEX_HOME: "C:\\Users\\p\\.codex" }, cwd: os.tmpdir(), platform: "win32", spawnImpl, terminateProcessTree: () => false })
  assert.deepEqual(result, { ok: true, status: { mode: "elevated", readiness: "ready", state: "ready" } })
  const setup = server.requests.find((request) => request.method === "windowsSandbox/setupStart")
  assert.deepEqual(setup?.params, { mode: "elevated" })
})

test("a setup Windows or the person declined is reported, not pretended", async () => {
  const spawnImpl = (() => new ScriptedCodexAppServer((message, reply, notify) => {
    if (message.method === "initialize") return reply({ userAgent: "codex-cli/0.162.1" })
    if (message.method === "windowsSandbox/setupStart") {
      reply({ started: true })
      return void setImmediate(() => notify("windowsSandbox/setupCompleted", { mode: "elevated", success: false, error: "orchestrator_helper_launch_canceled" }))
    }
    reply(null)
  }) as never) as never
  const result = await startCodevalancheCodexWindowsElevatedSandboxSetup({ executablePath: process.execPath, env: {}, cwd: os.tmpdir(), platform: "win32", spawnImpl, terminateProcessTree: () => false })
  assert.deepEqual(result, { ok: false, error: "orchestrator_helper_launch_canceled" })
})

test("Settings' read is the same two native questions", async () => {
  const spawnImpl = (() => new ScriptedCodexAppServer((message, reply) => {
    if (message.method === "initialize") return reply({ userAgent: "codex-cli/0.162.1" })
    if (message.method === "config/read") return reply({ config: {} })
    if (message.method === "windowsSandbox/readiness") return reply({ status: "notConfigured" })
    reply(null)
  }) as never) as never
  assert.deepEqual(
    await readCodevalancheCodexWindowsElevatedSandboxStatus({ executablePath: process.execPath, env: {}, cwd: os.tmpdir(), platform: "win32", spawnImpl, terminateProcessTree: () => false }),
    { mode: null, readiness: "notConfigured", state: "setupNeeded" },
  )
})

test("sharing the setup makes two junctions and never replaces what is there", { skip: process.platform !== "win32" }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-ws-share-"))
  try {
    const source = path.join(root, "own"), home = path.join(root, "generated")
    mkdirSync(path.join(source, ".sandbox"), { recursive: true }); mkdirSync(path.join(source, ".sandbox-secrets"))
    writeFileSync(path.join(source, ".sandbox", "setup_marker.json"), "marker")
    mkdirSync(path.join(home, ".sandbox-secrets"), { recursive: true })
    assert.equal(await shareCodexWindowsElevatedSandboxSetup({ sourceHome: source, home }), true)
    assert.equal(lstatSync(path.join(home, ".sandbox")).isSymbolicLink(), true)
    assert.equal(readFileSync(path.join(home, ".sandbox", "setup_marker.json"), "utf8"), "marker")
    assert.equal(lstatSync(path.join(home, ".sandbox-secrets")).isSymbolicLink(), false, "an existing folder is left alone")
    assert.equal(await shareCodexWindowsElevatedSandboxSetup({ sourceHome: source, home }), true, "idempotent")
  } finally {
    // Remove the junction itself first so nothing behind it is touched.
    const link = path.join(root, "generated", ".sandbox")
    if (existsSync(link)) rmSync(link, { force: true })
    rmSync(root, { recursive: true, force: true })
  }
})
