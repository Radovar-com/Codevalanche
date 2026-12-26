// Real control/host, prepared from this worktree, with a scripted loopback
// backing engine and a synthetic GGUF in a private temporary directory.
//
// Round 2 (A1): the start goes through the PRODUCTION llama path -- the real
// planner, the host's independent admission and its reconciliation of the
// engine's startup diagnostics -- so the binaries are the test-runtime-pack
// build and every stack gets a test runtime activation whose attested payload
// is the stand-in's shim (tests/_helpers/localEngineRepair/testRuntimePack.mts).
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { tinyTensorGguf } from "../fixtures/local-engine-facade/makeTinyGguf.mjs"
import { prepareTestRuntimePackEngine, writeTestRuntimePack } from "../_helpers/localEngineRepair/testRuntimePack.mts"

const here = path.dirname(fileURLToPath(import.meta.url))
export const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "local-facade-repairs-"))
const engine = process.platform === "win32" ? await prepareTestRuntimePackEngine() : null
export const CONTROL_EXE = engine?.control ?? ""
export const HOST_EXE = engine?.host ?? ""
export const BIN_DIR = path.dirname(CONTROL_EXE)
export const MODEL_GGUF = path.join(SCRATCH, "model", "l10b-tiny.gguf")
export const FAKE_SCRIPT = path.join(here, "../fixtures/local-engine-facade/fakeLlama.mjs")
export const MODEL_TAG = "l10b-tiny"

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function prerequisites(): string | null {
  if (!fs.existsSync(MODEL_GGUF)) { fs.mkdirSync(path.dirname(MODEL_GGUF), { recursive: true }); tinyTensorGguf(MODEL_GGUF) }
  for (const f of [CONTROL_EXE, HOST_EXE, MODEL_GGUF]) if (!fs.existsSync(f)) return `missing ${f}`
  return null
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)) })
    s.on("error", reject)
  })
}

export type Step = Record<string, unknown>
export type RoundSpec = { status?: number; body?: unknown; headers?: Record<string, string>; steps?: Step[]; delayMs?: number }
export type Scenarios = Record<string, { rounds: RoundSpec[]; overflowAboveChars?: number; rejectInvalidToolArguments?: boolean; roundByRequest?: boolean }>

// ---- small builders for llama-server style chunks
export const text = (content: string): Step => ({ chunk: { delta: { content } } })
export const toolStart = (index: number, id: string, name: string, args = ""): Step => ({ chunk: { delta: { tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] } } })
export const finish = (finish_reason: string): Step => ({ chunk: { delta: {}, finish_reason } })
export const usageChunk = (prompt_tokens: number, completion_tokens: number, timings?: Record<string, number>): Step =>
  ({ chunk: { noChoices: true, delta: {}, usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }, ...(timings ? { timings } : {}) } })
export const DONE: Step = { done: true }
export const wait = (ms: number): Step => ({ wait: ms })

export type SseEvent = { event: string; data: any; raw: string; tMs: number; comment?: boolean }
export type SseResult = { status: number; headers: http.IncomingHttpHeaders; events: SseEvent[]; text: string; ended: boolean; error?: string; totalMs: number; bytes: Buffer }

export type Stack = {
  root: string
  port: number
  hostPort: number
  token: string
  fakeDir: string
  base: string
  child: ChildProcess
  stderr: string[]
  request(method: string, p: string, body?: unknown, opts?: { timeoutMs?: number; headers?: Record<string, string> }): Promise<{ status: number; text: string; json: any; headers: http.IncomingHttpHeaders }>
  responses(body: unknown, opts?: SseOpts): Promise<SseResult>
  /** POST with caller-chosen headers only (no default credential header): for routes with their own credential vocabulary. */
  post(p: string, body: unknown, headers: Record<string, string>, opts?: SseOpts): Promise<SseResult & { json: any }>
  messages(body: unknown, opts?: SseOpts): Promise<SseResult>
  setScenarios(s: Scenarios): void
  bodies(): Array<{ id: number; scenario: string; round: number; body: any }>
  events(): Array<{ event: string; id?: number; t: number; [k: string]: unknown }>
  facadeJournal(): any[]
  stop(): Promise<void>
}
export type SseOpts = { timeoutMs?: number; abortAfterEvents?: number; abortAfterMs?: number; headers?: Record<string, string>; rawBodyBytes?: Buffer }

export function parseSse(buf: Buffer, t0: number, tNow: number): SseEvent[] {
  // test-side parser: UTF-8 decode once, LF/CRLF frames, `event:`/`data:` lines, comment frames
  const text = buf.toString("utf8")
  const out: SseEvent[] = []
  for (const frame of text.split(/\r?\n\r?\n/)) {
    if (!frame.trim()) continue
    let event = "message"; const data: string[] = []; let comment = true
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith(":")) continue
      comment = false
      if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    }
    const rawData = data.join("\n")
    let parsed: any = rawData; try { parsed = JSON.parse(rawData) } catch { /* keep string */ }
    out.push({ event, data: parsed, raw: frame, tMs: tNow - t0, ...(comment ? { comment: true } : {}) })
  }
  return out
}

export async function startStack(input: { label: string; scenarios?: Scenarios; extraEnv?: Record<string, string>; model?: boolean; keepalive?: number; /** runs after the private data dir exists and before the control plane starts (e.g. to place a catalog artifact); may return extra env */ prepare?: (root: string) => Record<string, string> | void }): Promise<Stack> {
  const root = fs.mkdtempSync(path.join(SCRATCH, `${input.label}-`))
  const fakeDir = path.join(root, "fake")
  fs.mkdirSync(fakeDir, { recursive: true })
  const stack0 = { scenarios: input.scenarios ?? {} }
  fs.writeFileSync(path.join(fakeDir, "scenarios.json"), JSON.stringify(stack0.scenarios))
  // An engine the host starts itself and that holds the port itself, as the host demands (scripted_llama_server.rs).
  fs.writeFileSync(path.join(fakeDir, "engine.json"), JSON.stringify({ node: process.execPath, script: FAKE_SCRIPT }))
  const runtime = writeTestRuntimePack(root, "llama-server.exe", fs.readFileSync(engine!.scriptedLlamaServer))
  const prepared = input.prepare?.(root) ?? {}
  const port = await freePort()
  const hostPort = await freePort()
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "C:\\Windows", ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    TEMP: root, TMP: root,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: root,
    CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
    CODEVALANCHE_MANAGED_ENGINE_PORT: String(port),
    CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: String(hostPort),
    CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE: HOST_EXE,
    CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE: runtime.executable,
    CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH: runtime.activation,
    CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS: String(input.keepalive ?? 15000),
    CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH: path.join(root, "facade.jsonl"),
    ...prepared,
    ...(input.extraEnv ?? {}),
  }
  const child = spawn(CONTROL_EXE, [], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  const stderr: string[] = []
  child.stderr!.on("data", (d: Buffer) => stderr.push(d.toString()))
  const startup: any = await new Promise((resolve, reject) => {
    let buf = ""
    const timer = setTimeout(() => reject(new Error("engine-control printed no startup line; stderr=" + stderr.join("").slice(0, 400))), 25_000)
    child.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); try { resolve(JSON.parse(buf.slice(0, i))) } catch (e) { reject(e) } } })
    child.on("exit", (code) => reject(new Error(`engine-control exited ${code}; stderr=${stderr.join("").slice(0, 400)}`)))
  })
  child.stdout!.resume()
  const token: string = JSON.parse(fs.readFileSync(path.join(root, "codevalanche-engine", "engine.lock"), "utf8")).token

  const rawRequest = (method: string, p: string, body: unknown, headers: Record<string, string>, opts: SseOpts & { stream?: boolean }) =>
    new Promise<SseResult>((resolve) => {
      const data = opts.rawBodyBytes ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)))
      const t0 = Date.now()
      const chunks: Buffer[] = []
      let status = 0; let resHeaders: http.IncomingHttpHeaders = {}
      let done = false
      const finishWith = (extra: Partial<SseResult>) => {
        if (done) return; done = true
        const buf = Buffer.concat(chunks)
        resolve({ status, headers: resHeaders, events: parseSse(buf, t0, Date.now()), text: buf.toString("utf8"), ended: false, totalMs: Date.now() - t0, bytes: buf, ...extra })
      }
      const req = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { ...headers, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) } }, (res) => {
        status = res.statusCode ?? 0; resHeaders = res.headers
        let n = 0
        res.on("data", (c: Buffer) => {
          chunks.push(c)
          if (opts.abortAfterEvents !== undefined) {
            n = (Buffer.concat(chunks).toString("utf8").match(/\n\n/g) ?? []).length
            if (n >= opts.abortAfterEvents) { req.destroy(); finishWith({ ended: false, error: "aborted-by-client" }) }
          }
        })
        res.on("end", () => finishWith({ ended: true }))
        res.on("error", (e) => finishWith({ error: e.message }))
        res.on("close", () => finishWith({ ended: res.complete }))
      })
      req.setTimeout(opts.timeoutMs ?? 60_000, () => { req.destroy(); finishWith({ error: "client-timeout" }) })
      req.on("error", (e) => finishWith({ error: e.message }))
      if (opts.abortAfterMs !== undefined) setTimeout(() => { req.destroy(); finishWith({ error: "aborted-by-client" }) }, opts.abortAfterMs)
      if (data) req.write(data)
      req.end()
    })

  const stack: Stack = {
    root, port, hostPort, token, fakeDir, base: startup.baseUrl as string, child, stderr,
    async request(method, p, body, opts = {}) {
      const r = await rawRequest(method, p, body, { "x-codevalanche-engine-token": token, ...(opts.headers ?? {}) }, { timeoutMs: opts.timeoutMs ?? 60_000 })
      let json: any; try { json = JSON.parse(r.text) } catch { /* not json */ }
      return { status: r.status, text: r.text, json, headers: r.headers }
    },
    async post(p, body, headers, opts = {}) { const r = await rawRequest("POST", p, body, headers, opts); let json: any; try { json = JSON.parse(r.text) } catch { /* not json */ } return { ...r, json } },
    responses(body, opts = {}) { return rawRequest("POST", "/v1/responses", body, { authorization: `Bearer ${token}`, ...(opts.headers ?? {}) }, opts) },
    messages(body, opts = {}) { return rawRequest("POST", "/v1/messages", body, { "x-api-key": token, "anthropic-version": "2023-06-01", ...(opts.headers ?? {}) }, opts) },
    setScenarios(s) { fs.writeFileSync(path.join(fakeDir, "scenarios.json"), JSON.stringify(s)) },
    bodies() { return readJsonl(path.join(fakeDir, "bodies.jsonl")).map((r) => r as any) },
    events() { return readJsonl(path.join(fakeDir, "events.jsonl")) as any },
    facadeJournal() {
      return readJsonl(path.join(root, "facade.jsonl"))
    },
    async stop() {
      try { await stack.request("POST", "/shutdown", {}, { timeoutMs: 8_000 }) } catch { /* gone */ }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve()
        const t = setTimeout(() => { try { child.kill() } catch { /* gone */ } resolve() }, 6_000)
        child.once("exit", () => { clearTimeout(t); resolve() })
      })
      // the script is a child of the engine; reap it by PID if it outlived the job
      try { const pid = Number(fs.readFileSync(path.join(fakeDir, "fake.pid"), "utf8")); if (pid) process.kill(pid) } catch { /* already gone */ }
    },
  }
  if (input.model !== false) {
    try {
      const imported = await stack.request("POST", "/api/registry/import", { sourcePath: MODEL_GGUF, tag: MODEL_TAG, label: "L10B tiny" }, { timeoutMs: 120_000 })
      if (imported.status >= 300) throw new Error(`import failed ${imported.status}: ${imported.text.slice(0, 300)}`)
      const started = await stack.request("POST", "/api/runtime/start", { model: MODEL_TAG }, { timeoutMs: 120_000 })
      if (started.status >= 300) throw new Error(`start failed ${started.status}: ${started.text.slice(0, 400)}`)
    } catch (error) { await stack.stop(); throw error }
  }
  return stack
}

function readJsonl(file: string): any[] {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
}
